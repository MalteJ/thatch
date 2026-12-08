// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Plugins at work (ADR 0008): what the person grants them, the requests
//! the window relays for them, and the custom protocol `thatch-plugin`
//! that serves their frames.
//!
//! A plugin's code runs in a sandboxed frame of the window, with no IPC.
//! The window relays its requests here with the plugin's id, and also
//! those of its declared actions: each is checked against what the
//! plugin declares and what the person granted (`thatch_plugins::permits`),
//! and then made as the window's own, with the context's credentials, so
//! that the API server's RBAC holds the person's rights besides.

use std::collections::BTreeMap;

use serde::Serialize;
use tauri::http::{HeaderMap, Request, Response, header};
use tauri::ipc::{Channel, Invoke};
use tauri::{AppHandle, Manager, Runtime, State, UriSchemeContext, UriSchemeResponder, Webview};
use thatch_kube::request::Query;
use thatch_kube::{KubeRequest, KubeResponse, StreamEvent};
use thatch_plugins::{Grants, Manifest, PermReq, adds_kubeconfigs, covers, may_link, permits};

use crate::commands::{PluginInfo, plugins_changed};
use crate::state::AppState;

type Res<T> = Result<T, String>;

/// The scheme of plugin frames: `thatch-plugin://localhost/…`, or
/// `http://thatch-plugin.localhost/…` on Windows.
pub const SCHEME: &str = "thatch-plugin";

/// is_frame_url says whether a URL is a plugin frame's page, the one
/// page of the protocol that a frame in the window loads. On WebKitGTK
/// and WKWebView a frame's load is a navigation that the window's handler
/// decides; the frame itself is sandboxed and may not navigate the window.
/// Only the frame's page passes: its API refuses to run outside a frame,
/// and so does not load the plugin's code there.
pub fn is_frame_url(url: &url::Url) -> bool {
    let ours = match url.scheme() {
        SCHEME => url.host_str() == Some("localhost"),
        "http" => url.host_str() == Some("thatch-plugin.localhost"),
        _ => false,
    };
    ours && url.query().is_none() && url.path().ends_with("/.thatch-frame.html") && url.path().matches('/').count() == 2
}

/// allow_frames lets a window's plugin frames load their module scripts.
/// A frame is sandboxed, of an opaque origin, so its scripts are CORS
/// requests to the protocol; WebKitGTK answers those only for a scheme
/// registered as CORS-enabled, which wry does not do for custom schemes.
/// Elsewhere the protocol's `Access-Control-Allow-Origin: *` is enough.
///
/// And it takes the `ipc` script message handler away on WebKitGTK. WebKit
/// gives such a handler to every frame of the page, and wry hands Tauri a
/// message with the page's URL, not the frame's (wry webkitgtk
/// attach_ipc_handler), so neither Tauri nor `guard` could tell a frame's
/// message from the window's: only the invoke key would stand in its way.
/// Tauri's scripts invoke over the `ipc` protocol, whose `Origin` tells
/// the frame apart; the handler is only their fallback when that protocol
/// fails, which the app's CSP (`connect-src ipc:`) does not let happen.
pub fn allow_frames<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    #[cfg(target_os = "linux")]
    let _ = window.with_webview(|w| {
        use webkit2gtk::{SecurityManagerExt, UserContentManagerExt, WebContextExt, WebViewExt};
        let view = w.inner();
        if let Some(sm) = view.context().and_then(|c| c.security_manager()) {
            sm.register_uri_scheme_as_cors_enabled(SCHEME);
        }
        if let Some(m) = view.user_content_manager() {
            m.unregister_script_message_handler("ipc");
        }
    });
    #[cfg(not(target_os = "linux"))]
    let _ = window;
}

// --- No IPC for frames ----------------------------------------------------------
//
// Tauri admits an invoke by its invoke key, which its scripts hold in the
// window's top frame only (tauri manager/webview.rs: main-frame scripts),
// and by its origin (tauri webview/mod.rs, Webview::on_message): over the
// `ipc` protocol that is the `Origin` header (ipc/protocol.rs,
// parse_invoke_request), deemed local when it is the app's or that of a
// custom protocol the app registered, as `thatch-plugin` is; capabilities
// then hold for a local origin as for the window. So a plugin's documents
// must never get the protocol's origin, nor any way to invoke:
//
// - every document the protocol serves is sandboxed by its CSP
//   (FRAME_SANDBOX), of an opaque origin in whatever frame it is: Tauri
//   refuses `Origin: null` before any command, its own plugins' included;
// - the same CSP's `connect-src 'none'` keeps a frame from fetching `ipc:`;
// - the app's commands refuse an invoke whose `Origin` or `Referer` is a
//   plugin's, should one get there (`guard`);
// - on WebKitGTK the `ipc` script message handler, which every frame of
//   the page could post to, is taken away (`allow_frames`).

