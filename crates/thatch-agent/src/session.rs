// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! A session: one window's Claude Agent (ADR 0012). It holds
//!
//! - the MCP server, whose tools reach the window's cluster and no other;
//! - the approval queue and the audit;
//! - a temporary directory of its own: the CLI's working directory (empty),
//!   the `--mcp-config` file (readable by the person only), and the
//!   plugins' skills; removed when the session ends;
//! - the `claude` process, started with the session's credentials and
//!   checked to use them.
//!
//! Everything it has to tell the window is an [`AgentEvent`]; the window's
//! page may load again, and then gets what happened so far.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::approvals::{Approvals, Decision, Pending, QueueEvent};
use crate::audit::{Audit, Entry};
use crate::auth::{Credentials, check_init, check_status, child_env};
use crate::claude;
use crate::cluster::{BoxFut, Cluster};
use crate::http::Server;
use crate::mcp::Host;
use crate::plugins::{ActivePlugin, ToolDef};
use crate::skills::{Loaded, SkillText};
use crate::tools::{Answer, Toolbox};

/// Events kept for a page that loads again.
const HISTORY: usize = 4000;

/// What a session tells the window.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AgentEvent {
    /// `starting`, `ready` (waits for the person), `busy`, `stopped` or
    /// `error`, with a message.
    Status { state: String, message: String },
    /// What the session is: its id, its skills, its tools, the plugins.
    Info { info: Value },
    /// A message of the CLI's stream, as it sent it.
    Claude { message: Value },
    /// What the person wrote, as they wrote it.
    User { text: String },
    Approval { item: Pending },
    Resolved { id: String, outcome: String },
    Audit { entry: Entry },
    Stderr { text: String },
}

type Sink = Arc<dyn Fn(AgentEvent) + Send + Sync>;

pub struct SessionOptions {
    pub claude: PathBuf,
    /// Thatch's own config directory for the CLI (auth.rs).
    pub config_dir: PathBuf,
    /// Where the session's temporary directory goes; the system's by
    /// default.
    pub temp_root: Option<PathBuf>,
    /// The login shell's environment.
    pub base_env: Vec<(String, String)>,
    pub credentials: Credentials,
    pub context: String,
    pub namespace: String,
    pub read_only: bool,
    pub writes: bool,
    /// Built-in tools the person turned on deliberately (WebFetch, …).
    pub builtin: Vec<String>,
    pub plugins: Vec<ActivePlugin>,
    pub skills: Vec<SkillText>,
    /// A session id to go on with.
    pub resume: Option<String>,
    pub model: Option<String>,
}

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Proc {
    pid: u32,
    stdin: tokio::process::ChildStdin,
}

struct Inner {
    opts: SessionOptions,
    tools: Arc<Toolbox>,
    audit: Audit,
    server: Server,
    dir: TempDir,
    skills: Vec<Loaded>,
    session_id: Mutex<String>,
    proc: tokio::sync::Mutex<Option<Proc>>,
    history: Mutex<Vec<AgentEvent>>,
    sink: Mutex<Option<Sink>>,
    stopped: Mutex<bool>,
    env: Vec<(String, String)>,
}

/// A session. Cloning it is cheap.
#[derive(Clone)]
pub struct Session {
    inner: Arc<Inner>,
}

/// The server's face to the CLI: the tools, each call audited.
struct Served {
    tools: Arc<Toolbox>,
    audit: Audit,
    emit: Arc<dyn Fn(AgentEvent) + Send + Sync>,
    instructions: String,
}

impl Host for Served {
    fn tools(&self) -> Vec<ToolDef> {
        self.tools.list()
    }
    fn call<'a>(&'a self, name: &'a str, args: &'a Value, via: &'a str) -> BoxFut<'a, Answer> {
        Box::pin(async move {
            let t = Instant::now();
            let a = self.tools.call(name, args).await;
            let tool = if via == "panel" { name.to_string() } else { format!("{name} (from the terminal)") };
            let e = self.audit.record(&tool, args, &a.text, a.is_error, t.elapsed().as_millis() as u64);
            (self.emit)(AgentEvent::Audit { entry: e });
            a
        })
    }
    fn instructions(&self) -> String {
        self.instructions.clone()
    }
}

