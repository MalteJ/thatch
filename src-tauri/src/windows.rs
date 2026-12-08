// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The windows (docs/bridge.md, "Windows"): the main window, which shows
//! the list of contexts or one context in place, and a window `ctx-<n>`
//! per context opened on request. All load the app's `index.html`, and
//! none may navigate away from it: a link to an `https:` page opens in the
//! system's browser, anything else is refused.
//!
//! A window is made with the theme the windows last applied, so that its
//! native title bar matches its content from the first paint, rather than
//! being turned when its page applies the theme (see `set_theme`).

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Runtime, Theme, Webview, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use crate::bindings::{self, MAIN};
use crate::state::AppState;

/// is_app_url says whether a URL is one of the app's own pages: served by
/// Tauri (`tauri://localhost` on macOS and Linux, `http(s)://tauri.localhost`
/// on Windows), or by Vite in a development build.
pub fn is_app_url(url: &url::Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" if url.host_str() == Some("tauri.localhost") => true,
        "http" if cfg!(debug_assertions) => matches!(url.host_str(), Some("localhost") | Some("127.0.0.1")) && url.port() == Some(5173),
        _ => false,
    }
}

fn open_outside<R: Runtime>(app: &AppHandle<R>, url: &url::Url) {
    if url.scheme() == "https"
        && let Err(e) = app.opener().open_url(url.as_str(), None::<&str>)
    {
        tracing::warn!("cannot open {url}: {e}");
    }
}

fn build<R: Runtime>(app: &AppHandle<R>, label: &str, title: &str, size: (f64, f64)) -> tauri::Result<WebviewWindow<R>> {
    let nav = app.clone();
    let popup = app.clone();
    let theme = app.state::<AppState>().theme();
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .theme(theme)
        .inner_size(size.0, size.1)
        .min_inner_size(640.0, 420.0)
        .on_navigation(move |url| {
            // Plugin frames are loaded as navigations too (plugin_host.rs).
            if is_app_url(url) || crate::plugin_host::is_frame_url(url) {
                return true;
            }
            open_outside(&nav, url);
            false
        })
        .on_new_window(move |url, _| {
            open_outside(&popup, &url);
            NewWindowResponse::Deny
        })
        .build()
        .inspect(crate::plugin_host::allow_frames)
}

fn focus<R: Runtime>(w: &WebviewWindow<R>) {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}

/// show_start shows the main window, or makes it again when it was
/// closed while other windows stayed open.
pub fn show_start<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(MAIN) {
        focus(&w);
        return Ok(());
    }
    build(app, MAIN, &bindings::title(None), (1320.0, 860.0)).map(|_| ())
}

/// open_context opens a window of its own for a context, or focuses the
/// one open for it.
pub fn open_context<R: Runtime>(app: &AppHandle<R>, state: &AppState, context: &str) -> Result<(), String> {
    if let Some(label) = state.window_of(context) {
        if let Some(w) = app.get_webview_window(&label) {
            focus(&w);
            return Ok(());
        }
        state.forget(&label);
    }
    // The label is bound before the window loads, so that its first
    // `window_info` finds its context.
    let label = state.new_window(context);
    build(app, &label, &bindings::title(Some(context)), (1320.0, 860.0)).map_err(|e| {
        state.forget(&label);
        format!("The window cannot be opened: {e}")
    })?;
    Ok(())
}

/// switch shows another context, or the list, in the calling window: its
/// streams end, it is bound anew, and its page loads again.
pub fn switch<R: Runtime>(webview: &Webview<R>, state: &AppState, context: Option<&str>) -> Result<(), String> {
    state.switch(webview.label(), context);
    // A Claude session is bound to the context it was started in (ADR 0012).
    crate::agent::forget(webview.app_handle(), webview.label());
    let _ = webview.window().set_title(&bindings::title(context));
    webview.reload().map_err(|e| format!("The window cannot be loaded again: {e}"))
}

/// close_context_window closes a window opened on request and shows the
/// main window.
pub fn close_context_window<R: Runtime>(webview: &Webview<R>) -> Result<(), String> {
    let app = webview.app_handle().clone();
    show_start(&app).map_err(|e| e.to_string())?;
    webview.window().close().map_err(|e| e.to_string())
}

/// set_theme turns a window's native title bar and frame to a theme, and
/// keeps it for the windows made next.
pub fn set_theme<R: Runtime>(webview: &Webview<R>, state: &AppState, theme: Option<Theme>) -> Result<(), String> {
    state.set_theme(theme);
    let w = webview.window();
    // A window keeps its theme over a reload, and tao does nothing when
    // the theme is the one it has.
    w.set_theme(theme).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_apps_pages_are_navigated_to() {
        let ok = |s: &str| is_app_url(&s.parse().unwrap());
        assert!(ok("tauri://localhost/index.html#/kinds/apps/v1/deployments"));
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(ok("https://tauri.localhost/"));
        assert!(!ok("https://evil.example/"));
        assert!(!ok("https://tauri.localhost.evil.example/"));
        assert!(!ok("file:///etc/passwd"));
        assert!(!ok("tauri://evil/"));
        assert_eq!(ok("http://localhost:5173/"), cfg!(debug_assertions));
    }
}
