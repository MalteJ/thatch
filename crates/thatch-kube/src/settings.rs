// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The app's settings, a JSON file in its data directory: the kubeconfig
//! files the person added (their paths, not their contents), the pasted
//! kubeconfigs (their ids and labels; the texts are in the vault), the
//! account's kubeconfigs shown as sources (the same), the preferences per
//! context, whether updates are checked, and the plugins
//! that are turned off.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::kubeconfig::ContextPrefs;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PastedEntry {
    pub id: String,
    pub label: String,
    /// The plugin that added it, after the person confirmed it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<String>,
    /// When its credentials end, in seconds since the epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
}

/// A kubeconfig of the Thatch account, shown as a source: its item's id,
/// by which the item is sealed in the vault, and its label.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountEntry {
    pub id: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateSettings {
    /// Updates are checked at start and every four hours.
    pub auto: bool,
}

impl Default for UpdateSettings {
    fn default() -> Self {
        Self { auto: true }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub files: Vec<String>,
    pub pasted: Vec<PastedEntry>,
    pub prefs: BTreeMap<String, ContextPrefs>,
    pub update: UpdateSettings,
    /// The ids of the installed plugins the person turned off; a plugin is
    /// on unless it is here.
    pub disabled_plugins: Vec<String>,
    /// Linked contexts' recipes (linked.rs): no secret.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub linked: Vec<crate::linked::LinkedEntry>,
    /// The theme the windows last applied, `light` or `dark`; none follows
    /// the system. Windows are made with it, so that their title bars
    /// match from the first paint.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub theme: Option<String>,
    /// The account's kubeconfigs that are shown, while it is signed in
    /// (src-tauri's account.rs keeps the rest of the account).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub account: Vec<AccountEntry>,
}

const FILE: &str = "settings.json";

pub fn settings_path(dir: &Path) -> PathBuf {
    dir.join(FILE)
}

impl Settings {
    /// load reads the settings. A file that is missing gives the defaults;
    /// one that cannot be parsed is set aside as `settings.json.bad`, so
    /// that it is not overwritten and lost.
    pub fn load(dir: &Path) -> Settings {
        let p = settings_path(dir);
        let text = match std::fs::read_to_string(&p) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Settings::default(),
            Err(e) => {
                tracing::warn!("cannot read {}: {e}", p.display());
                return Settings::default();
            }
        };
        match serde_json::from_str(&text) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("{} is not valid ({e}); it is kept as settings.json.bad", p.display());
                let _ = std::fs::rename(&p, dir.join("settings.json.bad"));
                Settings::default()
            }
        }
    }

    /// save writes the settings whole: to a temporary file first, which
    /// then replaces the old one, so that a crash never leaves half a file.
    pub fn save(&self, dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let tmp = dir.join("settings.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?)?;
        std::fs::rename(&tmp, settings_path(dir))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_defaults() {
        let dir = tempfile::tempdir().unwrap();
        let s = Settings::load(dir.path());
        assert!(s.update.auto);
        let mut s = s;
        s.files.push("/k/x".into());
        s.prefs.insert("a".into(), ContextPrefs { read_only: true, color: None });
        s.update.auto = false;
        s.theme = Some("light".into());
        s.save(dir.path()).unwrap();
        assert_eq!(Settings::load(dir.path()), s);
        let text = std::fs::read_to_string(settings_path(dir.path())).unwrap();
        assert!(text.contains("\"readOnly\": true"));
        assert!(text.contains("\"theme\": \"light\""));
    }

    #[test]
    fn sets_a_broken_file_aside() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(settings_path(dir.path()), "{not json").unwrap();
        assert_eq!(Settings::load(dir.path()), Settings::default());
        assert!(dir.path().join("settings.json.bad").exists());
    }
}
