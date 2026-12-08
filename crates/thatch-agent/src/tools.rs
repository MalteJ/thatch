// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The tools Thatch gives Claude, on the session's one cluster (ADR 0012):
//!
//! - **read**: `list_kinds`, `list`, `get`, `events`, `logs`, `timeline`,
//!   `who_am_i`, `can_i`; never a Secret's values, each answer within a
//!   budget, with a hint how to get more;
//! - **plugins**: `plugin_knowledge`, `skill_file`, and the active plugins'
//!   actions and flows (plugins.rs);
//! - **write**: `propose_change`, which never changes anything by itself
//!   (propose.rs);
//! - `permission`, the CLI's `--permission-prompt-tool`: a built-in tool
//!   the person turned on asks here, and the person answers in the window.

use std::path::PathBuf;
use std::sync::Arc;

use serde_json::{Value, json};
use tokio::sync::OnceCell;

use crate::approvals::{Approvals, Decision, Outcome, Pending};
use crate::cluster::{Cluster, get, json as as_json, send};
use crate::discovery::{Kind, discover, resolve};
use crate::plugins::{ActivePlugin, PluginTool, ToolDef};
use crate::propose::{self, READ_ONLY};
use crate::shrink::{BUDGET, cut, cut_head, for_session, list_rows};
use crate::skills::Loaded;

/// PERMISSION is the name of the tool the CLI asks for permissions.
pub const PERMISSION: &str = "permission";

/// What a tool answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub text: String,
    pub is_error: bool,
}

fn ok(text: impl Into<String>) -> Answer {
    Answer { text: text.into(), is_error: false }
}

fn err(text: impl Into<String>) -> Answer {
    Answer { text: text.into(), is_error: true }
}

/// What a session's tools work with.
pub struct Toolbox {
    pub cluster: Arc<dyn Cluster>,
    pub context: String,
    /// The context's namespace, for a namespaced kind named without one.
    pub namespace: String,
    /// The person marked the context read-only (ADR 0003).
    pub read_only: bool,
    /// The person lets Claude propose changes in this context (the setup's
    /// choice per context). Off, every write tool says so.
    pub writes: bool,
    pub plugins: Vec<ActivePlugin>,
    pub plugin_tools: Vec<(ToolDef, PluginTool)>,
    pub skills_root: Option<PathBuf>,
    pub skills: Vec<Loaded>,
    pub approvals: Approvals,
    kinds: OnceCell<Vec<Kind>>,
}

fn def(name: &str, title: &str, description: &str, schema: Value, read_only: bool) -> ToolDef {
    ToolDef {
        name: name.into(),
        title: title.into(),
        description: description.into(),
        input_schema: schema,
        annotations: json!({"readOnlyHint": read_only, "openWorldHint": false}),
    }
}

fn kind_prop() -> Value {
    json!({"type": "string", "description": "The kind: its name (Deployment), plural (deployments), short name (deploy), or qualified with its group (deployments.apps); list_kinds shows them."})
}

