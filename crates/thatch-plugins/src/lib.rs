// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Installing plugins (ADR 0008, ADR 0010), without Tauri.
//!
//! A plugin is installed into `<app data>/plugins/<id>/`, from a `.thatch`
//! package (a zip with `thatch-plugin.json` at its root) or from a bare
//! `thatch-plugin.json`. Nothing of it runs here: its manifest is checked
//! and read, and its files are unpacked where nothing can escape the
//! plugin's directory.

use std::io::Read;
use std::path::{Component, Path, PathBuf};

use serde::Serialize;

pub mod engines;
pub mod grants;
pub mod icons;
pub mod market;
pub mod permits;
pub mod protocol;
pub mod skills;
pub mod validate;

pub use grants::{Grant, Grants};
pub use permits::{PermReq, adds_kubeconfigs, covers, may_link, permits};
pub use validate::problems;

/// The name of a plugin's manifest, at the root of its package.
pub const MANIFEST: &str = "thatch-plugin.json";

/// A package may hold at most this much, unpacked, and this many files:
/// a zip that claims more is refused before it fills the disk.
pub const MAX_UNPACKED: u64 = 200 * 1024 * 1024;
pub const MAX_FILES: usize = 10_000;
/// A manifest is small.
pub const MAX_MANIFEST: u64 = 4 * 1024 * 1024;

/// A plugin's manifest, checked: its id and version, the whole of it as
/// it was written, for the window to read its declarations, and what is
/// wrong with it by the manifest's schema (docs/plugin-manifest.schema.json).
/// A plugin with problems is listed, and never runs nor is granted.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Manifest {
    pub id: String,
    pub version: String,
    pub manifest: serde_json::Value,
    pub problems: Vec<String>,
}

/// is_plugin_id says whether an id is `publisher.name`, each of lower
/// case letters, digits and `-`. Such an id is also a safe directory name.
pub fn is_plugin_id(id: &str) -> bool {
    let part = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    matches!(id.split_once('.'), Some((a, b)) if part(a) && part(b))
}

/// parse_manifest checks a manifest's text: JSON, an object, with an
/// `id` as [`is_plugin_id`] wants it and a `version`.
pub fn parse_manifest(text: &[u8]) -> Result<Manifest, String> {
    let v: serde_json::Value = serde_json::from_slice(text).map_err(|e| format!("{MANIFEST} is not valid JSON: {e}"))?;
    let obj = v.as_object().ok_or_else(|| format!("{MANIFEST} is not a JSON object"))?;
    let id = obj.get("id").and_then(|i| i.as_str()).ok_or_else(|| format!("{MANIFEST} has no id"))?;
    if !is_plugin_id(id) {
        return Err(format!("the plugin id {id:?} is not publisher.name, in lower case letters, digits and -"));
    }
    let version = obj.get("version").and_then(|i| i.as_str()).map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| format!("{MANIFEST} of {id} has no version"))?;
    if version.len() > 64 || version.chars().any(|c| c.is_whitespace() || c.is_control() || c == '/' || c == '\\') {
        return Err(format!("the version {version:?} of {id} is not a version"));
    }
    let problems = validate::problems(&v);
    Ok(Manifest { id: id.to_string(), version: version.to_string(), manifest: v, problems })
}

/// safe_path is where a zip entry goes inside the plugin's directory, or
/// `None` for a name that would leave it: absolute, with a drive, or with
/// `..`.
pub fn safe_path(name: &str) -> Option<PathBuf> {
    if name.contains('\\') || name.contains('\0') || name.starts_with('/') {
        return None;
    }
    let mut out = PathBuf::new();
    for c in Path::new(name).components() {
        match c {
            Component::Normal(s) => {
                // A drive letter or a stream (`C:`, `file:x`) on Windows.
                if s.to_string_lossy().contains(':') {
                    return None;
                }
                out.push(s);
            }
            Component::CurDir => {}
            _ => return None,
        }
    }
    (!out.as_os_str().is_empty()).then_some(out)
}

fn read_limited(r: impl Read, limit: u64, what: &str) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    r.take(limit + 1).read_to_end(&mut buf).map_err(|e| format!("cannot read {what}: {e}"))?;
    if buf.len() as u64 > limit {
        return Err(format!("{what} is larger than {} MB", limit / 1024 / 1024));
    }
    Ok(buf)
}

