// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! A plugin's permissions (ADR 0008), checked on every request the window
//! relays for it. src/plugin-host/permissions.js checks the same rules in
//! the window; testdata/permissions.json holds the cases both pass.
//!
//! A request is read as the API server reads it (its RequestInfoFactory):
//! its group, resource, subresource, namespace, name and verb. It is
//! allowed when a rule of `permissions.kube` names its group, resource and
//! verb, as RBAC matches them. Discovery, access reviews of the person's
//! own rights, and nothing else, are allowed to every plugin.

use serde_json::Value;

/// A request as a plugin sends it through the window.
#[derive(Debug, Clone, Copy)]
pub struct PermReq<'a> {
    pub method: &'a str,
    /// The path; a query in it counts as the query does.
    pub path: &'a str,
    pub query: &'a [(String, String)],
    pub accept: Option<&'a str>,
}

/// What a request does to which resource.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RequestInfo {
    /// None: a request that is not of a resource (discovery).
    pub resource: Option<String>,
    pub group: String,
    pub subresource: String,
    pub namespace: String,
    pub name: String,
    pub verb: String,
}

const ALLOWED: &[&str] = &["/api", "/apis", "/openapi", "/version"];

/// check_path says why a path is refused, or `None`: as the backend's
/// own check of the window's paths.
pub fn check_path(path: &str) -> Option<String> {
    let p = path.split_once('?').map_or(path, |(p, _)| p);
    let refuse = |why: &str| Some(format!("the path {path:?} is not allowed: {why}"));
    if !ALLOWED.iter().any(|a| p == *a || p.starts_with(&format!("{a}/"))) {
        return refuse("it must start with /api, /apis, /openapi or /version");
    }
    if path.chars().any(|c| c.is_control() || c == ' ' || c == '\\' || c == '#') {
        return refuse("it holds a character that is not allowed");
    }
    if p.contains("//") || p.split('/').any(|s| s == "." || s == "..") {
        return refuse("it holds an empty, . or .. segment");
    }
    let lower = p.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return refuse("it holds an encoded dot or slash");
    }
    None
}

fn hex(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// form_decode decodes a query's key or value: `+` is a space, `%XX` a byte.
pub fn form_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                    out.push(h * 16 + l);
                    i += 3;
                    continue;
                }
                out.push(b'%');
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn path_query(path: &str) -> Vec<(String, String)> {
    let Some((_, q)) = path.split_once('?') else { return Vec::new() };
    q.split('&')
        .filter(|kv| !kv.is_empty())
        .map(|kv| {
            let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
            (form_decode(k), form_decode(v))
        })
        .collect()
}

/// The namespace's subresources: `namespaces/x/status` is namespace x's
/// status, not the resource `status` in it.
const NAMESPACE_SUBRESOURCES: &[&str] = &["status", "finalize"];

/// request_info reads a request as the API server does, or says why it
/// is refused.
pub fn request_info(req: &PermReq) -> Result<RequestInfo, String> {
    if let Some(why) = check_path(req.path) {
        return Err(why);
    }
    let method = req.method.to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
        return Err(format!("the method {} is not allowed", req.method));
    }
    let p = req.path.split_once('?').map_or(req.path, |(p, _)| p);
    let segs: Vec<&str> = p.split('/').skip(1).filter(|s| !s.is_empty()).collect();
    let discovery = || {
        if method == "GET" {
            Ok(RequestInfo { verb: "get".into(), ..Default::default() })
        } else {
            Err(format!("{p} is only read"))
        }
    };
    let (group, rest): (&str, &[&str]) = match segs.first().copied() {
        Some("api") if segs.len() <= 2 => return discovery(),
        Some("api") => ("", &segs[2..]),
        Some("apis") if segs.len() <= 3 => return discovery(),
        Some("apis") => (segs[1], &segs[3..]),
        _ => return discovery(),
    };
    if rest.first() == Some(&"watch") {
        return Err("the old watch paths are not allowed: use ?watch=1".into());
    }
    if rest.first() == Some(&"proxy") {
        return Err("the old proxy paths are not allowed: use <resource>/<name>/proxy".into());
    }
    let mut parts = rest;
    let mut namespace = "";
    if parts[0] == "namespaces" && parts.len() > 1 {
        namespace = parts[1];
        if parts.len() > 2 && !NAMESPACE_SUBRESOURCES.contains(&parts[2]) {
            parts = &parts[2..];
        }
    }
    let resource = parts[0].to_string();
    let name = parts.get(1).copied().unwrap_or("").to_string();
    let subresource = parts.get(2).copied().unwrap_or("").to_string();
    // a proxy (pods/x/proxy/…, services/x:port/proxy/…) goes on to the path
    // it asks the pod for, and is only read; no other subresource has more
    // segments (as the window's permissions.js)
    if subresource == "proxy" {
        if method != "GET" {
            return Err(format!("{p}: a proxy is only read (GET)"));
        }
    } else if parts.len() > 3 {
        return Err(format!("{p} is not a resource's path"));
    }
    let query: Vec<(String, String)> = req.query.iter().cloned().chain(path_query(req.path)).collect();
    let watch = query.iter().any(|(k, v)| k == "watch" && (v == "1" || v.eq_ignore_ascii_case("true")));
    let verb = match method.as_str() {
        "GET" if watch => "watch",
        "GET" if name.is_empty() => "list",
        "GET" => "get",
        "POST" => "create",
        "PUT" => "update",
        "PATCH" => "patch",
        "DELETE" if name.is_empty() => "deletecollection",
        _ => "delete",
    };
    Ok(RequestInfo { resource: Some(resource), group: group.to_string(), subresource, namespace: namespace.to_string(), name, verb: verb.into() })
}

