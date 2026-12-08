// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What the person granted each plugin (ADR 0008): the permissions of the
//! version they agreed to, kept in `<app data>/plugin-grants.json`. An
//! update that declares more is not covered by the grant (`covers`), and
//! asks again.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const GRANTS: &str = "plugin-grants.json";

/// A grant: the version whose permissions the person agreed to, and them.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Grant {
    pub version: String,
    #[serde(default)]
    pub permissions: serde_json::Value,
}

/// The grants of an app, in its data directory.
pub struct Grants {
    file: PathBuf,
}

impl Grants {
    pub fn new(data_dir: &Path) -> Self {
        Self { file: data_dir.join(GRANTS) }
    }

    fn load(&self) -> BTreeMap<String, Grant> {
        match std::fs::read_to_string(&self.file) {
            Ok(t) => serde_json::from_str(&t).unwrap_or_else(|e| {
                tracing::warn!("{} is not valid ({e}); no plugin is granted anything", self.file.display());
                BTreeMap::new()
            }),
            Err(_) => BTreeMap::new(),
        }
    }

    /// save writes the grants whole: to a temporary file first, which then
    /// replaces the old one.
    fn save(&self, all: &BTreeMap<String, Grant>) -> Result<(), String> {
        let dir = self.file.parent().unwrap_or(Path::new("."));
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        let tmp = self.file.with_extension("json.tmp");
        let text = serde_json::to_vec_pretty(all).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, text).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, &self.file).map_err(|e| format!("cannot write {}: {e}", self.file.display()))
    }

    pub fn get(&self, id: &str) -> Option<Grant> {
        self.load().remove(id)
    }

    pub fn set(&self, id: &str, version: &str, permissions: &serde_json::Value) -> Result<(), String> {
        let mut all = self.load();
        all.insert(id.to_string(), Grant { version: version.to_string(), permissions: permissions.clone() });
        self.save(&all)
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let mut all = self.load();
        if all.remove(id).is_some() {
            self.save(&all)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_grants() {
        let dir = tempfile::tempdir().unwrap();
        let g = Grants::new(dir.path());
        assert_eq!(g.get("a.b"), None);
        g.set("a.b", "1.0.0", &json!({"kube": []})).unwrap();
        g.set("c.d", "2.0.0", &json!({})).unwrap();
        assert_eq!(Grants::new(dir.path()).get("a.b"), Some(Grant { version: "1.0.0".into(), permissions: json!({"kube": []}) }));
        g.set("a.b", "1.1.0", &json!({"kube": [{"group": "x"}]})).unwrap();
        assert_eq!(g.get("a.b").unwrap().version, "1.1.0");
        g.remove("a.b").unwrap();
        g.remove("a.b").unwrap();
        assert_eq!(g.get("a.b"), None);
        assert!(g.get("c.d").is_some());
        assert!(!dir.path().join("plugin-grants.json.tmp").exists());
    }

    #[test]
    fn a_broken_file_grants_nothing() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(GRANTS), "{nope").unwrap();
        assert_eq!(Grants::new(dir.path()).get("a.b"), None);
    }
}
