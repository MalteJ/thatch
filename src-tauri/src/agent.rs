// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Hook up Claude (ADR 0012): the commands of the Claude Agent panel and
//! its setup. What a session does is crates/thatch-agent; here it is tied
//! to the app: a session per window, bound to the window's context, whose
//! cluster it reaches through the window's binding (ADR 0002), and ended
//! when the window switches or goes away.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde::Serialize;
use serde_json::{Value, json};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State, Webview};
use thatch_agent::auth::{Credentials, Provider, check_status, child_env, cloud_in};
use thatch_agent::cluster::{BoxFut, Cluster};
use thatch_agent::plugins::ActivePlugin;
use thatch_agent::skills::SkillText;
use thatch_agent::store::{KEY_ID, Patch, Settings};
use thatch_agent::{AgentEvent, Decision, Session, SessionOptions};
use thatch_kube::{KubeRequest, KubeResponse};

use crate::state::AppState;

type Res<T> = Result<T, String>;

/// The sessions, by window label.
#[derive(Default)]
pub struct Agents {
    sessions: Mutex<HashMap<String, Session>>,
}

impl Agents {
    fn get(&self, label: &str) -> Option<Session> {
        self.sessions.lock().unwrap().get(label).cloned()
    }
}

/// forget stops a window's session: the window went away, or switched to
/// another context.
pub fn forget<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let s = app.try_state::<Agents>().and_then(|a| a.sessions.lock().unwrap().remove(label));
    if let Some(s) = s {
        tauri::async_runtime::spawn(async move { s.stop().await });
    }
}

fn data_dir(state: &AppState) -> std::path::PathBuf {
    let p = state.plugins();
    p.dir().parent().unwrap_or(p.dir()).to_path_buf()
}

/// The session's cluster: the window's, through its binding. A request
/// made after the window switched is refused; in a context marked
/// read-only since, only reads and access reviews pass.
struct WindowCluster<R: Runtime> {
    app: AppHandle<R>,
    label: String,
    context: String,
}

fn is_review(path: &str) -> bool {
    matches!(path, "/apis/authentication.k8s.io/v1/selfsubjectreviews" | "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews")
}