/// Requests every plugin may make: reviews of the person's own rights.
const ALWAYS: &[(&str, &str)] = &[
    ("authorization.k8s.io", "selfsubjectaccessreviews"),
    ("authorization.k8s.io", "selfsubjectrulesreviews"),
    ("authentication.k8s.io", "selfsubjectreviews"),
];

fn strs(v: &Value) -> Vec<&str> {
    v.as_array().map(|a| a.iter().filter_map(Value::as_str).collect()).unwrap_or_default()
}

/// resource_matches says whether a rule's resource names a request's
/// resource and subresource, as RBAC does: `*`, `pods`, `pods/log`,
/// `pods/*`, `*/scale`.
fn resource_matches(rule: &str, resource: &str, sub: &str) -> bool {
    if rule == "*" {
        return true;
    }
    match rule.split_once('/') {
        None => sub.is_empty() && rule == resource,
        Some((r, s)) => !sub.is_empty() && (r == "*" || r == resource) && (s == "*" || s == sub),
    }
}

/// metadata_only says whether a read asks for no more than the objects'
/// metadata: a Table without the objects, or PartialObjectMetadata.
fn metadata_only(req: &PermReq) -> bool {
    let Some(accept) = req.accept else { return false };
    let all_meta = accept.split(',').all(|mt| {
        mt.split(';').skip(1).any(|p| {
            let p = p.trim();
            p == "as=Table" || p == "as=PartialObjectMetadata" || p == "as=PartialObjectMetadataList"
        })
    });
    let with_objects = req.query.iter().cloned().chain(path_query(req.path)).any(|(k, v)| k == "includeObject" && v == "Object");
    all_meta && !with_objects
}

fn group_words(g: &str) -> &str {
    if g.is_empty() { "the core group" } else { g }
}

/// permits says whether permissions allow a request, or why not.
pub fn permits(perms: &Value, req: &PermReq) -> Result<(), String> {
    let info = request_info(req)?;
    let Some(resource) = info.resource.as_deref() else { return Ok(()) };
    if info.verb == "create" && info.name.is_empty() && info.subresource.is_empty() && ALWAYS.iter().any(|(g, r)| *g == info.group && *r == resource) {
        return Ok(());
    }
    let what = if info.subresource.is_empty() { resource.to_string() } else { format!("{resource}/{}", info.subresource) };
    let mut only_metadata = false;
    for rule in perms.get("kube").and_then(Value::as_array).into_iter().flatten() {
        let group = rule.get("group").and_then(Value::as_str).unwrap_or("\u{0}");
        if group != "*" && group != info.group {
            continue;
        }
        if !strs(&rule["resources"]).iter().any(|r| resource_matches(r, resource, &info.subresource)) {
            continue;
        }
        let verbs = strs(&rule["verbs"]);
        if !verbs.iter().any(|v| *v == "*" || *v == info.verb) {
            continue;
        }
        if rule.get("metadataOnly").and_then(Value::as_bool) == Some(true) && matches!(info.verb.as_str(), "get" | "list" | "watch") && !metadata_only(req) {
            only_metadata = true;
            continue;
        }
        return Ok(());
    }
    if only_metadata {
        return Err(format!("it may read only the metadata of {what} of {}, as a Table or PartialObjectMetadata", group_words(&info.group)));
    }
    Err(format!("{} {what} of {} is not among its permissions", info.verb, group_words(&info.group)))
}

// --- Covering -------------------------------------------------------------

fn without_why(v: &Value) -> Value {
    let mut v = v.clone();
    if let Some(o) = v.as_object_mut() {
        o.remove("why");
    }
    v
}

fn kube_words(rule: &Value) -> String {
    let group = rule.get("group").and_then(Value::as_str).unwrap_or("");
    let mut s = format!("{} {} of {}", strs(&rule["verbs"]).join(", "), strs(&rule["resources"]).join(", "), group_words(group));
    if rule.get("metadataOnly").and_then(Value::as_bool) == Some(true) {
        s.push_str(", metadata only");
    }
    s
}

