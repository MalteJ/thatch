// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! [`Kube`], what the app holds of its clusters: the sources of
//! kubeconfigs and their merged contexts, the settings and the vault, the
//! watch on the files, the exec credentials, and a client per context.
//!
//! The window never names a context to it directly: `src-tauri` maps the
//! calling window to its context and passes the name on.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde::{Deserialize, Deserializer};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::client::{ConnectResult, ContextClient};
use crate::env::Env;
use crate::error::{Error, REASON_CONNECT};
use crate::exec::{ExecCache, ExecSink};
use crate::kubeconfig::{self, ContextPrefs, ContextsState, LoadedSource, Location, Merged, Runner, SourceKind};
use crate::request::{KubeRequest, KubeResponse, StreamEvent};
use crate::settings::{PastedEntry, Settings};
use crate::vault::{KeyStore, Vault, is_pasted_id};

/// How `Kube` is set up.
pub struct KubeOptions {
    /// The app's data directory: settings.json and the vault.
    pub data_dir: PathBuf,
    /// Where the vault's key is kept.
    pub keys: Arc<dyn KeyStore>,
    /// The environment exec plugins run in, and whose `KUBECONFIG` and
    /// proxy variables count; `None` reads it (`env::load_env`).
    pub env: Option<Env>,
    /// The home directory, for `~/.kube/config`; `None` is the person's.
    pub home: Option<PathBuf>,
    /// Look for kubeconfigs in WSL distributions (Windows only).
    pub wsl: bool,
    /// Watch the kubeconfig files and read them again when they change.
    pub watch: bool,
}

impl KubeOptions {
    pub fn new(data_dir: PathBuf, keys: Arc<dyn KeyStore>) -> Self {
        Self { data_dir, keys, env: None, home: None, wsl: cfg!(windows), watch: true }
    }
}

/// A change to a context's preferences: a field that is left out stays as
/// it is; `color: null` takes the colour away.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefsPatch {
    #[serde(default)]
    pub read_only: Option<bool>,
    #[serde(default, deserialize_with = "present")]
    pub color: Option<Option<String>>,
}

fn present<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// A WSL distribution with a kubeconfig: its name and home directory.
#[derive(Debug, Clone)]
struct Distro {
    name: String,
    home: String,
}

struct Inner {
    data_dir: PathBuf,
    env: Arc<Env>,
    home: Option<PathBuf>,
    wsl: bool,
    watch: bool,
    vault: Option<Vault>,
    settings: Mutex<Settings>,
    /// Pasted kubeconfigs kept for the session, when there is no vault.
    session: Mutex<Vec<(PastedEntry, String)>>,
    merged: Mutex<Arc<Merged>>,
    state: watch::Sender<ContextsState>,
    exec_cache: Arc<ExecCache>,
    clients: Mutex<HashMap<String, Arc<ContextClient>>>,
    reload_lock: tokio::sync::Mutex<()>,
    distros: Mutex<Option<Vec<Distro>>>,
    watcher: Mutex<Option<FileWatcher>>,
}

/// What the app holds of its clusters. Cloning it is cheap.
#[derive(Clone)]
pub struct Kube {
    inner: Arc<Inner>,
}

fn path_key(p: &str) -> String {
    let p = std::path::absolute(p).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| p.to_string());
    if cfg!(windows) { p.replace('/', "\\").to_lowercase() } else { p }
}