/// read_tools are the read tools' definitions.
pub fn read_tools() -> Vec<ToolDef> {
    let ns = json!({"type": "string", "description": "The namespace; left out: all namespaces for list, the context's namespace otherwise."});
    vec![
        def(
            "list_kinds",
            "List kinds",
            "The kinds the cluster serves: kind, group, version, plural, whether namespaced, and the verbs. Filter by a word in the kind or group.",
            json!({"type": "object", "properties": {"filter": {"type": "string"}}}),
            true,
        ),
        def(
            "list",
            "List objects",
            "Lists objects of a kind: namespace, name, age and a one-line state. For Secrets, only names, types and the keys of their data, never values. Use get for one object's whole content.",
            json!({"type": "object", "properties": {
                "kind": kind_prop(), "namespace": ns,
                "labelSelector": {"type": "string"}, "fieldSelector": {"type": "string"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 500, "description": "At most this many (default 100)."},
                "continue": {"type": "string", "description": "The continue token of an answer before, for the next page."}
            }, "required": ["kind"]}),
            true,
        ),
        def(
            "get",
            "Get an object",
            "One object as JSON, without managedFields. A Secret comes with its metadata, type and the keys of its data, never its values. Large objects are shortened: give path (e.g. status.conditions or spec.template.spec.containers) for a part.",
            json!({"type": "object", "properties": {
                "kind": kind_prop(), "name": {"type": "string"}, "namespace": ns,
                "path": {"type": "string", "description": "A dotted path into the object, for only that part."}
            }, "required": ["kind", "name"]}),
            true,
        ),
        def(
            "events",
            "Events",
            "The events of an object, newest last; without kind and name, the namespace's recent events. Warnings say most about trouble.",
            json!({"type": "object", "properties": {"kind": kind_prop(), "name": {"type": "string"}, "namespace": ns,
                "warningsOnly": {"type": "boolean"}}}),
            true,
        ),
        def(
            "logs",
            "Logs",
            "The last lines of a pod's container's log; previous: true for the container's run before its last restart, which says why it crashed.",
            json!({"type": "object", "properties": {
                "pod": {"type": "string"}, "namespace": ns, "container": {"type": "string"},
                "tail": {"type": "integer", "minimum": 1, "maximum": 2000, "description": "Lines from the end (default 200)."},
                "previous": {"type": "boolean"}
            }, "required": ["pod"]}),
            true,
        ),
        def(
            "timeline",
            "Timeline",
            "An object's life as Thatch derives it, one moment a line, in order: created, its conditions' transitions, its containers' starts and ends, its events; then what holds now.",
            json!({"type": "object", "properties": {"kind": kind_prop(), "name": {"type": "string"}, "namespace": ns}, "required": ["kind", "name"]}),
            true,
        ),
        def("who_am_i", "Who am I", "The user and groups the cluster sees for this context (a SelfSubjectReview).", json!({"type": "object", "properties": {}}), true),
        def(
            "can_i",
            "Can I",
            "Whether the person may do something (a SelfSubjectAccessReview), before proposing it.",
            json!({"type": "object", "properties": {
                "verb": {"type": "string", "description": "get, list, watch, create, update, patch, delete…"},
                "kind": kind_prop(), "namespace": ns, "name": {"type": "string"}, "subresource": {"type": "string"}
            }, "required": ["verb", "kind"]}),
            true,
        ),
    ]
}

/// propose_tool is `propose_change`'s definition.
pub fn propose_tool() -> ToolDef {
    let mut d = def(
        "propose_change",
        "Propose a change",
        "Proposes a change to the cluster; it never changes anything by itself. Thatch checks it with the server's dry run, shows the person the diff of the object before and after, and waits until they apply it, edit it or reject it; the answer says which, or the conflict or error. create takes object (the whole object, with apiVersion, kind, metadata.name and metadata.namespace). patch takes target and patch (a JSON merge patch). delete takes target. Propose one object per call, the smallest change that does it.",
        json!({"type": "object", "properties": {
            "op": {"enum": ["create", "patch", "delete"]},
            "object": {"type": "object", "description": "create: the new object."},
            "target": {"type": "object", "description": "patch, delete: the object.", "properties": {
                "apiVersion": {"type": "string"}, "kind": {"type": "string"}, "name": {"type": "string"}, "namespace": {"type": "string"}}, "required": ["kind", "name"]},
            "patch": {"type": "object", "description": "patch: a JSON merge patch (RFC 7386)."},
            "reason": {"type": "string", "description": "Why, in a sentence or two: the person reads it beside the diff."}
        }, "required": ["op", "reason"]}),
        false,
    );
    d.annotations = json!({"readOnlyHint": false, "destructiveHint": true, "openWorldHint": false});
    d
}

/// permission_tool is the tool the CLI asks for a permission.
pub fn permission_tool() -> ToolDef {
    def(
        PERMISSION,
        "Permission",
        "Thatch's permission prompt: the CLI asks here when a tool needs the person's permission. Not for Claude to call.",
        json!({"type": "object", "properties": {"tool_name": {"type": "string"}, "input": {"type": "object"}, "tool_use_id": {"type": "string"}}}),
        false,
    )
}

fn str_arg<'a>(a: &'a Value, k: &str) -> Option<&'a str> {
    a[k].as_str().map(str::trim).filter(|s| !s.is_empty())
}

/// pick follows a dotted path into a value (numbers index arrays).
fn pick<'a>(v: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').filter(|s| !s.is_empty()).try_fold(v, |v, seg| match v {
        Value::Array(a) => seg.parse::<usize>().ok().and_then(|i| a.get(i)),
        _ => v.get(seg),
    })
}

fn pretty(v: &Value) -> String {
    serde_json::to_string_pretty(v).unwrap_or_default()
}

