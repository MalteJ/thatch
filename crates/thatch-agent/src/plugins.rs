// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What the active plugins tell Claude (ADR 0008, ADR 0011, ADR 0012):
//!
//! - their kinds, status rules and glossaries, through `plugin_knowledge`;
//! - their actions and flows as tools: a name, the manifest's title and
//!   description, and an input schema made of the action's `ask` steps.
//!
//! Calling such a tool runs nothing in the backend. It puts a card in the
//! window, and the person goes through the action's steps there, with
//! Claude's answers filled in, through the same relay and the same checks
//! as any action of the plugin (src/plugin-host/relay.js and
//! `plugin_kube_request`). Only plugins that may run (turned on, valid,
//! granted all they declare) offer their actions.

use serde::Serialize;
use serde_json::{Map, Value, json};

/// An active plugin, as the app hands it to a session.
#[derive(Debug, Clone, Serialize)]
pub struct ActivePlugin {
    pub id: String,
    pub name: String,
    pub version: String,
    pub manifest: Value,
    /// It may run: turned on, valid, and granted all it declares. Only then
    /// are its actions tools.
    pub runs: bool,
}

/// What an action or flow tool stands for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginTool {
    pub tool: String,
    pub plugin: String,
    /// `action` or `flow`.
    pub what: String,
    pub id: String,
    pub title: String,
}

/// A tool's definition, as MCP lists it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDef {
    pub name: String,
    pub title: String,
    pub description: String,
    pub input_schema: Value,
    pub annotations: Value,
}

/// tool_name is a tool's name for a plugin's action or flow: letters,
/// digits, `_` and `-`, short enough that `mcp__thatch__<name>` stays
/// within 64 characters.
pub fn tool_name(what: &str, plugin: &str, id: &str) -> String {
    let clean = |s: &str| s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '_' }).collect::<String>();
    let mut n = format!("{what}_{}_{}", clean(plugin), clean(id));
    if n.len() > 50 {
        // A short hash keeps two long names apart.
        let h = n.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3));
        n.truncate(42);
        n.push_str(&format!("_{:07x}", h & 0xfffffff));
    }
    n
}

fn arr<'a>(v: &'a Value, k: &str) -> impl Iterator<Item = &'a Value> {
    v[k].as_array().into_iter().flatten()
}

/// ask_schema merges the schemas of an action's `ask` steps into one
/// object schema: the answers Claude may fill in.
pub fn ask_schema(steps: &Value) -> (Value, bool) {
    let mut props = Map::new();
    let mut required: Vec<Value> = Vec::new();
    let mut open = false;
    for s in steps.as_array().into_iter().flatten().filter(|s| s["type"] == "ask") {
        if s.get("schemaFrom").is_some() {
            open = true;
        }
        for (k, v) in s["schema"]["properties"].as_object().into_iter().flatten() {
            let mut v = v.clone();
            // Thatch's own hints for the form say nothing to Claude.
            if let Some(o) = v.as_object_mut() {
                o.retain(|k, _| !k.starts_with("x-"));
            }
            props.insert(k.clone(), v);
        }
        required.extend(arr(&s["schema"], "required").cloned());
    }
    let mut schema = json!({"type": "object", "properties": props});
    if !required.is_empty() {
        schema["required"] = json!(required);
    }
    (schema, open)
}

fn kinds_of(a: &Value) -> String {
    arr(a, "kinds").map(|k| if k["group"].as_str().unwrap_or("").is_empty() { k["kind"].as_str().unwrap_or("").to_string() } else { format!("{}.{}", k["kind"].as_str().unwrap_or(""), k["group"].as_str().unwrap_or("")) }).collect::<Vec<_>>().join(", ")
}