fn kube_covered(granted: &Value, declared: &Value) -> bool {
    let dg = declared.get("group").and_then(Value::as_str);
    let dmeta = declared.get("metadataOnly").and_then(Value::as_bool) == Some(true);
    granted.get("kube").and_then(Value::as_array).into_iter().flatten().any(|g| {
        let gres = strs(&g["resources"]);
        let gverbs = strs(&g["verbs"]);
        g.get("group").and_then(Value::as_str) == dg
            && strs(&declared["resources"]).iter().all(|r| gres.contains(&"*") || gres.contains(r))
            && strs(&declared["verbs"]).iter().all(|v| gverbs.contains(&"*") || gverbs.contains(v))
            && (g.get("metadataOnly").and_then(Value::as_bool) != Some(true) || dmeta)
    })
}

/// covers lists the declared permissions that a grant does not cover, in
/// words; none when the grant covers them all.
pub fn covers(granted: &Value, declared: &Value) -> Vec<String> {
    let mut missing = Vec::new();
    for rule in declared.get("kube").and_then(Value::as_array).into_iter().flatten() {
        if !kube_covered(granted, rule) {
            missing.push(kube_words(rule));
        }
    }
    for (kind, words) in [("portForward", "forward a port"), ("exec", "run commands in pods"), ("serviceAccountTokens", "get tokens of service accounts")] {
        let have: Vec<Value> = granted.get(kind).and_then(Value::as_array).into_iter().flatten().map(without_why).collect();
        for e in declared.get(kind).and_then(Value::as_array).into_iter().flatten() {
            if !have.contains(&without_why(e)) {
                missing.push(format!("{words}: {}", without_why(e)));
            }
        }
    }
    if adds_kubeconfigs(declared) && !adds_kubeconfigs(granted) {
        missing.push(KUBECONFIG_WORDS.to_string());
    }
    let have = link_patterns(granted);
    for p in link_patterns(declared) {
        if !have.contains(&p) {
            missing.push(format!("{LINK_WORDS} {p}"));
        }
    }
    missing
}

/// The words of `contexts: { link }`, before each path.
pub const LINK_WORDS: &str = "add contexts that get their credentials through this window's context, each one after you confirm it, with";

/// link_patterns are the paths a plugin may make a linked context's
/// recipe of (`contexts: { link: [...] }`, ADR 0011): `*` stands for one
/// segment.
pub fn link_patterns(perms: &Value) -> Vec<String> {
    perms.get("contexts").and_then(|c| c.get("link")).and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_string).collect()
}

/// may_link says whether permissions let a plugin make a linked context of
/// a POST to this path.
pub fn may_link(perms: &Value, path: &str) -> bool {
    link_patterns(perms).iter().any(|p| {
        let (p, s): (Vec<&str>, Vec<&str>) = (p.split('/').collect(), path.split('/').collect());
        p.len() == s.len() && p.iter().zip(&s).all(|(p, s)| (*p == "*" && !s.is_empty()) || p == s)
    })
}

/// The words of `kubeconfigs: { add: true }`, as the window says them.
pub const KUBECONFIG_WORDS: &str = "add kubeconfigs as contexts, each one after you confirm it";