fn private_file(path: &Path, text: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write as _;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
        f.write_all(text.as_bytes())
    }
    #[cfg(not(unix))]
    std::fs::write(path, text)
}

impl Session {
    /// start makes the session and starts `claude`. The events go to the
    /// sink from the first one on.
    pub async fn start(opts: SessionOptions, cluster: Arc<dyn Cluster>, sink: Sink) -> Result<Session, String> {
        let root = opts.temp_root.clone().unwrap_or_else(std::env::temp_dir);
        let dir = TempDir(root.join(format!("thatch-claude-{}", uuid::Uuid::new_v4().simple())));
        let work = dir.0.join("work");
        std::fs::create_dir_all(&work).map_err(|e| format!("cannot make the session's directory: {e}"))?;
        std::fs::create_dir_all(&opts.config_dir).map_err(|e| format!("cannot make Thatch's config directory for Claude: {e}"))?;
        let skills_dir = dir.0.join("skills");
        let skills = if opts.skills.is_empty() { Vec::new() } else { crate::skills::write(&skills_dir, &opts.skills).map_err(|e| format!("cannot write the skills: {e}"))? };

        let history: Mutex<Vec<AgentEvent>> = Mutex::default();
        let sink_cell: Mutex<Option<Sink>> = Mutex::new(Some(sink));
        // The queue and the server tell the session, which tells the window;
        // the session is made after them, so they reach it by a cell.
        let cell: Arc<Mutex<Option<std::sync::Weak<Inner>>>> = Arc::default();
        let emit: Arc<dyn Fn(AgentEvent) + Send + Sync> = {
            let cell = cell.clone();
            Arc::new(move |e| {
                if let Some(i) = cell.lock().unwrap().as_ref().and_then(std::sync::Weak::upgrade) {
                    Session { inner: i }.emit(e);
                }
            })
        };
        let q = {
            let emit = emit.clone();
            Approvals::new(Arc::new(move |e: QueueEvent| {
                emit(match e {
                    QueueEvent::Approval { item } => AgentEvent::Approval { item },
                    QueueEvent::Resolved { id, outcome } => AgentEvent::Resolved { id, outcome },
                })
            }))
        };
        let tools = Arc::new(Toolbox::new(
            cluster,
            &opts.context,
            &opts.namespace,
            opts.read_only,
            opts.writes,
            opts.plugins.clone(),
            (!skills.is_empty()).then(|| skills_dir.clone()),
            skills.clone(),
            q,
        ));
        let audit = Audit::default();
        let facts = crate::prompt::Facts {
            context: &opts.context,
            namespace: &opts.namespace,
            read_only: opts.read_only,
            writes: opts.writes,
            plugins: &opts.plugins,
            skills: &skills,
            builtin: &opts.builtin,
        };
        let append = crate::prompt::append(&facts);
        let served = Arc::new(Served { tools: tools.clone(), audit: audit.clone(), emit: emit.clone(), instructions: append.clone() });
        let server = Server::start(served).await.map_err(|e| format!("cannot start Thatch's MCP server: {e}"))?;
        let token = server.token("panel");
        let mcp = dir.0.join("mcp.json");
        private_file(&mcp, &claude::mcp_config(&server.url(), &token).to_string()).map_err(|e| format!("cannot write the MCP config: {e}"))?;

        let env = child_env(opts.base_env.iter().map(|(k, v)| (k.as_str(), v.as_str())), &opts.credentials, &opts.config_dir);
        let resume = opts.resume.as_deref().and_then(|id| claude::transcript(&opts.config_dir, id).map(|t| (id.to_string(), t)));
        let session_id = resume.as_ref().map(|(id, _)| id.clone()).unwrap_or_else(|| uuid::Uuid::new_v4().hyphenated().to_string());

        let inner = Arc::new(Inner {
            tools,
            audit,
            server,
            dir,
            skills,
            session_id: Mutex::new(session_id.clone()),
            proc: tokio::sync::Mutex::new(None),
            history,
            sink: sink_cell,
            stopped: Mutex::new(false),
            env,
            opts,
        });
        *cell.lock().unwrap() = Some(Arc::downgrade(&inner));
        let s = Session { inner };
        s.status("starting", "Starting Claude…");
        s.emit(AgentEvent::Info { info: s.info() });

        // The CLI must report exactly the credentials it is given.
        let st = claude::auth_status(&s.inner.opts.claude, &s.inner.env, &work).await;
        if let Err(e) = st.and_then(|v| check_status(&v, &s.inner.opts.credentials, &s.inner.opts.config_dir)) {
            s.fail(&e).await;
            return Err(e);
        }
        let allowed: Vec<String> = s.inner.tools.list().into_iter().map(|t| t.name).filter(|n| n != crate::tools::PERMISSION).collect();
        let launch = claude::Launch {
            mcp_config: &mcp,
            allowed: &allowed,
            builtin: &s.inner.opts.builtin,
            skills_dir: (!s.inner.skills.is_empty()).then_some(skills_dir.as_path()),
            append: &append,
            new_id: resume.is_none().then_some(session_id.as_str()),
            resume: resume.as_ref().map(|(_, t)| t.as_path()),
            model: s.inner.opts.model.as_deref(),
        };
        let mut cmd = claude::command(&s.inner.opts.claude, &s.inner.env, Some(&work));
        cmd.args(claude::args(&launch)).stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let m = format!("{} cannot be started: {e}", s.inner.opts.claude.display());
                s.fail(&m).await;
                return Err(m);
            }
        };
        let pid = child.id().unwrap_or(0);
        let (Some(stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            return Err("the CLI's pipes are missing".into());
        };
        *s.inner.proc.lock().await = Some(Proc { pid, stdin });

        let s2 = s.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                if !l.trim().is_empty() {
                    s2.emit(AgentEvent::Stderr { text: l });
                }
            }
        });
        let s2 = s.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            let mut checked = false;
            while let Ok(Some(l)) = lines.next_line().await {
                let Ok(msg) = serde_json::from_str::<Value>(&l) else {
                    s2.emit(AgentEvent::Stderr { text: l });
                    continue;
                };
                if msg["type"] == "system" && msg["subtype"] == "init" {
                    // Before anything of the session is shown: its
                    // credentials, and Thatch's server.
                    let thatch = msg["mcp_servers"].as_array().into_iter().flatten().find(|m| m["name"] == claude::SERVER).map(|m| m["status"].as_str().unwrap_or("").to_string());
                    let bad = check_init(&msg, &s2.inner.opts.credentials).err().or_else(|| match thatch.as_deref() {
                        Some("connected") => None,
                        other => Some(format!("the CLI did not connect to Thatch's MCP server ({})", other.unwrap_or("not listed"))),
                    });
                    if let Some(e) = bad {
                        s2.fail(&e).await;
                        return;
                    }
                    checked = true;
                    if let Some(id) = msg["session_id"].as_str() {
                        *s2.inner.session_id.lock().unwrap() = id.to_string();
                    }
                    s2.emit(AgentEvent::Claude { message: msg });
                    s2.emit(AgentEvent::Info { info: s2.info() });
                    continue;
                }
                if !checked {
                    // Nothing before init is shown but the CLI's own notes.
                    if msg["type"] == "system" {
                        continue;
                    }
                    s2.fail("the CLI answered before it said how it signs in; Thatch stopped it").await;
                    return;
                }
                let done = msg["type"] == "result";
                s2.emit(AgentEvent::Claude { message: msg });
                if done {
                    s2.status("ready", "");
                }
            }
            let code = child.wait().await.ok().and_then(|s| s.code());
            if !*s2.inner.stopped.lock().unwrap() {
                *s2.inner.stopped.lock().unwrap() = true;
                s2.inner.tools.approvals.close();
                s2.inner.server.stop();
                s2.status(if code == Some(0) { "stopped" } else { "error" }, &format!("Claude ended{}.", code.map(|c| format!(" (exit code {c})")).unwrap_or_default()));
            }
        });
        s.status("ready", "");
        Ok(s)
    }

    fn emit(&self, e: AgentEvent) {
        {
            let mut h = self.inner.history.lock().unwrap();
            // Partial messages are only for the moment: a page that loads
            // again gets the whole ones.
            let transient = matches!(&e, AgentEvent::Claude { message } if message["type"] == "stream_event");
            if !transient {
                h.push(e.clone());
                if h.len() > HISTORY {
                    let n = h.len() - HISTORY;
                    h.drain(..n);
                }
            }
        }
        let sink = self.inner.sink.lock().unwrap().clone();
        if let Some(s) = sink {
            s(e);
        }
    }

    fn status(&self, state: &str, message: &str) {
        self.emit(AgentEvent::Status { state: state.into(), message: message.into() });
    }

    async fn fail(&self, why: &str) {
        self.status("error", why);
        self.stop_quietly().await;
    }

    /// attach gives the session's events to another sink (a page that
    /// loaded again): first what happened so far, then what comes.
    pub fn attach(&self, sink: Sink) {
        let past = self.inner.history.lock().unwrap().clone();
        for e in past {
            sink(e);
        }
        *self.inner.sink.lock().unwrap() = Some(sink);
    }

    pub fn detach(&self) {
        *self.inner.sink.lock().unwrap() = None;
    }

    pub fn context(&self) -> &str {
        &self.inner.opts.context
    }

    pub fn session_id(&self) -> String {
        self.inner.session_id.lock().unwrap().clone()
    }

    pub fn is_stopped(&self) -> bool {
        *self.inner.stopped.lock().unwrap()
    }

    /// info is what the panel shows of the session.
    pub fn info(&self) -> Value {
        let o = &self.inner.opts;
        json!({
            "sessionId": self.session_id(),
            "context": o.context,
            "namespace": o.namespace,
            "readOnly": o.read_only,
            "writes": o.writes,
            "credentials": match &o.credentials { Credentials::ApiKey(_) => json!({"kind": "apiKey"}), Credentials::Cloud(p) => json!({"kind": "cloud", "provider": p, "label": p.label()}) },
            "skills": self.inner.skills,
            "plugins": o.plugins.iter().map(|p| json!({"id": p.id, "name": p.name, "runs": p.runs})).collect::<Vec<_>>(),
            "tools": self.inner.tools.list().iter().map(|t| &t.name).collect::<Vec<_>>(),
            "builtin": o.builtin,
            "terminal": self.inner.server.has("terminal"),
        })
    }

    /// send writes the person's turn to the CLI.
    pub async fn send(&self, text: &str) -> Result<(), String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("nothing to send".into());
        }
        let mut g = self.inner.proc.lock().await;
        let p = g.as_mut().ok_or("the session has ended")?;
        p.stdin.write_all(claude::user_line(text).as_bytes()).await.map_err(|e| format!("Claude does not listen: {e}"))?;
        p.stdin.flush().await.map_err(|e| e.to_string())?;
        drop(g);
        self.emit(AgentEvent::User { text: text.into() });
        self.status("busy", "");
        Ok(())
    }

    /// decide is the person's answer to a card.
    pub fn decide(&self, id: &str, d: Decision) -> Result<(), String> {
        self.inner.tools.approvals.decide(id, d)
    }

    pub fn pending(&self) -> Vec<Pending> {
        self.inner.tools.approvals.pending()
    }

    pub fn audit(&self) -> Vec<Entry> {
        self.inner.audit.entries()
    }

    /// terminal gives a token for the person's own Claude Code, and the
    /// command that adds this server to it: its tools reach this window's
    /// cluster, and its proposals land in this window.
    pub fn terminal(&self) -> Value {
        let token = self.inner.server.token("terminal");
        let url = self.inner.server.url();
        let name = format!("thatch-{}", self.inner.opts.context.chars().map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' }).collect::<String>());
        let name: String = name.chars().take(40).collect();
        self.emit(AgentEvent::Info { info: self.info() });
        json!({
            "url": url,
            "token": token,
            "name": name,
            "command": format!("claude mcp add --transport http {name} {url} --header \"Authorization: Bearer {token}\""),
        })
    }

    pub fn revoke_terminal(&self) {
        self.inner.server.revoke("terminal");
        self.emit(AgentEvent::Info { info: self.info() });
    }

    async fn stop_quietly(&self) {
        {
            let mut s = self.inner.stopped.lock().unwrap();
            if *s {
                return;
            }
            *s = true;
        }
        self.inner.tools.approvals.close();
        self.inner.server.stop();
        if let Some(p) = self.inner.proc.lock().await.take() {
            drop(p.stdin);
            if p.pid != 0 {
                claude::kill_tree(p.pid);
                let pid = p.pid;
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    claude::kill_tree_now(pid);
                });
            }
        }
    }

    /// stop ends the session: the open cards, the server, the process and
    /// all it started. Its transcript stays, so that it can be resumed.
    pub async fn stop(&self) {
        let was = self.is_stopped();
        self.stop_quietly().await;
        if !was {
            self.status("stopped", "Stopped. It can be resumed.");
        }
    }

    /// dir is the session's temporary directory.
    pub fn dir(&self) -> &Path {
        &self.inner.dir.0
    }
}