impl Kube {
    /// new reads the environment, opens the vault, and reads the
    /// kubeconfigs once. On Windows the WSL distributions are looked for
    /// afterwards, in the background, since `wsl.exe` takes its time.
    pub async fn new(opts: KubeOptions) -> Kube {
        crate::init_tls();
        let env = match opts.env {
            Some(e) => e,
            None => crate::env::load_env().await,
        };
        let keys = opts.keys.clone();
        let dir = opts.data_dir.clone();
        // The keychain may ask the person, or hang on a Secret Service that
        // does not answer; it gets five seconds.
        let vault = tokio::time::timeout(Duration::from_secs(5), tokio::task::spawn_blocking(move || Vault::open(&dir, keys.as_ref())))
            .await
            .map_err(|_| "the keychain did not answer".to_string())
            .and_then(|r| r.map_err(|e| e.to_string()))
            .and_then(|r| r);
        let vault = match vault {
            Ok(v) => Some(v),
            Err(e) => {
                tracing::warn!("no keychain, pasted kubeconfigs are kept for the session only: {e}");
                None
            }
        };
        let settings = Settings::load(&opts.data_dir);
        let (state, _) = watch::channel(ContextsState { encryption: vault.is_some(), ..Default::default() });
        let kube = Kube {
            inner: Arc::new(Inner {
                data_dir: opts.data_dir,
                env: Arc::new(env),
                home: opts.home.or_else(std::env::home_dir),
                wsl: opts.wsl,
                watch: opts.watch,
                vault,
                settings: Mutex::new(settings),
                session: Mutex::new(Vec::new()),
                merged: Mutex::new(Arc::new(Merged::default())),
                state,
                exec_cache: Arc::new(ExecCache::default()),
                clients: Mutex::new(HashMap::new()),
                reload_lock: tokio::sync::Mutex::new(()),
                distros: Mutex::new(None),
                watcher: Mutex::new(None),
            }),
        };
        kube.reload().await;
        if kube.inner.wsl {
            let k = kube.clone();
            tokio::spawn(async move {
                k.discover_wsl().await;
                k.reload().await;
            });
        }
        kube
    }

    pub fn env(&self) -> &Env {
        &self.inner.env
    }

    pub fn encryption(&self) -> bool {
        self.inner.vault.is_some()
    }

    /// state is the current `ContextsState`.
    pub fn state(&self) -> ContextsState {
        self.inner.state.borrow().clone()
    }

    /// subscribe gives the `ContextsState` each time it changes.
    pub fn subscribe(&self) -> watch::Receiver<ContextsState> {
        self.inner.state.subscribe()
    }

    fn publish(&self) {
        let merged = self.inner.merged.lock().unwrap().clone();
        let prefs = self.inner.settings.lock().unwrap().prefs.clone();
        let st = kubeconfig::contexts_state(&merged, &prefs, self.encryption());
        self.inner.state.send_if_modified(|cur| {
            if *cur == st {
                false
            } else {
                *cur = st;
                true
            }
        });
    }

    fn save_settings(&self) -> Result<(), String> {
        let s = self.inner.settings.lock().unwrap().clone();
        s.save(&self.inner.data_dir).map_err(|e| format!("cannot save the settings: {e}"))
    }

    /// The files of the kubeconfig group: those `KUBECONFIG` names, or the
    /// default file.
    fn group_files(&self) -> Vec<(SourceKind, String)> {
        let env = &self.inner.env;
        if let Some(list) = env.get_nonempty("KUBECONFIG") {
            let mut seen = HashSet::new();
            return list
                .split(env.os().list_separator())
                .filter(|p| !p.trim().is_empty())
                .filter(|p| seen.insert(path_key(p)))
                .map(|p| (SourceKind::Env, p.to_string()))
                .collect();
        }
        match &self.inner.home {
            Some(h) => vec![(SourceKind::Default, h.join(".kube").join("config").to_string_lossy().into_owned())],
            None => Vec::new(),
        }
    }

    async fn discover_wsl(&self) {
        #[cfg(windows)]
        {
            let mut found = Vec::new();
            for name in crate::wsl::list_distros().await {
                if let Some(home) = crate::wsl::distro_home(&name).await {
                    found.push(Distro { name, home });
                }
            }
            *self.inner.distros.lock().unwrap() = Some(found);
        }
        #[cfg(not(windows))]
        {
            *self.inner.distros.lock().unwrap() = Some(Vec::new());
        }
    }