/// is_plugin_origin says whether an origin (or a URL) is a plugin's: the
/// protocol's, in either form, or an opaque one (`null`), which in Thatch
/// only a sandboxed document has. One that cannot be read counts as one.
pub fn is_plugin_origin(origin: &str) -> bool {
    let o = origin.trim();
    if o.eq_ignore_ascii_case("null") {
        return true;
    }
    match url::Url::parse(o) {
        Ok(u) => match u.scheme() {
            SCHEME => true,
            "http" | "https" => u.host_str().is_some_and(|h| h.trim_end_matches('.') == "thatch-plugin.localhost"),
            _ => false,
        },
        Err(_) => true,
    }
}

/// refused_invoke says why an invoke with these headers is refused, if it
/// is: when its `Origin` or `Referer` is a plugin's.
pub fn refused_invoke(headers: &HeaderMap) -> Option<String> {
    for name in [header::ORIGIN, header::REFERER] {
        for v in headers.get_all(&name) {
            if v.to_str().map_or(true, is_plugin_origin) {
                return Some(format!("no IPC for plugins: the {name} of this call is a plugin's"));
            }
        }
    }
    None
}

/// guard wraps the app's commands: an invoke from a plugin's origin is
/// refused before any of them runs.
pub fn guard<R: Runtime>(commands: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke: Invoke<R>| {
        if let Some(why) = refused_invoke(invoke.message.headers()) {
            tracing::warn!("{}: {why}", invoke.message.command());
            invoke.resolver.reject(why);
            return true;
        }
        commands(invoke)
    }
}

/// FRAME_SANDBOX is added to the protocol's CSP: every document it serves
/// is sandboxed, of an opaque origin, also outside a sandboxed frame.
const FRAME_SANDBOX: &str = "sandbox allow-scripts";

/// grants are the person's grants, beside the app's settings.
pub fn grants(state: &AppState) -> Grants {
    let plugins = state.plugins();
    Grants::new(plugins.dir().parent().unwrap_or(plugins.dir()))
}

fn declared(m: &Manifest) -> serde_json::Value {
    m.manifest.get("permissions").cloned().unwrap_or_else(|| serde_json::json!({}))
}

/// grant_installed grants the installed plugin what its manifest declares.
pub fn grant_installed(state: &AppState, id: &str) -> Res<()> {
    let m = state.plugins().installed(id).ok_or_else(|| format!("{id} is not installed"))?;
    if !m.problems.is_empty() {
        return Err(format!("{id} cannot be granted anything: its manifest is not valid: {}", m.problems.join("; ")));
    }
    grants(state).set(id, &m.version, &declared(&m))
}

/// The grant of a plugin, for PluginInfo: what was granted, and what its
/// manifest declares beyond it, in words.
pub fn grant_of(state: &AppState, m: &Manifest) -> (Option<serde_json::Value>, Vec<String>) {
    match grants(state).get(&m.id) {
        Some(g) => {
            let pending = covers(&g.permissions, &declared(m));
            (Some(g.permissions), pending)
        }
        None => (None, covers(&serde_json::Value::Null, &declared(m))),
    }
}

/// may_run says whether a plugin is installed, on, valid, and granted all
/// it declares: only then does its code run and are its requests relayed.
async fn may_run(state: &AppState, id: &str) -> Res<(Manifest, serde_json::Value)> {
    let m = state.plugins().installed(id).ok_or_else(|| format!("the plugin {id} is not installed"))?;
    if !state.kube().await.plugin_enabled(id) {
        return Err(format!("the plugin {id} is turned off"));
    }
    if !m.problems.is_empty() {
        return Err(format!("the plugin {id} has a manifest that is not valid"));
    }
    let g = grants(state).get(id).ok_or_else(|| format!("the plugin {id} has not been granted its permissions"))?;
    if !covers(&g.permissions, &declared(&m)).is_empty() {
        return Err(format!("the plugin {id} asks for more than was granted; grant it again"));
    }
    Ok((m, g.permissions))
}