impl<R: Runtime> Cluster for WindowCluster<R> {
    fn request(&self, req: KubeRequest) -> BoxFut<'_, KubeResponse> {
        Box::pin(async move {
            let st = self.app.state::<AppState>();
            let (context, generation) = match st.current(&self.label) {
                Ok(c) => c,
                Err(e) => return KubeResponse::status(409, "Conflict", &format!("The window has no cluster now: {e}")),
            };
            if context != self.context {
                return KubeResponse::status(409, "Conflict", "The window shows another context now; this session has ended.");
            }
            let kube = st.kube().await;
            let read_only = kube.state().contexts.iter().any(|c| c.name == context && c.read_only);
            let method = req.method.as_deref().unwrap_or("GET").to_ascii_uppercase();
            if read_only && method != "GET" && !(method == "POST" && is_review(&req.path)) {
                return KubeResponse::status(403, "Forbidden", thatch_agent::propose::READ_ONLY);
            }
            let sink = st.exec_sink(&self.label, generation);
            kube.request(&context, &req, &sink).await
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    claude: Option<Value>,
    missing: Option<String>,
    install_url: &'static str,
    mode: Option<String>,
    has_key: bool,
    /// A cloud provider the login shell's environment sets up.
    cloud: Option<Value>,
    encryption: bool,
    settings: Settings,
    builtin_choices: &'static [&'static str],
    /// The calling window's context, and its choices, if it has one.
    context: Option<Value>,
}

fn provider_json(p: Provider) -> Value {
    json!({"provider": p, "label": p.label()})
}

fn credentials(state: &AppState, kube: &thatch_kube::Kube) -> Res<Credentials> {
    let s = Settings::load(&data_dir(state));
    match s.mode.as_deref() {
        Some("apiKey") => kube.unseal_secret(KEY_ID).map(Credentials::ApiKey).ok_or_else(|| "No API key is kept: enter one in Hook up Claude.".to_string()),
        Some("cloud") => {
            let found = cloud_in(kube.env().iter());
            match (s.provider.or(found), found) {
                (Some(p), Some(f)) if p == f => Ok(Credentials::Cloud(p)),
                (Some(p), _) => Err(format!("{} is not set up in your login shell's environment ({}=1).", p.label(), p.env_var())),
                (None, _) => Err("No cloud provider is set up in your login shell's environment.".into()),
            }
        }
        _ => Err("Claude is not hooked up yet: open Hook up Claude.".into()),
    }
}

#[tauri::command]
pub async fn agent_status<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Res<Status> {
    let kube = state.kube().await;
    let path = thatch_agent::claude::find(kube.env());
    let claude = match &path {
        Some(p) => {
            let env: Vec<(String, String)> = kube.env().iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
            let v = thatch_agent::claude::version(p, &env).await;
            Some(json!({"path": p, "version": v.as_ref().ok(), "error": v.err()}))
        }
        None => None,
    };
    let settings = Settings::load(&data_dir(&state));
    let context = state.current(webview.label()).ok().map(|(c, _)| {
        let ro = kube.state().contexts.iter().any(|x| x.name == c && x.read_only);
        json!({"name": c, "readOnly": ro, "choice": settings.choice(&c)})
    });
    Ok(Status {
        claude,
        missing: path.is_none().then(thatch_agent::claude::missing),
        install_url: thatch_agent::claude::INSTALL_URL,
        mode: settings.mode.clone(),
        has_key: kube.unseal_secret(KEY_ID).is_some(),
        cloud: cloud_in(kube.env().iter()).map(provider_json),
        encryption: kube.encryption(),
        settings,
        builtin_choices: thatch_agent::store::BUILTIN_CHOICES,
        context,
    })
}

/// agent_set_key keeps the API key in the system's keychain (the vault),
/// and makes it the way Claude signs in.
#[tauri::command]
pub async fn agent_set_key(state: State<'_, AppState>, key: String) -> Res<()> {
    let key = key.trim();
    if key.len() < 20 || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("This does not look like an API key.".into());
    }
    state.kube().await.seal_secret(KEY_ID, key)?;
    let dir = data_dir(&state);
    let mut s = Settings::load(&dir);
    s.mode = Some("apiKey".into());
    s.save(&dir)
}

#[tauri::command]
pub async fn agent_forget_key(state: State<'_, AppState>) -> Res<()> {
    state.kube().await.remove_secret(KEY_ID)?;
    let dir = data_dir(&state);
    let mut s = Settings::load(&dir);
    if s.mode.as_deref() == Some("apiKey") {
        s.mode = None;
    }
    s.save(&dir)
}

#[tauri::command]
pub async fn agent_settings_set(state: State<'_, AppState>, patch: Patch) -> Res<Settings> {
    let dir = data_dir(&state);
    let mut s = Settings::load(&dir);
    s.apply(patch)?;
    s.save(&dir)?;
    Ok(s)
}

/// agent_check checks the credentials: an API key with one request that
/// costs nothing (the Models API); a cloud provider with what the CLI
/// reports, in the session's environment.
#[tauri::command]
pub async fn agent_check(state: State<'_, AppState>) -> Res<Value> {
    let kube = state.kube().await;
    let creds = credentials(&state, kube)?;
    match &creds {
        Credentials::ApiKey(key) => {
            let client = reqwest::Client::builder().user_agent("Thatch").timeout(std::time::Duration::from_secs(20)).build().map_err(|e| e.to_string())?;
            let r = client
                .get("https://api.anthropic.com/v1/models?limit=1")
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01")
                .send()
                .await
                .map_err(|e| format!("Anthropic's API cannot be reached: {e}"))?;
            match r.status().as_u16() {
                200 => Ok(json!({"ok": true, "message": "The API key works."})),
                401 | 403 => Ok(json!({"ok": false, "message": "Anthropic's API refuses this key."})),
                s => Ok(json!({"ok": false, "message": format!("Anthropic's API answered {s}.")})),
            }
        }
        Credentials::Cloud(p) => {
            let claude = thatch_agent::claude::find(kube.env()).ok_or_else(thatch_agent::claude::missing)?;
            let cfg = Settings::config_dir(&data_dir(&state));
            std::fs::create_dir_all(&cfg).map_err(|e| e.to_string())?;
            let env = child_env(kube.env().iter(), &creds, &cfg);
            let v = thatch_agent::claude::auth_status(&claude, &env, &cfg).await?;
            match check_status(&v, &creds, &cfg) {
                Ok(()) => Ok(json!({"ok": true, "message": format!("The CLI signs in with {}.", p.label())})),
                Err(e) => Ok(json!({"ok": false, "message": e})),
            }
        }
    }
}

