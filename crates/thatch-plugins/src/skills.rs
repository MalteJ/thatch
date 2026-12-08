// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! A plugin's skills for Claude (Thatch 0.4; ADR 0008, ADR 0012).
//!
//! A plugin whose objects are not general knowledge (FeOS, IronCore) may
//! bring a skill that tells Claude how to operate them:
//! `contributions.skills: [{ id, path }]`, where `path` is a folder
//! `skills/<name>` of its package with a `SKILL.md` in Claude Code's skill
//! format (YAML frontmatter with `name` and `description`), and reference
//! files beside it. A skill is text only: `*.md`, `*.json`, `*.yaml`,
//! `*.yml`, UTF-8, no executable bit, at most [`MAX_SKILL`] each and
//! [`MAX_SKILLS`] for the plugin. A package whose skills break a rule is
//! refused at install ([`problems`], the same as
//! src/plugin-host/skills.js, on the shared `testdata/skills.json`).
//!
//! [`active`] gives the skills of the plugins that run in a context: for
//! the Claude agent, as files to read and their contents.

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

/// One skill's files may hold at most this much, and a plugin's skills
/// together at most [`MAX_SKILLS`].
pub const MAX_SKILL: u64 = 256 * 1024;
pub const MAX_SKILLS: u64 = 1024 * 1024;
/// The kinds of files a skill may have.
pub const EXTENSIONS: &[&str] = &["md", "json", "yaml", "yml"];
/// A skill's main file.
pub const SKILL_MD: &str = "SKILL.md";

/// A file of a package under a skill's folder, as the check sees it.
pub struct File<'a> {
    /// Its path in the package, with `/`.
    pub path: &'a str,
    /// Its unix mode, when the package records one.
    pub mode: Option<u32>,
    pub data: &'a [u8],
}

/// The skills a manifest declares: (id, path). Those that are not
/// `{ id, path }` are left out (validate.rs says why).
pub fn declared(manifest: &Value) -> Vec<(String, String)> {
    manifest
        .get("contributions")
        .and_then(|c| c.get("skills"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|s| Some((s.get("id")?.as_str()?.to_string(), s.get("path")?.as_str()?.trim_end_matches('/').to_string())))
        .collect()
}

/// frontmatter reads a SKILL.md's YAML frontmatter's `name` and
/// `description`: the simple form Claude Code's skills have, a value on
/// its line (quoted or not) or a block (`>` or `|`) of indented lines.
pub fn frontmatter(text: &str) -> Option<(String, String)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines();
    if lines.next()?.trim_end() != "---" {
        return None;
    }
    let body: Vec<&str> = lines.by_ref().take_while(|l| l.trim_end() != "---").collect();
    let mut name = None;
    let mut description = None;
    let mut i = 0;
    while i < body.len() {
        let l = body[i];
        i += 1;
        if l.starts_with([' ', '\t']) {
            continue;
        }
        let Some((k, v)) = l.split_once(':') else { continue };
        let mut v = v.trim().to_string();
        if v == ">" || v == "|" || v == ">-" || v == "|-" {
            let mut parts = Vec::new();
            while i < body.len() && (body[i].starts_with([' ', '\t']) || body[i].trim().is_empty()) {
                parts.push(body[i].trim());
                i += 1;
            }
            v = parts.join(" ").trim().to_string();
        } else if v.len() >= 2 && ((v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\''))) {
            v = v[1..v.len() - 1].to_string();
        }
        match k.trim() {
            "name" => name = Some(v),
            "description" => description = Some(v),
            _ => {}
        }
    }
    Some((name?, description?))
}

