// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What the app keeps between commands: its [`Kube`], each window's
//! binding to its context and the streams it runs (bindings.rs), the
//! channel each window gets its exec plugins' output on, and the theme.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use tauri::Theme;
use tauri::ipc::Channel;
use thatch_kube::{CancellationToken, ExecSink, Kube, KubeOptions, OsKeyStore};

use crate::bindings::{Bindings, SWITCHING};
use crate::updater::Updater;

/// A line an exec plugin wrote to stderr, for `onExecOutput`.
#[derive(Clone, Serialize)]
pub struct ExecLine {
    pub text: String,
}

/// The channel of each window's page, by label, with the page's
/// generation.
type ExecChannels = HashMap<String, (u64, Channel<ExecLine>)>;

pub struct AppState {
    data_dir: OnceLock<PathBuf>,
    identifier: OnceLock<String>,
    version: OnceLock<String>,
    kube: tokio::sync::OnceCell<Kube>,
    bindings: Arc<Mutex<Bindings>>,
    exec_channels: Arc<Mutex<ExecChannels>>,
    /// The theme new windows are made with: the one the windows last
    /// applied, or none for the system's.
    theme: Mutex<Option<Theme>>,
    pub updater: Updater,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            data_dir: OnceLock::new(),
            identifier: OnceLock::new(),
            version: OnceLock::new(),
            kube: tokio::sync::OnceCell::new(),
            bindings: Arc::default(),
            exec_channels: Arc::default(),
            theme: Mutex::default(),
            updater: Updater::default(),
        }
    }
}

impl AppState {
    /// init sets what [`AppState::kube`] needs, from the app's setup.
    pub fn init(&self, data_dir: PathBuf, identifier: String, version: String) {
        let _ = self.version.set(version);
        let _ = self.data_dir.set(data_dir);
        let _ = self.identifier.set(identifier);
    }

    /// plugins are the plugins installed in the app's data directory.
    pub fn plugins(&self) -> thatch_plugins::Plugins {
        let dir = self.data_dir.get().cloned().unwrap_or_else(|| std::env::temp_dir().join("thatch"));
        let plugins = thatch_plugins::Plugins::new(&dir);
        // Installing holds a plugin's engines.thatch to this version.
        match self.version.get() {
            Some(v) => plugins.for_thatch(v),
            None => plugins,
        }
    }

    /// kube is the app's `Kube`, made on first use. Making it reads the
    /// login shell's environment and asks the keychain for the vault's key,
    /// which can take a few seconds; commands that come meanwhile wait.
    pub async fn kube(&self) -> &Kube {
        self.kube
            .get_or_init(|| async {
                let dir = self.data_dir.get().cloned().unwrap_or_else(|| std::env::temp_dir().join("thatch"));
                let id = self.identifier.get().cloned().unwrap_or_else(|| "io.github.maltej.thatch".into());
                Kube::new(KubeOptions::new(dir, Arc::new(OsKeyStore::new(&id)))).await
            })
            .await
    }

    // --- Windows and their contexts (bindings.rs) ----------------------------

    /// page starts the page a window loaded, when it asks `window_info`:
    /// the streams and exec output of the page before it end.
    pub fn page(&self, label: &str) -> Option<String> {
        let (context, _) = self.bindings.lock().unwrap().page(label);
        self.exec_channels.lock().unwrap().remove(label);
        context
    }

    /// current is the window's context and generation, for a kube command.
    pub fn current(&self, label: &str) -> Result<(String, u64), String> {
        self.bindings.lock().unwrap().current(label)
    }

    pub fn window_of(&self, context: &str) -> Option<String> {
        self.bindings.lock().unwrap().window_of(context)
    }

    pub fn new_window(&self, context: &str) -> String {
        self.bindings.lock().unwrap().new_window(context)
    }

    /// switch binds the window to another context, or to the list; its
    /// streams and exec output end at once.
    pub fn switch(&self, label: &str, context: Option<&str>) {
        self.bindings.lock().unwrap().switch(label, context);
        self.exec_channels.lock().unwrap().remove(label);
    }

    /// forget forgets a window that is gone: its context, its streams and
    /// its exec channel.
    pub fn forget(&self, label: &str) {
        self.bindings.lock().unwrap().forget(label);
        self.exec_channels.lock().unwrap().remove(label);
    }

    pub fn theme(&self) -> Option<Theme> {
        *self.theme.lock().unwrap()
    }

    pub fn set_theme(&self, theme: Option<Theme>) {
        *self.theme.lock().unwrap() = theme;
    }

    // --- Streams -------------------------------------------------------------

    /// add_stream registers a stream the window starts in this generation;
    /// an error when the window has switched since.
    pub fn add_stream(&self, label: &str, generation: u64) -> Result<(u64, CancellationToken), String> {
        self.bindings.lock().unwrap().add_stream(label, generation).ok_or_else(|| SWITCHING.to_string())
    }

    pub fn end_stream(&self, id: u64) {
        self.bindings.lock().unwrap().end_stream(id);
    }

    pub fn cancel_stream(&self, label: &str, id: u64) {
        self.bindings.lock().unwrap().cancel_stream(label, id);
    }

    /// is_current says whether what was started in this generation may
    /// still deliver into the window.
    pub fn is_current(&self, label: &str, generation: u64) -> bool {
        self.bindings.lock().unwrap().is_current(label, generation)
    }

    // --- Exec output -------------------------------------------------------

    /// set_exec_channel keeps the channel the window's page gave, for the
    /// page it is.
    pub fn set_exec_channel(&self, label: &str, ch: Channel<ExecLine>) {
        let Ok((_, generation)) = self.current(label) else { return };
        self.exec_channels.lock().unwrap().insert(label.to_string(), (generation, ch));
    }

    /// exec_sink sends a plugin's stderr to the window with this label
    /// only, over the channel its page gave with `exec_output_listen`, and
    /// only while the window is in the generation the plugin runs for.
    pub fn exec_sink(&self, label: &str, generation: u64) -> ExecSink {
        let bindings = self.bindings.clone();
        let channels = self.exec_channels.clone();
        let label = label.to_string();
        Arc::new(move |line: &str| {
            if !bindings.lock().unwrap().is_current(&label, generation) {
                return;
            }
            let ch = channels.lock().unwrap().get(&label).filter(|(g, _)| *g == generation).map(|(_, c)| c.clone());
            if let Some(ch) = ch {
                let _ = ch.send(ExecLine { text: line.to_string() });
            }
        })
    }
}