/// catalogue is the plugins' actions and flows as tools, and what each
/// stands for.
pub fn catalogue(plugins: &[ActivePlugin]) -> Vec<(ToolDef, PluginTool)> {
    let mut out = Vec::new();
    for p in plugins.iter().filter(|p| p.runs) {
        let c = &p.manifest["contributions"];
        for a in arr(c, "actions") {
            let (Some(id), Some(title)) = (a["id"].as_str(), a["title"].as_str()) else { continue };
            let (answers, open) = ask_schema(&a["steps"]);
            let kinds = kinds_of(a);
            let on_object = !kinds.is_empty();
            let mut props = Map::new();
            if on_object {
                props.insert(
                    "target".into(),
                    json!({"type": "object", "description": format!("The object it acts on: one of {kinds}."),
                        "properties": {"kind": {"type": "string"}, "name": {"type": "string"}, "namespace": {"type": "string"}}, "required": ["name"]}),
                );
            }
            props.insert("answers".into(), if open { json!({"type": "object", "description": "Answers to the action's questions; its form is made by the plugin's code, so Thatch cannot list them."}) } else { answers });
            props.insert("reason".into(), json!({"type": "string", "description": "Why, in a sentence: the person reads it on the card."}));
            let mut required = vec![json!("reason")];
            if on_object {
                required.push(json!("target"));
            }
            let desc = format!(
                "{}'s action \"{title}\" (action id {id}){}.{} {} Calling this changes nothing by itself: Thatch shows the person a card, and they go through the action's steps in the window, with your answers filled in, see the dry run's diff, and apply it or not. The answer says how it ended.",
                p.name,
                if on_object { format!(" on a {kinds}") } else { String::new() },
                a["description"].as_str().map(|d| format!(" {d}")).unwrap_or_default(),
                if a["danger"] == true { "It is marked dangerous." } else { "" },
            );
            let name = tool_name("action", &p.id, id);
            out.push((
                ToolDef {
                    name: name.clone(),
                    title: format!("{}: {title}", p.name),
                    description: desc.split_whitespace().collect::<Vec<_>>().join(" "),
                    input_schema: json!({"type": "object", "properties": props, "required": required}),
                    annotations: json!({"readOnlyHint": false, "destructiveHint": a["danger"] == true}),
                },
                PluginTool { tool: name, plugin: p.id.clone(), what: "action".into(), id: id.into(), title: title.into() },
            ));
        }
        for f in arr(c, "flows") {
            let (Some(id), Some(title)) = (f["id"].as_str(), f["title"].as_str()) else { continue };
            let (answers, _) = ask_schema(&f["steps"]);
            let name = tool_name("flow", &p.id, id);
            let desc = format!(
                "{}'s flow \"{title}\" (flow id {id}).{} A flow is a process of several steps, each change an action's. Calling this changes nothing by itself: Thatch offers the person to open the flow in the window, where they go through it. Give the answers you would choose, and say why.",
                p.name,
                f["description"].as_str().map(|d| format!(" {d}")).unwrap_or_default()
            );
            out.push((
                ToolDef {
                    name: name.clone(),
                    title: format!("{}: {title}", p.name),
                    description: desc,
                    input_schema: json!({"type": "object", "properties": {"answers": answers, "reason": {"type": "string"}}, "required": ["reason"]}),
                    annotations: json!({"readOnlyHint": false}),
                },
                PluginTool { tool: name, plugin: p.id.clone(), what: "flow".into(), id: id.into(), title: title.into() },
            ));
        }
    }
    out
}

