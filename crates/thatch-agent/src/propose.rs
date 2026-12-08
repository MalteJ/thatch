// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! `propose_change`: Claude proposes, the person decides (ADR 0007, ADR
//! 0012). The backend prepares the change, the server checks it with a dry
//! run (`dryRun=All`), the window shows the diff of the object before and
//! after, and only when the person applies it is it made, with the
//! `resourceVersion` it was read at, so that a change made meanwhile is a
//! conflict and not lost. What goes back to Claude says how it ended, and
//! never holds a Secret's values.

use serde_json::{Value, json};

use crate::approvals::{Approvals, Decision, Outcome, Pending};
use crate::cluster::{Cluster, Failure, json as as_json, send};
use crate::discovery::{Kind, by_api_version, resolve};

const MERGE: &str = "application/merge-patch+json";

/// READ_ONLY is what every write tool answers in a read-only context.
pub const READ_ONLY: &str = "This context is read-only in Thatch: no changes. Explain what you would change instead, and the person can make it elsewhere.";

/// A proposal, as Claude gives it.
#[derive(Debug, Clone)]
pub struct Proposal {
    pub op: Op,
    pub kind: Kind,
    pub namespace: String,
    pub name: String,
    /// create: the object; patch: a JSON merge patch; delete: nothing.
    pub body: Value,
    pub reason: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Op {
    Create,
    Patch,
    Delete,
}

impl Op {
    fn word(self) -> &'static str {
        match self {
            Op::Create => "create",
            Op::Patch => "patch",
            Op::Delete => "delete",
        }
    }
}

/// parse reads `propose_change`'s arguments against the cluster's kinds.
pub fn parse(args: &Value, kinds: &[Kind]) -> Result<Proposal, String> {
    let op = match args["op"].as_str() {
        Some("create") => Op::Create,
        Some("patch") => Op::Patch,
        Some("delete") => Op::Delete,
        other => return Err(format!("op must be create, patch or delete, not {other:?}")),
    };
    let reason = args["reason"].as_str().unwrap_or("").trim().to_string();
    if reason.is_empty() {
        return Err("give a reason: the person reads it beside the diff".into());
    }
    if op == Op::Create {
        let obj = args["object"].clone();
        let (Some(av), Some(k)) = (obj["apiVersion"].as_str(), obj["kind"].as_str()) else {
            return Err("create needs object, with apiVersion, kind and metadata.name".into());
        };
        let kind = by_api_version(kinds, av, k).ok_or_else(|| format!("the cluster serves no {k} of {av}"))?.clone();
        let name = obj["metadata"]["name"].as_str().unwrap_or("").to_string();
        if name.is_empty() {
            return Err("the new object needs metadata.name".into());
        }
        let namespace = if kind.namespaced { obj["metadata"]["namespace"].as_str().unwrap_or("").to_string() } else { String::new() };
        if kind.namespaced && namespace.is_empty() {
            return Err(format!("a {} needs metadata.namespace", kind.kind));
        }
        return Ok(Proposal { op, kind, namespace, name, body: obj, reason });
    }
    let t = &args["target"];
    let kind_name = match (t["apiVersion"].as_str(), t["kind"].as_str()) {
        (Some(av), Some(k)) => format!("{av} {k}"),
        (None, Some(k)) => k.to_string(),
        _ => return Err(format!("{} needs target, with kind and name (and namespace for a namespaced kind)", op.word())),
    };
    let kind = resolve(kinds, &kind_name)?.clone();
    let name = t["name"].as_str().unwrap_or("").to_string();
    if name.is_empty() {
        return Err("target needs a name".into());
    }
    let namespace = if kind.namespaced { t["namespace"].as_str().unwrap_or("").to_string() } else { String::new() };
    if kind.namespaced && namespace.is_empty() {
        return Err(format!("a {} needs target.namespace", kind.kind));
    }
    let body = if op == Op::Patch {
        let p = args["patch"].clone();
        if !p.is_object() {
            return Err("patch needs patch: a JSON merge patch, an object".into());
        }
        p
    } else {
        Value::Null
    };
    Ok(Proposal { op, kind, namespace, name, body, reason })
}

