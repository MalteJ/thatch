// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The person's installed Claude Code CLI, run headless (ADR 0012), by its
//! documented interface only (docs: headless, CLI reference):
//!
//! - `-p` with `--input-format stream-json` and `--output-format
//!   stream-json --verbose --include-partial-messages`: one JSON message a
//!   line each way; a user's turn is a line
//!   `{"type":"user","message":{"role":"user","content":…},"parent_tool_use_id":null}`;
//! - `--mcp-config <file>` with only Thatch's server, and
//!   `--strict-mcp-config`;
//! - `--tools ""`: none of its built-in tools, no Bash, no file tools, no
//!   web, unless the person turns one on (and `Skill`, when a plugin brings
//!   a skill); `--allowedTools` for Thatch's own tools, which ask in the
//!   window themselves; `--permission-prompt-tool mcp__thatch__permission`
//!   for anything else, so that it lands in the window too;
//! - `--setting-sources ""` and `--settings '{"disableAllHooks":true}'`, in
//!   a config directory of Thatch's own (auth.rs) and an empty working
//!   directory: the person's `~/.claude` settings, hooks, plugins, skills
//!   and CLAUDE.md play no part;
//! - `--session-id <uuid>` for a new session, `--resume <transcript>` to
//!   go on with one.
//!
//! Stopping kills the process's tree: its process group on Unix, `taskkill
//! /T` on Windows.

use std::path::{Path, PathBuf};
use std::process::Stdio;

use serde_json::{Value, json};
use thatch_kube::env::{Env, Os, find_on_path, is_executable};

/// The server's name in the CLI: its tools are `mcp__thatch__<tool>`.
pub const SERVER: &str = "thatch";

pub const INSTALL_URL: &str = "https://code.claude.com/docs/en/setup";

/// find looks for `claude` as a shell would, on the login shell's `PATH`
/// (with `PATHEXT` on Windows), and then where the native installer puts
/// it (`~/.local/bin`).
pub fn find(env: &Env) -> Option<PathBuf> {
    let exe = |p: &Path| is_executable(p);
    if let Some(p) = find_on_path("claude", env, &exe) {
        return Some(p);
    }
    let home = env.get_nonempty(if env.os() == Os::Windows { "USERPROFILE" } else { "HOME" })?;
    let local = Path::new(home).join(".local").join("bin");
    find_on_path(&local.join("claude").to_string_lossy(), env, &exe)
}

/// missing is what the window says when `claude` cannot be found.
pub fn missing() -> String {
    format!("Thatch cannot find the Claude Code CLI (claude) on the PATH of your login shell, nor in ~/.local/bin. Install it ({INSTALL_URL}), then try again.")
}

