// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Which credentials Claude runs with, and the checks that it runs with
//! exactly those (ADR 0012).
//!
//! Anthropic's terms say that software from third parties uses an API key,
//! or a cloud provider, not a claude.ai subscription (docs: Agent SDK
//! overview; legal and compliance). So Thatch starts `claude` with one of:
//!
//! - **an API key** the person gave Thatch, kept in the system's keychain
//!   (thatch-kube's vault), as `ANTHROPIC_API_KEY` in the child's
//!   environment;
//! - **a cloud provider** from the login shell's environment: Amazon
//!   Bedrock, Google Cloud's Agent Platform (Vertex) or Microsoft Foundry,
//!   with their own credentials.
//!
//! And never with a claude.ai login:
//!
//! - the child's environment is the login shell's without any variable of
//!   Anthropic's or Claude Code's own (`ANTHROPIC_*`, `CLAUDE_*`, `MCP_*`),
//!   and then with exactly the chosen credentials;
//! - `CLAUDE_CONFIG_DIR` is a directory of Thatch's, where no `/login` was
//!   ever made: the CLI keeps its OAuth credentials there, and keys the
//!   macOS keychain entry to it (docs: authentication);
//! - before a session starts, `claude auth status --json` must say
//!   `authMethod: api_key` with `apiKeySource: ANTHROPIC_API_KEY`, or
//!   `third_party` with the chosen provider, for that config directory;
//! - the stream's first message (`system`/`init`) must say the same
//!   `apiKeySource`; else the session is stopped before its first turn's
//!   answer is shown.

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// MCP_TOOL_TIMEOUT for the child, in milliseconds: above the approval
/// queue's wait, so that a proposal's tool call is not cut off while the
/// person reads the diff (docs env-vars: an HTTP server's requests time out
/// after 60 s unless this is set higher).
pub const TOOL_TIMEOUT_MS: u64 = 30 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Bedrock,
    Vertex,
    Foundry,
}

impl Provider {
    pub fn env_var(self) -> &'static str {
        match self {
            Provider::Bedrock => "CLAUDE_CODE_USE_BEDROCK",
            Provider::Vertex => "CLAUDE_CODE_USE_VERTEX",
            Provider::Foundry => "CLAUDE_CODE_USE_FOUNDRY",
        }
    }

    /// The provider's own variables that are Anthropic-prefixed, and pass.
    fn own_prefix(self) -> &'static str {
        match self {
            Provider::Bedrock => "ANTHROPIC_BEDROCK_",
            Provider::Vertex => "ANTHROPIC_VERTEX_",
            Provider::Foundry => "ANTHROPIC_FOUNDRY_",
        }
    }

    /// What `claude auth status` calls it (`apiProvider`).
    pub fn status_name(self) -> &'static str {
        match self {
            Provider::Bedrock => "bedrock",
            Provider::Vertex => "vertex",
            Provider::Foundry => "foundry",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Provider::Bedrock => "Amazon Bedrock",
            Provider::Vertex => "Google Cloud's Agent Platform (Vertex AI)",
            Provider::Foundry => "Microsoft Foundry",
        }
    }
}

/// The credentials a session runs with.
#[derive(Clone, PartialEq, Eq)]
pub enum Credentials {
    ApiKey(String),
    Cloud(Provider),
}

impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Credentials::ApiKey(_) => write!(f, "ApiKey(…)"),
            Credentials::Cloud(p) => write!(f, "Cloud({p:?})"),
        }
    }
}

fn truthy(v: &str) -> bool {
    matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
}

/// cloud_in finds the cloud provider the login shell's environment sets
/// up, if any.
pub fn cloud_in<'a>(env: impl IntoIterator<Item = (&'a str, &'a str)>) -> Option<Provider> {
    let vars: Vec<(&str, &str)> = env.into_iter().collect();
    [Provider::Bedrock, Provider::Vertex, Provider::Foundry].into_iter().find(|p| vars.iter().any(|(k, v)| *k == p.env_var() && truthy(v)))
}

/// is_claude_var says whether a variable is one of Anthropic's or Claude
/// Code's own, which the child does not inherit.
fn is_claude_var(k: &str) -> bool {
    let u = k.to_ascii_uppercase();
    u.starts_with("ANTHROPIC_") || u.starts_with("CLAUDE_") || u == "CLAUDECODE" || u.starts_with("MCP_") || u == "AI_AGENT"
}