/// unpack unpacks a package into `dir`, which must exist and be empty,
/// and returns its manifest. The whole package is refused when one entry
/// would leave `dir`, is a link, or when it is too large.
pub fn unpack(zip_bytes: &[u8], dir: &Path) -> Result<Manifest, String> {
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).map_err(|e| format!("the package is not a zip: {e}"))?;
    if z.len() > MAX_FILES {
        return Err(format!("the package has more than {MAX_FILES} files"));
    }
    let manifest = {
        let f = z.by_name(MANIFEST).map_err(|_| format!("the package has no {MANIFEST} at its root"))?;
        parse_manifest(&read_limited(f, MAX_MANIFEST, MANIFEST)?)?
    };
    // Check every name first, so that nothing is written from a package
    // that is refused.
    let mut total: u64 = 0;
    for i in 0..z.len() {
        let f = z.by_index_raw(i).map_err(|e| format!("the package cannot be read: {e}"))?;
        let name = f.name().map_err(|e| format!("the package has an entry whose name cannot be read: {e}"))?.into_owned();
        if safe_path(&name).is_none() {
            return Err(format!("the package's entry {name:?} would be written outside the plugin's directory"));
        }
        if f.is_symlink() {
            return Err(format!("the package's entry {name:?} is a link"));
        }
        total = total.saturating_add(f.size());
        if total > MAX_UNPACKED {
            return Err(format!("the package is larger than {} MB unpacked", MAX_UNPACKED / 1024 / 1024));
        }
    }
    // Its skills (skills.rs): text only, nothing executable, small; else
    // the package is refused.
    let dirs: Vec<String> = skills::declared(&manifest.manifest).into_iter().map(|(_, d)| format!("{d}/")).collect();
    if !dirs.is_empty() {
        let mut found: Vec<(String, Option<u32>, Vec<u8>)> = Vec::new();
        for i in 0..z.len() {
            let f = z.by_index(i).map_err(|e| format!("the package cannot be read: {e}"))?;
            let name = f.name().map_err(|e| format!("the package has an entry whose name cannot be read: {e}"))?.into_owned();
            let name = name.strip_prefix("./").unwrap_or(&name).to_string();
            if f.is_dir() || !dirs.iter().any(|d| name.starts_with(d)) {
                continue;
            }
            let mode = f.unix_mode();
            found.push((name.clone(), mode, read_limited(f, skills::MAX_SKILLS, &name)?));
        }
        let files: Vec<skills::File> = found.iter().map(|(p, m, d)| skills::File { path: p, mode: *m, data: d }).collect();
        let p = skills::problems(&manifest.manifest, &files);
        if !p.is_empty() {
            return Err(format!("the package's skills are refused: {}", p.join("; ")));
        }
    }
    let mut written: u64 = 0;
    for i in 0..z.len() {
        let f = z.by_index(i).map_err(|e| format!("the package cannot be read: {e}"))?;
        let name = f.name().map_err(|e| format!("the package has an entry whose name cannot be read: {e}"))?.into_owned();
        let rel = safe_path(&name).expect("checked above");
        let target = dir.join(&rel);
        if f.is_dir() {
            std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(p) = target.parent() {
            std::fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        // The sizes a zip states are not trusted: what is read is counted.
        let data = read_limited(f, MAX_UNPACKED - written, &name)?;
        written += data.len() as u64;
        std::fs::write(&target, data).map_err(|e| format!("cannot write {}: {e}", target.display()))?;
    }
    Ok(manifest)
}

/// inspect_file reads the manifest of a package or of a bare manifest,
/// without installing it, for the person to see what it asks before they
/// install it.
pub fn inspect_file(path: &Path) -> Result<Manifest, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("{} cannot be read: {e}", path.display()))?;
    if meta.len() > MAX_UNPACKED {
        return Err(format!("{} is larger than {} MB", path.display(), MAX_UNPACKED / 1024 / 1024));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("{} cannot be read: {e}", path.display()))?;
    if !bytes.starts_with(b"PK") {
        return parse_manifest(&bytes);
    }
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(&bytes)).map_err(|e| format!("the package is not a zip: {e}"))?;
    let f = z.by_name(MANIFEST).map_err(|_| format!("the package has no {MANIFEST} at its root"))?;
    parse_manifest(&read_limited(f, MAX_MANIFEST, MANIFEST)?)
}

/// The plugins of an app, in their directory.
pub struct Plugins {
    dir: PathBuf,
    thatch: Option<String>,
}

impl Plugins {
    /// new is the plugins in `<data_dir>/plugins`.
    pub fn new(data_dir: &Path) -> Self {
        Self { dir: data_dir.join("plugins"), thatch: None }
    }

    /// for_thatch holds the plugins installed from now on to this version
    /// of Thatch: one whose `engines.thatch` does not take it is refused.
    pub fn for_thatch(mut self, version: &str) -> Self {
        self.thatch = Some(version.to_string());
        self
    }