fn pairs(q: &Option<Query>) -> Vec<(String, String)> {
    match q {
        None => Vec::new(),
        Some(Query::Pairs(p)) => p.clone(),
        Some(Query::Map(m)) => m
            .iter()
            .filter_map(|(k, v)| match v {
                serde_json::Value::Null | serde_json::Value::Bool(false) => None,
                serde_json::Value::String(s) if s.is_empty() => None,
                serde_json::Value::String(s) => Some((k.clone(), s.clone())),
                other => Some((k.clone(), other.to_string())),
            })
            .collect(),
    }
}

fn header<'a>(h: &'a Option<BTreeMap<String, String>>, name: &str) -> Option<&'a str> {
    h.as_ref()?.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}

/// check says whether a plugin may make a request, or answers the 403 it
/// gets instead.
async fn check(state: &AppState, plugin: &str, req: &KubeRequest) -> Result<(), KubeResponse> {
    let forbidden = |why: String| KubeResponse::status(403, "Forbidden", &why);
    let (m, granted) = may_run(state, plugin).await.map_err(forbidden)?;
    let query = pairs(&req.query);
    let pr = PermReq { method: req.method.as_deref().unwrap_or("GET"), path: &req.path, query: &query, accept: header(&req.headers, "accept") };
    permits(&declared(&m), &pr)
        .and_then(|()| permits(&granted, &pr))
        .map_err(|why| forbidden(format!("the plugin {plugin} may not do this: {why}")))
}

// --- Commands ------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inspected {
    path: String,
    id: String,
    version: String,
    manifest: serde_json::Value,
    problems: Vec<String>,
    /// The version installed now, if one is.
    installed: Option<String>,
    /// What the person granted it before, if anything.
    granted: Option<serde_json::Value>,
}

/// plugins_inspect_file reads a package's manifest without installing it,
/// so that the person sees its permissions before they install it.
#[tauri::command]
pub async fn plugins_inspect_file(state: State<'_, AppState>, path: String) -> Res<Inspected> {
    let p = path.clone();
    let m = tauri::async_runtime::spawn_blocking(move || thatch_plugins::inspect_file(std::path::Path::new(&p))).await.map_err(|e| e.to_string())??;
    let installed = state.plugins().installed(&m.id).map(|i| i.version);
    let granted = grants(&state).get(&m.id).map(|g| g.permissions);
    Ok(Inspected { path, id: m.id, version: m.version, manifest: m.manifest, problems: m.problems, installed, granted })
}

/// plugins_grant grants an installed plugin what its manifest declares.
#[tauri::command]
pub async fn plugins_grant<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, id: String) -> Res<Vec<PluginInfo>> {
    grant_installed(&state, &id)?;
    plugins_changed(&app, &state).await
}

/// What plugin_add_kubeconfig added: the contexts' names, to open one.
#[derive(Serialize)]
pub struct AddedKubeconfig {
    contexts: Vec<String>,
    state: thatch_kube::ContextsState,
}

/// The longest a plugin's kubeconfig kept for the session is said to last.
const MAX_KUBECONFIG_TTL: u64 = 30 * 24 * 3600;

/// plugin_add_kubeconfig adds a kubeconfig a plugin handed the window
/// (`addKubeconfig`, ADR 0011), once the person confirmed it there: only
/// for a plugin that may run and was granted `kubeconfigs: { add: true }`,
/// and only one that carries its credentials (no exec, no file). With
/// `session` it is kept in memory and goes at the end of its `ttl`
/// (seconds); else it is kept encrypted, as a pasted one.
/// plugin_describe_kubeconfig tells the window what a kubeconfig a plugin
/// handed it holds, for the person to confirm: its contexts as they would
/// be named, their servers and users, when its token ends, or why it
/// would not be added. It gives no secret back.
#[tauri::command]
pub async fn plugin_describe_kubeconfig(state: State<'_, AppState>, text: String) -> Res<thatch_kube::kubeconfig::Described> {
    Ok(state.kube().await.describe_plugin_text(&text))
}

