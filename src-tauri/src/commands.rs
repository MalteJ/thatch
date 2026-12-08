// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The commands of docs/bridge.md. A kube command takes its context from
//! the label of the window that calls it, never from its arguments, so
//! that a window reaches its own cluster and no other.

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, Webview};
use thatch_kube::{ConnectResult, ContextsState, KubeRequest, KubeResponse, PrefsPatch, StreamEvent};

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

#[tauri::command]
pub fn window_info<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> WindowInfo {
    let label = webview.label().to_string();
    WindowInfo { context: state.context_of(&label).ok(), label }
}

/// start_open is async, as every command that makes a window: one made
/// in a synchronous command deadlocks on Windows.
#[tauri::command]
pub async fn start_open<R: Runtime>(app: AppHandle<R>) -> Res<()> {
    windows::show_start(&app).map_err(|e| e.to_string())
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

#[tauri::command]
pub async fn contexts_remove_source(state: State<'_, AppState>, id: String) -> Res<ContextsState> {
    state.kube().await.remove_source(&id).await
}

#[tauri::command]
pub async fn contexts_set_prefs(state: State<'_, AppState>, name: String, prefs: PrefsPatch) -> Res<ContextsState> {
    state.kube().await.set_prefs(&name, &prefs)
}

#[tauri::command]
pub async fn contexts_open<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, name: String) -> Res<()> {
    if !state.kube().await.has_context(&name) {
        return Err(format!("There is no context {name}."));
    }
    windows::open_context(&app, &state, &name)
}

// --- The window's cluster ------------------------------------------------------

#[tauri::command]
pub async fn cluster_connect<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>) -> Res<ConnectResult> {
    let label = webview.label().to_string();
    let context = state.context_of(&label)?;
    let sink = state.exec_sink(&label);
    Ok(state.kube().await.connect(&context, &sink).await)
}

#[tauri::command]
pub async fn kube_request<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, req: KubeRequest) -> Res<KubeResponse> {
    let label = webview.label().to_string();
    let context = state.context_of(&label)?;
    let sink = state.exec_sink(&label);
    Ok(state.kube().await.request(&context, &req, &sink).await)
}

/// kube_stream starts a stream and returns its id at once; the stream's
/// events come over `on_event` until it ends or `kube_cancel` ends it.
#[tauri::command]
pub async fn kube_stream<R: Runtime>(webview: Webview<R>, state: State<'_, AppState>, req: KubeRequest, on_event: Channel<StreamEvent>) -> Res<u64> {
    let label = webview.label().to_string();
    let context = state.context_of(&label)?;
    let sink = state.exec_sink(&label);
    let kube = state.kube().await.clone();
    let (id, cancel) = state.add_stream(&label);
    let app = webview.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        kube.stream(&context, &req, &sink, &cancel, |e| on_event.send(e).is_ok()).await;
        app.state::<AppState>().end_stream(id);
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
// Installed into `<app data>/plugins/<id>/` (ADR 0008, ADR 0010). None of
// their code runs; the window reads their manifests' declarations.

#[derive(Serialize)]
pub struct PluginInfo {
    id: String,
    version: String,
    enabled: bool,
    manifest: serde_json::Value,
}

async fn plugins_of(state: &AppState) -> Res<Vec<PluginInfo>> {
    let kube = state.kube().await;
    let plugins = state.plugins();
    let list = tauri::async_runtime::spawn_blocking(move || plugins.list()).await.map_err(|e| e.to_string())?;
    Ok(list
        .into_iter()
        .map(|m| PluginInfo { enabled: kube.plugin_enabled(&m.id), id: m.id, version: m.version, manifest: m.manifest })
        .collect())
}

/// plugins_changed tells every window, and returns the plugins.
async fn plugins_changed<R: Runtime>(app: &AppHandle<R>, state: &AppState) -> Res<Vec<PluginInfo>> {
    let list = plugins_of(state).await?;
    let _ = app.emit("plugins-changed", &list);
    Ok(list)
}

#[tauri::command]
pub async fn plugins_list(state: State<'_, AppState>) -> Res<Vec<PluginInfo>> {
    plugins_of(&state).await
}

#[tauri::command]
pub async fn plugins_install_file<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, path: String) -> Res<Vec<PluginInfo>> {
    let plugins = state.plugins();
    tauri::async_runtime::spawn_blocking(move || plugins.install_file(std::path::Path::new(&path)))
        .await
        .map_err(|e| e.to_string())??;
    plugins_changed(&app, &state).await
}

#[tauri::command]
pub async fn plugins_remove<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, id: String) -> Res<Vec<PluginInfo>> {
    let plugins = state.plugins();
    let rid = id.clone();
    tauri::async_runtime::spawn_blocking(move || plugins.remove(&rid)).await.map_err(|e| e.to_string())??;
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