    /// fits refuses a manifest whose `engines.thatch` does not take this
    /// Thatch, with what it needs.
    fn fits(&self, m: &Manifest) -> Result<(), String> {
        match self.thatch.as_deref().and_then(|t| engines::incompatible(&m.manifest, t)) {
            Some(why) => Err(format!("{} {} cannot be installed: it {why}", m.id, m.version)),
            None => Ok(()),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// installed is the manifest of the installed plugin of this id.
    pub fn installed(&self, id: &str) -> Option<Manifest> {
        if !is_plugin_id(id) {
            return None;
        }
        let text = std::fs::read(self.dir.join(id).join(MANIFEST)).ok()?;
        parse_manifest(&text).ok().filter(|m| m.id == id)
    }

    /// list reads the installed plugins' manifests, ordered by id. A
    /// directory whose manifest is missing, invalid, or names another id is
    /// left out.
    pub fn list(&self) -> Vec<Manifest> {
        let Ok(entries) = std::fs::read_dir(&self.dir) else { return Vec::new() };
        let mut out: Vec<Manifest> = entries
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .filter_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                if !is_plugin_id(&name) {
                    return None;
                }
                let text = std::fs::read(e.path().join(MANIFEST)).ok()?;
                match parse_manifest(&text) {
                    Ok(m) if m.id == name => Some(m),
                    Ok(m) => {
                        tracing::warn!("plugins/{name} holds the plugin {}; left out", m.id);
                        None
                    }
                    Err(err) => {
                        tracing::warn!("plugins/{name}: {err}; left out");
                        None
                    }
                }
            })
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    /// install installs a package or a bare manifest from a file, and
    /// replaces the plugin of the same id when there is one. The new files
    /// are unpacked aside first, so that a package that is refused leaves
    /// the installed plugin as it was.
    pub fn install_file(&self, path: &Path) -> Result<Manifest, String> {
        let meta = std::fs::metadata(path).map_err(|e| format!("{} cannot be read: {e}", path.display()))?;
        if meta.len() > MAX_UNPACKED {
            return Err(format!("{} is larger than {} MB", path.display(), MAX_UNPACKED / 1024 / 1024));
        }
        let bytes = std::fs::read(path).map_err(|e| format!("{} cannot be read: {e}", path.display()))?;
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let staging = self.dir.join(format!(".staging-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&staging).map_err(|e| e.to_string())?;
        let result = (|| {
            // A zip starts with "PK"; anything else is taken as a manifest.
            let m = if bytes.starts_with(b"PK") {
                unpack(&bytes, &staging)?
            } else {
                let m = parse_manifest(&bytes)?;
                // A bare manifest has no skill's files.
                let p = skills::problems(&m.manifest, &[]);
                if !p.is_empty() {
                    return Err(format!("{} declares skills, which only a package can bring: {}", m.id, p.join("; ")));
                }
                std::fs::write(staging.join(MANIFEST), &bytes).map_err(|e| e.to_string())?;
                m
            };
            self.fits(&m)?;
            self.replace(&staging, &m.id)?;
            Ok(m)
        })();
        if result.is_err() {
            let _ = std::fs::remove_dir_all(&staging);
        }
        result
    }

    fn replace(&self, staging: &Path, id: &str) -> Result<(), String> {
        let target = self.dir.join(id);
        let old = self.dir.join(format!(".old-{}", uuid::Uuid::new_v4()));
        let had = target.exists();
        if had {
            std::fs::rename(&target, &old).map_err(|e| format!("the installed {id} cannot be replaced: {e}"))?;
        }
        if let Err(e) = std::fs::rename(staging, &target) {
            if had {
                let _ = std::fs::rename(&old, &target);
            }
            return Err(format!("{id} cannot be installed: {e}"));
        }
        if had {
            let _ = std::fs::remove_dir_all(&old);
        }
        Ok(())
    }

    /// remove removes an installed plugin.
    pub fn remove(&self, id: &str) -> Result<(), String> {
        if !is_plugin_id(id) {
            return Err(format!("{id:?} is not a plugin's id"));
        }
        match std::fs::remove_dir_all(self.dir.join(id)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("{id} cannot be removed: {e}")),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn zip_of(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let o = zip::write::SimpleFileOptions::default();
        for (name, data) in entries {
            if name.ends_with('/') {
                w.add_directory(*name, o).unwrap();
            } else {
                w.start_file(*name, o).unwrap();
                w.write_all(data).unwrap();
            }
        }
        w.finish().unwrap().into_inner()
    }

    const M: &[u8] = br#"{"id":"feos.sandboxes","version":"1.2.0","name":"FeOS","contributes":{"kinds":[]}}"#;

    #[test]
    fn checks_ids_and_manifests() {
        assert!(is_plugin_id("feos.sandboxes"));
        assert!(is_plugin_id("a-1.b-2"));
        for bad in ["feos", "Feos.x", "a.b.c", ".x", "x.", "a/b.c", "..", "a..b", "a.b c"] {
            assert!(!is_plugin_id(bad), "{bad}");
        }
        let m = parse_manifest(M).unwrap();
        assert_eq!((m.id.as_str(), m.version.as_str()), ("feos.sandboxes", "1.2.0"));
        assert_eq!(m.manifest["name"], "FeOS");
        assert!(parse_manifest(b"[]").unwrap_err().contains("object"));
        assert!(parse_manifest(b"{").unwrap_err().contains("JSON"));
        assert!(parse_manifest(br#"{"version":"1"}"#).unwrap_err().contains("no id"));
        assert!(parse_manifest(br#"{"id":"../x.y","version":"1"}"#).is_err());
        assert!(parse_manifest(br#"{"id":"a.b"}"#).unwrap_err().contains("no version"));
        assert!(parse_manifest(br#"{"id":"a.b","version":"1 2"}"#).is_err());
    }

    #[test]
    fn refuses_paths_that_leave_the_directory() {
        assert_eq!(safe_path("dist/main.js"), Some(PathBuf::from("dist/main.js")));
        assert_eq!(safe_path("./a"), Some(PathBuf::from("a")));
        for bad in ["../x", "a/../../x", "/etc/passwd", "C:/x", "C:x", "a\\..\\b", "", ".", "a/b:stream"] {
            assert_eq!(safe_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn installs_lists_replaces_and_removes() {
        let data = tempfile::tempdir().unwrap();
        let p = Plugins::new(data.path());
        assert!(p.list().is_empty());

        let pkg = data.path().join("feos.thatch");
        std::fs::write(&pkg, zip_of(&[(MANIFEST, M), ("dist/", b""), ("dist/main.js", b"export {}")])).unwrap();
        assert_eq!(inspect_file(&pkg).unwrap().version, "1.2.0");
        assert!(p.list().is_empty(), "inspecting installs nothing");
        let m = p.install_file(&pkg).unwrap();
        assert_eq!(m.id, "feos.sandboxes");
        assert_eq!(std::fs::read_to_string(p.dir().join("feos.sandboxes/dist/main.js")).unwrap(), "export {}");

        // A newer version replaces it, files and all.
        let m2 = br#"{"id":"feos.sandboxes","version":"1.3.0"}"#;
        let bare = data.path().join("thatch-plugin.json");
        std::fs::write(&bare, m2).unwrap();
        assert_eq!(inspect_file(&bare).unwrap().version, "1.3.0");
        assert_eq!(p.install_file(&bare).unwrap().version, "1.3.0");
        assert!(!p.dir().join("feos.sandboxes/dist").exists());
        let list = p.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].version, "1.3.0");

        // A directory that is not a plugin's is left out.
        std::fs::create_dir_all(p.dir().join("x.y")).unwrap();
        std::fs::write(p.dir().join("x.y").join(MANIFEST), M).unwrap();
        assert_eq!(p.list().len(), 1);

        assert_eq!(p.installed("feos.sandboxes").unwrap().version, "1.3.0");
        assert!(p.installed("x.y").is_none(), "its manifest names another id");
        assert!(p.installed("../x").is_none());
        p.remove("feos.sandboxes").unwrap();
        p.remove("feos.sandboxes").unwrap();
        assert!(p.remove("../data").is_err());
        assert!(p.list().is_empty());
        // Nothing is left aside.
        let names: Vec<String> = std::fs::read_dir(p.dir()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["x.y"]);
    }

    #[test]
    fn a_refused_package_changes_nothing() {
        let data = tempfile::tempdir().unwrap();
        let p = Plugins::new(data.path());
        let pkg = data.path().join("p.thatch");
        std::fs::write(&pkg, zip_of(&[(MANIFEST, M)])).unwrap();
        p.install_file(&pkg).unwrap();

        for (entries, why) in [
            (vec![(MANIFEST, M), ("../evil.js", b"x" as &[u8])], "outside"),
            (vec![(MANIFEST, M), ("/abs.js", b"x" as &[u8])], "outside"),
            (vec![("dist/main.js", b"x" as &[u8])], "no thatch-plugin.json"),
            (vec![(MANIFEST, br#"{"id":"feos.sandboxes"}"# as &[u8])], "no version"),
        ] {
            std::fs::write(&pkg, zip_of(&entries)).unwrap();
            let e = p.install_file(&pkg).unwrap_err();
            assert!(e.contains(why), "{e}");
        }
        assert!(!data.path().join("evil.js").exists());
        assert_eq!(p.list()[0].version, "1.2.0");
        assert_eq!(std::fs::read_dir(p.dir()).unwrap().count(), 1, "no staging is left behind");
        std::fs::write(&pkg, b"PK not a zip").unwrap();
        assert!(p.install_file(&pkg).unwrap_err().contains("not a zip"));
    }

    #[test]
    fn refuses_a_plugin_for_another_thatch() {
        let data = tempfile::tempdir().unwrap();
        let p = Plugins::new(data.path()).for_thatch("0.1.1");
        let bare = data.path().join("thatch-plugin.json");
        std::fs::write(&bare, br#"{"id":"feos.sandboxes","version":"1.4.0","engines":{"thatch":">=0.2.0"}}"#).unwrap();
        let e = p.install_file(&bare).unwrap_err();
        assert_eq!(e, "feos.sandboxes 1.4.0 cannot be installed: it needs Thatch ≥ 0.2.0; this is Thatch 0.1.1");
        assert!(p.list().is_empty());
        assert_eq!(std::fs::read_dir(p.dir()).unwrap().count(), 0, "no staging is left behind");
        // inspecting still reads it, for the window to say why
        assert_eq!(inspect_file(&bare).unwrap().version, "1.4.0");
        // a Thatch it takes installs it; a dev build of that version too
        assert!(Plugins::new(data.path()).for_thatch("0.2.0-dev").install_file(&bare).is_ok());
        std::fs::write(&bare, br#"{"id":"feos.sandboxes","version":"1.5.0","engines":{"thatch":"^0.2"}}"#).unwrap();
        assert!(Plugins::new(data.path()).for_thatch("0.2.7").install_file(&bare).is_ok());
    }

    fn zip_with_modes(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let mut w = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        for (name, data, mode) in entries {
            // as a Unix zip, whose modes count, also where the test runs on
            // Windows (which writes DOS entries, without them, by default)
            w.start_file(*name, zip::write::SimpleFileOptions::default().unix_permissions(*mode).system(zip::System::Unix)).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap().into_inner()
    }

    #[test]
    fn installs_a_skill_and_refuses_one_that_could_run() {
        let data = tempfile::tempdir().unwrap();
        let p = Plugins::new(data.path());
        let m = br#"{"id":"maltej.feos","version":"0.3.1","contributions":{"skills":[{"id":"feos","path":"skills/feos"}]}}"#;
        let md = b"---\nname: feos\ndescription: Operate FeOS sandboxes.\n---\n# FeOS\n";
        let pkg = data.path().join("p.thatch");
        std::fs::write(&pkg, zip_with_modes(&[(MANIFEST, m, 0o644), ("skills/feos/SKILL.md", md, 0o644), ("skills/feos/kubectl.md", b"# kubectl", 0o644)])).unwrap();
        p.install_file(&pkg).unwrap();
        assert!(data.path().join("plugins/maltej.feos/skills/feos/SKILL.md").is_file());
        let s = skills::active(&p, &[], |_| true);
        assert!(s.is_empty(), "no activation: not for this cluster");
        let s = skills::read(&p.dir().join("maltej.feos"), "maltej.feos", &p.installed("maltej.feos").unwrap().manifest);
        assert_eq!(s[0].files.len(), 2);

        for (entries, why) in [
            (vec![(MANIFEST, &m[..], 0o644), ("skills/feos/SKILL.md", &md[..], 0o644), ("skills/feos/run.sh", &b"#!/bin/sh"[..], 0o644)], "run.sh is not a text file"),
            (vec![(MANIFEST, &m[..], 0o644), ("skills/feos/SKILL.md", &md[..], 0o755)], "SKILL.md is executable"),
            (vec![(MANIFEST, &m[..], 0o644), ("skills/feos/x.md", &b"# x"[..], 0o644)], "has no skills/feos/SKILL.md"),
        ] {
            std::fs::write(&pkg, zip_with_modes(&entries)).unwrap();
            let err = p.install_file(&pkg).unwrap_err();
            assert!(err.contains(why), "{err}");
        }
        // the installed one stays as it was
        assert_eq!(p.installed("maltej.feos").unwrap().version, "0.3.1");
        let bare = data.path().join("m.json");
        std::fs::write(&bare, m).unwrap();
        assert!(p.install_file(&bare).unwrap_err().contains("only a package"));
    }
}