/// A change prepared with a dry run.
#[derive(Debug, Clone)]
pub struct Prepared {
    pub before: Option<Value>,
    pub after: Option<Value>,
    pub error: Option<Failure>,
}

fn ns(p: &Proposal) -> Option<&str> {
    p.kind.namespaced.then_some(p.namespace.as_str())
}

/// request is the request that makes the change, or its dry run.
fn request(p: &Proposal, before: Option<&Value>, dry: bool) -> thatch_kube::KubeRequest {
    let mut q: Vec<(&str, String)> = Vec::new();
    if dry {
        q.push(("dryRun", "All".into()));
    }
    let rv = before.and_then(|b| b["metadata"]["resourceVersion"].as_str()).unwrap_or("").to_string();
    match p.op {
        Op::Create => {
            q.push(("fieldManager", "thatch".into()));
            send("POST", &p.kind.path(ns(p), None), &q, "application/json", &p.body)
        }
        Op::Patch => {
            q.push(("fieldManager", "thatch".into()));
            // The resourceVersion read makes the server refuse the patch when
            // the object changed meanwhile.
            let mut body = p.body.clone();
            if let Some(m) = body.as_object_mut() {
                let meta = m.entry("metadata").or_insert_with(|| json!({}));
                if let Some(meta) = meta.as_object_mut() {
                    meta.insert("resourceVersion".into(), json!(rv));
                }
            }
            send("PATCH", &p.kind.path(ns(p), Some(&p.name)), &q, MERGE, &body)
        }
        Op::Delete => {
            // A delete's options in its body win over its query: the dry run
            // is said in the body too, or the server deletes.
            let uid = before.and_then(|b| b["metadata"]["uid"].as_str()).unwrap_or("");
            let mut opts = json!({"apiVersion": "v1", "kind": "DeleteOptions", "propagationPolicy": "Background",
                "preconditions": {"uid": uid, "resourceVersion": rv}});
            if dry {
                opts["dryRun"] = json!(["All"]);
            }
            send("DELETE", &p.kind.path(ns(p), Some(&p.name)), &q, "application/json", &opts)
        }
    }
}

/// prepare reads the object and makes the dry run.
pub async fn prepare(c: &dyn Cluster, p: &Proposal) -> Prepared {
    let mut out = Prepared { before: None, after: None, error: None };
    if p.op != Op::Create {
        match as_json(&c.request(crate::cluster::get(&p.kind.path(ns(p), Some(&p.name)), &[])).await) {
            Ok(b) => out.before = Some(b),
            Err(e) => {
                out.error = Some(e);
                return out;
            }
        }
    }
    match as_json(&c.request(request(p, out.before.as_ref(), true)).await) {
        Ok(a) => {
            // A delete answers with the object as it goes (it stays while
            // finalizers hold it) or a Status.
            out.after = match p.op {
                Op::Delete => (a["kind"] != "Status" && a["metadata"]["finalizers"].as_array().is_some_and(|f| !f.is_empty())).then_some(a),
                _ => Some(a),
            }
        }
        Err(e) => out.error = Some(e),
    }
    out
}