/// child_env is the environment `claude` runs in.
pub fn child_env<'a>(base: impl IntoIterator<Item = (&'a str, &'a str)>, creds: &Credentials, config_dir: &Path) -> Vec<(String, String)> {
    let base: Vec<(&str, &str)> = base.into_iter().collect();
    let mut out: Vec<(String, String)> = base.iter().filter(|(k, _)| !is_claude_var(k)).map(|(k, v)| (k.to_string(), v.to_string())).collect();
    match creds {
        Credentials::ApiKey(key) => out.push(("ANTHROPIC_API_KEY".into(), key.clone())),
        Credentials::Cloud(p) => {
            out.push((p.env_var().into(), "1".into()));
            // The provider's own settings, and the models it is to use.
            for (k, v) in &base {
                if k.starts_with(p.own_prefix()) || *k == "ANTHROPIC_MODEL" || k.starts_with("ANTHROPIC_DEFAULT_") || k.starts_with("ANTHROPIC_SMALL_FAST_MODEL") {
                    out.push((k.to_string(), v.to_string()));
                }
            }
        }
    }
    out.push(("CLAUDE_CONFIG_DIR".into(), config_dir.to_string_lossy().into_owned()));
    out.push(("MCP_TOOL_TIMEOUT".into(), TOOL_TIMEOUT_MS.to_string()));
    out
}

/// check_status checks `claude auth status --json`'s answer.
pub fn check_status(status: &Value, creds: &Credentials, config_dir: &Path) -> Result<(), String> {
    let method = status["authMethod"].as_str().unwrap_or("?");
    if let Some(d) = status["configDirectory"].as_str()
        && Path::new(d) != config_dir
    {
        return Err(format!("the CLI uses the config directory {d}, not Thatch's own; Thatch does not start it"));
    }
    match creds {
        Credentials::ApiKey(_) if method == "api_key" && status["apiKeySource"] == "ANTHROPIC_API_KEY" => Ok(()),
        Credentials::ApiKey(_) => Err(format!(
            "the CLI reports the authentication {method:?} (key from {}), not the API key Thatch gives it; Thatch does not start it",
            status["apiKeySource"].as_str().unwrap_or("nowhere")
        )),
        Credentials::Cloud(p) if method == "third_party" && status["apiProvider"] == p.status_name() => Ok(()),
        Credentials::Cloud(p) => Err(format!("the CLI reports the authentication {method:?} with {:?}, not {}; Thatch does not start it", status["apiProvider"].as_str().unwrap_or("?"), p.label())),
    }
}