#[tauri::command]
pub async fn plugin_add_kubeconfig(state: State<'_, AppState>, plugin: String, text: String, name: String, session: bool, ttl: Option<u64>) -> Res<AddedKubeconfig> {
    let (_, granted) = may_run(&state, &plugin).await?;
    if !adds_kubeconfigs(&granted) {
        return Err(format!("the plugin {plugin} may not add kubeconfigs"));
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let expires_at = ttl.map(|t| now + t.clamp(1, MAX_KUBECONFIG_TTL));
    let (state, contexts) = state.kube().await.add_plugin_text(&text, &name, &plugin, session, expires_at).await?;
    Ok(AddedKubeconfig { contexts, state })
}

/// What plugin_add_linked_context added, or found there already.
#[derive(Serialize)]
pub struct AddedLinked {
    name: String,
    existed: bool,
    state: thatch_kube::ContextsState,
}

/// plugin_add_linked_context keeps a linked context's recipe (ADR 0011,
/// `addLinkedContext`), once the person confirmed it in the window: a
/// context whose credentials the backend asks for, when it needs them,
/// with a POST through this window's context, its source. Only for a plugin
/// that may run, and only a POST to an object's subresource whose path a
/// pattern of its grant's `contexts.link` allows; the source is the
/// window's own context, never an argument's.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn plugin_add_linked_context<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, AppState>,
    plugin: String,
    name: String,
    badge: Option<String>,
    path: String,
    body: serde_json::Value,
    kubeconfig_path: String,
    expires_path: Option<String>,
) -> Res<AddedLinked> {
    let (source, _) = state.current(webview.label())?;
    let (_, granted) = may_run(&state, &plugin).await?;
    if !may_link(&granted, &path) {
        return Err(format!("the plugin {plugin} may not make a linked context of {path}"));
    }
    let (st, name, existed) = state
        .kube()
        .await
        .add_linked(&name, &source, &plugin, badge.as_deref(), &path, body, &kubeconfig_path, expires_path.as_deref())
        .await?;
    Ok(AddedLinked { name, existed, state: st })
}

#[tauri::command]
pub async fn plugin_kube_request<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, plugin: String, req: KubeRequest) -> Res<KubeResponse> {
    let label = webview.label().to_string();
    let (context, generation) = state.current(&label)?;
    if let Err(r) = check(&state, &plugin, &req).await {
        return Ok(r);
    }
    let sink = state.exec_sink(&label, generation);
    Ok(state.kube().await.request(&context, &req, &sink).await)
}

/// plugin_kube_stream is kube_stream for a plugin; `kube_cancel` ends it.
#[tauri::command]
pub async fn plugin_kube_stream<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, AppState>,
    plugin: String,
    req: KubeRequest,
    on_event: Channel<StreamEvent>,
) -> Res<u64> {
    let label = webview.label().to_string();
    let (context, generation) = state.current(&label)?;
    let refused = check(&state, &plugin, &req).await.err();
    let sink = state.exec_sink(&label, generation);
    let kube = state.kube().await.clone();
    let (id, cancel) = state.add_stream(&label, generation)?;
    let app = webview.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let st = app.state::<AppState>();
        match refused {
            Some(r) => {
                let _ = on_event.send(StreamEvent::Start { status: r.status, content_type: r.content_type }).is_ok()
                    && on_event.send(StreamEvent::Chunk { text: r.text }).is_ok()
                    && on_event.send(StreamEvent::End).is_ok();
            }
            // As kube_stream: nothing reaches the page of another context.
            None => kube.stream(&context, &req, &sink, &cancel, |e| st.is_current(&label, generation) && on_event.send(e).is_ok()).await,
        }
        st.end_stream(id);
    });
    Ok(id)
}

// --- The protocol ----------------------------------------------------------------