/// version runs `claude --version`.
pub async fn version(claude: &Path, env: &[(String, String)]) -> Result<String, String> {
    let out = command(claude, env, None).arg("--version").output().await.map_err(|e| format!("{} cannot be run: {e}", claude.display()))?;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if !out.status.success() || v.is_empty() {
        return Err(format!("{} --version failed: {}", claude.display(), String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(v)
}

/// auth_status runs `claude auth status --json` in the session's
/// environment.
pub async fn auth_status(claude: &Path, env: &[(String, String)], cwd: &Path) -> Result<Value, String> {
    let out = command(claude, env, Some(cwd)).args(["auth", "status", "--json"]).output().await.map_err(|e| format!("claude auth status: {e}"))?;
    serde_json::from_slice(&out.stdout).map_err(|_| format!("claude auth status said no JSON: {}", String::from_utf8_lossy(&out.stderr).trim()))
}

/// command is `claude` with exactly this environment.
pub fn command(claude: &Path, env: &[(String, String)], cwd: Option<&Path>) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(claude);
    c.env_clear().envs(env.iter().map(|(k, v)| (k, v))).stdin(Stdio::null()).kill_on_drop(true);
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    #[cfg(unix)]
    c.process_group(0);
    #[cfg(windows)]
    c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    c
}

/// mcp_config is the `--mcp-config` file's content: Thatch's server only.
pub fn mcp_config(url: &str, token: &str) -> Value {
    json!({"mcpServers": {SERVER: {
        "type": "http",
        "url": url,
        "headers": {"Authorization": format!("Bearer {token}")},
        "timeout": crate::auth::TOOL_TIMEOUT_MS
    }}})
}

/// How a session's CLI is started.
pub struct Launch<'a> {
    pub mcp_config: &'a Path,
    /// Thatch's tools that run without the CLI asking (they ask in the
    /// window themselves, where they must).
    pub allowed: &'a [String],
    /// Built-in tools the person turned on.
    pub builtin: &'a [String],
    /// A directory whose `.claude/skills/` holds the plugins' skills.
    pub skills_dir: Option<&'a Path>,
    pub append: &'a str,
    /// A new session's id, or a transcript to go on with.
    pub new_id: Option<&'a str>,
    pub resume: Option<&'a Path>,
    pub model: Option<&'a str>,
}

pub fn tool(name: &str) -> String {
    format!("mcp__{SERVER}__{name}")
}

/// args are the CLI's arguments for a session.
pub fn args(l: &Launch) -> Vec<String> {
    let mut a: Vec<String> = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages"].map(String::from).to_vec();
    a.extend(["--mcp-config".into(), l.mcp_config.to_string_lossy().into_owned(), "--strict-mcp-config".into()]);
    let mut builtin: Vec<String> = l.builtin.to_vec();
    if l.skills_dir.is_some() && !builtin.iter().any(|b| b == "Skill") {
        builtin.push("Skill".into());
    }
    a.extend(["--tools".into(), builtin.join(",")]);
    let mut allowed: Vec<String> = l.allowed.iter().map(|t| tool(t)).collect();
    if l.skills_dir.is_some() {
        allowed.push("Skill".into());
    }
    a.extend(["--allowedTools".into(), allowed.join(",")]);
    a.extend(["--permission-prompt-tool".into(), tool(crate::tools::PERMISSION), "--permission-mode".into(), "default".into()]);
    a.extend(["--setting-sources".into(), String::new(), "--settings".into(), json!({"disableAllHooks": true}).to_string()]);
    if let Some(d) = l.skills_dir {
        a.extend(["--add-dir".into(), d.to_string_lossy().into_owned()]);
    }
    a.extend(["--append-system-prompt".into(), l.append.into()]);
    if let Some(m) = l.model.filter(|m| !m.is_empty()) {
        a.extend(["--model".into(), m.into()]);
    }
    match (l.resume, l.new_id) {
        (Some(t), _) => a.extend(["--resume".into(), t.to_string_lossy().into_owned()]),
        (None, Some(id)) => a.extend(["--session-id".into(), id.into()]),
        (None, None) => {}
    }
    a
}

/// user_line is a user's turn for `--input-format stream-json`.
pub fn user_line(text: &str) -> String {
    let mut s = json!({"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": null}).to_string();
    s.push('\n');
    s
}

/// transcript finds a session's transcript in the config directory
/// (`projects/<encoded cwd>/<id>.jsonl`, docs: Agent SDK sessions).
pub fn transcript(config_dir: &Path, id: &str) -> Option<PathBuf> {
    if uuid::Uuid::parse_str(id).is_err() {
        return None;
    }
    let file = format!("{id}.jsonl");
    std::fs::read_dir(config_dir.join("projects")).ok()?.flatten().map(|d| d.path().join(&file)).find(|p| p.is_file())
}

/// kill_tree ends a process and every process it started.
pub fn kill_tree(pid: u32) {
    #[cfg(unix)]
    unsafe {
        // The child leads its own process group (command: process_group(0)).
        libc::killpg(pid as i32, libc::SIGTERM);
    }
    #[cfg(windows)]
    {
        let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

/// kill_tree_now is kill_tree's last word, for what did not end.
pub fn kill_tree_now(pid: u32) {
    #[cfg(unix)]
    unsafe {
        libc::killpg(pid as i32, libc::SIGKILL);
    }
    #[cfg(windows)]
    kill_tree(pid);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_the_documented_command_line() {
        let allowed = vec!["get".to_string(), "propose_change".to_string()];
        let a = args(&Launch {
            mcp_config: Path::new("/t/mcp.json"),
            allowed: &allowed,
            builtin: &[],
            skills_dir: None,
            append: "be good",
            new_id: Some("6f9619ff-8b86-d011-b42d-00cf4fc964ff"),
            resume: None,
            model: None,
        });
        let at = |f: &str| a.iter().position(|x| x == f).map(|i| a[i + 1].as_str());
        assert_eq!(a[0], "-p");
        assert_eq!(at("--input-format"), Some("stream-json"));
        assert_eq!(at("--output-format"), Some("stream-json"));
        assert!(a.contains(&"--verbose".into()) && a.contains(&"--strict-mcp-config".into()));
        assert_eq!(at("--mcp-config"), Some("/t/mcp.json"));
        assert_eq!(at("--tools"), Some(""), "no built-in tools");
        assert_eq!(at("--allowedTools"), Some("mcp__thatch__get,mcp__thatch__propose_change"));
        assert_eq!(at("--permission-prompt-tool"), Some("mcp__thatch__permission"));
        assert_eq!(at("--setting-sources"), Some(""));
        assert_eq!(at("--settings"), Some(r#"{"disableAllHooks":true}"#));
        assert_eq!(at("--session-id"), Some("6f9619ff-8b86-d011-b42d-00cf4fc964ff"));
        assert_eq!(at("--append-system-prompt"), Some("be good"));
        assert!(at("--add-dir").is_none() && at("--resume").is_none());

        let web = vec!["WebFetch".to_string()];
        let a = args(&Launch {
            mcp_config: Path::new("/t/mcp.json"),
            allowed: &allowed,
            builtin: &web,
            skills_dir: Some(Path::new("/t/skills")),
            append: "",
            new_id: None,
            resume: Some(Path::new("/c/projects/x/id.jsonl")),
            model: Some("sonnet"),
        });
        let at = |f: &str| a.iter().position(|x| x == f).map(|i| a[i + 1].as_str());
        assert_eq!(at("--tools"), Some("WebFetch,Skill"));
        assert_eq!(at("--allowedTools"), Some("mcp__thatch__get,mcp__thatch__propose_change,Skill"), "WebFetch still asks");
        assert_eq!(at("--add-dir"), Some("/t/skills"));
        assert_eq!(at("--resume"), Some("/c/projects/x/id.jsonl"));
        assert_eq!(at("--model"), Some("sonnet"));
    }

    #[test]
    fn writes_user_turns_and_the_mcp_config() {
        let l = user_line("why does \"web\" crash?");
        assert!(l.ends_with('\n') && l.matches('\n').count() == 1);
        let v: Value = serde_json::from_str(&l).unwrap();
        assert_eq!(v, json!({"type": "user", "message": {"role": "user", "content": "why does \"web\" crash?"}, "parent_tool_use_id": null}));
        let c = mcp_config("http://127.0.0.1:1/mcp", "tok");
        assert_eq!(c["mcpServers"]["thatch"]["type"], "http");
        assert_eq!(c["mcpServers"]["thatch"]["headers"]["Authorization"], "Bearer tok");
    }

    #[test]
    fn finds_transcripts_and_claude() {
        let d = tempfile::tempdir().unwrap();
        let id = "6f9619ff-8b86-d011-b42d-00cf4fc964ff";
        std::fs::create_dir_all(d.path().join("projects/-tmp-x")).unwrap();
        std::fs::write(d.path().join(format!("projects/-tmp-x/{id}.jsonl")), "{}").unwrap();
        assert_eq!(transcript(d.path(), id), Some(d.path().join(format!("projects/-tmp-x/{id}.jsonl"))));
        assert_eq!(transcript(d.path(), "../../etc/passwd"), None);
        assert_eq!(transcript(d.path(), "6f9619ff-8b86-d011-b42d-00cf4fc96400"), None);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let bin = d.path().join("home/.local/bin");
            std::fs::create_dir_all(&bin).unwrap();
            std::fs::write(bin.join("claude"), "#!/bin/sh\n").unwrap();
            std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
            let mut env = Env::new(Os::Unix);
            env.set("PATH", "/nonexistent");
            assert!(find(&env).is_none());
            env.set("HOME", &d.path().join("home").to_string_lossy());
            assert_eq!(find(&env), Some(bin.join("claude")));
            env.set("PATH", &bin.to_string_lossy());
            assert_eq!(find(&env), Some(bin.join("claude")));
        }
        assert!(missing().contains(INSTALL_URL));
    }
}