/// check_init checks the stream's `system`/`init` message.
pub fn check_init(init: &Value, creds: &Credentials) -> Result<(), String> {
    let src = init["apiKeySource"].as_str().unwrap_or("none");
    match creds {
        Credentials::ApiKey(_) if src == "ANTHROPIC_API_KEY" => Ok(()),
        Credentials::ApiKey(_) => Err(format!("the session reports its key from {src:?}, not the API key Thatch gave it; Thatch stopped it")),
        // A cloud provider's session has no API key: "none".
        Credentials::Cloud(_) if src == "none" => Ok(()),
        Credentials::Cloud(p) => Err(format!("the session reports a key from {src:?}, though it is to use {}; Thatch stopped it", p.label())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const BASE: &[(&str, &str)] = &[
        ("PATH", "/usr/bin"),
        ("HOME", "/home/p"),
        ("AWS_PROFILE", "dev"),
        ("ANTHROPIC_AUTH_TOKEN", "bearer"),
        ("ANTHROPIC_API_KEY", "the-shells-key"),
        ("ANTHROPIC_BASE_URL", "https://gateway.example"),
        ("CLAUDE_CODE_OAUTH_TOKEN", "oauth"),
        ("CLAUDE_CONFIG_DIR", "/home/p/.claude"),
        ("CLAUDE_CODE_USE_BEDROCK", "1"),
        ("ANTHROPIC_BEDROCK_BASE_URL", "https://bedrock.example"),
        ("ANTHROPIC_VERTEX_PROJECT_ID", "p"),
        ("ANTHROPIC_MODEL", "m"),
        ("CLAUDECODE", "1"),
        ("MCP_TIMEOUT", "1"),
    ];

    fn get<'a>(env: &'a [(String, String)], k: &str) -> Vec<&'a str> {
        env.iter().filter(|(x, _)| x == k).map(|(_, v)| v.as_str()).collect()
    }

    #[test]
    fn an_api_key_session_gets_that_key_and_nothing_else() {
        let cfg = Path::new("/data/claude/config");
        let env = child_env(BASE.iter().copied(), &Credentials::ApiKey("sk-thatch".into()), cfg);
        assert_eq!(get(&env, "ANTHROPIC_API_KEY"), ["sk-thatch"]);
        for gone in ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_MODEL", "CLAUDECODE"] {
            assert!(get(&env, gone).is_empty(), "{gone}");
        }
        assert_eq!(get(&env, "CLAUDE_CONFIG_DIR"), ["/data/claude/config"]);
        assert_eq!(get(&env, "PATH"), ["/usr/bin"]);
        assert_eq!(get(&env, "MCP_TOOL_TIMEOUT"), [TOOL_TIMEOUT_MS.to_string().as_str()]);
        assert_eq!(get(&env, "MCP_TIMEOUT"), Vec::<&str>::new());
        assert_eq!(format!("{:?}", Credentials::ApiKey("sk-thatch".into())), "ApiKey(…)");
    }

    #[test]
    fn a_cloud_session_gets_its_providers_settings_and_no_key() {
        let cfg = Path::new("/c");
        assert_eq!(cloud_in(BASE.iter().copied()), Some(Provider::Bedrock));
        assert_eq!(cloud_in([("CLAUDE_CODE_USE_VERTEX", "true")]), Some(Provider::Vertex));
        assert_eq!(cloud_in([("CLAUDE_CODE_USE_VERTEX", "0")]), None);
        let env = child_env(BASE.iter().copied(), &Credentials::Cloud(Provider::Bedrock), cfg);
        assert_eq!(get(&env, "CLAUDE_CODE_USE_BEDROCK"), ["1"]);
        assert_eq!(get(&env, "ANTHROPIC_BEDROCK_BASE_URL"), ["https://bedrock.example"]);
        assert_eq!(get(&env, "ANTHROPIC_MODEL"), ["m"]);
        assert_eq!(get(&env, "AWS_PROFILE"), ["dev"]);
        for gone in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_VERTEX_PROJECT_ID"] {
            assert!(get(&env, gone).is_empty(), "{gone}");
        }
    }

    #[test]
    fn checks_what_the_cli_reports() {
        let cfg = Path::new("/c");
        let key = Credentials::ApiKey("k".into());
        let ok = json!({"loggedIn": true, "authMethod": "api_key", "apiKeySource": "ANTHROPIC_API_KEY", "configDirectory": "/c"});
        assert!(check_status(&ok, &key, cfg).is_ok());
        let sub = json!({"loggedIn": true, "authMethod": "claude.ai", "configDirectory": "/c"});
        assert!(check_status(&sub, &key, cfg).unwrap_err().contains("claude.ai"));
        let other_dir = json!({"authMethod": "api_key", "apiKeySource": "ANTHROPIC_API_KEY", "configDirectory": "/home/p/.claude"});
        assert!(check_status(&other_dir, &key, cfg).unwrap_err().contains("config directory"));
        let bedrock = Credentials::Cloud(Provider::Bedrock);
        assert!(check_status(&json!({"authMethod": "third_party", "apiProvider": "bedrock", "configDirectory": "/c"}), &bedrock, cfg).is_ok());
        assert!(check_status(&json!({"authMethod": "third_party", "apiProvider": "vertex", "configDirectory": "/c"}), &bedrock, cfg).is_err());

        assert!(check_init(&json!({"apiKeySource": "ANTHROPIC_API_KEY"}), &key).is_ok());
        assert!(check_init(&json!({"apiKeySource": "/login managed key"}), &key).is_err());
        assert!(check_init(&json!({"apiKeySource": "none"}), &key).is_err());
        assert!(check_init(&json!({"apiKeySource": "none"}), &bedrock).is_ok());
        assert!(check_init(&json!({"apiKeySource": "apiKeyHelper"}), &bedrock).is_err());
    }
}