impl Toolbox {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        cluster: Arc<dyn Cluster>,
        context: &str,
        namespace: &str,
        read_only: bool,
        writes: bool,
        plugins: Vec<ActivePlugin>,
        skills_root: Option<PathBuf>,
        skills: Vec<Loaded>,
        approvals: Approvals,
    ) -> Self {
        let plugin_tools = crate::plugins::catalogue(&plugins);
        Self {
            cluster,
            context: context.into(),
            namespace: if namespace.is_empty() { "default".into() } else { namespace.into() },
            read_only,
            writes,
            plugins,
            plugin_tools,
            skills_root,
            skills,
            approvals,
            kinds: OnceCell::new(),
        }
    }

    /// list is the catalogue, as `tools/list` answers it.
    pub fn list(&self) -> Vec<ToolDef> {
        let mut v = read_tools();
        if !self.plugins.is_empty() {
            v.push(def(
                "plugin_knowledge",
                "Plugin knowledge",
                &format!(
                    "What the active plugins ({}) say of their kinds: what each is, the status rules that say an object's state, notices, and their glossary. Read it before judging their objects.",
                    self.plugins.iter().map(|p| p.name.as_str()).collect::<Vec<_>>().join(", ")
                ),
                json!({"type": "object", "properties": {"plugin": {"type": "string", "description": "One plugin's id or name; left out: all."}}}),
                true,
            ));
        }
        if !self.skills.is_empty() {
            v.push(def(
                "skill_file",
                "Skill file",
                &format!(
                    "Reads a reference file of a skill loaded in this session ({}). The skill's SKILL.md names its files.",
                    self.skills.iter().map(|s| s.name.as_str()).collect::<Vec<_>>().join(", ")
                ),
                json!({"type": "object", "properties": {"skill": {"type": "string"}, "path": {"type": "string"}}, "required": ["skill", "path"]}),
                true,
            ));
        }
        v.push(propose_tool());
        v.extend(self.plugin_tools.iter().map(|(d, _)| d.clone()));
        v.push(permission_tool());
        v
    }

    async fn kinds(&self) -> Result<&Vec<Kind>, String> {
        self.kinds.get_or_try_init(|| discover(self.cluster.as_ref())).await
    }

    async fn kind(&self, name: Option<&str>) -> Result<Kind, String> {
        let kinds = self.kinds().await?;
        resolve(kinds, name.ok_or("give kind")?).cloned()
    }

    fn ns_or_default<'a>(&'a self, a: &'a Value) -> &'a str {
        str_arg(a, "namespace").unwrap_or(&self.namespace)
    }

    /// call runs a tool. Every error is an answer, for Claude to read.
    pub async fn call(&self, name: &str, a: &Value) -> Answer {
        let r = match name {
            "list_kinds" => self.list_kinds(a).await,
            "list" => self.list_objects(a).await,
            "get" => self.get_object(a).await,
            "events" => self.events(a).await,
            "logs" => self.logs(a).await,
            "timeline" => self.timeline(a).await,
            "who_am_i" => self.who_am_i().await,
            "can_i" => self.can_i(a).await,
            "plugin_knowledge" => Ok(ok(cut(&crate::plugins::knowledge(&self.plugins, str_arg(a, "plugin")), BUDGET, "Ask for one plugin."))),
            "skill_file" => match &self.skills_root {
                Some(root) => crate::skills::read_file(root, str_arg(a, "skill").unwrap_or(""), str_arg(a, "path").unwrap_or("")).map(|t| ok(cut(&t, BUDGET, ""))),
                None => Err("no skill is loaded in this session".into()),
            },
            "propose_change" => Ok(self.propose(a).await),
            PERMISSION => Ok(self.permission(a).await),
            other => match self.plugin_tools.iter().find(|(d, _)| d.name == other) {
                Some((_, t)) => Ok(self.plugin_tool(t, a).await),
                None => Err(format!("there is no tool {other}")),
            },
        };
        r.unwrap_or_else(err)
    }

    async fn list_kinds(&self, a: &Value) -> Result<Answer, String> {
        let f = str_arg(a, "filter").map(str::to_lowercase);
        let kinds = self.kinds().await?;
        let rows: Vec<String> = kinds
            .iter()
            .filter(|k| f.as_ref().is_none_or(|f| k.kind.to_lowercase().contains(f) || k.group.contains(f.as_str()) || k.plural.contains(f.as_str())))
            .map(|k| format!("{}\t{}\t{}\t{}\t{}", k.label(), k.api_version(), k.plural, if k.namespaced { "namespaced" } else { "cluster" }, k.verbs.join(",")))
            .collect();
        Ok(ok(cut(&format!("kind\tapiVersion\tplural\tscope\tverbs\n{}", rows.join("\n")), BUDGET, "Give a filter.")))
    }

    async fn list_objects(&self, a: &Value) -> Result<Answer, String> {
        let k = self.kind(str_arg(a, "kind")).await?;
        let limit = a["limit"].as_u64().unwrap_or(100).clamp(1, 500);
        let mut q: Vec<(&str, String)> = vec![("limit", limit.to_string())];
        for (arg, key) in [("labelSelector", "labelSelector"), ("fieldSelector", "fieldSelector"), ("continue", "continue")] {
            if let Some(v) = str_arg(a, arg) {
                q.push((key, v.to_string()));
            }
        }
        let list = as_json(&self.cluster.request(get(&k.path(str_arg(a, "namespace"), None), &q)).await).map_err(|e| e.to_string())?;
        let items = list["items"].as_array().cloned().unwrap_or_default();
        let rows = list_rows(&items, k.is_secret(), jiff::Timestamp::now());
        let more = list["metadata"]["continue"].as_str().filter(|c| !c.is_empty());
        let mut out = json!({"kind": k.label(), "count": rows.len(), "items": rows});
        if let Some(c) = more {
            out["continue"] = json!(c);
            out["more"] = json!(format!("There are more; ask again with continue. About {} left.", list["metadata"]["remainingItemCount"].as_u64().map_or("?".to_string(), |n| n.to_string())));
        }
        Ok(ok(cut(&pretty(&out), BUDGET, "Narrow it with a namespace, a labelSelector, or a smaller limit.")))
    }

    async fn get_object(&self, a: &Value) -> Result<Answer, String> {
        let k = self.kind(str_arg(a, "kind")).await?;
        let name = str_arg(a, "name").ok_or("give name")?;
        let obj = as_json(&self.cluster.request(get(&k.path(Some(self.ns_or_default(a)), Some(name)), &[])).await).map_err(|e| e.to_string())?;
        let obj = for_session(obj, k.is_secret());
        let shown = match str_arg(a, "path") {
            Some(p) => pick(&obj, p).cloned().ok_or_else(|| format!("{} {name} has nothing at {p}", k.kind))?,
            None => obj,
        };
        Ok(ok(cut(&pretty(&shown), BUDGET, "Give path for a part, e.g. status or spec.")))
    }

    async fn events(&self, a: &Value) -> Result<Answer, String> {
        let ns = self.ns_or_default(a);
        let mut sel: Vec<String> = Vec::new();
        if let Some(n) = str_arg(a, "name") {
            sel.push(format!("involvedObject.name={n}"));
            if let Some(kn) = str_arg(a, "kind") {
                sel.push(format!("involvedObject.kind={}", self.kind(Some(kn)).await?.kind));
            }
        }
        if a["warningsOnly"] == true {
            sel.push("type=Warning".into());
        }
        let mut q = vec![("limit", "500".to_string())];
        if !sel.is_empty() {
            q.push(("fieldSelector", sel.join(",")));
        }
        let list = as_json(&self.cluster.request(get(&format!("/api/v1/namespaces/{ns}/events"), &q)).await).map_err(|e| e.to_string())?;
        let mut evs = list["items"].as_array().cloned().unwrap_or_default();
        let at = |e: &Value| e["lastTimestamp"].as_str().or(e["eventTime"].as_str()).or(e["metadata"]["creationTimestamp"].as_str()).unwrap_or("").to_string();
        evs.sort_by_key(at);
        let lines: Vec<String> = evs
            .iter()
            .rev()
            .take(100)
            .rev()
            .map(|e| {
                let count = e["count"].as_u64().filter(|c| *c > 1).map(|c| format!(" (×{c})")).unwrap_or_default();
                format!(
                    "{}  {} {} {}/{}: {}{count}",
                    at(e),
                    e["type"].as_str().unwrap_or(""),
                    e["reason"].as_str().unwrap_or(""),
                    e["involvedObject"]["kind"].as_str().unwrap_or(""),
                    e["involvedObject"]["name"].as_str().unwrap_or(""),
                    e["message"].as_str().unwrap_or("").trim()
                )
            })
            .collect();
        if lines.is_empty() {
            return Ok(ok("No events. Events last about an hour on most clusters."));
        }
        Ok(ok(cut_head(&lines.join("\n"), BUDGET, "Older events are left out.")))
    }

    async fn logs(&self, a: &Value) -> Result<Answer, String> {
        let pod = str_arg(a, "pod").ok_or("give pod")?;
        let ns = self.ns_or_default(a);
        let tail = a["tail"].as_u64().unwrap_or(200).clamp(1, 2000);
        let mut q = vec![("tailLines", tail.to_string())];
        if let Some(c) = str_arg(a, "container") {
            q.push(("container", c.to_string()));
        }
        if a["previous"] == true {
            q.push(("previous", "true".into()));
        }
        let mut req = get(&format!("/api/v1/namespaces/{ns}/pods/{pod}/log"), &q);
        req.headers = Some([("Accept".to_string(), "text/plain".to_string())].into());
        let r = self.cluster.request(req).await;
        if !(200..300).contains(&r.status) {
            return Err(as_json(&r).err().map(|e| e.to_string()).unwrap_or_else(|| format!("the log cannot be read ({})", r.status)));
        }
        if r.text.trim().is_empty() {
            return Ok(ok("The log is empty."));
        }
        Ok(ok(cut_head(&r.text, BUDGET, "Ask for fewer lines with tail.")))
    }

    async fn timeline(&self, a: &Value) -> Result<Answer, String> {
        let k = self.kind(str_arg(a, "kind")).await?;
        let name = str_arg(a, "name").ok_or("give name")?;
        let ns = self.ns_or_default(a).to_string();
        let obj = as_json(&self.cluster.request(get(&k.path(Some(&ns), Some(name)), &[])).await).map_err(|e| e.to_string())?;
        let ev_ns = if k.namespaced { ns } else { "default".into() };
        let q = vec![("fieldSelector", format!("involvedObject.name={name},involvedObject.kind={}", k.kind))];
        let evs = as_json(&self.cluster.request(get(&format!("/api/v1/namespaces/{ev_ns}/events"), &q)).await).ok().and_then(|l| l["items"].as_array().cloned()).unwrap_or_default();
        Ok(ok(cut_head(&crate::timeline::life(&obj, &evs), BUDGET, "The earliest moments are left out.")))
    }

    async fn who_am_i(&self) -> Result<Answer, String> {
        let body = json!({"apiVersion": "authentication.k8s.io/v1", "kind": "SelfSubjectReview"});
        let r = as_json(&self.cluster.request(send("POST", "/apis/authentication.k8s.io/v1/selfsubjectreviews", &[], "application/json", &body)).await).map_err(|e| e.to_string())?;
        let u = &r["status"]["userInfo"];
        Ok(ok(format!("context: {}\nuser: {}\ngroups: {}", self.context, u["username"].as_str().unwrap_or("?"), u["groups"].as_array().map(|g| g.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")).unwrap_or_default())))
    }

    async fn can_i(&self, a: &Value) -> Result<Answer, String> {
        let verb = str_arg(a, "verb").ok_or("give verb")?;
        let k = self.kind(str_arg(a, "kind")).await?;
        let mut attrs = json!({"verb": verb, "group": k.group, "resource": k.plural, "version": k.version});
        if k.namespaced {
            attrs["namespace"] = json!(self.ns_or_default(a));
        }
        for f in ["name", "subresource"] {
            if let Some(v) = str_arg(a, f) {
                attrs[f] = json!(v);
            }
        }
        let body = json!({"apiVersion": "authorization.k8s.io/v1", "kind": "SelfSubjectAccessReview", "spec": {"resourceAttributes": attrs}});
        let r = as_json(&self.cluster.request(send("POST", "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews", &[], "application/json", &body)).await).map_err(|e| e.to_string())?;
        let allowed = r["status"]["allowed"] == true;
        let why = r["status"]["reason"].as_str().filter(|s| !s.is_empty()).map(|s| format!(" ({s})")).unwrap_or_default();
        Ok(ok(format!("{}: {verb} {}{}{why}", if allowed { "yes" } else { "no" }, k.label(), attrs["namespace"].as_str().map(|n| format!(" in {n}")).unwrap_or_default())))
    }

    fn refuse_writes(&self) -> Option<Answer> {
        if self.read_only {
            return Some(err(READ_ONLY));
        }
        if !self.writes {
            return Some(err("The person has not let Claude propose changes in this context (Thatch's settings, Hook up Claude). Explain what you would change instead."));
        }
        None
    }

    async fn propose(&self, a: &Value) -> Answer {
        if let Some(r) = self.refuse_writes() {
            return r;
        }
        let kinds = match self.kinds().await {
            Ok(k) => k,
            Err(e) => return err(e),
        };
        match propose::parse(a, kinds) {
            Ok(p) => {
                let r = propose::run(self.cluster.as_ref(), &self.approvals, false, p).await;
                Answer { text: r.text, is_error: r.is_error }
            }
            Err(e) => err(e),
        }
    }

    async fn plugin_tool(&self, t: &PluginTool, a: &Value) -> Answer {
        if let Some(r) = self.refuse_writes() {
            return r;
        }
        let plugin = self.plugins.iter().find(|p| p.id == t.plugin);
        let reason = str_arg(a, "reason").unwrap_or("").to_string();
        let mut target = a["target"].clone();
        if target.is_object() && target["namespace"].is_null() {
            target["namespace"] = json!(self.namespace);
        }
        let item = Pending {
            id: Approvals::new_id(),
            kind: t.what.clone(),
            reason,
            data: json!({
                "plugin": t.plugin, "pluginName": plugin.map(|p| p.name.clone()), "id": t.id, "title": t.title,
                "target": target, "answers": if a["answers"].is_object() { a["answers"].clone() } else { json!({}) }
            }),
            at: jiff::Timestamp::now().to_string(),
        };
        match self.approvals.ask(item).await {
            Outcome::Decided(Decision::Done { result }) => {
                let said = match &result {
                    Value::Null => String::new(),
                    Value::String(s) => format!(" {s}"),
                    other => format!(" {}", crate::shrink::cut(&other.to_string(), 4000, "")),
                };
                ok(if t.what == "flow" { format!("The person opened the flow \"{}\" in the window.{said}", t.title) } else { format!("The person went through the action \"{}\".{said}", t.title) })
            }
            Outcome::Decided(Decision::Reject { message }) => {
                err(format!("The person did not run \"{}\"; nothing was changed.{}", t.title, if message.is_empty() { String::new() } else { format!(" They said: {message}") }))
            }
            Outcome::TimedOut => err("The person did not answer in time; nothing was changed."),
            Outcome::Closed => err("The session ended before the person answered; nothing was changed."),
            Outcome::Decided(other) => err(format!("Unexpected answer {other:?}; nothing was changed.")),
        }
    }

    /// permission answers the CLI's permission prompt: the person decides
    /// in the window. The answer is the JSON the CLI expects (docs errors,
    /// "Permission prompt tool returned an invalid result").
    async fn permission(&self, a: &Value) -> Answer {
        let tool = a["tool_name"].as_str().or(a["toolName"].as_str()).unwrap_or("a tool").to_string();
        let input = a.get("input").cloned().unwrap_or(json!({}));
        let item = Pending {
            id: Approvals::new_id(),
            kind: "permission".into(),
            reason: format!("Claude asks to use {tool}."),
            data: json!({"tool": tool, "input": input, "toolUseId": a["tool_use_id"]}),
            at: jiff::Timestamp::now().to_string(),
        };
        let deny = |m: &str| ok(json!({"behavior": "deny", "message": m}).to_string());
        match self.approvals.ask(item).await {
            Outcome::Decided(Decision::Allow { updated_input }) => ok(json!({"behavior": "allow", "updatedInput": updated_input.unwrap_or(input)}).to_string()),
            Outcome::Decided(Decision::Reject { message }) => deny(if message.is_empty() { "The person denied it in Thatch." } else { &message }),
            Outcome::TimedOut => deny("The person did not answer in time."),
            _ => deny("Denied."),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::approvals::QueueEvent;
    use crate::cluster::fake::FakeCluster;

    pub fn toolbox(c: Arc<FakeCluster>, read_only: bool) -> (Toolbox, Arc<Mutex<Vec<QueueEvent>>>) {
        let seen: Arc<Mutex<Vec<QueueEvent>>> = Arc::default();
        let s = seen.clone();
        let q = Approvals::new(Arc::new(move |e| s.lock().unwrap().push(e)));
        (Toolbox::new(c, "ctx", "e2e6", read_only, true, vec![crate::plugins::tests::feos()], None, vec![], q), seen)
    }

    fn secret() -> Value {
        json!({"apiVersion": "v1", "kind": "Secret", "type": "Opaque", "metadata": {"name": "db", "namespace": "e2e6", "creationTimestamp": "2026-12-01T00:00:00Z",
            "annotations": {"kubectl.kubernetes.io/last-applied-configuration": "{\"data\":{\"pw\":\"c2VjcmV0\"}}"}}, "data": {"pw": "c2VjcmV0"}})
    }

    #[test]
    fn the_catalogue_has_valid_schemas() {
        let (t, _) = toolbox(Arc::new(FakeCluster::default()), false);
        let list = t.list();
        let names: Vec<&str> = list.iter().map(|d| d.name.as_str()).collect();
        for n in ["list_kinds", "list", "get", "events", "logs", "timeline", "who_am_i", "can_i", "plugin_knowledge", "propose_change", "action_maltej_feos_hibernate", "flow_maltej_feos_new-sandbox", PERMISSION] {
            assert!(names.contains(&n), "{n} in {names:?}");
        }
        assert!(!names.contains(&"skill_file"), "no skills, no skill_file");
        let mut seen = std::collections::HashSet::new();
        for d in &list {
            assert!(seen.insert(d.name.clone()), "{} twice", d.name);
            assert_eq!(d.input_schema["type"], "object", "{}", d.name);
            assert!(d.input_schema["properties"].is_object(), "{}", d.name);
            for r in d.input_schema["required"].as_array().into_iter().flatten() {
                assert!(d.input_schema["properties"].get(r.as_str().unwrap()).is_some(), "{}: {r} is required but not a property", d.name);
            }
            assert!(!d.description.is_empty());
            assert!(d.name.len() <= 50);
        }
        let reads: Vec<&str> = list.iter().filter(|d| d.annotations["readOnlyHint"] == true).map(|d| d.name.as_str()).collect();
        assert!(!reads.contains(&"propose_change") && reads.contains(&"get"));
    }

    #[tokio::test]
    async fn get_and_list_never_show_secret_values() {
        let c = Arc::new(FakeCluster::default().with_discovery());
        c.on("GET", "/api/v1/namespaces/e2e6/secrets/db", 200, secret());
        c.on("GET", "/api/v1/namespaces/e2e6/secrets", 200, json!({"items": [secret()], "metadata": {}}));
        c.on("GET", "/api/v1/secrets", 200, json!({"items": [secret()], "metadata": {}}));
        let (t, _) = toolbox(c, false);
        for (tool, args) in [
            ("get", json!({"kind": "secret", "name": "db"})),
            ("get", json!({"kind": "Secret", "name": "db", "path": "metadata"})),
            ("list", json!({"kind": "secrets", "namespace": "e2e6"})),
            ("list", json!({"kind": "Secret"})),
        ] {
            let a = t.call(tool, &args).await;
            assert!(!a.is_error, "{tool} {args}: {}", a.text);
            assert!(!a.text.contains("c2VjcmV0"), "{tool} {args} shows a value: {}", a.text);
            if args.get("path").is_none() {
                assert!(a.text.contains("pw"), "the keys are shown: {}", a.text);
            }
        }
        let got = t.call("get", &json!({"kind": "secret", "name": "db", "path": "data"})).await;
        assert!(got.is_error, "data is gone: {}", got.text);
    }

    #[tokio::test]
    async fn reads_list_get_logs_events_and_timeline() {
        let c = Arc::new(FakeCluster::default().with_discovery());
        let pod = json!({"apiVersion": "v1", "kind": "Pod", "metadata": {"name": "web-1", "namespace": "e2e6", "creationTimestamp": "2026-12-08T10:00:00Z", "managedFields": [{"manager": "kubelet"}]},
            "status": {"phase": "Running", "containerStatuses": [{"name": "app", "restartCount": 2, "state": {"waiting": {"reason": "CrashLoopBackOff"}}}]}});
        c.on("GET", "/api/v1/namespaces/e2e6/pods/web-1", 200, pod.clone());
        c.on("GET", "/api/v1/namespaces/e2e6/pods", 200, json!({"items": [pod], "metadata": {"continue": "abc", "remainingItemCount": 3}}));
        c.on_text("GET", "/api/v1/namespaces/e2e6/pods/web-1/log", 200, &(0..5000).map(|i| format!("line {i}\n")).collect::<String>());
        c.on("GET", "/api/v1/namespaces/e2e6/events", 200, json!({"items": [{"type": "Warning", "reason": "BackOff", "message": "Back-off", "lastTimestamp": "2026-12-08T10:05:00Z", "involvedObject": {"kind": "Pod", "name": "web-1"}}]}));
        let (t, _) = toolbox(c.clone(), false);

        let g = t.call("get", &json!({"kind": "po", "name": "web-1"})).await;
        assert!(!g.is_error && g.text.contains("CrashLoopBackOff") && !g.text.contains("managedFields"), "{}", g.text);
        let l = t.call("list", &json!({"kind": "pods", "namespace": "e2e6", "limit": 1})).await;
        assert!(l.text.contains("app: CrashLoopBackOff") && l.text.contains("\"continue\": \"abc\""), "{}", l.text);
        assert!(c.asked().iter().any(|(_, p, q)| p == "/api/v1/namespaces/e2e6/pods" && q == "limit=1"));
        let lg = t.call("logs", &json!({"pod": "web-1", "previous": true, "tail": 5000})).await;
        assert!(lg.text.len() < BUDGET + 200 && lg.text.trim_end().ends_with("line 4999") && lg.text.starts_with('…'), "{}", &lg.text[..80]);
        assert!(c.asked().iter().any(|(_, p, q)| p.ends_with("/log") && q == "tailLines=2000&previous=true"), "{:?}", c.asked());
        let ev = t.call("events", &json!({"kind": "Pod", "name": "web-1"})).await;
        assert!(ev.text.contains("Warning BackOff Pod/web-1"), "{}", ev.text);
        assert!(c.asked().iter().any(|(_, _, q)| q.contains("fieldSelector=involvedObject.name=web-1,involvedObject.kind=Pod")));
        let tl = t.call("timeline", &json!({"kind": "Pod", "name": "web-1"})).await;
        assert!(tl.text.contains("created") && tl.text.contains("event Warning BackOff") && tl.text.contains("now: phase Running"), "{}", tl.text);
        let none = t.call("get", &json!({"kind": "Widget", "name": "x"})).await;
        assert!(none.is_error && none.text.contains("list_kinds"));
        let missing = t.call("get", &json!({"kind": "Pod", "name": "nope"})).await;
        assert!(missing.is_error && missing.text.contains("Not found"), "{}", missing.text);
        assert!(t.call("nope", &json!({})).await.is_error);
    }

    #[tokio::test]
    async fn a_read_only_context_refuses_every_write_tool() {
        let c = Arc::new(FakeCluster::default().with_discovery());
        let (t, seen) = toolbox(c.clone(), true);
        for tool in ["propose_change", "action_maltej_feos_hibernate", "flow_maltej_feos_new-sandbox"] {
            let a = t.call(tool, &json!({"op": "create", "object": {"apiVersion": "v1", "kind": "ConfigMap", "metadata": {"name": "x", "namespace": "e2e6"}}, "reason": "r", "target": {"name": "s"}})).await;
            assert!(a.is_error && a.text.contains("read-only"), "{tool}: {}", a.text);
        }
        assert!(seen.lock().unwrap().is_empty(), "no card");
        assert!(c.asked().iter().all(|(m, _, _)| m == "GET"), "nothing but reads: {:?}", c.asked());
    }

    #[tokio::test]
    async fn an_action_waits_for_the_window() {
        let c = Arc::new(FakeCluster::default().with_discovery());
        let (t, seen) = toolbox(c, false);
        let t = Arc::new(t);
        let t2 = t.clone();
        let h = tokio::spawn(async move { t2.call("action_maltej_feos_hibernate", &json!({"target": {"name": "s1"}, "answers": {"keep": true}, "reason": "idle"})).await });
        let item = loop {
            if let Some(p) = t.approvals.pending().pop() {
                break p;
            }
            tokio::task::yield_now().await;
        };
        assert_eq!(item.kind, "action");
        assert_eq!(item.data["target"], json!({"name": "s1", "namespace": "e2e6"}));
        assert_eq!(item.data["answers"]["keep"], true);
        t.approvals.decide(&item.id, Decision::Done { result: json!("Sandbox s1 is hibernated.") }).unwrap();
        let a = h.await.unwrap();
        assert!(!a.is_error && a.text.contains("hibernated"), "{}", a.text);
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn the_permission_prompt_answers_as_the_cli_expects() {
        let (t, _) = toolbox(Arc::new(FakeCluster::default()), false);
        let t = Arc::new(t);
        for (d, want) in [
            (Decision::Allow { updated_input: None }, json!({"behavior": "allow", "updatedInput": {"url": "https://example.com"}})),
            (Decision::Reject { message: "no".into() }, json!({"behavior": "deny", "message": "no"})),
        ] {
            let t2 = t.clone();
            let h = tokio::spawn(async move { t2.call(PERMISSION, &json!({"tool_name": "WebFetch", "input": {"url": "https://example.com"}, "tool_use_id": "t1"})).await });
            let item = loop {
                if let Some(p) = t.approvals.pending().pop() {
                    break p;
                }
                tokio::task::yield_now().await;
            };
            assert_eq!(item.data["tool"], "WebFetch");
            t.approvals.decide(&item.id, d).unwrap();
            let a = h.await.unwrap();
            assert_eq!(serde_json::from_str::<Value>(&a.text).unwrap(), want);
        }
    }

    #[test]
    fn picks_paths() {
        let v = json!({"a": {"b": [{"c": 1}]}});
        assert_eq!(pick(&v, "a.b.0.c"), Some(&json!(1)));
        assert_eq!(pick(&v, "a.x"), None);
    }
}