    /// reload reads all sources again and publishes the contexts.
    pub async fn reload(&self) {
        let _g = self.inner.reload_lock.lock().await;
        let mut plan: Vec<(String, SourceKind, Option<String>, String, Location, Runner)> = Vec::new();
        let mut seen = HashSet::new();
        for (kind, p) in self.group_files() {
            seen.insert(path_key(&p));
            let id = format!("{}:{p}", if kind == SourceKind::Env { "env" } else { "default" });
            plan.push((id, kind, Some(p.clone()), p.clone(), Location::Local(Some(PathBuf::from(&p))), Runner::Local));
        }
        let (files, pasted) = {
            let s = self.inner.settings.lock().unwrap();
            (s.files.clone(), s.pasted.clone())
        };
        for p in files {
            if seen.insert(path_key(&p)) {
                plan.push((format!("file:{p}"), SourceKind::File, Some(p.clone()), p.clone(), Location::Local(Some(PathBuf::from(&p))), Runner::Local));
            }
        }
        let distros = self.inner.distros.lock().unwrap().clone().unwrap_or_default();
        for d in &distros {
            let linux_path = crate::wsl::kubeconfig_path(&d.home);
            let unc = crate::wsl::unc_path(&d.name, &linux_path);
            plan.push((
                format!("wsl:{}", d.name),
                SourceKind::Wsl,
                Some(unc),
                format!("WSL: {}", d.name),
                Location::Wsl { distro: d.name.clone(), linux_path },
                Runner::Wsl { distro: d.name.clone() },
            ));
        }

        let mut sources: Vec<LoadedSource> = tokio::task::spawn_blocking(move || {
            plan.into_iter()
                .map(|(id, kind, path, label, loc, runner)| {
                    let file = path.clone().unwrap_or_default();
                    let (config, error) = match kubeconfig::read_text(Path::new(&file)) {
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (None, Some("The file does not exist.".to_string())),
                        Err(e) => (None, Some(format!("The file cannot be read: {e}"))),
                        Ok(text) => match kubeconfig::parse(&text) {
                            Ok(mut kc) => {
                                kubeconfig::resolve_paths(&mut kc, &loc);
                                (Some(kc), None)
                            }
                            Err(e) => (None, Some(format!("This is not a kubeconfig ({e})."))),
                        },
                    };
                    LoadedSource { id, kind, path, label, error, config, runner }
                })
                .collect()
        })
        .await
        .unwrap_or_default();

        // Pasted kubeconfigs come before the distributions, after the files.
        let at = sources.iter().position(|s| s.kind == SourceKind::Wsl).unwrap_or(sources.len());
        let mut pasted_sources = Vec::new();
        for e in &pasted {
            let (config, error) = match &self.inner.vault {
                Some(v) => match v.unseal(&e.id).and_then(|t| kubeconfig::parse(&t)) {
                    Ok(kc) => (Some(kc), None),
                    Err(err) => (None, Some(format!("The pasted kubeconfig cannot be read: {err}"))),
                },
                None => (None, Some("The pasted kubeconfig is kept encrypted, and the keychain cannot be reached.".to_string())),
            };
            pasted_sources.push(LoadedSource { id: format!("pasted:{}", e.id), kind: SourceKind::Pasted, path: None, label: e.label.clone(), error, config, runner: Runner::Local });
        }
        for (e, text) in self.inner.session.lock().unwrap().iter() {
            let config = kubeconfig::parse(text).ok();
            pasted_sources.push(LoadedSource { id: format!("pasted:{}", e.id), kind: SourceKind::Pasted, path: None, label: e.label.clone(), error: None, config, runner: Runner::Local });
        }
        sources.splice(at..at, pasted_sources);

        let merged = kubeconfig::merge(&sources);
        let names: HashSet<String> = merged.contexts.iter().map(|c| c.name.clone()).collect();
        self.inner.clients.lock().unwrap().retain(|n, _| names.contains(n));
        *self.inner.merged.lock().unwrap() = Arc::new(merged);
        self.publish();

        if self.inner.watch {
            let targets: Vec<(PathBuf, bool)> = sources.iter().filter_map(|s| Some((PathBuf::from(s.path.as_ref()?), s.kind == SourceKind::Wsl))).collect();
            self.rewatch(targets);
        }
    }