/// card is what the window shows of a prepared change.
pub fn card(id: &str, p: &Proposal, prep: &Prepared, edited: bool) -> Pending {
    let title = format!(
        "{} {} {}{}",
        match p.op {
            Op::Create => "Create",
            Op::Patch => "Change",
            Op::Delete => "Delete",
        },
        p.kind.kind,
        if p.namespace.is_empty() { String::new() } else { format!("{}/", p.namespace) },
        p.name
    );
    // A Secret's values never leave here: its card shows their sizes, and
    // which changed (shrink::mask_secrets, as the window's diff); it offers
    // no edit, which would send the masks back.
    let secret = p.kind.is_secret();
    let mut before = prep.before.clone().unwrap_or(Value::Null);
    let mut after = prep.after.clone().unwrap_or(Value::Null);
    let mut body = p.body.clone();
    if secret {
        let mut none = Value::Null;
        crate::shrink::mask_secrets(&mut body, &mut none);
        crate::shrink::mask_secrets(&mut before, &mut after);
    }
    Pending {
        id: id.into(),
        kind: "change".into(),
        reason: p.reason.clone(),
        data: json!({
            "op": p.op.word(),
            "title": title,
            "group": p.kind.group, "version": p.kind.version, "kind": p.kind.kind, "plural": p.kind.plural,
            "namespace": p.namespace, "name": p.name,
            "body": body,
            "before": before, "after": after,
            "secret": secret,
            "finalizers": prep.before.as_ref().map(|b| b["metadata"]["finalizers"].clone()).unwrap_or(Value::Null),
            "edited": edited,
        }),
        at: jiff::Timestamp::now().to_string(),
    }
}

/// The answer to Claude: its text, and whether it is an error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub text: String,
    pub is_error: bool,
}

fn ok(text: String) -> Answer {
    Answer { text, is_error: false }
}

fn err(text: String) -> Answer {
    Answer { text, is_error: true }
}

/// run takes a proposal through the dry run, the person and the change.
pub async fn run(c: &dyn Cluster, q: &Approvals, read_only: bool, mut p: Proposal) -> Answer {
    if read_only {
        return err(READ_ONLY.into());
    }
    let id = Approvals::new_id();
    let mut edited = false;
    loop {
        let prep = prepare(c, &p).await;
        if let Some(e) = &prep.error {
            let what = if prep.before.is_none() && p.op != Op::Create { "Reading the object failed" } else { "The server refused the dry run" };
            return err(format!("{what}: {e}. Nothing was changed, and the person was not asked."));
        }
        match q.ask(card(&id, &p, &prep, edited)).await {
            Outcome::Decided(Decision::Apply) => return apply(c, &p, prep.before.as_ref(), edited).await,
            Outcome::Decided(Decision::Edit { body }) => {
                if p.op == Op::Delete {
                    return err("The person tried to edit a delete; nothing was changed.".into());
                }
                p.body = body;
                edited = true;
            }
            Outcome::Decided(Decision::Reject { message }) => {
                let why = if message.trim().is_empty() { String::new() } else { format!(" They said: {}", message.trim()) };
                return err(format!("The person rejected the change; nothing was changed.{why}"));
            }
            Outcome::Decided(other) => return err(format!("Unexpected answer {other:?}; nothing was changed.")),
            Outcome::TimedOut => return err(format!("The person did not answer within {} minutes; nothing was changed.", q_minutes())),
            Outcome::Closed => return err("The session ended before the person answered; nothing was changed.".into()),
        }
    }
}

fn q_minutes() -> u64 {
    crate::approvals::TIMEOUT.as_secs() / 60
}

