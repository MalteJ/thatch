// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The windows (docs/bridge.md, "Windows"): the start window `main`, and a
//! window `ctx-<n>` per context. Both load the app's `index.html`, and
//! neither may navigate away from it: a link to an `https:` page opens in
//! the system's browser, anything else is refused.

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;

use crate::state::AppState;

pub const START: &str = "main";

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
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        // The system's theme until the window applies the person's choice
        // (`thatch.setTheme`), so that the first paint matches.
        .theme(None)
        .inner_size(size.0, size.1)
        .min_inner_size(640.0, 420.0)
        .on_navigation(move |url| {
            if is_app_url(url) {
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
}

fn focus<R: Runtime>(w: &WebviewWindow<R>) {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}

/// show_start shows the start window, or makes it again when it was
/// closed while context windows stayed open.
pub fn show_start<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    if let Some(w) = app.get_webview_window(START) {
        focus(&w);
        return Ok(());
    }
    build(app, START, "Thatch", (980.0, 680.0)).map(|_| ())
}

/// open_context opens a context's window, or focuses it when it is open.
pub fn open_context<R: Runtime>(app: &AppHandle<R>, state: &AppState, context: &str) -> Result<(), String> {
    if let Some(label) = state.label_of(context) {
        if let Some(w) = app.get_webview_window(&label) {
            focus(&w);
            return Ok(());
        }
        state.forget(&label);
    }
    // The label is bound before the window loads, so that its first
    // `window_info` finds its context.
    let label = state.bind(context);
    build(app, &label, &format!("Thatch — {context}"), (1320.0, 860.0)).map_err(|e| {
        state.forget(&label);
        format!("The window cannot be opened: {e}")
    })?;
    Ok(())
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