/// adds_kubeconfigs says whether permissions let a plugin hand the window
/// kubeconfigs to add (`addKubeconfig`, ADR 0011).
pub fn adds_kubeconfigs(perms: &Value) -> bool {
    perms.get("kubeconfigs").and_then(|k| k.get("add")).and_then(Value::as_bool) == Some(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cases() -> Value {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/permissions.json");
        serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap()
    }

    #[test]
    fn passes_the_shared_cases() {
        let all = cases();
        let perms = &all["permissions"];
        let mut wrong = Vec::new();
        for c in all["cases"].as_array().unwrap() {
            let query: Vec<(String, String)> = c
                .get("query")
                .and_then(Value::as_object)
                .map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap().to_string())).collect())
                .unwrap_or_default();
            let req = PermReq { method: c["method"].as_str().unwrap(), path: c["path"].as_str().unwrap(), query: &query, accept: c.get("accept").and_then(Value::as_str) };
            let got = permits(perms, &req);
            if got.is_ok() != c["allowed"].as_bool().unwrap() {
                wrong.push(format!("{}: {} {} → {got:?}", c["why"], c["method"], c["path"]));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn reads_requests_as_the_api_server() {
        let r = |m: &'static str, p: &'static str| request_info(&PermReq { method: m, path: p, query: &[], accept: None }).unwrap();
        let i = r("GET", "/api/v1/namespaces/a/pods/p/log");
        assert_eq!((i.resource.as_deref(), i.subresource.as_str(), i.namespace.as_str(), i.name.as_str(), i.verb.as_str()), (Some("pods"), "log", "a", "p", "get"));
        let i = r("GET", "/api/v1/namespaces/a");
        assert_eq!((i.resource.as_deref(), i.name.as_str(), i.namespace.as_str()), (Some("namespaces"), "a", "a"));
        let i = r("PUT", "/api/v1/namespaces/a/finalize");
        assert_eq!((i.resource.as_deref(), i.subresource.as_str(), i.verb.as_str()), (Some("namespaces"), "finalize", "update"));
        let i = r("DELETE", "/apis/apps/v1/namespaces/a/deployments");
        assert_eq!((i.group.as_str(), i.verb.as_str()), ("apps", "deletecollection"));
        assert_eq!(r("GET", "/apis/apps/v1?watch=1").resource, None);
        let i = r("GET", "/apis/apps/v1/deployments?watch=true");
        assert_eq!(i.verb, "watch");
        assert!(request_info(&PermReq { method: "HEAD", path: "/api", query: &[], accept: None }).is_err());
    }

    #[test]
    fn says_why_in_words() {
        let perms = json!({"kube": [{"group": "", "resources": ["secrets"], "verbs": ["list"], "metadataOnly": true}]});
        let e = permits(&perms, &PermReq { method: "GET", path: "/api/v1/secrets", query: &[], accept: Some("application/json") }).unwrap_err();
        assert!(e.contains("only the metadata of secrets"), "{e}");
        let e = permits(&perms, &PermReq { method: "DELETE", path: "/api/v1/namespaces/a/secrets/b", query: &[], accept: None }).unwrap_err();
        assert_eq!(e, "delete secrets of the core group is not among its permissions");
        assert_eq!(form_decode("a+b%3Dc%2"), "a b=c%2");
    }

    #[test]
    fn covers_what_was_granted() {
        let granted = json!({
            "kube": [
                {"group": "x.io", "resources": ["a", "b"], "verbs": ["get", "list"]},
                {"group": "", "resources": ["secrets"], "verbs": ["list"], "metadataOnly": true},
                {"group": "y.io", "resources": ["*"], "verbs": ["*"]}
            ],
            "portForward": [{"namespace": "n", "selector": "a=b", "ports": [1], "why": "old words"}]
        });
        let declared = json!({
            "kube": [
                {"group": "x.io", "resources": ["a"], "verbs": ["get"]},
                {"group": "y.io", "resources": ["c"], "verbs": ["delete"]},
                {"group": "", "resources": ["secrets"], "verbs": ["list"], "metadataOnly": true}
            ],
            "portForward": [{"namespace": "n", "selector": "a=b", "ports": [1], "why": "new words"}]
        });
        assert!(covers(&granted, &declared).is_empty());
        let more = json!({
            "kube": [
                {"group": "x.io", "resources": ["a"], "verbs": ["delete"]},
                {"group": "", "resources": ["secrets"], "verbs": ["list"]}
            ],
            "portForward": [{"namespace": "n", "selector": "a=b", "ports": [2]}],
            "serviceAccountTokens": [{"audiences": ["door"]}]
        });
        let m = covers(&granted, &more);
        assert_eq!(m.len(), 4, "{m:#?}");
        assert_eq!(m[0], "delete a of x.io");
        assert_eq!(m[1], "list secrets of the core group");
        assert!(m[3].starts_with("get tokens of service accounts"));
        assert_eq!(covers(&json!({}), &json!({})).len(), 0);
        assert_eq!(covers(&json!(null), &more).len(), 4);
    }

    #[test]
    fn kubeconfigs_are_covered_by_a_grant_that_adds_them() {
        let d = json!({"kubeconfigs": {"add": true, "why": "open a shoot"}});
        assert_eq!(covers(&json!({}), &d), [KUBECONFIG_WORDS]);
        assert_eq!(covers(&json!({"kubeconfigs": {"add": false}}), &d).len(), 1);
        assert!(covers(&json!({"kubeconfigs": {"add": true}}), &d).is_empty());
        assert!(covers(&json!({}), &json!({"kubeconfigs": {"add": false}})).is_empty());
        assert!(adds_kubeconfigs(&d) && !adds_kubeconfigs(&json!({})));
    }

    #[test]
    fn linked_contexts_are_held_to_their_patterns() {
        let pat = "/apis/core.gardener.cloud/v1beta1/namespaces/*/shoots/*/viewerkubeconfig";
        let d = json!({"contexts": {"link": [pat]}});
        assert_eq!(covers(&json!({}), &d).len(), 1);
        assert!(covers(&d, &d).is_empty());
        assert!(may_link(&d, "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/viewerkubeconfig"));
        assert!(!may_link(&d, "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/adminkubeconfig"));
        assert!(!may_link(&d, "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots//viewerkubeconfig"));
        assert!(!may_link(&json!({}), "/x"));
    }
}