#[cfg(all(test, unix))]
mod tests {
    //! The session against a fake `claude`: a script that answers `auth
    //! status`, writes its arguments and environment down, and plays a
    //! recorded stream, calling Thatch's MCP server as the CLI would.

    use std::os::unix::fs::PermissionsExt;

    use super::*;
    use crate::cluster::fake::FakeCluster;

    const FAKE: &str = r#"#!/bin/sh
dir="$(dirname "$0")"
if [ "$1" = "auth" ]; then
  if [ -n "$FAKE_AUTH" ]; then echo "$FAKE_AUTH"; else
    echo "{\"authMethod\":\"api_key\",\"apiKeySource\":\"ANTHROPIC_API_KEY\",\"configDirectory\":\"$CLAUDE_CONFIG_DIR\"}"; fi
  exit 0
fi
printf '%s\n' "$@" > "$dir/args.txt"
env > "$dir/env.txt"
pwd > "$dir/cwd.txt"
# The MCP server's url and token, from the --mcp-config file.
while [ $# -gt 0 ]; do [ "$1" = "--mcp-config" ] && cfg="$2"; shift; done
url=$(sed 's/.*"url":"\([^"]*\)".*/\1/' "$cfg")
tok=$(sed 's/.*Bearer \([^"]*\)".*/\1/' "$cfg")
src="${FAKE_SOURCE:-ANTHROPIC_API_KEY}"
echo '{"type":"system","subtype":"hook_started"}'
echo "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"6f9619ff-8b86-d011-b42d-00cf4fc964ff\",\"apiKeySource\":\"$src\",\"tools\":[\"mcp__thatch__get\"],\"mcp_servers\":[{\"name\":\"thatch\",\"status\":\"connected\"}]}"
read line
echo "$line" > "$dir/stdin.txt"
curl -s -X POST "$url" -H "Authorization: Bearer $tok" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get","arguments":{"kind":"Secret","name":"db","namespace":"e2e6"}}}' > "$dir/tool.json"
echo '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"It "}}}'
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"It is fine."}]}}'
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0.0123,"usage":{"input_tokens":10,"output_tokens":5}}'
sleep 30 &
echo $! > "$dir/child.pid"
wait
"#;

    struct Rig {
        dir: tempfile::TempDir,
        events: Arc<Mutex<Vec<AgentEvent>>>,
    }

    fn rig() -> Rig {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("claude"), FAKE).unwrap();
        std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
        Rig { dir, events: Arc::default() }
    }

    fn opts(r: &Rig, extra: &[(&str, &str)], skills: Vec<SkillText>) -> SessionOptions {
        let mut base: Vec<(String, String)> = vec![
            ("PATH".into(), std::env::var("PATH").unwrap_or_default()),
            ("HOME".into(), r.dir.path().join("home").to_string_lossy().into()),
            ("ANTHROPIC_AUTH_TOKEN".into(), "from-the-shell".into()),
            ("CLAUDE_CODE_OAUTH_TOKEN".into(), "from-the-shell".into()),
        ];
        base.extend(extra.iter().map(|(k, v)| (k.to_string(), v.to_string())));
        SessionOptions {
            claude: r.dir.path().join("bin/claude"),
            config_dir: r.dir.path().join("config"),
            temp_root: Some(r.dir.path().join("tmp")),
            base_env: base,
            credentials: Credentials::ApiKey("sk-ant-test".into()),
            context: "kind-e2e".into(),
            namespace: "e2e6".into(),
            read_only: false,
            writes: true,
            builtin: vec![],
            plugins: vec![crate::plugins::tests::feos()],
            skills,
            resume: None,
            model: None,
        }
    }

    fn cluster() -> Arc<FakeCluster> {
        let c = Arc::new(FakeCluster::default().with_discovery());
        c.on("GET", "/api/v1/namespaces/e2e6/secrets/db", 200, json!({"kind": "Secret", "metadata": {"name": "db"}, "data": {"pw": "c2VjcmV0"}}));
        c
    }

    fn sink(r: &Rig) -> Sink {
        let ev = r.events.clone();
        Arc::new(move |e| ev.lock().unwrap().push(e))
    }

    async fn until(r: &Rig, what: impl Fn(&[AgentEvent]) -> bool) {
        tokio::time::timeout(std::time::Duration::from_secs(20), async {
            while !what(&r.events.lock().unwrap()) {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("waited in vain; events: {:#?}", r.events.lock().unwrap()));
    }

    fn feos_skill() -> SkillText {
        SkillText { plugin: "maltej.feos".into(), name: "feos".into(), description: "Operate FeOS sandboxes.".into(), files: vec![("SKILL.md".into(), "---\nname: feos\ndescription: Operate FeOS sandboxes.\n---\n".into())] }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn runs_a_turn_with_the_fake_cli() {
        let r = rig();
        let s = Session::start(opts(&r, &[], vec![feos_skill()]), cluster(), sink(&r)).await.unwrap();
        let dir = s.dir().to_path_buf();
        assert!(dir.starts_with(r.dir.path().join("tmp")));
        assert_eq!(std::fs::metadata(dir.join("mcp.json")).unwrap().permissions().mode() & 0o777, 0o600);
        until(&r, |e| e.iter().any(|e| matches!(e, AgentEvent::Claude { message } if message["subtype"] == "init"))).await;
        s.send("why does web crash?").await.unwrap();
        until(&r, |e| e.iter().any(|e| matches!(e, AgentEvent::Claude { message } if message["type"] == "result"))).await;

        let bin = r.dir.path().join("bin");
        let args = std::fs::read_to_string(bin.join("args.txt")).unwrap();
        assert!(args.contains("--strict-mcp-config") && args.contains("mcp__thatch__permission") && args.contains("--session-id"));
        assert!(args.contains(&format!("{}/skills", dir.display())), "the skills' directory is added");
        let env = std::fs::read_to_string(bin.join("env.txt")).unwrap();
        assert!(env.contains("ANTHROPIC_API_KEY=sk-ant-test"));
        assert!(!env.contains("from-the-shell"), "no other credential: {env}");
        assert!(env.contains(&format!("CLAUDE_CONFIG_DIR={}", r.dir.path().join("config").display())));
        // canonical: on macOS the temporary directory is /var, a link to /private/var
        let cwd = std::fs::canonicalize(std::fs::read_to_string(bin.join("cwd.txt")).unwrap().trim()).unwrap();
        assert_eq!(cwd, std::fs::canonicalize(dir.join("work")).unwrap());
        let stdin: Value = serde_json::from_str(&std::fs::read_to_string(bin.join("stdin.txt")).unwrap()).unwrap();
        assert_eq!(stdin["message"]["content"], "why does web crash?");

        // The tool call went through Thatch's server, without the value.
        let tool = std::fs::read_to_string(bin.join("tool.json")).unwrap();
        assert!(tool.contains("pw") && !tool.contains("c2VjcmV0"), "{tool}");
        assert!(s.audit().iter().any(|e| e.tool == "get" && !e.is_error));

        // The session's directory holds exactly the skills, and only it is
        // written besides the config directory.
        let mut files: Vec<String> = Vec::new();
        fn walk(d: &Path, base: &Path, out: &mut Vec<String>) {
            for e in std::fs::read_dir(d).unwrap().flatten() {
                if e.file_type().unwrap().is_dir() { walk(&e.path(), base, out) } else { out.push(e.path().strip_prefix(base).unwrap().to_string_lossy().into()) }
            }
        }
        walk(&dir, &dir, &mut files);
        files.sort();
        assert_eq!(files, ["mcp.json", "skills/.claude/skills/feos/SKILL.md"]);
        let info = s.info();
        assert_eq!(info["skills"][0]["name"], "feos");
        assert!(!r.dir.path().join("home").exists(), "nothing in the person's home");

        // Stopping ends the process's tree and removes the directory with
        // the session.
        let child: i32 = std::fs::read_to_string(bin.join("child.pid")).unwrap().trim().parse().unwrap();
        s.stop().await;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert_ne!(unsafe { libc::kill(child, 0) }, 0, "the CLI's own child is gone");
        until(&r, |e| e.iter().any(|e| matches!(e, AgentEvent::Status { state, .. } if state == "stopped"))).await;
        drop(s);
        for _ in 0..100 {
            if !dir.exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        assert!(!dir.exists(), "the session's directory is removed");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_session_that_reports_another_sign_in_is_stopped() {
        let r = rig();
        let s = Session::start(opts(&r, &[("FAKE_SOURCE", "/login managed key")], vec![]), cluster(), sink(&r)).await.unwrap();
        until(&r, |e| e.iter().any(|e| matches!(e, AgentEvent::Status { state, message } if state == "error" && message.contains("/login managed key")))).await;
        assert!(s.is_stopped());
        assert!(!r.events.lock().unwrap().iter().any(|e| matches!(e, AgentEvent::Claude { .. })), "nothing of it is shown");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_cli_that_reports_a_subscription_is_not_started() {
        let r = rig();
        let e = Session::start(opts(&r, &[("FAKE_AUTH", r#"{"authMethod":"claude.ai","configDirectory":"x"}"#)], vec![]), cluster(), sink(&r)).await.err().unwrap();
        assert!(e.contains("config directory") || e.contains("claude.ai"), "{e}");
        assert!(!r.dir.path().join("bin/args.txt").exists(), "never started for a turn");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_page_that_loads_again_gets_what_happened() {
        let r = rig();
        let s = Session::start(opts(&r, &[], vec![]), cluster(), sink(&r)).await.unwrap();
        until(&r, |e| e.iter().any(|e| matches!(e, AgentEvent::Claude { message } if message["subtype"] == "init"))).await;
        let again: Arc<Mutex<Vec<AgentEvent>>> = Arc::default();
        let a2 = again.clone();
        s.attach(Arc::new(move |e| a2.lock().unwrap().push(e)));
        assert!(again.lock().unwrap().iter().any(|e| matches!(e, AgentEvent::Claude { message } if message["subtype"] == "init")));
        let t = s.terminal();
        assert!(t["command"].as_str().unwrap().starts_with("claude mcp add --transport http thatch-kind-e2e http://127.0.0.1:"));
        assert_eq!(s.info()["terminal"], true);
        s.revoke_terminal();
        assert_eq!(s.info()["terminal"], false);
        s.stop().await;
    }
}