async fn apply(c: &dyn Cluster, p: &Proposal, before: Option<&Value>, edited: bool) -> Answer {
    let what = format!("{} {}{}", p.kind.kind, if p.namespace.is_empty() { String::new() } else { format!("{}/", p.namespace) }, p.name);
    let note = if edited {
        // The edit is the person's; Claude learns what was applied, without
        // a Secret's values.
        let shown = if p.kind.is_secret() { json!("(a Secret: its values are not shown)") } else { p.body.clone() };
        format!(" The person edited it before applying; what was applied: {shown}")
    } else {
        String::new()
    };
    match as_json(&c.request(request(p, before, false)).await) {
        Ok(v) => {
            let rv = v["metadata"]["resourceVersion"].as_str().unwrap_or("");
            let done = match p.op {
                Op::Create => "Created",
                Op::Patch => "Changed",
                Op::Delete => "Deleted (it may stay while finalizers hold it)",
            };
            ok(format!("The person applied it. {done} {what}{}.{note}", if rv.is_empty() || p.op == Op::Delete { String::new() } else { format!(", now at resourceVersion {rv}") }))
        }
        Err(e) if e.status == 409 => err(format!("Conflict: {what} changed after it was read, so nothing was changed ({e}). Read it again and propose anew.")),
        Err(e) => err(format!("The person applied it, but the server refused the change: {e}.")),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::*;
    use crate::approvals::QueueEvent;
    use crate::cluster::fake::FakeCluster;
    use crate::discovery::discover;

    async fn setup() -> (Arc<FakeCluster>, Vec<Kind>, Approvals, Arc<Mutex<Vec<QueueEvent>>>) {
        let c = Arc::new(FakeCluster::default().with_discovery());
        let kinds = discover(c.as_ref()).await.unwrap();
        let seen: Arc<Mutex<Vec<QueueEvent>>> = Arc::default();
        let s = seen.clone();
        (c, kinds, Approvals::new(Arc::new(move |e| s.lock().unwrap().push(e))), seen)
    }

    fn cm(rv: &str, value: &str) -> Value {
        json!({"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "zz", "namespace": "e2e6", "uid": "u1", "resourceVersion": rv}, "data": {"a": value}})
    }

    async fn answer(q: &Approvals, d: Decision) -> Pending {
        loop {
            if let Some(p) = q.pending().pop() {
                q.decide(&p.id, d).unwrap();
                return p;
            }
            tokio::task::yield_now().await;
        }
    }

    #[test]
    fn parses_proposals() {
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (_, kinds, _, _) = rt.block_on(setup());
        let p = parse(&json!({"op": "patch", "target": {"kind": "deploy", "name": "web", "namespace": "a"}, "patch": {"spec": {"replicas": 2}}, "reason": "r"}), &kinds).unwrap();
        assert_eq!((p.op, p.kind.kind.as_str(), p.namespace.as_str()), (Op::Patch, "Deployment", "a"));
        assert!(parse(&json!({"op": "patch", "target": {"kind": "deploy", "name": "web", "namespace": "a"}, "patch": {}}), &kinds).unwrap_err().contains("reason"));
        assert!(parse(&json!({"op": "apply", "reason": "r"}), &kinds).is_err());
        assert!(parse(&json!({"op": "delete", "target": {"kind": "cm", "name": "x"}, "reason": "r"}), &kinds).unwrap_err().contains("namespace"));
        assert!(parse(&json!({"op": "create", "object": {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "x"}}, "reason": "r"}), &kinds).is_err());
        let c = parse(&json!({"op": "create", "object": cm("", "b"), "reason": "r"}), &kinds).unwrap();
        assert_eq!(c.name, "zz");
    }

    #[tokio::test]
    async fn a_read_only_context_changes_nothing() {
        let (c, kinds, q, _) = setup().await;
        let p = parse(&json!({"op": "create", "object": cm("", "b"), "reason": "r"}), &kinds).unwrap();
        let n = c.asked().len();
        let a = run(c.as_ref(), &q, true, p).await;
        assert!(a.is_error && a.text.contains("read-only"));
        assert_eq!(c.asked().len(), n, "not even a dry run");
    }

    #[tokio::test]
    async fn applies_after_a_dry_run_and_the_persons_yes() {
        let (c, kinds, q, seen) = setup().await;
        let path = "/api/v1/namespaces/e2e6/configmaps/zz";
        c.on("GET", path, 200, cm("7", "old"));
        c.on("PATCH", path, 200, cm("8", "new"));
        let p = parse(&json!({"op": "patch", "target": {"kind": "ConfigMap", "name": "zz", "namespace": "e2e6"}, "patch": {"data": {"a": "new"}}, "reason": "fix"}), &kinds).unwrap();
        let q2 = q.clone();
        let c2 = c.clone();
        let t = tokio::spawn(async move { run(c2.as_ref(), &q2, false, p).await });
        let card = answer(&q, Decision::Apply).await;
        assert_eq!(card.data["before"]["data"]["a"], "old");
        assert_eq!(card.data["after"]["data"]["a"], "new");
        assert_eq!(card.reason, "fix");
        let a = t.await.unwrap();
        assert!(!a.is_error && a.text.contains("resourceVersion 8"), "{a:?}");
        let asked = c.asked();
        let patches: Vec<_> = asked.iter().filter(|(m, _, _)| m == "PATCH").collect();
        assert_eq!(patches.len(), 2);
        assert!(patches[0].2.contains("dryRun=All") && !patches[1].2.contains("dryRun"), "{patches:?}");
        let body = c.asked.lock().unwrap().iter().rev().find(|r| r.method.as_deref() == Some("PATCH")).unwrap().body.clone().unwrap();
        assert!(body.contains("\"resourceVersion\":\"7\""), "the change carries the resourceVersion read: {body}");
        assert!(matches!(seen.lock().unwrap().last(), Some(QueueEvent::Resolved { outcome, .. }) if outcome == "applied"));
    }

    #[tokio::test]
    async fn a_rejection_changes_nothing() {
        let (c, kinds, q, _) = setup().await;
        let path = "/api/v1/namespaces/e2e6/configmaps/zz";
        c.on("GET", path, 200, cm("7", "old"));
        c.on("DELETE", path, 200, json!({"kind": "Status", "status": "Success"}));
        let p = parse(&json!({"op": "delete", "target": {"kind": "ConfigMap", "name": "zz", "namespace": "e2e6"}, "reason": "cleanup"}), &kinds).unwrap();
        let (q2, c2) = (q.clone(), c.clone());
        let t = tokio::spawn(async move { run(c2.as_ref(), &q2, false, p).await });
        answer(&q, Decision::Reject { message: "keep it".into() }).await;
        let a = t.await.unwrap();
        assert!(a.is_error && a.text.contains("rejected") && a.text.contains("keep it"));
        let deletes = c.asked().iter().filter(|(m, _, _)| m == "DELETE").count();
        assert_eq!(deletes, 1, "only the dry run");
        let dry = c.asked.lock().unwrap().iter().rev().find(|r| r.method.as_deref() == Some("DELETE")).unwrap().body.clone().unwrap();
        assert!(dry.contains("\"dryRun\":[\"All\"]") && dry.contains("\"uid\":\"u1\""), "{dry}");

    }

    #[tokio::test]
    async fn a_conflict_at_apply_is_said() {
        let (c, kinds, q, _) = setup().await;
        let path = "/api/v1/namespaces/e2e6/configmaps/zz";
        c.on("GET", path, 200, cm("7", "old"));
        c.on("PATCH", path, 200, cm("8", "new"));
        let p = parse(&json!({"op": "patch", "target": {"kind": "ConfigMap", "name": "zz", "namespace": "e2e6"}, "patch": {"data": {"a": "new"}}, "reason": "fix"}), &kinds).unwrap();
        let (q2, c2) = (q.clone(), c.clone());
        let t = tokio::spawn(async move { run(c2.as_ref(), &q2, false, p).await });
        while q.pending().is_empty() {
            tokio::task::yield_now().await;
        }
        c.on("PATCH", path, 409, json!({"kind": "Status", "reason": "Conflict", "message": "the object has been modified"}));
        answer(&q, Decision::Apply).await;
        let a = t.await.unwrap();
        assert!(a.is_error && a.text.starts_with("Conflict"), "{a:?}");
    }

    #[tokio::test]
    async fn an_edit_is_checked_again_before_it_is_applied() {
        let (c, kinds, q, _) = setup().await;
        let path = "/api/v1/namespaces/e2e6/configmaps";
        c.on("POST", path, 201, cm("1", "b"));
        let p = parse(&json!({"op": "create", "object": cm("", "b"), "reason": "add"}), &kinds).unwrap();
        let (q2, c2) = (q.clone(), c.clone());
        let t = tokio::spawn(async move { run(c2.as_ref(), &q2, false, p).await });
        let first = answer(&q, Decision::Edit { body: cm("", "edited") }).await;
        assert_eq!(first.data["edited"], false);
        let second = answer(&q, Decision::Apply).await;
        assert_eq!(second.id, first.id, "the same card");
        assert_eq!(second.data["edited"], true);
        let a = t.await.unwrap();
        assert!(!a.is_error && a.text.contains("edited") && a.text.contains("\"edited\""), "{a:?}");
        let posts = c.asked().iter().filter(|(m, _, _)| m == "POST").count();
        assert_eq!(posts, 3, "dry run, dry run of the edit, the create");
    }

    #[tokio::test]
    async fn a_secrets_card_carries_no_values_and_the_change_is_still_made() {
        let (c, kinds, q, seen) = setup().await;
        let path = "/api/v1/namespaces/e2e6/secrets/ign";
        let sec = |rv: &str, v: &str| json!({"apiVersion": "v1", "kind": "Secret", "metadata": {"name": "ign", "namespace": "e2e6", "uid": "u2", "resourceVersion": rv}, "data": {"user-data": v, "same": "c2FtZQ=="}});
        c.on("GET", path, 200, sec("7", "b2xkLWlnbml0aW9u"));
        c.on("PATCH", path, 200, sec("8", "bmV3LWlnbml0aW9uLXNzaC1rZXk="));
        let p = parse(&json!({"op": "patch", "target": {"kind": "Secret", "name": "ign", "namespace": "e2e6"}, "patch": {"data": {"user-data": "bmV3LWlnbml0aW9uLXNzaC1rZXk="}}, "reason": "new ignition"}), &kinds).unwrap();
        let q2 = q.clone();
        let c2 = c.clone();
        let t = tokio::spawn(async move { run(c2.as_ref(), &q2, false, p).await });
        let card = answer(&q, Decision::Apply).await;
        let text = card.data.to_string();
        for v in ["b2xkLWlnbml0aW9u", "bmV3LWlnbml0aW9uLXNzaC1rZXk=", "c2FtZQ=="] {
            assert!(!text.contains(v), "a value in the card: {text}");
        }
        assert_eq!(card.data["before"]["data"]["user-data"], "••• (12 bytes)");
        assert_eq!(card.data["after"]["data"]["user-data"], "••• (20 bytes, changed)");
        assert_eq!(card.data["after"]["data"]["same"], "••• (4 bytes)");
        assert_eq!(card.data["body"]["data"]["user-data"], "••• (20 bytes)");
        assert_eq!(card.data["secret"], true);
        // the window got the same card: no value went anywhere else
        assert!(!format!("{:?}", seen.lock().unwrap()).contains("bmV3"));
        let a = t.await.unwrap();
        assert!(!a.is_error, "{a:?}");
        assert!(!a.text.contains("bmV3"));
        // the change itself was made, after its dry run
        let patches: Vec<_> = c.asked().into_iter().filter(|(m, p, _)| m == "PATCH" && p == path).collect();
        assert_eq!(patches.len(), 2, "{patches:?}");
        assert!(patches[0].2.contains("dryRun") && !patches[1].2.contains("dryRun"));
    }

    #[tokio::test]
    async fn a_refused_dry_run_does_not_ask() {
        let (c, kinds, q, _) = setup().await;
        c.on("POST", "/api/v1/namespaces/e2e6/configmaps", 422, json!({"kind": "Status", "reason": "Invalid", "message": "data: Invalid value"}));
        let p = parse(&json!({"op": "create", "object": cm("", "b"), "reason": "add"}), &kinds).unwrap();
        let a = run(c.as_ref(), &q, false, p).await;
        assert!(a.is_error && a.text.contains("Invalid value") && a.text.contains("not asked"), "{a:?}");
    }
}