    /// add_file adds a kubeconfig file the person picked or dropped. A path
    /// that is already there is not added twice.
    pub async fn add_file(&self, path: &str) -> Result<ContextsState, String> {
        let p = path.trim();
        if p.is_empty() || !Path::new(p).is_absolute() {
            return Err(format!("{p:?} is not the absolute path of a file."));
        }
        let key = path_key(p);
        let known = self.group_files().iter().any(|(_, f)| path_key(f) == key) || self.inner.settings.lock().unwrap().files.iter().any(|f| path_key(f) == key);
        if !known {
            let file = PathBuf::from(p);
            let text = tokio::task::spawn_blocking(move || kubeconfig::read_text(&file))
                .await
                .map_err(|e| e.to_string())?
                .map_err(|e| format!("{p} cannot be read: {e}"))?;
            kubeconfig::check_text(&text).map_err(|e| format!("{p}: {e}"))?;
            self.inner.settings.lock().unwrap().files.push(p.to_string());
            self.save_settings()?;
        }
        self.reload().await;
        Ok(self.state())
    }

    /// add_text keeps a pasted kubeconfig: encrypted in the vault, or in
    /// memory for the session when there is no keychain.
    pub async fn add_text(&self, text: &str, label: &str) -> Result<ContextsState, String> {
        kubeconfig::check_text(text)?;
        let id = uuid::Uuid::new_v4().hyphenated().to_string();
        let label = if label.trim().is_empty() { "Pasted kubeconfig".to_string() } else { label.trim().to_string() };
        let entry = PastedEntry { id: id.clone(), label };
        match &self.inner.vault {
            Some(v) => {
                v.seal(&id, text)?;
                self.inner.settings.lock().unwrap().pasted.push(entry);
                if let Err(e) = self.save_settings() {
                    let _ = v.remove(&id);
                    return Err(e);
                }
            }
            None => self.inner.session.lock().unwrap().push((entry, text.to_string())),
        }
        self.reload().await;
        Ok(self.state())
    }

    /// remove_source removes a source the person added: a file or a
    /// pasted kubeconfig.
    pub async fn remove_source(&self, id: &str) -> Result<ContextsState, String> {
        if let Some(p) = id.strip_prefix("file:") {
            let key = path_key(p);
            self.inner.settings.lock().unwrap().files.retain(|f| path_key(f) != key);
            self.save_settings()?;
        } else if let Some(u) = id.strip_prefix("pasted:").filter(|u| is_pasted_id(u)) {
            let had = {
                let mut s = self.inner.settings.lock().unwrap();
                let n = s.pasted.len();
                s.pasted.retain(|e| e.id != u);
                n != s.pasted.len()
            };
            if had {
                self.save_settings()?;
                if let Some(v) = &self.inner.vault {
                    v.remove(u)?;
                }
            }
            self.inner.session.lock().unwrap().retain(|(e, _)| e.id != u);
        } else {
            return Err("Only added files and pasted kubeconfigs can be removed.".into());
        }
        self.reload().await;
        Ok(self.state())
    }

    /// set_prefs changes a context's preferences.
    pub fn set_prefs(&self, name: &str, patch: &PrefsPatch) -> Result<ContextsState, String> {
        {
            let mut s = self.inner.settings.lock().unwrap();
            let p = s.prefs.entry(name.to_string()).or_default();
            if let Some(r) = patch.read_only {
                p.read_only = r;
            }
            if let Some(c) = &patch.color {
                p.color = c.clone().filter(|c| !c.trim().is_empty());
            }
            if *p == ContextPrefs::default() {
                s.prefs.remove(name);
            }
        }
        self.save_settings()?;
        self.publish();
        Ok(self.state())
    }

