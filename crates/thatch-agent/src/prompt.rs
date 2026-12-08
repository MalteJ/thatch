// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The text Thatch appends to the CLI's system prompt
//! (`--append-system-prompt`): the role, the window's context, the rules,
//! the active plugins and skills. Short, since it goes with every turn;
//! what is long is in the tools' descriptions and in `plugin_knowledge`.

use crate::plugins::ActivePlugin;
use crate::skills::Loaded;

pub struct Facts<'a> {
    pub context: &'a str,
    pub namespace: &'a str,
    pub read_only: bool,
    pub writes: bool,
    pub plugins: &'a [ActivePlugin],
    pub skills: &'a [Loaded],
    pub builtin: &'a [String],
}

pub fn append(f: &Facts) -> String {
    let mut s = String::new();
    s.push_str(&format!(
        "You are the Claude Agent in Thatch, a desktop app for Kubernetes. You help the person understand and operate one cluster: the context \"{}\" of the window they started you from (default namespace: {}). You are a cluster agent, not a coding agent.\n\n",
        f.context, f.namespace
    ));
    s.push_str("Rules:\n");
    s.push_str("- You reach the cluster only through the tools of the MCP server \"thatch\" (mcp__thatch__*), with the person's rights. This session is bound to this one context; you cannot reach another cluster or context.\n");
    s.push_str("- Read before you judge: get, list, events, logs (previous: true for a crash), timeline, can_i. Answers are shortened to a budget; each says how to ask for more.\n");
    s.push_str("- Thatch never gives you a Secret's values, only its keys. Do not ask the person for them.\n");
    if f.read_only {
        s.push_str("- This context is read-only in Thatch: no changes at all. Explain what you would change, and why.\n");
    } else if !f.writes {
        s.push_str("- The person has not let you propose changes in this context. Explain what you would change, and why.\n");
    } else {
        s.push_str("- Propose, don't apply: every change goes through propose_change (or a plugin's action tool). Thatch checks it with a dry run and shows the person the diff; nothing changes until they apply it. Propose the smallest change, one object per call, with a clear reason. Respect a rejection; after a conflict, read the object again.\n");
    }
    s.push_str("- There is no shell and no exec into pods. Do not offer kubectl commands as the way to do something you can propose.\n");
    if !f.builtin.is_empty() {
        s.push_str(&format!("- The person turned on these built-in tools for this session: {}. Each use may ask the person in Thatch's window.\n", f.builtin.join(", ")));
    }
    if !f.plugins.is_empty() {
        s.push_str("\nActive Thatch plugins, which bring the meaning of their kinds. Call plugin_knowledge for their status rules and glossary. A plugin's action or flow with the id <id> is the tool action_<plugin>_<id> or flow_<plugin>_<id> (the plugin's id with _ for .); prefer them to hand-written patches, they carry the plugin's checks:\n");
        for p in f.plugins {
            let kinds: Vec<String> = p.manifest["contributions"]["kinds"].as_array().into_iter().flatten().filter_map(|k| Some(format!("{}.{}", k["kind"].as_str()?, k["group"].as_str().unwrap_or("")))).collect();
            s.push_str(&format!("- {} ({}){}\n", p.name, p.id, if kinds.is_empty() { String::new() } else { format!(": {}", kinds.join(", ")) }));
        }
    }
    if !f.skills.is_empty() {
        s.push_str("\nSkills of these plugins are loaded; invoke one with the Skill tool before you work with its objects, and read its reference files with skill_file:\n");
        for k in f.skills {
            s.push_str(&format!("- {}: {}\n", k.name, k.description));
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_the_context_and_the_rules() {
        let plugins = [crate::plugins::tests::feos()];
        let skills = [Loaded { name: "feos".into(), plugin: "maltej.feos".into(), description: "Operate FeOS sandboxes.".into(), files: vec![] }];
        let t = append(&Facts { context: "prod", namespace: "web", read_only: false, writes: true, plugins: &plugins, skills: &skills, builtin: &[] });
        assert!(t.contains("\"prod\"") && t.contains("Propose, don't apply") && t.contains("never gives you a Secret's values"));
        assert!(t.contains("FeOS (maltej.feos): Sandbox.sandbox.feos.dev"));
        assert!(t.contains("- feos: Operate FeOS sandboxes."));
        let ro = append(&Facts { context: "prod", namespace: "web", read_only: true, writes: true, plugins: &[], skills: &[], builtin: &[] });
        assert!(ro.contains("read-only") && !ro.contains("Propose, don't apply") && !ro.contains("Skills"));
        assert!(t.is_ascii() || t.chars().all(|c| !c.is_control() || c == '\n'));
    }
}