/// protocol serves `thatch-plugin`: the host's frame files, and an
/// installed plugin's files only while it may run.
pub fn protocol<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    let path = request.uri().path().to_string();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<AppState>();
        let id = path.trim_start_matches('/').split('/').next().unwrap_or("").to_string();
        let ok = thatch_plugins::is_plugin_id(&id) && may_run(&state, &id).await.is_ok();
        let plugins = state.plugins();
        let served = tauri::async_runtime::spawn_blocking(move || thatch_plugins::protocol::serve(&plugins, &path, |_| ok)).await;
        let s = match served {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("thatch-plugin: {e}");
                responder.respond(Response::builder().status(500).body(Vec::new()).unwrap_or_default());
                return;
            }
        };
        let mut b = Response::builder().status(s.status).header("Content-Type", s.content_type);
        for (k, v) in s.headers {
            let v = if k.eq_ignore_ascii_case("Content-Security-Policy") { format!("{v}; {FRAME_SANDBOX}") } else { v };
            b = b.header(k, v);
        }
        responder.respond(b.body(s.body).unwrap_or_else(|_| Response::new(Vec::new())));
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn knows_the_frames_urls() {
        let u = |s: &str| url::Url::parse(s).unwrap();
        assert!(is_frame_url(&u("thatch-plugin://localhost/maltej.feos/.thatch-frame.html")));
        assert!(is_frame_url(&u("http://thatch-plugin.localhost/maltej.feos/.thatch-frame.html")));
        assert!(!is_frame_url(&u("https://thatch-plugin.localhost/x")));
        assert!(!is_frame_url(&u("http://thatch-plugin.localhost.evil.io/x")));
        assert!(!is_frame_url(&u("thatch-plugin://evil/x")));
        assert!(!is_frame_url(&u("thatch-plugin://localhost/maltej.feos/page.html")));
        assert!(!is_frame_url(&u("thatch-plugin://localhost/maltej.feos/x/.thatch-frame.html")));
    }

    #[test]
    fn knows_plugins_origins() {
        for o in [
            "null",
            "NULL",
            "thatch-plugin://localhost",
            "thatch-plugin://localhost/maltej.feos/.thatch-frame.html",
            "thatch-plugin://evil",
            "http://thatch-plugin.localhost",
            "https://thatch-plugin.localhost/x",
            "http://thatch-plugin.localhost./x",
            "not a url",
        ] {
            assert!(is_plugin_origin(o), "{o}");
        }
        for o in ["tauri://localhost", "http://tauri.localhost", "http://localhost:5173", "ipc://localhost", "http://thatch-plugin.localhost.evil.io"] {
            assert!(!is_plugin_origin(o), "{o}");
        }
    }

    #[test]
    fn refuses_plugins_invokes() {
        let h = |pairs: &[(header::HeaderName, &str)]| {
            let mut m = HeaderMap::new();
            for (k, v) in pairs {
                m.append(k, v.parse().unwrap());
            }
            m
        };
        assert!(refused_invoke(&h(&[])).is_none());
        assert!(refused_invoke(&h(&[(header::ORIGIN, "tauri://localhost")])).is_none());
        assert!(refused_invoke(&h(&[(header::ORIGIN, "http://tauri.localhost"), (header::REFERER, "http://tauri.localhost/#/x")])).is_none());
        assert!(refused_invoke(&h(&[(header::ORIGIN, "null")])).is_some());
        assert!(refused_invoke(&h(&[(header::ORIGIN, "thatch-plugin://localhost")])).is_some());
        assert!(refused_invoke(&h(&[(header::ORIGIN, "http://thatch-plugin.localhost")])).is_some());
        assert!(refused_invoke(&h(&[(header::ORIGIN, "tauri://localhost"), (header::REFERER, "thatch-plugin://localhost/a.b/.thatch-frame.html")])).is_some());
        assert!(refused_invoke(&h(&[(header::ORIGIN, "tauri://localhost"), (header::ORIGIN, "null")])).is_some());
        let mut bad = HeaderMap::new();
        bad.insert(header::ORIGIN, tauri::http::HeaderValue::from_bytes(b"\xff").unwrap());
        assert!(refused_invoke(&bad).is_some());
    }
}

/// served_groups are the API groups the cluster of a window's context
/// serves, `""` (the core group) first: from `/apis`, as a plugin's
/// activation reads them.
pub async fn served_groups(state: &AppState, label: &str) -> Res<Vec<String>> {
    let (context, generation) = state.current(label)?;
    let sink = state.exec_sink(label, generation);
    let req = KubeRequest { method: None, path: "/apis".into(), query: None, headers: None, body: None };
    let r = state.kube().await.request(&context, &req, &sink).await;
    if r.status != 200 {
        return Err(format!("the API groups of {context} cannot be read: {}", r.status));
    }
    let v: serde_json::Value = serde_json::from_str(&r.text).map_err(|e| format!("the API groups of {context}: {e}"))?;
    let mut out = vec![String::new()];
    out.extend(v["groups"].as_array().into_iter().flatten().filter_map(|g| g["name"].as_str().map(str::to_string)));
    Ok(out)
}

/// skills_of_window are the skills for Claude (Thatch 0.4,
/// thatch_plugins::skills) of the plugins that run in a window's context:
/// installed, turned on, valid, granted what they declare, and activated
/// by the cluster's API groups. Each has its folder (to read, never to
/// write) and its files' texts. For the Claude agent (ADR 0012).
pub async fn skills_of_window(state: &AppState, label: &str) -> Res<Vec<thatch_plugins::skills::Skill>> {
    let served = served_groups(state, label).await?;
    let plugins = state.plugins();
    let kube = state.kube().await;
    let g = grants(state);
    Ok(thatch_plugins::skills::active(&plugins, &served, |m| {
        kube.plugin_enabled(&m.id) && g.get(&m.id).is_some_and(|gr| covers(&gr.permissions, &declared(m)).is_empty())
    }))
}

/// plugin_skills is skills_of_window for the calling window.
#[tauri::command]
pub async fn plugin_skills<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Res<Vec<thatch_plugins::skills::Skill>> {
    skills_of_window(&state, webview.label()).await
}