    pub fn update_auto(&self) -> bool {
        self.inner.settings.lock().unwrap().update.auto
    }

    pub fn set_update_auto(&self, on: bool) -> Result<(), String> {
        self.inner.settings.lock().unwrap().update.auto = on;
        self.save_settings()
    }

    /// theme is the theme the windows last applied: `light`, `dark`, or
    /// none for the system's.
    pub fn theme(&self) -> Option<String> {
        self.inner.settings.lock().unwrap().theme.clone()
    }

    pub fn set_theme(&self, theme: Option<&str>) -> Result<(), String> {
        {
            let mut s = self.inner.settings.lock().unwrap();
            if s.theme.as_deref() == theme {
                return Ok(());
            }
            s.theme = theme.map(str::to_string);
        }
        self.save_settings()
    }

    /// plugin_enabled says whether an installed plugin is on.
    pub fn plugin_enabled(&self, id: &str) -> bool {
        !self.inner.settings.lock().unwrap().disabled_plugins.iter().any(|d| d == id)
    }

    /// set_plugin_enabled turns a plugin on or off.
    pub fn set_plugin_enabled(&self, id: &str, on: bool) -> Result<(), String> {
        {
            let mut s = self.inner.settings.lock().unwrap();
            s.disabled_plugins.retain(|d| d != id);
            if !on {
                s.disabled_plugins.push(id.to_string());
            }
        }
        self.save_settings()
    }

    /// has_context says whether a context of this name is known.
    pub fn has_context(&self, name: &str) -> bool {
        self.inner.merged.lock().unwrap().contexts.iter().any(|c| c.name == name)
    }

    /// client is the client of a context, made anew when its kubeconfig
    /// changed.
    pub fn client(&self, name: &str) -> Result<Arc<ContextClient>, Error> {
        let merged = self.inner.merged.lock().unwrap().clone();
        let ctx = merged
            .contexts
            .iter()
            .find(|c| c.name == name)
            .ok_or_else(|| Error::config(format!("The context {name} is no longer in the kubeconfigs.")))?;
        let mut clients = self.inner.clients.lock().unwrap();
        let fp = ctx.fingerprint();
        if let Some(c) = clients.get(name).filter(|c| c.fingerprint() == fp) {
            return Ok(c.clone());
        }
        let c = Arc::new(ContextClient::new(ctx.clone(), self.inner.env.clone(), self.inner.exec_cache.clone()));
        clients.insert(name.to_string(), c.clone());
        Ok(c)
    }

    /// request makes one request to a context's server.
    pub async fn request(&self, context: &str, req: &KubeRequest, sink: &ExecSink) -> KubeResponse {
        match self.client(context) {
            Ok(c) => c.request(req, sink).await,
            Err(e) => KubeResponse::status(502, REASON_CONNECT, &e.message),
        }
    }

    /// stream makes a streaming request to a context's server (see
    /// [`ContextClient::stream`]).
    pub async fn stream(&self, context: &str, req: &KubeRequest, sink: &ExecSink, cancel: &CancellationToken, mut emit: impl FnMut(StreamEvent) -> bool) {
        match self.client(context) {
            Ok(c) => c.stream(req, sink, cancel, emit).await,
            Err(e) => {
                let r = KubeResponse::status(502, REASON_CONNECT, &e.message);
                let _ = emit(StreamEvent::Start { status: r.status, content_type: r.content_type }) && emit(StreamEvent::Chunk { text: r.text }) && emit(StreamEvent::End);
            }
        }
    }

    /// connect checks a context (docs/bridge.md, `connect()`).
    /// endpoint is a context's cluster's server and CA, nothing of its user.
    pub async fn endpoint(&self, context: &str) -> Result<crate::client::Endpoint, Error> {
        self.client(context)?.endpoint().await
    }