/// active_plugins are the plugins the window's cluster activates, and
/// whether each may run (as plugin_host's may_run decides it).
async fn active_plugins(state: &AppState, label: &str) -> Res<Vec<ActivePlugin>> {
    let served = crate::plugin_host::served_groups(state, label).await?;
    let kube = state.kube().await;
    let plugins = state.plugins();
    let list = tauri::async_runtime::spawn_blocking(move || plugins.list()).await.map_err(|e| e.to_string())?;
    Ok(list
        .into_iter()
        .filter(|m| m.problems.is_empty() && thatch_plugins::skills::applies(&m.manifest, &served))
        .map(|m| {
            let (granted, pending) = crate::plugin_host::grant_of(state, &m);
            let runs = kube.plugin_enabled(&m.id) && granted.is_some() && pending.is_empty();
            ActivePlugin { name: m.manifest["name"].as_str().unwrap_or(&m.id).to_string(), id: m.id, version: m.version, manifest: m.manifest, runs }
        })
        .collect())
}

fn sink(ch: Channel<AgentEvent>) -> Arc<dyn Fn(AgentEvent) + Send + Sync> {
    Arc::new(move |e| {
        let _ = ch.send(e);
    })
}

/// agent_start starts the calling window's session, or gives the one that
/// runs its events; `resume`: go on with the context's last session.
#[tauri::command]
pub async fn agent_start<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, AppState>,
    agents: State<'_, Agents>,
    namespace: Option<String>,
    resume: Option<bool>,
    on_event: Channel<AgentEvent>,
) -> Res<Value> {
    let label = webview.label().to_string();
    let (context, _) = state.current(&label)?;
    if let Some(s) = agents.get(&label) {
        if s.context() == context && !s.is_stopped() {
            s.attach(sink(on_event));
            return Ok(s.info());
        }
        forget(webview.app_handle(), &label);
    }
    let kube = state.kube().await;
    let creds = credentials(&state, kube)?;
    let claude = thatch_agent::claude::find(kube.env()).ok_or_else(thatch_agent::claude::missing)?;
    let dir = data_dir(&state);
    let mut settings = Settings::load(&dir);
    let choice = settings.choice(&context);
    let ctx = kube.state().contexts.into_iter().find(|c| c.name == context).ok_or("the context is gone")?;
    let plugins = active_plugins(&state, &label).await.unwrap_or_default();
    let skills: Vec<SkillText> = crate::plugin_host::skills_of_window(&state, &label)
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|s| SkillText { plugin: s.plugin, name: s.name, description: s.description, files: s.files.into_iter().map(|f| (f.path, f.text)).collect() })
        .collect();
    let opts = SessionOptions {
        claude,
        config_dir: Settings::config_dir(&dir),
        temp_root: None,
        base_env: kube.env().iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        credentials: creds,
        namespace: namespace.filter(|n| !n.trim().is_empty()).or(ctx.namespace.clone()).unwrap_or_else(|| "default".into()),
        context: context.clone(),
        read_only: ctx.read_only,
        writes: choice.writes,
        builtin: choice.builtin,
        plugins,
        skills,
        resume: if resume.unwrap_or(false) { settings.sessions.get(&context).cloned() } else { None },
        model: settings.model.clone(),
    };
    let cluster = Arc::new(WindowCluster { app: webview.app_handle().clone(), label: label.clone(), context: context.clone() });
    let s = Session::start(opts, cluster, sink(on_event)).await?;
    settings.sessions.insert(context, s.session_id());
    let _ = settings.save(&dir);
    agents.sessions.lock().unwrap().insert(label, s.clone());
    Ok(s.info())
}