fn skill_name_ok(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// problems are what is wrong with a package's skills: `files` are its
/// files (all of them, or those under the skills' folders).
pub fn problems(manifest: &Value, files: &[File]) -> Vec<String> {
    let mut p = Vec::new();
    let mut total: u64 = 0;
    for (id, dir) in declared(manifest) {
        let at = format!("the skill {id}");
        let prefix = format!("{dir}/");
        let mine: Vec<&File> = files.iter().filter(|f| f.path.starts_with(&prefix)).collect();
        let mut size: u64 = 0;
        for f in &mine {
            let rel = &f.path[prefix.len()..];
            let ext = rel.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
            if !EXTENSIONS.contains(&ext.as_str()) {
                p.push(format!("{at}: {rel} is not a text file a skill may have (.md, .json, .yaml)"));
            } else if f.mode.is_some_and(|m| m & 0o111 != 0) {
                p.push(format!("{at}: {rel} is executable"));
            } else if std::str::from_utf8(f.data).is_err() || f.data.contains(&0) {
                p.push(format!("{at}: {rel} is not UTF-8 text"));
            }
            size += f.data.len() as u64;
        }
        if size > MAX_SKILL {
            p.push(format!("{at} is larger than {} KB", MAX_SKILL / 1024));
        }
        total += size;
        match mine.iter().find(|f| f.path[prefix.len()..] == *SKILL_MD) {
            None => p.push(format!("{at} has no {dir}/{SKILL_MD}")),
            Some(f) => match std::str::from_utf8(f.data).ok().and_then(frontmatter) {
                None => p.push(format!("{at}: {SKILL_MD} has no frontmatter with name and description")),
                Some((name, description)) => {
                    if !skill_name_ok(&name) {
                        p.push(format!("{at}: {SKILL_MD}'s name is not lower case letters, digits and -, at most 64"));
                    }
                    if description.is_empty() || description.chars().count() > 1024 {
                        p.push(format!("{at}: {SKILL_MD}'s description is empty or longer than 1024 characters"));
                    }
                }
            },
        }
    }
    if total > MAX_SKILLS {
        p.push(format!("the skills are larger than {} KB together", MAX_SKILLS / 1024));
    }
    p
}

/// A skill of an installed plugin, for the Claude agent.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub plugin: String,
    pub id: String,
    /// From its SKILL.md's frontmatter.
    pub name: String,
    pub description: String,
    /// Its folder, `plugins/<id>/skills/<name>`: read it, never write it.
    pub dir: PathBuf,
    pub files: Vec<SkillFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SkillFile {
    /// Its path in the skill's folder, with `/`; SKILL.md first.
    pub path: String,
    pub text: String,
}

fn walk(dir: &Path, rel: &str, out: &mut Vec<(String, PathBuf)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut es: Vec<_> = rd.flatten().collect();
    es.sort_by_key(|e| e.file_name());
    for e in es {
        let name = e.file_name().to_string_lossy().into_owned();
        let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        match e.file_type() {
            Ok(t) if t.is_dir() => walk(&e.path(), &r, out),
            Ok(t) if t.is_file() => out.push((r, e.path())),
            _ => {}
        }
    }
}

/// read reads an installed plugin's skills from its directory, checked
/// again as at install; a skill that does not pass is left out.
pub fn read(plugin_dir: &Path, plugin: &str, manifest: &Value) -> Vec<Skill> {
    let mut out = Vec::new();
    for (id, path) in declared(manifest) {
        let Some(rel) = crate::safe_path(&path) else { continue };
        let dir = plugin_dir.join(rel);
        let mut found = Vec::new();
        walk(&dir, "", &mut found);
        let mut size = 0u64;
        let mut files = Vec::new();
        for (r, p) in &found {
            let Ok(meta) = std::fs::metadata(p) else { continue };
            size += meta.len();
            if size > MAX_SKILL {
                break;
            }
            #[cfg(unix)]
            let mode = Some(std::os::unix::fs::PermissionsExt::mode(&meta.permissions()));
            #[cfg(not(unix))]
            let mode = None;
            files.push((format!("{path}/{r}"), mode, std::fs::read(p).unwrap_or_default()));
        }
        if size > MAX_SKILL {
            tracing::warn!("{plugin}: the skill {id} is too large; left out");
            continue;
        }
        let one = serde_json::json!({ "contributions": { "skills": [{ "id": id, "path": path }] } });
        let view: Vec<File> = files.iter().map(|(p, m, d)| File { path: p, mode: *m, data: d }).collect();
        let pr = problems(&one, &view);
        if !pr.is_empty() {
            tracing::warn!("{plugin}: {}; left out", pr.join("; "));
            continue;
        }
        let mut sf: Vec<SkillFile> = files
            .into_iter()
            .map(|(p, _, d)| SkillFile { path: p[path.len() + 1..].to_string(), text: String::from_utf8(d).unwrap_or_default() })
            .collect();
        sf.sort_by_key(|f| (f.path != SKILL_MD, f.path.clone()));
        let Some((name, description)) = frontmatter(&sf[0].text) else { continue };
        out.push(Skill { plugin: plugin.to_string(), id, name, description, dir, files: sf });
    }
    out
}

/// applies says whether a plugin is for a cluster that serves these API
/// groups: one of its `activation.apiGroups` is among them (`*` is any).
pub fn applies(manifest: &Value, served: &[String]) -> bool {
    manifest
        .get("activation")
        .and_then(|a| a.get("apiGroups"))
        .and_then(Value::as_array)
        .is_some_and(|gs| gs.iter().filter_map(Value::as_str).any(|g| g == "*" || served.iter().any(|s| s == g)))
}

/// active are the skills of the installed plugins that run in a context:
/// those `runs` lets run (turned on, valid, granted: as a frame would
/// run) and whose activation the cluster's API groups take.
pub fn active(plugins: &crate::Plugins, served: &[String], runs: impl Fn(&crate::Manifest) -> bool) -> Vec<Skill> {
    plugins
        .list()
        .iter()
        .filter(|m| m.problems.is_empty() && applies(&m.manifest, served) && runs(m))
        .flat_map(|m| read(&plugins.dir().join(&m.id), &m.id, &m.manifest))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Case {
        why: String,
        manifest: Value,
        files: Vec<CaseFile>,
        problems: Vec<String>,
    }
    #[derive(serde::Deserialize)]
    struct CaseFile {
        path: String,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        bytes: Option<Vec<u8>>,
        #[serde(default)]
        size: Option<usize>,
        #[serde(default)]
        mode: Option<u32>,
    }

    fn data(f: &CaseFile) -> Vec<u8> {
        match (&f.text, &f.bytes, f.size) {
            (Some(t), _, _) => t.clone().into_bytes(),
            (_, Some(b), _) => b.clone(),
            (_, _, Some(n)) => vec![b'x'; n],
            _ => Vec::new(),
        }
    }

    #[test]
    fn passes_the_shared_cases() {
        let p = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/skills.json");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(p).unwrap()).unwrap();
        let cases: Vec<Case> = serde_json::from_value(v["cases"].clone()).unwrap();
        assert!(cases.len() > 5);
        for c in cases {
            let ds: Vec<Vec<u8>> = c.files.iter().map(data).collect();
            let files: Vec<File> = c.files.iter().zip(&ds).map(|(f, d)| File { path: &f.path, mode: f.mode, data: d }).collect();
            assert_eq!(problems(&c.manifest, &files), c.problems, "{}", c.why);
        }
    }

    #[test]
    fn reads_frontmatter() {
        assert_eq!(frontmatter("---\nname: feos\ndescription: Sandboxes.\n---\n# x"), Some(("feos".into(), "Sandboxes.".into())));
        assert_eq!(
            frontmatter("---\nname: \"feos\"\ndescription: >\n  Operate FeOS\n  sandboxes.\nallowed-tools: x\n---\n"),
            Some(("feos".into(), "Operate FeOS sandboxes.".into()))
        );
        assert_eq!(frontmatter("# no frontmatter\nname: x"), None);
        assert_eq!(frontmatter("---\nname: x\n---\n"), None);
    }

    #[test]
    fn reads_the_active_skills_of_a_context() {
        let tmp = std::env::temp_dir().join(format!("thatch-skills-{}", uuid::Uuid::new_v4()));
        let dir = tmp.join("plugins").join("maltej.feos");
        std::fs::create_dir_all(dir.join("skills/feos/reference")).unwrap();
        let m = serde_json::json!({
            "id": "maltej.feos", "name": "FeOS", "version": "0.3.1", "publisher": "maltej", "engines": { "thatch": ">=0.4.0" },
            "activation": { "apiGroups": ["sandbox.feos.neonephos.org"] },
            "contributions": { "skills": [{ "id": "feos", "path": "skills/feos" }] }
        });
        std::fs::write(dir.join(crate::MANIFEST), m.to_string()).unwrap();
        std::fs::write(dir.join("skills/feos/SKILL.md"), "---\nname: feos\ndescription: Operate FeOS sandboxes.\n---\n# FeOS\n").unwrap();
        std::fs::write(dir.join("skills/feos/reference/phases.md"), "# Phases\n").unwrap();
        let plugins = crate::Plugins::new(&tmp);
        let served = vec!["sandbox.feos.neonephos.org".to_string()];
        let s = active(&plugins, &served, |_| true);
        assert_eq!(s.len(), 1, "{s:?}");
        assert_eq!((s[0].plugin.as_str(), s[0].name.as_str(), s[0].description.as_str()), ("maltej.feos", "feos", "Operate FeOS sandboxes."));
        assert_eq!(s[0].files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["SKILL.md", "reference/phases.md"]);
        assert_eq!(s[0].dir, dir.join("skills/feos"));
        // not for a cluster without FeOS, nor for a plugin that does not run
        assert!(active(&plugins, &["apps".to_string()], |_| true).is_empty());
        assert!(active(&plugins, &served, |_| false).is_empty());
        // a file made executable after install is left out
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.join("skills/feos/reference/phases.md"), std::fs::Permissions::from_mode(0o755)).unwrap();
            assert!(active(&plugins, &served, |_| true).is_empty());
        }
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