    pub async fn connect(&self, context: &str, sink: &ExecSink) -> ConnectResult {
        match self.client(context) {
            Ok(c) => c.connect(sink).await,
            Err(e) => ConnectResult::Failed { ok: false, error: e.message, kind: e.kind },
        }
    }

    // --- Watching the files ------------------------------------------------

    /// rewatch watches the given files, and the directories they are in,
    /// since kubectl and editors replace a file rather than write it. A
    /// distribution's file is polled: changes inside WSL are not reported
    /// to Windows through `\\wsl.localhost`.
    fn rewatch(&self, targets: Vec<(PathBuf, bool)>) {
        let mut guard = self.inner.watcher.lock().unwrap();
        if guard.is_none() {
            match FileWatcher::start(Arc::downgrade(&self.inner)) {
                Ok(w) => *guard = Some(w),
                Err(e) => {
                    tracing::warn!("cannot watch the kubeconfigs: {e}");
                    return;
                }
            }
        }
        if let Some(w) = guard.as_mut() {
            w.set(targets);
        }
    }
}

/// The debounce after a change: kubectl writes a file in several steps.
const DEBOUNCE: Duration = Duration::from_millis(300);

struct FileWatcher {
    native: notify::RecommendedWatcher,
    poll: notify::PollWatcher,
    watched: Vec<(PathBuf, bool)>,
    targets: Arc<Mutex<HashSet<PathBuf>>>,
}

impl FileWatcher {
    fn start(inner: Weak<Inner>) -> notify::Result<FileWatcher> {
        let targets: Arc<Mutex<HashSet<PathBuf>>> = Arc::default();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<()>();
        let handler = {
            let targets = targets.clone();
            move |tx: tokio::sync::mpsc::UnboundedSender<()>| {
                let targets = targets.clone();
                move |ev: notify::Result<notify::Event>| {
                    let Ok(ev) = ev else { return };
                    if ev.kind.is_access() {
                        return;
                    }
                    let t = targets.lock().unwrap();
                    if ev.paths.iter().any(|p| t.contains(p)) {
                        let _ = tx.send(());
                    }
                }
            }
        };
        let native = notify::recommended_watcher(handler(tx.clone()))?;
        let poll = notify::PollWatcher::new(handler(tx), notify::Config::default().with_poll_interval(Duration::from_secs(5)))?;
        tokio::spawn(async move {
            while rx.recv().await.is_some() {
                tokio::time::sleep(DEBOUNCE).await;
                while rx.try_recv().is_ok() {}
                let Some(inner) = inner.upgrade() else { break };
                Kube { inner }.reload().await;
            }
        });
        Ok(FileWatcher { native, poll, watched: Vec::new(), targets })
    }