fn session(agents: &Agents, label: &str) -> Res<Session> {
    agents.get(label).filter(|s| !s.is_stopped()).ok_or_else(|| "No Claude session runs in this window.".into())
}

#[tauri::command]
pub async fn agent_send<R: Runtime>(webview: Webview<R>, agents: State<'_, Agents>, text: String) -> Res<()> {
    session(&agents, webview.label())?.send(&text).await
}

#[tauri::command]
pub fn agent_decide<R: Runtime>(webview: Webview<R>, agents: State<'_, Agents>, id: String, decision: Decision) -> Res<()> {
    agents.get(webview.label()).ok_or("No Claude session in this window.")?.decide(&id, decision)
}

#[tauri::command]
pub async fn agent_stop<R: Runtime>(webview: Webview<R>, agents: State<'_, Agents>) -> Res<()> {
    let s = agents.sessions.lock().unwrap().remove(webview.label());
    if let Some(s) = s {
        s.stop().await;
    }
    Ok(())
}

/// agent_terminal gives the command that adds this session's server to
/// the person's own Claude Code, with a token for this window's session.
#[tauri::command]
pub fn agent_terminal<R: Runtime>(webview: Webview<R>, agents: State<'_, Agents>) -> Res<Value> {
    Ok(session(&agents, webview.label())?.terminal())
}

#[tauri::command]
pub fn agent_terminal_revoke<R: Runtime>(webview: Webview<R>, agents: State<'_, Agents>) -> Res<()> {
    session(&agents, webview.label())?.revoke_terminal();
    Ok(())
}

/// The skills of the window's plugins, for the terminal: where each file
/// would go.
async fn skill_plan(state: &AppState, label: &str, root: &std::path::Path) -> Res<Vec<(std::path::PathBuf, String)>> {
    let skills = crate::plugin_host::skills_of_window(state, label).await?;
    let mut out = Vec::new();
    for s in skills {
        let dir = root.join(format!("thatch-{}", s.name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c.to_ascii_lowercase() } else { '-' }).collect::<String>()));
        for f in s.files {
            if f.path.split('/').any(|seg| seg.is_empty() || seg == "." || seg == "..") {
                continue;
            }
            out.push((dir.join(&f.path), f.text));
        }
    }
    Ok(out)
}

fn user_skills_dir() -> Res<std::path::PathBuf> {
    std::env::home_dir().map(|h| h.join(".claude").join("skills")).ok_or_else(|| "no home directory".into())
}

/// agent_skills says what installing the window's plugins' skills for the
/// person's own Claude Code would write, before anything is written.
#[tauri::command]
pub async fn agent_skills<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Res<Value> {
    let root = user_skills_dir()?;
    let plan = skill_plan(&state, webview.label(), &root).await?;
    Ok(json!({"root": root, "files": plan.iter().map(|(p, _)| json!({"path": p, "exists": p.exists()})).collect::<Vec<_>>()}))
}

/// agent_skills_write writes them: into a folder the person picks in the
/// system's dialog (export; a context's window has no dialog of its own),
/// or, with `install` and the person's confirmation, into
/// `~/.claude/skills/thatch-<name>/`. An empty list: the dialog was
/// cancelled.
#[tauri::command]
pub async fn agent_skills_write<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, install: Option<bool>, confirmed: bool) -> Res<Vec<String>> {
    use tauri_plugin_dialog::DialogExt;
    if !confirmed {
        return Err("Nothing is written without the person's confirmation.".into());
    }
    let root = if install.unwrap_or(false) {
        user_skills_dir()?
    } else {
        let (tx, rx) = tokio::sync::oneshot::channel();
        webview.dialog().file().set_title("Export the skills to a folder").pick_folder(move |p| {
            let _ = tx.send(p);
        });
        match rx.await.ok().flatten().and_then(|p| p.into_path().ok()) {
            Some(p) => p,
            None => return Ok(Vec::new()),
        }
    };
    let plan = skill_plan(&state, webview.label(), &root).await?;
    let mut written = Vec::new();
    for (p, text) in plan {
        if let Some(d) = p.parent() {
            std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
        }
        std::fs::write(&p, text).map_err(|e| format!("{}: {e}", p.display()))?;
        written.push(p.to_string_lossy().into_owned());
    }
    Ok(written)
}
