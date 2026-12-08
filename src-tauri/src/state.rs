// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! What the app keeps between commands: its [`Kube`], the map from a
//! window's label to its context, the streams that run, and the channel
//! each window gets its exec plugins' output on.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::Serialize;
use tauri::ipc::Channel;
use thatch_kube::{CancellationToken, ExecSink, Kube, KubeOptions, OsKeyStore};

use crate::updater::Updater;

/// A line an exec plugin wrote to stderr, for `onExecOutput`.
#[derive(Clone, Serialize)]
pub struct ExecLine {
    pub text: String,
}

#[derive(Default)]
struct Windows {
    /// The context of each context window, by its label.
    contexts: HashMap<String, String>,
    next: u64,
}

pub struct AppState {
    data_dir: OnceLock<PathBuf>,
    identifier: OnceLock<String>,
    kube: tokio::sync::OnceCell<Kube>,
    windows: Mutex<Windows>,
    streams: Mutex<HashMap<u64, (String, CancellationToken)>>,
    next_stream: AtomicU64,
    exec_channels: Arc<Mutex<HashMap<String, Channel<ExecLine>>>>,
    pub updater: Updater,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            data_dir: OnceLock::new(),
            identifier: OnceLock::new(),
            kube: tokio::sync::OnceCell::new(),
            windows: Mutex::default(),
            streams: Mutex::default(),
            next_stream: AtomicU64::new(1),
            exec_channels: Arc::default(),
            updater: Updater::default(),
        }
    }
}

impl AppState {
    /// init sets what [`AppState::kube`] needs, from the app's setup.
    pub fn init(&self, data_dir: PathBuf, identifier: String) {
        let _ = self.data_dir.set(data_dir);
        let _ = self.identifier.set(identifier);
    }

    /// plugins are the plugins installed in the app's data directory.
    pub fn plugins(&self) -> thatch_plugins::Plugins {
        let dir = self.data_dir.get().cloned().unwrap_or_else(|| std::env::temp_dir().join("thatch"));
        thatch_plugins::Plugins::new(&dir)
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

    // --- Windows and their contexts ---------------------------------------

    /// context_of is the context of the window with this label.
    pub fn context_of(&self, label: &str) -> Result<String, String> {
        self.windows.lock().unwrap().contexts.get(label).cloned().ok_or_else(|| "This window has no context.".to_string())
    }

    /// label_of is the label of the window open for a context.
    pub fn label_of(&self, context: &str) -> Option<String> {
        self.windows.lock().unwrap().contexts.iter().find(|(_, c)| c.as_str() == context).map(|(l, _)| l.clone())
    }

    /// bind gives a new label to a context's window, `ctx-<n>`.
    pub fn bind(&self, context: &str) -> String {
        let mut w = self.windows.lock().unwrap();
        w.next += 1;
        let label = format!("ctx-{}", w.next);
        w.contexts.insert(label.clone(), context.to_string());
        label
    }

    /// forget forgets a window that is gone: its context, its streams and
    /// its exec channel.
    pub fn forget(&self, label: &str) {
        self.windows.lock().unwrap().contexts.remove(label);
        self.streams.lock().unwrap().retain(|_, (l, token)| {
            if l == label {
                token.cancel();
                false
            } else {
                true
            }
        });
        self.exec_channels.lock().unwrap().remove(label);
    }

    // --- Streams -------------------------------------------------------------

    pub fn add_stream(&self, label: &str) -> (u64, CancellationToken) {
        let id = self.next_stream.fetch_add(1, Ordering::Relaxed);
        let token = CancellationToken::new();
        self.streams.lock().unwrap().insert(id, (label.to_string(), token.clone()));
        (id, token)
    }

    pub fn end_stream(&self, id: u64) {
        self.streams.lock().unwrap().remove(&id);
    }

    /// cancel_stream cancels a stream of the window's own; another
    /// window's id does nothing.
    pub fn cancel_stream(&self, label: &str, id: u64) {
        let mut s = self.streams.lock().unwrap();
        if s.get(&id).is_some_and(|(l, _)| l == label)
            && let Some((_, token)) = s.remove(&id)
        {
            token.cancel();
        }
    }

    // --- Exec output -------------------------------------------------------

    pub fn set_exec_channel(&self, label: &str, ch: Channel<ExecLine>) {
        self.exec_channels.lock().unwrap().insert(label.to_string(), ch);
    }

    /// exec_sink sends a plugin's stderr to the window with this label
    /// only, over the channel it gave with `exec_output_listen`.
    pub fn exec_sink(&self, label: &str) -> ExecSink {
        let channels = self.exec_channels.clone();
        let label = label.to_string();
        Arc::new(move |line: &str| {
            let ch = channels.lock().unwrap().get(&label).cloned();
            if let Some(ch) = ch {
                let _ = ch.send(ExecLine { text: line.to_string() });
            }
        })
    }
}
