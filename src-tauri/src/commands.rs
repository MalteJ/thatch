// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The commands of docs/bridge.md. A kube command takes its context from
//! the current binding of the window that calls it (bindings.rs), never
//! from its arguments, so that a window reaches its own cluster and no
//! other.

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Theme, Webview};
use thatch_kube::{ConnectResult, ContextsState, KubeRequest, KubeResponse, PrefsPatch, StreamEvent};

use crate::bindings::is_context_window;
use crate::state::{AppState, ExecLine};
use crate::updater::UpdateState;
use crate::windows;

type Res<T> = Result<T, String>;

#[derive(Serialize)]
pub struct AppInfo {
    platform: &'static str,
    version: String,
}

#[tauri::command]
pub fn app_info<R: Runtime>(app: AppHandle<R>) -> AppInfo {
    let platform = match std::env::consts::OS {
        "windows" => "windows",
        "macos" => "macos",
        _ => "linux",
    };
    AppInfo { platform, version: app.package_info().version.to_string() }
}

#[derive(Serialize)]
pub struct WindowInfo {
    context: Option<String>,
    label: String,
}

/// window_info is a page's first call (`thatch.ready()`), and starts the
/// page: what the page before it in this window started ends here.
#[tauri::command]
pub fn window_info<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> WindowInfo {
    let label = webview.label().to_string();
    WindowInfo { context: state.page(&label), label }
}

/// start_open shows the list of contexts: in the main window, in place;
/// a window opened on request closes instead, and the main window shows.
/// It is async, as every command that makes a window: one made in a
/// synchronous command deadlocks on Windows.
#[tauri::command]
pub async fn start_open<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Res<()> {
    if is_context_window(webview.label()) {
        return windows::close_context_window(&webview);
    }
    windows::switch(&webview, &state, None)
}

/// window_set_theme turns the calling window's native title bar to the
/// theme its page applies (`'light'`, `'dark'`, or none for the system's),
/// and makes the windows opened next with it.
#[tauri::command]
pub async fn window_set_theme<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, theme: Option<String>) -> Res<()> {
    let t = match theme.as_deref() {
        Some("light") => Some(Theme::Light),
        Some("dark") => Some(Theme::Dark),
        None => None,
        Some(other) => return Err(format!("{other:?} is not a theme")),
    };
    windows::set_theme(&webview, &state, t)?;
    state.kube().await.set_theme(theme.as_deref())
}

// --- Contexts ----------------------------------------------------------------

#[tauri::command]
pub async fn contexts_list(state: State<'_, AppState>) -> Res<ContextsState> {
    Ok(state.kube().await.state())
}

#[tauri::command]
pub async fn contexts_add_file(state: State<'_, AppState>, path: String) -> Res<ContextsState> {
    state.kube().await.add_file(&path).await
}

#[tauri::command]
pub async fn contexts_add_text(state: State<'_, AppState>, text: String, label: Option<String>) -> Res<ContextsState> {
    state.kube().await.add_text(&text, label.as_deref().unwrap_or("")).await
}

/// contexts_remove_source removes a source; one of the account's is
/// deleted in the account (account.rs).
#[tauri::command]
pub async fn contexts_remove_source<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, id: String) -> Res<ContextsState> {
    if id.starts_with("account:") {
        return crate::account::remove_source(&app, state.kube().await, &id).await;
    }
    state.kube().await.remove_source(&id).await
}

/// contexts_set_prefs changes a context's preferences; those of an
/// account's context go into its item as well (account.rs).
#[tauri::command]
pub async fn contexts_set_prefs<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, name: String, prefs: PrefsPatch) -> Res<ContextsState> {
    let kube = state.kube().await;
    let st = kube.set_prefs(&name, &prefs)?;
    crate::account::prefs_changed(&app, kube, &name);
    Ok(st)
}

/// contexts_open shows a context in the calling window, in place; with
/// `new_window`, in a window of its own, or focuses the one open for it.
#[tauri::command]
pub async fn contexts_open<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, name: String, new_window: Option<bool>) -> Res<()> {
    if !state.kube().await.has_context(&name) {
        return Err(format!("There is no context {name}."));
    }
    if new_window.unwrap_or(false) {
        return windows::open_context(webview.app_handle(), &state, &name);
    }
    windows::switch(&webview, &state, Some(&name))
}

// --- The window's cluster ------------------------------------------------------

#[tauri::command]
pub async fn cluster_connect<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Res<ConnectResult> {
    let label = webview.label().to_string();
    let (context, generation) = state.current(&label)?;
    let sink = state.exec_sink(&label, generation);
    Ok(state.kube().await.connect(&context, &sink).await)
}

/// cluster_endpoint is the window's cluster's server and certificate
/// authority, for a kubeconfig made for a service account (ADR 0011);
/// nothing of the person's credential.
#[tauri::command]
pub async fn cluster_endpoint<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Res<thatch_kube::Endpoint> {
    let label = webview.label().to_string();
    let (context, _) = state.current(&label)?;
    state.kube().await.endpoint(&context).await.map_err(|e| e.message)
}

#[tauri::command]
pub async fn kube_request<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, req: KubeRequest) -> Res<KubeResponse> {
    let label = webview.label().to_string();
    let (context, generation) = state.current(&label)?;
    let sink = state.exec_sink(&label, generation);
    Ok(state.kube().await.request(&context, &req, &sink).await)
}

