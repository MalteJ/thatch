// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What the person chose in "Hook up Claude", kept in
//! `<app data>/claude/settings.json`: which credentials (the API key itself
//! is in the vault, never here), the model, and per context whether Claude
//! may propose changes and which built-in tools it may use; and each
//! context's last session, to resume it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::auth::Provider;

/// The vault's id of the Anthropic API key (thatch-kube's vault keeps
/// secrets by UUID).
pub const KEY_ID: &str = "c1a0de00-7ea7-4c00-8000-000000000012";

/// The built-in tools of the CLI a person may turn on for a context.
/// Everything else (Bash, file edits, …) stays off: Thatch's agent is a
/// cluster agent, not a coding agent.
pub const BUILTIN_CHOICES: &[&str] = &["WebFetch", "WebSearch"];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextChoice {
    /// Claude may propose changes (each still needs the person's Apply).
    #[serde(default = "yes")]
    pub writes: bool,
    #[serde(default)]
    pub builtin: Vec<String>,
}

fn yes() -> bool {
    true
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// `apiKey`, `cloud`, or none: not set up.
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub provider: Option<Provider>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub contexts: BTreeMap<String, ContextChoice>,
    /// Each context's last session id.
    #[serde(default)]
    pub sessions: BTreeMap<String, String>,
}

/// A change to the settings: what is left out stays.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub provider: Option<Provider>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
    #[serde(default)]
    pub choice: Option<ContextChoice>,
}

impl Settings {
    pub fn path(data_dir: &Path) -> PathBuf {
        data_dir.join("claude").join("settings.json")
    }

    pub fn load(data_dir: &Path) -> Settings {
        std::fs::read(Self::path(data_dir)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn save(&self, data_dir: &Path) -> Result<(), String> {
        let p = Self::path(data_dir);
        if let Some(d) = p.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        let tmp = p.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
    }

    pub fn apply(&mut self, p: Patch) -> Result<(), String> {
        if let Some(m) = p.mode {
            if !matches!(m.as_str(), "apiKey" | "cloud" | "") {
                return Err(format!("{m:?} is not a way to sign in"));
            }
            self.mode = (!m.is_empty()).then_some(m);
        }
        if p.provider.is_some() {
            self.provider = p.provider;
        }
        if let Some(m) = p.model {
            self.model = (!m.trim().is_empty()).then(|| m.trim().to_string());
        }
        if let (Some(c), Some(mut ch)) = (p.context, p.choice) {
            ch.builtin.retain(|b| BUILTIN_CHOICES.contains(&b.as_str()));
            self.contexts.insert(c, ch);
        }
        Ok(())
    }

    pub fn choice(&self, context: &str) -> ContextChoice {
        self.contexts.get(context).cloned().unwrap_or(ContextChoice { writes: true, builtin: Vec::new() })
    }

    /// config_dir is the CLI's config directory of Thatch's own.
    pub fn config_dir(data_dir: &Path) -> PathBuf {
        data_dir.join("claude").join("config")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_choices_and_never_a_key() {
        let d = tempfile::tempdir().unwrap();
        let mut s = Settings::load(d.path());
        assert_eq!(s.choice("x"), ContextChoice { writes: true, builtin: vec![] });
        let p: Patch = serde_json::from_str(r#"{"mode":"apiKey","model":" sonnet ","context":"prod","choice":{"writes":false,"builtin":["WebFetch","Bash"]}}"#).unwrap();
        s.apply(p).unwrap();
        assert!(s.apply(serde_json::from_str(r#"{"mode":"subscription"}"#).unwrap()).is_err(), "no claude.ai login");
        s.save(d.path()).unwrap();
        let s2 = Settings::load(d.path());
        assert_eq!(s2.mode.as_deref(), Some("apiKey"));
        assert_eq!(s2.model.as_deref(), Some("sonnet"));
        assert_eq!(s2.choice("prod"), ContextChoice { writes: false, builtin: vec!["WebFetch".into()] }, "Bash cannot be chosen");
        assert!(!std::fs::read_to_string(Settings::path(d.path())).unwrap().contains("sk-"));
        assert!(uuid::Uuid::parse_str(KEY_ID).is_ok_and(|u| u.hyphenated().to_string() == KEY_ID));
    }
}