/// knowledge is what the plugins say of their kinds: their names, status
/// rules and glossaries, for `plugin_knowledge`.
pub fn knowledge(plugins: &[ActivePlugin], only: Option<&str>) -> String {
    let mut out = String::new();
    for p in plugins.iter().filter(|p| only.is_none_or(|o| o == p.id || o == p.name)) {
        let c = &p.manifest["contributions"];
        out.push_str(&format!("# {} ({} {})\n", p.name, p.id, p.version));
        if let Some(d) = p.manifest["description"].as_str() {
            out.push_str(&format!("{d}\n"));
        }
        if !p.runs {
            out.push_str("Its code does not run and its actions change nothing: it is not granted all it declares, or turned off.\n");
        }
        for k in arr(c, "kinds") {
            out.push_str(&format!(
                "\n## {}.{}{}\n",
                k["kind"].as_str().unwrap_or("?"),
                k["group"].as_str().unwrap_or(""),
                k["displayName"].as_str().map(|d| format!(" — \"{d}\"")).unwrap_or_default()
            ));
            if let Some(d) = k["description"].as_str() {
                out.push_str(&format!("{d}\n"));
            }
            let rules: Vec<String> = arr(k, "status").map(|r| serde_json::to_string(r).unwrap_or_default()).collect();
            if !rules.is_empty() {
                out.push_str("Status rules (the first that holds says the object's state):\n");
                for r in rules {
                    out.push_str(&format!("- {r}\n"));
                }
            }
            for n in arr(k, "notices") {
                out.push_str(&format!("Notice \"{}\" when {}\n", n["title"].as_str().unwrap_or(""), n["when"]));
            }
        }
        if let Some(g) = c["glossary"].as_object().filter(|g| !g.is_empty()) {
            out.push_str("\n## Glossary\n");
            for (term, v) in g {
                let text = v.as_str().map(str::to_string).or_else(|| v["text"].as_str().map(str::to_string)).unwrap_or_else(|| v.to_string());
                out.push_str(&format!("- {term}: {text}\n"));
            }
        }
        let actions: Vec<String> = arr(c, "actions").filter_map(|a| Some(format!("{} ({})", a["title"].as_str()?, kinds_of(a)))).collect();
        if !actions.is_empty() {
            out.push_str(&format!("\nActions: {}\n", actions.join("; ")));
        }
        out.push('\n');
    }
    if out.is_empty() {
        return match only {
            Some(o) => format!("No active plugin is called {o}."),
            None => "No plugin is active in this context.".into(),
        };
    }
    out
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn feos() -> ActivePlugin {
        ActivePlugin {
            id: "maltej.feos".into(),
            name: "FeOS".into(),
            version: "0.3.1".into(),
            runs: true,
            manifest: json!({
                "id": "maltej.feos", "description": "FeOS sandboxes.",
                "activation": {"apiGroups": ["sandbox.feos.dev"]},
                "contributions": {
                    "kinds": [{"group": "sandbox.feos.dev", "kind": "Sandbox", "displayName": "sandbox", "description": "A micro-VM.",
                        "status": [{"when": {"path": "status.phase", "equals": "Hibernated"}, "tone": "muted", "text": "Hibernated"}]}],
                    "glossary": {"hibernate": "Stop the VM and keep its memory in a checkpoint."},
                    "actions": [
                        {"id": "hibernate", "title": "Hibernate", "description": "Stops it, keeps its memory.", "kinds": [{"group": "sandbox.feos.dev", "kind": "Sandbox"}],
                         "steps": [{"type": "ask", "schema": {"type": "object", "properties": {"keep": {"type": "boolean", "x-widget": "check"}}, "required": ["keep"]}}, {"type": "change", "objects": [{"op": "patch", "patch": {}}]}]},
                        {"id": "wipe", "title": "Wipe", "danger": true, "kinds": [{"group": "sandbox.feos.dev", "kind": "Sandbox"}], "steps": [{"type": "ask", "schemaFrom": "wipeForm"}]}
                    ],
                    "flows": [{"id": "new-sandbox", "title": "New sandbox", "steps": [{"type": "ask", "schema": {"type": "object", "properties": {"image": {"type": "string"}}}}], "end": {"title": "Done"}}]
                }
            }),
        }
    }

    #[test]
    fn actions_and_flows_are_tools() {
        let mut off = feos();
        off.id = "x.off".into();
        off.runs = false;
        let cat = catalogue(&[feos(), off]);
        let names: Vec<&str> = cat.iter().map(|(d, _)| d.name.as_str()).collect();
        assert_eq!(names, ["action_maltej_feos_hibernate", "action_maltej_feos_wipe", "flow_maltej_feos_new-sandbox"], "a plugin that may not run offers none");
        let (h, t) = &cat[0];
        assert_eq!(t.plugin, "maltej.feos");
        assert_eq!(h.input_schema["properties"]["answers"], json!({"type": "object", "properties": {"keep": {"type": "boolean"}}, "required": ["keep"]}));
        assert_eq!(h.input_schema["required"], json!(["reason", "target"]));
        assert!(h.description.contains("(action id hibernate)") && h.description.contains("Stops it, keeps its memory.") && h.description.contains("changes nothing by itself"));
        let (w, _) = &cat[1];
        assert_eq!(w.annotations["destructiveHint"], true);
        assert!(w.input_schema["properties"]["answers"]["description"].as_str().unwrap().contains("plugin's code"));
        for (d, _) in &cat {
            assert!(d.name.len() + "mcp__thatch__".len() <= 64);
            assert!(d.name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        }
    }

    #[test]
    fn long_names_stay_short_and_apart() {
        let a = tool_name("action", "com.example.a-very-long-publisher-name.plugin", "an-action-with-a-long-name-one");
        let b = tool_name("action", "com.example.a-very-long-publisher-name.plugin", "an-action-with-a-long-name-two");
        assert!(a.len() <= 50 && b.len() <= 50 && a != b, "{a} {b}");
    }

    #[test]
    fn knowledge_tells_kinds_rules_and_glossary() {
        let k = knowledge(&[feos()], None);
        assert!(k.contains("## Sandbox.sandbox.feos.dev — \"sandbox\""));
        assert!(k.contains("Hibernated") && k.contains("- hibernate: Stop the VM"));
        assert!(k.contains("Actions: Hibernate (Sandbox.sandbox.feos.dev)"));
        assert!(knowledge(&[feos()], Some("nope")).starts_with("No active plugin"));
        assert!(knowledge(&[], None).starts_with("No plugin"));
    }
}
