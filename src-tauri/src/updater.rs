// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Updates (ADR 0009), with Tauri's updater from the GitHub releases'
//! `latest.json`, signed with the key whose public half is in
//! tauri.conf.json.
//!
//! - The app checks at start and every four hours, when the checks are on.
//! - An update it finds is downloaded in the background and verified; it is
//!   then `ready`, and installed when the person restarts from the note,
//!   or when they quit the app.
//! - A build that cannot install updates, a development build or a deb
//!   package on Linux, is `unsupported`, with a link to the release.

use std::sync::Mutex;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};

use crate::state::AppState;

pub const CHECK_EVERY: Duration = Duration::from_secs(4 * 60 * 60);
const RELEASES: &str = "https://github.com/thatch2000/thatch/releases";

/// The state of updates, as the window sees it (docs/bridge.md).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub status: &'static str,
    pub auto: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Default)]
pub struct Updater {
    state: Mutex<UpdateState>,
    /// The update that is downloaded and verified, and its bytes.
    ready: Mutex<Option<(Update, Vec<u8>)>>,
    checking: tokio::sync::Mutex<()>,
}

/// supported says whether this build can install an update itself.
pub fn supported() -> bool {
    if cfg!(debug_assertions) {
        return false;
    }
    // On Linux only the AppImage replaces itself; a deb is updated by its
    // package manager.
    !cfg!(target_os = "linux") || std::env::var_os("APPIMAGE").is_some()
}

fn idle(auto: bool) -> UpdateState {
    UpdateState { status: if !supported() { "unsupported" } else if auto { "idle" } else { "disabled" }, auto, url: (!supported()).then(|| RELEASES.to_string()), ..Default::default() }
}

impl Updater {
    pub fn state(&self) -> UpdateState {
        self.state.lock().unwrap().clone()
    }

    fn set<R: Runtime>(&self, app: &AppHandle<R>, f: impl FnOnce(&mut UpdateState)) -> UpdateState {
        let s = {
            let mut s = self.state.lock().unwrap();
            f(&mut s);
            s.clone()
        };
        let _ = app.emit("update-changed", &s);
        s
    }

    /// start sets the first state, checks once when the checks are on, and
    /// then every four hours while they are.
    pub fn start<R: Runtime>(app: &AppHandle<R>, auto: bool) {
        let st = app.state::<AppState>();
        st.updater.set(app, |s| *s = idle(auto));
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                let st = app.state::<AppState>();
                if st.kube().await.update_auto() {
                    st.updater.check(&app).await;
                }
                tokio::time::sleep(CHECK_EVERY).await;
            }
        });
    }

    pub fn set_auto<R: Runtime>(&self, app: &AppHandle<R>, on: bool) -> UpdateState {
        self.set(app, |s| {
            s.auto = on;
            if matches!(s.status, "idle" | "disabled") {
                *s = idle(on);
            }
        })
    }

    /// check looks for an update; one that is found is downloaded and
    /// verified. A check while one runs returns the state as it is.
    pub async fn check<R: Runtime>(&self, app: &AppHandle<R>) -> UpdateState {
        let Ok(_g) = self.checking.try_lock() else { return self.state() };
        if self.state().status == "ready" {
            return self.state();
        }
        self.set(app, |s| {
            s.status = "checking";
            s.error = None;
        });
        let found = match app.updater() {
            Ok(u) => u.check().await,
            Err(e) => Err(e),
        };
        let update = match found {
            Ok(Some(u)) => u,
            Ok(None) => return self.set(app, |s| *s = UpdateState { status: if supported() { "none" } else { "unsupported" }, auto: s.auto, url: (!supported()).then(|| RELEASES.to_string()), ..Default::default() }),
            Err(e) => {
                return self.set(app, |s| {
                    s.status = "error";
                    s.error = Some(format!("The check for updates failed: {e}"));
                });
            }
        };
        let version = update.version.clone();
        let notes = update.body.clone();
        if !supported() {
            return self.set(app, |s| {
                *s = UpdateState { status: "unsupported", auto: s.auto, version: Some(version.clone()), notes: notes.clone(), url: Some(format!("{RELEASES}/tag/v{version}")), ..Default::default() }
            });
        }
        self.set(app, |s| {
            *s = UpdateState { status: "downloading", auto: s.auto, version: Some(version.clone()), notes: notes.clone(), percent: Some(0.0), ..Default::default() }
        });
        let mut got: u64 = 0;
        let mut last = -1.0;
        let bytes = update
            .download(
                |n, total| {
                    got += n as u64;
                    if let Some(t) = total.filter(|t| *t > 0) {
                        let p = (got as f64 * 100.0 / t as f64).floor().min(100.0);
                        if p > last {
                            last = p;
                            self.set(app, |s| s.percent = Some(p));
                        }
                    }
                },
                || {},
            )
            .await;
        match bytes {
            Ok(b) => {
                *self.ready.lock().unwrap() = Some((update, b));
                self.set(app, |s| {
                    s.status = "ready";
                    s.percent = None;
                })
            }
            Err(e) => self.set(app, |s| {
                s.status = "error";
                s.percent = None;
                s.error = Some(format!("The update {version} could not be downloaded: {e}"));
            }),
        }
    }

    /// restart installs the update that is ready and starts the app again.
    /// On Windows the installer quits the app and starts it when done.
    pub fn restart<R: Runtime>(&self, app: &AppHandle<R>) -> Result<(), String> {
        let Some((update, bytes)) = self.ready.lock().unwrap().take() else {
            return Err("No update is ready.".into());
        };
        update.install(&bytes).map_err(|e| format!("The update cannot be installed: {e}"))?;
        app.restart();
    }

    /// install_on_exit installs an update that is ready when the app quits
    /// without the person having restarted it. On Windows the installer
    /// does not start the app again then.
    pub fn install_on_exit(&self) {
        if let Some((update, bytes)) = self.ready.lock().unwrap().take()
            && let Err(e) = update.restart_after_install(false).install(&bytes)
        {
            tracing::warn!("the update could not be installed on exit: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_state_is_shaped_as_the_bridge_says() {
        let s = UpdateState { status: "downloading", auto: true, version: Some("0.2.0".into()), percent: Some(42.0), ..Default::default() };
        assert_eq!(serde_json::to_string(&s).unwrap(), r#"{"status":"downloading","auto":true,"version":"0.2.0","percent":42.0}"#);
        // Tests are debug builds, which cannot update themselves.
        assert_eq!(idle(true).status, "unsupported");
        assert!(idle(true).url.is_some());
    }
}