/// kube_stream starts a stream and returns its id at once; the stream's
/// events come over `on_event` until it ends, `kube_cancel` ends it, or
/// the window switches. An event is sent only while the window is still in
/// the generation the stream was started in, so that nothing of it reaches
/// the page of another context, even when it is on its way at the switch.
#[tauri::command]
pub async fn kube_stream<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, req: KubeRequest, on_event: Channel<StreamEvent>) -> Res<u64> {
    let label = webview.label().to_string();
    let (context, generation) = state.current(&label)?;
    let sink = state.exec_sink(&label, generation);
    let kube = state.kube().await.clone();
    let (id, cancel) = state.add_stream(&label, generation)?;
    let app = webview.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        let st = app.state::<AppState>();
        kube.stream(&context, &req, &sink, &cancel, |e| st.is_current(&label, generation) && on_event.send(e).is_ok()).await;
        st.end_stream(id);
    });
    Ok(id)
}

#[tauri::command]
pub fn kube_cancel<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, id: u64) {
    state.cancel_stream(webview.label(), id);
}

/// exec_output_listen gives the channel over which this window gets the
/// stderr of the exec plugins that run for it. A channel, unlike an event,
/// reaches this window and no other.
#[tauri::command]
pub fn exec_output_listen<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, on_event: Channel<ExecLine>) {
    state.set_exec_channel(webview.label(), on_event);
}

// --- Updates -------------------------------------------------------------------

#[tauri::command]
pub fn update_state(state: State<'_, AppState>) -> UpdateState {
    state.updater.state()
}

#[tauri::command]
pub async fn update_check<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>) -> Res<UpdateState> {
    Ok(state.updater.check(&app).await)
}

#[tauri::command]
pub fn update_restart<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>) -> Res<()> {
    state.updater.restart(&app)
}

#[tauri::command]
pub async fn update_set_auto<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, on: bool) -> Res<UpdateState> {
    state.kube().await.set_update_auto(on)?;
    let s = state.updater.set_auto(&app, on);
    if on && matches!(s.status, "idle" | "unsupported" | "error") {
        return Ok(state.updater.check(&app).await);
    }
    Ok(s)
}

// --- Plugins -------------------------------------------------------------------
//
// Installed into `<app data>/plugins/<id>/` (ADR 0008, ADR 0010). The
// window reads their manifests' declarations; what they are granted, their
// relayed requests and their frames' files are in plugin_host.rs.

#[derive(Serialize)]
pub struct PluginInfo {
    id: String,
    version: String,
    enabled: bool,
    manifest: serde_json::Value,
    /// What is wrong with its manifest (docs/plugin-manifest.schema.json).
    problems: Vec<String>,
    /// The permissions the person granted it, if any (plugin_host.rs).
    granted: Option<serde_json::Value>,
    /// What it declares beyond them, in words: it waits for a grant.
    pending: Vec<String>,
    /// The text of the SVGs its manifest names as icons, by their path in
    /// its package (thatch_plugins::icons).
    icons: std::collections::BTreeMap<String, String>,
}

async fn plugins_of(state: &AppState) -> Res<Vec<PluginInfo>> {
    let kube = state.kube().await;
    let plugins = state.plugins();
    let list = tauri::async_runtime::spawn_blocking(move || {
        plugins.list().into_iter().map(|m| {
            let icons = thatch_plugins::icons::read(&plugins.dir().join(&m.id), &m.manifest);
            (m, icons)
        }).collect::<Vec<_>>()
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(list
        .into_iter()
        .map(|(m, icons)| {
            let (granted, pending) = crate::plugin_host::grant_of(state, &m);
            PluginInfo { enabled: kube.plugin_enabled(&m.id), id: m.id, version: m.version, manifest: m.manifest, problems: m.problems, granted, pending, icons }
        })
        .collect())
}

/// plugins_changed tells every window, and returns the plugins.
pub(crate) async fn plugins_changed<R: Runtime>(app: &AppHandle<R>, state: &AppState) -> Res<Vec<PluginInfo>> {
    let list = plugins_of(state).await?;
    let _ = app.emit("plugins-changed", &list);
    Ok(list)
}

#[tauri::command]
pub async fn plugins_list(state: State<'_, AppState>) -> Res<Vec<PluginInfo>> {
    plugins_of(&state).await
}

#[tauri::command]
pub async fn plugins_install_file<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, path: String, grant: Option<bool>) -> Res<Vec<PluginInfo>> {
    let plugins = state.plugins();
    let m = tauri::async_runtime::spawn_blocking(move || plugins.install_file(std::path::Path::new(&path)))
        .await
        .map_err(|e| e.to_string())??;
    // Granted in the same step, when the person agreed to its permissions
    // before it was installed (plugins_inspect_file).
    if grant == Some(true) {
        crate::plugin_host::grant_installed(&state, &m.id)?;
    }
    plugins_changed(&app, &state).await
}

#[tauri::command]
pub async fn plugins_remove<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, id: String) -> Res<Vec<PluginInfo>> {
    let plugins = state.plugins();
    let rid = id.clone();
    tauri::async_runtime::spawn_blocking(move || plugins.remove(&rid)).await.map_err(|e| e.to_string())??;
    crate::plugin_host::grants(&state).remove(&id)?;
    // Installed again later, it is on again.
    state.kube().await.set_plugin_enabled(&id, true)?;
    plugins_changed(&app, &state).await
}

#[tauri::command]
pub async fn plugins_set_enabled<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, id: String, on: bool) -> Res<Vec<PluginInfo>> {
    if !thatch_plugins::is_plugin_id(&id) {
        return Err(format!("{id:?} is not a plugin's id"));
    }
    state.kube().await.set_plugin_enabled(&id, on)?;
    plugins_changed(&app, &state).await
}