    fn set(&mut self, files: Vec<(PathBuf, bool)>) {
        use notify::{RecursiveMode, Watcher as _};
        for (p, wsl) in self.watched.drain(..) {
            let _ = if wsl { self.poll.unwatch(&p) } else { self.native.unwatch(&p) };
        }
        let mut t = HashSet::new();
        let mut dirs = HashSet::new();
        for (f, wsl) in files {
            let f = std::path::absolute(&f).unwrap_or(f);
            t.insert(f.clone());
            if wsl {
                if self.poll.watch(&f, RecursiveMode::NonRecursive).is_ok() {
                    self.watched.push((f, true));
                }
                continue;
            }
            if let Some(dir) = f.parent().map(Path::to_path_buf)
                && dirs.insert(dir.clone())
                && self.native.watch(&dir, RecursiveMode::NonRecursive).is_ok()
            {
                self.watched.push((dir, false));
            }
            // The file itself too, for a symlink whose target changes.
            if f.exists() && self.native.watch(&f, RecursiveMode::NonRecursive).is_ok() {
                self.watched.push((f, false));
            }
        }
        *self.targets.lock().unwrap() = t;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::env::Os;
    use crate::vault::{FixedKeyStore, NoKeyStore};

    const KC: &str = r#"
current-context: a
clusters: [{name: c, cluster: {server: "https://a.example"}}]
users: [{name: u, user: {token: secret-a}}]
contexts: [{name: a, context: {cluster: c, user: u}}]
"#;
    const KC2: &str = r#"
clusters: [{name: c, cluster: {server: "https://b.example"}}]
users: [{name: u, user: {token: secret-b}}]
contexts: [{name: b, context: {cluster: c, user: u, namespace: nb}}]
"#;

    async fn kube(dir: &Path, kubeconfig: Option<&str>, keys: Arc<dyn KeyStore>, watch: bool) -> Kube {
        let mut env = Env::new(Os::current());
        if let Some(k) = kubeconfig {
            env.set("KUBECONFIG", k);
        }
        let mut o = KubeOptions::new(dir.join("data"), keys);
        o.env = Some(env);
        o.home = Some(dir.join("home"));
        o.wsl = false;
        o.watch = watch;
        Kube::new(o).await
    }

    #[tokio::test]
    async fn reads_the_default_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("home/.kube")).unwrap();
        std::fs::write(dir.path().join("home/.kube/config"), KC).unwrap();
        let k = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        let st = k.state();
        assert_eq!(st.sources[0].kind, SourceKind::Default);
        assert_eq!(st.contexts[0].name, "a");
        assert_eq!(st.current.as_deref(), Some("a"));
        assert!(!st.encryption);
    }

    #[tokio::test]
    async fn adds_and_removes_files_and_pasted_texts() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.yaml");
        let missing = dir.path().join("missing.yaml");
        std::fs::write(&a, KC).unwrap();
        let sep = Os::current().list_separator();
        let list = format!("{}{sep}{}{sep}{}", a.display(), missing.display(), a.display());
        let k = kube(dir.path(), Some(&list), Arc::new(FixedKeyStore([1; 32])), false).await;
        let st = k.state();
        assert_eq!(st.sources.len(), 2, "a duplicate in KUBECONFIG is read once");
        assert_eq!(st.sources[1].error.as_deref(), Some("The file does not exist."));
        assert!(st.encryption);

        // A file that is already there is not added twice.
        let st = k.add_file(a.to_str().unwrap()).await.unwrap();
        assert_eq!(st.sources.len(), 2);
        let b = dir.path().join("b.yaml");
        std::fs::write(&b, KC2).unwrap();
        let st = k.add_file(b.to_str().unwrap()).await.unwrap();
        assert_eq!(st.sources[2].id, format!("file:{}", b.display()));
        assert_eq!(st.contexts.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        let junk = dir.path().join("junk.txt");
        std::fs::write(&junk, "hello").unwrap();
        assert!(k.add_file(junk.to_str().unwrap()).await.unwrap_err().contains("not a kubeconfig"));
        assert!(k.add_file("relative.yaml").await.is_err());

        // Pasted: kept encrypted, and there after a restart.
        assert!(k.add_text("nope", "x").await.is_err());
        let st = k.add_text(&KC2.replace("name: b", "name: p"), "mine").await.unwrap();
        let pasted = st.sources.iter().find(|s| s.kind == SourceKind::Pasted).unwrap().clone();
        assert_eq!(pasted.label, "mine");
        assert_eq!(pasted.contexts, 1);
        let enc = std::fs::read_dir(dir.path().join("data/kubeconfigs")).unwrap().count();
        assert_eq!(enc, 1);
        let settings = std::fs::read_to_string(dir.path().join("data/settings.json")).unwrap();
        assert!(!settings.contains("secret-b"));

        let k2 = kube(dir.path(), Some(&list), Arc::new(FixedKeyStore([1; 32])), false).await;
        assert!(k2.state().contexts.iter().any(|c| c.name == "p"));
        assert!(k2.state().contexts.iter().any(|c| c.name == "b"));

        // Removing.
        assert!(k2.remove_source(&st.sources[0].id).await.is_err());
        let st = k2.remove_source(&pasted.id).await.unwrap();
        assert!(!st.contexts.iter().any(|c| c.name == "p"));
        assert_eq!(std::fs::read_dir(dir.path().join("data/kubeconfigs")).unwrap().count(), 0);
        let st = k2.remove_source(&format!("file:{}", b.display())).await.unwrap();
        assert_eq!(st.contexts.len(), 1);
    }

    #[tokio::test]
    async fn without_a_keychain_pasted_texts_last_a_session() {
        let dir = tempfile::tempdir().unwrap();
        let k = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        let st = k.add_text(KC, "").await.unwrap();
        assert!(!st.encryption);
        assert_eq!(st.sources.last().unwrap().label, "Pasted kubeconfig");
        assert_eq!(st.contexts.len(), 1);
        assert!(!dir.path().join("data/kubeconfigs").exists());
        let k2 = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        assert!(k2.state().contexts.is_empty());
    }

    #[tokio::test]
    async fn keeps_prefs() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.yaml");
        std::fs::write(&a, KC).unwrap();
        let k = kube(dir.path(), Some(a.to_str().unwrap()), Arc::new(NoKeyStore), false).await;
        let mut rx = k.subscribe();
        rx.borrow_and_update();
        let patch: PrefsPatch = serde_json::from_str(r##"{"readOnly": true, "color": "#c00"}"##).unwrap();
        let st = k.set_prefs("a", &patch).unwrap();
        assert!(st.contexts[0].read_only);
        assert!(rx.has_changed().unwrap());
        let patch: PrefsPatch = serde_json::from_str(r#"{"color": null}"#).unwrap();
        let st = k.set_prefs("a", &patch).unwrap();
        assert!(st.contexts[0].read_only);
        assert_eq!(st.contexts[0].color, None);
        assert!(k.update_auto());
        k.set_update_auto(false).unwrap();
        assert!(k.plugin_enabled("feos.sandboxes"));
        k.set_plugin_enabled("feos.sandboxes", false).unwrap();
        k.set_plugin_enabled("feos.sandboxes", false).unwrap();
        let k2 = kube(dir.path(), Some(a.to_str().unwrap()), Arc::new(NoKeyStore), false).await;
        assert!(k2.state().contexts[0].read_only);
        assert!(!k2.update_auto());
        assert!(!k2.plugin_enabled("feos.sandboxes"));
        k2.set_plugin_enabled("feos.sandboxes", true).unwrap();
        assert!(k2.plugin_enabled("feos.sandboxes"));
    }

    #[tokio::test]
    async fn reads_a_file_again_when_it_changes() {
        let dir = tempfile::tempdir().unwrap();
        let a = dir.path().join("a.yaml");
        std::fs::write(&a, KC).unwrap();
        let k = kube(dir.path(), Some(a.to_str().unwrap()), Arc::new(NoKeyStore), true).await;
        let mut rx = k.subscribe();
        rx.borrow_and_update();
        // Replaced as kubectl replaces it: a new file renamed over it.
        let tmp = dir.path().join("a.yaml.tmp");
        std::fs::write(&tmp, KC2).unwrap();
        std::fs::rename(&tmp, &a).unwrap();
        tokio::time::timeout(Duration::from_secs(10), rx.changed()).await.expect("a change is seen").unwrap();
        assert_eq!(k.state().contexts[0].name, "b");
        // And written in place.
        std::fs::write(&a, KC).unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while k.state().contexts[0].name != "a" {
                rx.changed().await.unwrap();
            }
        })
        .await
        .expect("a second change is seen");
    }

    #[tokio::test]
    async fn an_unknown_context_is_a_502() {
        let dir = tempfile::tempdir().unwrap();
        let k = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        let r = k.request("nope", &KubeRequest { path: "/version".into(), ..Default::default() }, &crate::exec::no_sink()).await;
        assert_eq!(r.status, 502);
        assert!(r.text.contains("no longer in the kubeconfigs"));
    }
}
