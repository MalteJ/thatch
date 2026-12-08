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
use tauri::http::{Request, Response};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, Runtime, State, UriSchemeContext, UriSchemeResponder, Webview};
use thatch_kube::request::Query;
use thatch_kube::{KubeRequest, KubeResponse, StreamEvent};
use thatch_plugins::{Grants, Manifest, PermReq, covers, permits};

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
pub fn allow_frames<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    #[cfg(target_os = "linux")]
    let _ = window.with_webview(|w| {
        use webkit2gtk::{SecurityManagerExt, WebContextExt, WebViewExt};
        if let Some(sm) = w.inner().context().and_then(|c| c.security_manager()) {
            sm.register_uri_scheme_as_cors_enabled(SCHEME);
        }
    });
    #[cfg(not(target_os = "linux"))]
    let _ = window;
}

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
}
