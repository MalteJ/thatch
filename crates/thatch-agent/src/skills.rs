// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The skills of the active plugins, in a session's own directory (ADR
//! 0012). A plugin whose objects a language model does not know well
//! (FeOS, IronCore) may bring a skill: a folder with a `SKILL.md` in Claude
//! Code's format and reference files, text only (Thatch 0.4,
//! `contributions.skills`, checked at install by thatch-plugins).
//!
//! The CLI loads them by a documented way only: a directory given with
//! `--add-dir` has its `.claude/skills/` loaded (docs: headless, "Start
//! faster with bare mode"; skills, "Skills from additional directories").
//! Each session gets a fresh directory under the system's temporary
//! directory, which holds exactly these skills, and is removed when the
//! session ends. The person's own `~/.claude/skills` is never read nor
//! written: the CLI runs with a config directory of Thatch's own.

use std::path::{Path, PathBuf};

use serde::Serialize;

/// A skill of a plugin, as the app hands it to a session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SkillText {
    pub plugin: String,
    /// From its SKILL.md's frontmatter.
    pub name: String,
    pub description: String,
    /// Its files: a path in its folder with `/`, and the text. SKILL.md
    /// among them.
    pub files: Vec<(String, String)>,
}

/// A skill as the session has it: its folder's name, which is the name
/// Claude invokes it by, and where it came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Loaded {
    pub name: String,
    pub plugin: String,
    pub description: String,
    pub files: Vec<String>,
}

fn folder_name(s: &str) -> String {
    let n: String = s.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c.to_ascii_lowercase() } else { '-' }).collect();
    let n = n.trim_matches('-').to_string();
    if n.is_empty() { "skill".into() } else { n }
}

/// safe_rel says whether a skill's file path stays in its folder.
fn safe_rel(p: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for seg in p.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains('\\') || seg.contains(':') {
            return None;
        }
        out.push(seg);
    }
    Some(out)
}

/// write puts the skills under `<root>/.claude/skills/<name>/`, and nothing
/// else; a name two plugins share gets the plugin's id before it.
pub fn write(root: &Path, skills: &[SkillText]) -> std::io::Result<Vec<Loaded>> {
    let base = root.join(".claude").join("skills");
    let mut out: Vec<Loaded> = Vec::new();
    for s in skills {
        let mut name = folder_name(&s.name);
        if out.iter().any(|l| l.name == name) {
            name = folder_name(&format!("{}-{}", s.plugin, s.name));
        }
        let dir = base.join(&name);
        std::fs::create_dir_all(&dir)?;
        let mut files = Vec::new();
        for (p, text) in &s.files {
            let Some(rel) = safe_rel(p) else { continue };
            let f = dir.join(rel);
            if let Some(parent) = f.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(&f, text)?;
            files.push(p.clone());
        }
        out.push(Loaded { name, plugin: s.plugin.clone(), description: s.description.clone(), files });
    }
    Ok(out)
}

/// read_file reads a skill's file for `skill_file`, only within the
/// session's skills.
pub fn read_file(root: &Path, skill: &str, path: &str) -> Result<String, String> {
    let rel = safe_rel(path).ok_or_else(|| format!("{path:?} is not a file of the skill"))?;
    if folder_name(skill) != skill {
        return Err(format!("there is no skill {skill:?} in this session"));
    }
    let f = root.join(".claude").join("skills").join(skill).join(rel);
    std::fs::read_to_string(&f).map_err(|_| format!("the skill {skill} has no file {path}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill(plugin: &str, name: &str) -> SkillText {
        SkillText {
            plugin: plugin.into(),
            name: name.into(),
            description: format!("{name} things"),
            files: vec![("SKILL.md".into(), format!("---\nname: {name}\ndescription: {name} things\n---\nBody")), ("ref/kubectl.md".into(), "# ref".into()), ("../escape.md".into(), "x".into())],
        }
    }

    fn tree(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        fn walk(d: &Path, base: &Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(d).unwrap().flatten() {
                if e.file_type().unwrap().is_dir() {
                    walk(&e.path(), base, out);
                } else {
                    out.push(e.path().strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/"));
                }
            }
        }
        walk(dir, dir, &mut out);
        out.sort();
        out
    }

    #[test]
    fn writes_exactly_the_plugins_skills() {
        let d = tempfile::tempdir().unwrap();
        let loaded = write(d.path(), &[skill("maltej.feos", "feos"), skill("maltej.ironcore", "ironcore"), skill("other.feos", "feos")]).unwrap();
        assert_eq!(loaded.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(), ["feos", "ironcore", "other-feos-feos"]);
        assert_eq!(
            tree(d.path()),
            [
                ".claude/skills/feos/SKILL.md",
                ".claude/skills/feos/ref/kubectl.md",
                ".claude/skills/ironcore/SKILL.md",
                ".claude/skills/ironcore/ref/kubectl.md",
                ".claude/skills/other-feos-feos/SKILL.md",
                ".claude/skills/other-feos-feos/ref/kubectl.md",
            ],
            "nothing else, and nothing outside"
        );
        assert!(!d.path().join("escape.md").exists() && !d.path().join(".claude/escape.md").exists());
        assert_eq!(read_file(d.path(), "feos", "ref/kubectl.md").unwrap(), "# ref");
        assert!(read_file(d.path(), "feos", "../ironcore/SKILL.md").is_err());
        assert!(read_file(d.path(), "../feos", "SKILL.md").is_err());
        assert!(write(d.path(), &[]).unwrap().is_empty());
    }
}
