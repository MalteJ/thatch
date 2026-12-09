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
use crate::error::{Error, ErrorKind, REASON_CONNECT};
use crate::exec::{ExecCache, ExecSink};
use crate::kubeconfig::{self, ContextPrefs, ContextsState, LoadedSource, Location, Merged, ResolvedContext, Runner, SourceInfo, SourceKind, SourceOrigin};
use crate::linked::{Fetched, LinkedEntry};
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
    /// What linked contexts' requests answered, by their ids: in memory
    /// only (linked.rs).
    fetched: Mutex<HashMap<String, Fetched>>,
    fetch_lock: tokio::sync::Mutex<()>,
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

fn new_id() -> String {
    uuid::Uuid::new_v4().hyphenated().to_string()
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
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
                fetched: Mutex::new(HashMap::new()),
                fetch_lock: tokio::sync::Mutex::new(()),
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
                    LoadedSource { id, kind, path, label, error, config, runner, origin: SourceOrigin::default() }
                })
                .collect()
        })
        .await
        .unwrap_or_default();

        // Pasted kubeconfigs come before the distributions, after the files.
        let at = sources.iter().position(|s| s.kind == SourceKind::Wsl).unwrap_or(sources.len());
        let mut pasted_sources = Vec::new();
        for e in &pasted {
            let origin = SourceOrigin { plugin: e.plugin.clone(), session: false, expires_at: e.expires_at };
            let (config, error) = match &self.inner.vault {
                Some(v) => match v.unseal(&e.id).and_then(|t| kubeconfig::parse(&t)) {
                    Ok(kc) => (Some(kc), None),
                    Err(err) => (None, Some(format!("The pasted kubeconfig cannot be read: {err}"))),
                },
                None => (None, Some("The pasted kubeconfig is kept encrypted, and the keychain cannot be reached.".to_string())),
            };
            pasted_sources.push(LoadedSource { id: format!("pasted:{}", e.id), kind: SourceKind::Pasted, path: None, label: e.label.clone(), error, config, runner: Runner::Local, origin });
        }
        {
            // A session's kubeconfig whose credentials ended is gone.
            let now = now_secs();
            let mut session = self.inner.session.lock().unwrap();
            session.retain(|(e, _)| e.expires_at.is_none_or(|t| t > now));
            for (e, text) in session.iter() {
                let config = kubeconfig::parse(text).ok();
                let origin = SourceOrigin { plugin: e.plugin.clone(), session: true, expires_at: e.expires_at };
                pasted_sources.push(LoadedSource { id: format!("pasted:{}", e.id), kind: SourceKind::Pasted, path: None, label: e.label.clone(), error: None, config, runner: Runner::Local, origin });
            }
        }
        // The account's kubeconfigs, after the pasted ones.
        let account = self.inner.settings.lock().unwrap().account.clone();
        for e in &account {
            pasted_sources.push(self.account_source(e));
        }
        sources.splice(at..at, pasted_sources);

        let mut merged = kubeconfig::merge(&sources);
        self.with_linked(&mut merged);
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
        let label = if label.trim().is_empty() { "Pasted kubeconfig".to_string() } else { label.trim().to_string() };
        self.keep(text, PastedEntry { id: new_id(), label, plugin: None, expires_at: None }, false)?;
        self.reload().await;
        Ok(self.state())
    }

    /// add_plugin_text keeps a kubeconfig a plugin handed the window, after
    /// the person confirmed it there (ADR 0011, `addKubeconfig`; the
    /// caller checked the plugin's grant): only one that carries its
    /// credentials (check_plugin_text). A context whose name is taken gets
    /// a free one. With `session`, or when there is no keychain, it is kept
    /// in memory, and goes when the app quits or at `expires_at`; else
    /// encrypted, as a pasted one. It gives the contexts' names.
    pub async fn add_plugin_text(&self, text: &str, label: &str, plugin: &str, session: bool, expires_at: Option<u64>) -> Result<(ContextsState, Vec<String>), String> {
        let mut kc = kubeconfig::check_plugin_text(text)?;
        if expires_at.is_some_and(|t| t <= now_secs()) {
            return Err("Its credentials have ended already.".into());
        }
        let taken: HashSet<String> = self.inner.merged.lock().unwrap().contexts.iter().map(|c| c.name.clone()).collect();
        let names = kubeconfig::rename_taken(&mut kc, &taken);
        // JSON is YAML; the secrets serialize as they are.
        let text = serde_json::to_string(&kc).map_err(|e| e.to_string())?;
        let label = if label.trim().is_empty() { format!("From {plugin}") } else { label.trim().chars().take(200).collect() };
        let entry = PastedEntry { id: new_id(), label, plugin: Some(plugin.to_string()), expires_at };
        let id = entry.id.clone();
        let in_session = self.keep(&text, entry, session)?;
        if in_session && let Some(t) = expires_at {
            let k = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(t.saturating_sub(now_secs()))).await;
                let had = {
                    let mut s = k.inner.session.lock().unwrap();
                    let n = s.len();
                    s.retain(|(e, _)| e.id != id);
                    n != s.len()
                };
                if had {
                    k.reload().await;
                }
            });
        }
        self.reload().await;
        Ok((self.state(), names))
    }

    /// describe_plugin_text tells what a kubeconfig a plugin hands the
    /// window holds, as add_plugin_text would add it.
    pub fn describe_plugin_text(&self, text: &str) -> kubeconfig::Described {
        let taken: HashSet<String> = self.inner.merged.lock().unwrap().contexts.iter().map(|c| c.name.clone()).collect();
        kubeconfig::describe(text, &taken)
    }

    /// keep keeps a text: in the vault, or in memory for the session when
    /// asked to or when there is no keychain. It says whether it is in
    /// memory.
    fn keep(&self, text: &str, entry: PastedEntry, session: bool) -> Result<bool, String> {
        match &self.inner.vault {
            Some(v) if !session => {
                let id = entry.id.clone();
                v.seal(&id, text)?;
                self.inner.settings.lock().unwrap().pasted.push(entry);
                if let Err(e) = self.save_settings() {
                    let _ = v.remove(&id);
                    return Err(e);
                }
                Ok(false)
            }
            _ => {
                self.inner.session.lock().unwrap().push((entry, text.to_string()));
                Ok(true)
            }
        }
    }

    // --- Linked contexts (linked.rs) ------------------------------------

    /// with_linked puts the linked contexts into merged contexts, after the
    /// kubeconfigs' (a name a kubeconfig has wins), with the credentials
    /// their requests answered, if any yet.
    fn with_linked(&self, merged: &mut Merged) {
        merged.contexts.retain(|c| c.linked.is_none());
        merged.sources.retain(|s| s.kind != SourceKind::Linked);
        let entries = self.inner.settings.lock().unwrap().linked.clone();
        let fetched = self.inner.fetched.lock().unwrap();
        for e in entries {
            let taken = merged.contexts.iter().any(|c| c.name == e.name);
            let f = fetched.get(&e.id);
            if !taken {
                merged.contexts.push(ResolvedContext {
                    name: e.name.clone(),
                    namespace: f.and_then(|f| f.namespace.clone()),
                    cluster_name: e.name.clone(),
                    user_name: e.badge.clone().unwrap_or_else(|| "linked".into()),
                    cluster: f.map(|f| f.cluster.clone()),
                    user: f.map(|f| f.user.clone()),
                    source: format!("linked:{}", e.id),
                    runner: Runner::Local,
                    linked: Some(e.info()),
                });
            }
            merged.sources.push(SourceInfo {
                id: format!("linked:{}", e.id),
                kind: SourceKind::Linked,
                path: None,
                label: e.name.clone(),
                error: taken.then(|| format!("A kubeconfig has a context {} already.", e.name)),
                contexts: usize::from(!taken),
                origin: SourceOrigin { plugin: Some(e.plugin.clone()), session: false, expires_at: f.map(|f| f.expires_at) },
            });
        }
    }

    /// relink puts what the linked contexts' requests answered into the
    /// contexts, and tells the windows (a linked context's server).
    fn relink(&self) {
        let mut merged = (**self.inner.merged.lock().unwrap()).clone();
        self.with_linked(&mut merged);
        *self.inner.merged.lock().unwrap() = Arc::new(merged);
        self.publish();
    }

    fn linked_entry(&self, context: &str) -> Option<LinkedEntry> {
        let id = self.inner.merged.lock().unwrap().contexts.iter().find(|c| c.name == context)?.linked.as_ref()?.id.clone();
        self.inner.settings.lock().unwrap().linked.iter().find(|e| e.id == id).cloned()
    }

    /// add_linked keeps a linked context's recipe, after the person
    /// confirmed it (ADR 0011, `addLinkedContext`; the caller checked the
    /// plugin's grant): its source must be a context of a kubeconfig, its
    /// request a POST to an object's subresource (linked::check_recipe).
    /// The same source and path again is the same linked context. It
    /// gives the context's name, and whether it was there already. Its
    /// request is made when the context is first used.
    #[allow(clippy::too_many_arguments)]
    pub async fn add_linked(
        &self,
        name: &str,
        source: &str,
        plugin: &str,
        badge: Option<&str>,
        path: &str,
        body: serde_json::Value,
        kubeconfig_path: &str,
        expires_path: Option<&str>,
    ) -> Result<(ContextsState, String, bool), String> {
        crate::linked::check_recipe("POST", path, kubeconfig_path)?;
        if let Some(p) = expires_path
            && !crate::linked::simple_path(p)
        {
            return Err(format!("{p} is not a path into the answer, like .status.expirationTimestamp"));
        }
        if !body.is_object() || body.to_string().len() > 16 * 1024 {
            return Err("the request's body is not a JSON object (of at most 16 KiB)".into());
        }
        let src = self.inner.merged.lock().unwrap().contexts.iter().find(|c| c.name == source).map(|c| c.linked.is_some());
        match src {
            None => return Err(format!("There is no context {source}.")),
            Some(true) => return Err(format!("{source} is a linked context itself: a linked context's source is a kubeconfig's context.")),
            Some(false) => {}
        }
        if let Some(e) = self.inner.settings.lock().unwrap().linked.iter().find(|e| e.source == source && e.path == path) {
            return Ok((self.state(), e.name.clone(), true));
        }
        let base = name.trim().chars().take(120).collect::<String>();
        let base = if base.is_empty() { path.rsplit('/').nth(1).unwrap_or("linked").to_string() } else { base };
        let wanted = match badge {
            Some(b) if !b.trim().is_empty() => format!("{source} › {base} ({})", b.trim()),
            _ => format!("{source} › {base}"),
        };
        let taken: HashSet<String> = self.inner.merged.lock().unwrap().contexts.iter().map(|c| c.name.clone()).collect();
        let mut name = wanted.clone();
        let mut n = 2;
        while taken.contains(&name) {
            name = format!("{wanted} {n}");
            n += 1;
        }
        let entry = LinkedEntry {
            id: new_id(),
            name: name.clone(),
            source: source.to_string(),
            plugin: plugin.to_string(),
            badge: badge.map(|b| b.trim().chars().take(24).collect()).filter(|b: &String| !b.is_empty()),
            path: path.to_string(),
            body,
            kubeconfig_path: kubeconfig_path.to_string(),
            expires_path: expires_path.map(str::to_string),
        };
        self.inner.settings.lock().unwrap().linked.push(entry);
        self.save_settings()?;
        self.relink();
        Ok((self.state(), name, false))
    }

    /// fetch_linked makes a linked context's request through its source,
    /// unless what it answered last lasts a while yet (or `force`), and
    /// keeps the answer in memory. Its errors are the source's, named.
    async fn fetch_linked(&self, e: &LinkedEntry, sink: &ExecSink, force: bool) -> Result<(), Error> {
        let _g = self.inner.fetch_lock.lock().await;
        let now = now_secs();
        if !force && self.inner.fetched.lock().unwrap().get(&e.id).is_some_and(|f| f.fresh(now)) {
            return Ok(());
        }
        let named = |er: Error| Error::new(er.kind, format!("{}: {}", e.source, er.message));
        if self.linked_entry(&e.source).is_some() {
            return Err(Error::config(format!("{} is a linked context itself.", e.source)));
        }
        let src = self.client(&e.source).map_err(named)?;
        let mut headers = std::collections::BTreeMap::new();
        headers.insert("Content-Type".to_string(), "application/json".to_string());
        headers.insert("Accept".to_string(), "application/json".to_string());
        let req = KubeRequest { method: Some("POST".into()), path: e.path.clone(), query: None, headers: Some(headers), body: Some(e.body.to_string()) };
        let (status, text) = src.request_raw(&req, sink).await.map_err(named)?;
        if !(200..300).contains(&status) {
            let msg = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(str::to_string))
                .unwrap_or_else(|| format!("HTTP {status}"));
            return Err(match status {
                401 => Error::new(ErrorKind::Unauthorized, format!("{}: login needed ({msg})", e.source)),
                403 => Error::new(ErrorKind::Unauthorized, format!("{}: it may not get these credentials ({msg})", e.source)),
                _ => Error::new(ErrorKind::Unreachable, format!("{}: {msg}", e.source)),
            });
        }
        let f = crate::linked::read_answer(&text, e, now).map_err(|m| Error::config(format!("{}: {m}", e.source)))?;
        self.inner.fetched.lock().unwrap().insert(e.id.clone(), f);
        self.relink();
        Ok(())
    }

    /// ready_client is the client of a context, once a linked one has its
    /// credentials.
    async fn ready_client(&self, context: &str, sink: &ExecSink) -> Result<Arc<ContextClient>, Error> {
        if let Some(e) = self.linked_entry(context) {
            self.fetch_linked(&e, sink, false).await?;
        }
        self.client(context)
    }

    /// remove_source removes a source the person added: a file, a pasted
    /// kubeconfig, or a linked context's recipe.
    pub async fn remove_source(&self, id: &str) -> Result<ContextsState, String> {
        if let Some(u) = id.strip_prefix("linked:") {
            let had = {
                let mut s = self.inner.settings.lock().unwrap();
                let n = s.linked.len();
                s.linked.retain(|e| e.id != u);
                n != s.linked.len()
            };
            if !had {
                return Err(format!("There is no linked context {u}."));
            }
            self.inner.fetched.lock().unwrap().remove(u);
            self.save_settings()?;
            self.reload().await;
            return Ok(self.state());
        }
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

    // --- Other secrets of the app ------------------------------------------
    //
    // The vault keeps the app's other secrets the same way, by a UUID of
    // their own: the Anthropic API key of "Hook up Claude" (ADR 0012).

    /// seal_secret keeps a secret in the vault; without a keychain, it
    /// cannot be kept.
    pub fn seal_secret(&self, id: &str, text: &str) -> Result<(), String> {
        self.inner.vault.as_ref().ok_or("there is no keychain to keep it in")?.seal(id, text)
    }

    /// unseal_secret reads a secret from the vault, if it is there.
    pub fn unseal_secret(&self, id: &str) -> Option<String> {
        self.inner.vault.as_ref()?.unseal(id).ok()
    }

    pub fn remove_secret(&self, id: &str) -> Result<(), String> {
        match &self.inner.vault {
            Some(v) => v.remove(id),
            None => Ok(()),
        }
    }

    // --- The account's kubeconfigs ---------------------------------------
    //
    // src-tauri's account.rs syncs them with the Thatch account. Each is
    // an item (thatch_account::Item, JSON with its `kubeconfig`), kept in
    // the vault by its id, so that it works offline; the settings list
    // those that are shown, as sources `account:<id>`.

    /// account_entries are the account's kubeconfigs that are shown.
    pub fn account_entries(&self) -> Vec<crate::settings::AccountEntry> {
        self.inner.settings.lock().unwrap().account.clone()
    }

    /// set_account_entries shows these of the account's kubeconfigs, and
    /// no others; their items must be in the vault (seal_secret).
    pub async fn set_account_entries(&self, entries: Vec<crate::settings::AccountEntry>) -> Result<ContextsState, String> {
        if let Some(e) = entries.iter().find(|e| !is_pasted_id(&e.id)) {
            return Err(format!("{} is not the id of an account's kubeconfig", e.id));
        }
        let changed = {
            let mut s = self.inner.settings.lock().unwrap();
            let changed = s.account != entries;
            s.account = entries;
            changed
        };
        if changed {
            self.save_settings()?;
            self.reload().await;
        }
        Ok(self.state())
    }

    /// account_source reads an account's kubeconfig from the vault.
    fn account_source(&self, e: &crate::settings::AccountEntry) -> LoadedSource {
        let text = match &self.inner.vault {
            Some(v) => v.unseal(&e.id).and_then(|t| {
                let item: serde_json::Value = serde_json::from_str(&t).map_err(|e| e.to_string())?;
                item.get("kubeconfig").and_then(|k| k.as_str()).map(str::to_string).ok_or_else(|| "it has no kubeconfig".to_string())
            }),
            None => Err("it is kept encrypted, and the keychain cannot be reached".to_string()),
        };
        let (config, error) = match text.and_then(|t| kubeconfig::parse(&t)) {
            Ok(kc) => (Some(kc), None),
            Err(err) => (None, Some(format!("The account's kubeconfig cannot be read: {err}"))),
        };
        LoadedSource { id: format!("account:{}", e.id), kind: SourceKind::Account, path: None, label: e.label.clone(), error, config, runner: Runner::Local, origin: SourceOrigin::default() }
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

    /// request makes one request to a context's server. A linked
    /// context's server that answers 401 gets the request again, with
    /// credentials asked for anew.
    pub async fn request(&self, context: &str, req: &KubeRequest, sink: &ExecSink) -> KubeResponse {
        let r = match self.ready_client(context, sink).await {
            Ok(c) => c.request(req, sink).await,
            Err(e) => return KubeResponse::status(502, REASON_CONNECT, &e.message),
        };
        if r.status == 401
            && let Some(e) = self.linked_entry(context)
        {
            if let Err(er) = self.fetch_linked(&e, sink, true).await {
                return KubeResponse::status(502, REASON_CONNECT, &er.message);
            }
            if let Ok(c) = self.client(context) {
                return c.request(req, sink).await;
            }
        }
        r
    }

    /// stream makes a streaming request to a context's server (see
    /// [`ContextClient::stream`]).
    pub async fn stream(&self, context: &str, req: &KubeRequest, sink: &ExecSink, cancel: &CancellationToken, mut emit: impl FnMut(StreamEvent) -> bool) {
        match self.ready_client(context, sink).await {
            Ok(c) => {
                // A linked context's 401: its next request asks anew.
                let linked = self.linked_entry(context).map(|e| e.id);
                let fetched = &self.inner.fetched;
                c.stream(req, sink, cancel, |ev| {
                    if let (Some(id), StreamEvent::Start { status: 401, .. }) = (&linked, &ev) {
                        fetched.lock().unwrap().remove(id);
                    }
                    emit(ev)
                })
                .await
            }
            Err(e) => {
                let r = KubeResponse::status(502, REASON_CONNECT, &e.message);
                let _ = emit(StreamEvent::Start { status: r.status, content_type: r.content_type }) && emit(StreamEvent::Chunk { text: r.text }) && emit(StreamEvent::End);
            }
        }
    }

    /// connect checks a context (docs/bridge.md, `connect()`).
    /// endpoint is a context's cluster's server and CA, nothing of its user.
    pub async fn endpoint(&self, context: &str) -> Result<crate::client::Endpoint, Error> {
        self.ready_client(context, &crate::exec::no_sink()).await?.endpoint().await
    }

    pub async fn connect(&self, context: &str, sink: &ExecSink) -> ConnectResult {
        let r = match self.ready_client(context, sink).await {
            Ok(c) => c.connect(sink).await,
            Err(e) => return ConnectResult::Failed { ok: false, error: e.message, kind: e.kind },
        };
        if let ConnectResult::Failed { kind: ErrorKind::Unauthorized, .. } = &r
            && let Some(e) = self.linked_entry(context)
        {
            if let Err(er) = self.fetch_linked(&e, sink, true).await {
                return ConnectResult::Failed { ok: false, error: er.message, kind: er.kind };
            }
            if let Ok(c) = self.client(context) {
                return c.connect(sink).await;
            }
        }
        r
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
    async fn a_plugins_kubeconfig_is_checked_renamed_and_kept_as_asked() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("home/.kube")).unwrap();
        std::fs::write(dir.path().join("home/.kube/config"), KC).unwrap();
        let k = kube(dir.path(), None, Arc::new(FixedKeyStore([2; 32])), false).await;

        // It must carry its credentials: no command, no file.
        let exec = KC2.replace("{token: secret-b}", "{exec: {command: /bin/sh, apiVersion: client.authentication.k8s.io/v1}}");
        assert!(k.add_plugin_text(&exec, "x", "p.q", true, None).await.unwrap_err().contains("runs a command"));
        let file = KC2.replace("{token: secret-b}", "{tokenFile: /etc/shadow}");
        assert!(k.add_plugin_text(&file, "x", "p.q", true, None).await.unwrap_err().contains("from a file"));
        let ca = KC2.replace(r#"server: "https://b.example""#, r#"server: "https://b.example", certificate-authority: /etc/x"#);
        assert!(k.add_plugin_text(&ca, "x", "p.q", true, None).await.unwrap_err().contains("CA from a file"));
        assert!(k.add_plugin_text(KC2, "x", "p.q", true, Some(now_secs() - 1)).await.unwrap_err().contains("ended"));

        // A taken name gets a free one, so it is not hidden by the file's.
        let (st, names) = k.add_plugin_text(KC, "Shoot dev/a", "maltej.gardener", true, Some(now_secs() + 3600)).await.unwrap();
        assert_eq!(names, ["a (2)"]);
        let src = st.sources.iter().find(|s| s.label == "Shoot dev/a").unwrap();
        assert_eq!((src.origin.plugin.as_deref(), src.origin.session, src.contexts), (Some("maltej.gardener"), true, 1));
        assert!(src.origin.expires_at.is_some());
        let c = st.contexts.iter().find(|c| c.name == "a (2)").unwrap();
        assert_eq!(c.server, "https://a.example");
        let json = serde_json::to_value(src).unwrap();
        assert_eq!((json["plugin"].as_str(), json["session"].as_bool()), (Some("maltej.gardener"), Some(true)));
        // For the session: nothing on disk.
        assert!(!dir.path().join("data/kubeconfigs").exists());

        // Kept: encrypted, and there after a restart, with its plugin.
        let (_, names) = k.add_plugin_text(KC2, "", "maltej.gardener", false, None).await.unwrap();
        assert_eq!(names, ["b"]);
        assert_eq!(std::fs::read_dir(dir.path().join("data/kubeconfigs")).unwrap().count(), 1);
        let k2 = kube(dir.path(), None, Arc::new(FixedKeyStore([2; 32])), false).await;
        let st = k2.state();
        assert!(st.contexts.iter().any(|c| c.name == "b") && !st.contexts.iter().any(|c| c.name == "a (2)"));
        let kept = st.sources.iter().find(|s| s.kind == SourceKind::Pasted).unwrap();
        assert_eq!((kept.label.as_str(), kept.origin.plugin.as_deref(), kept.origin.session), ("From maltej.gardener", Some("maltej.gardener"), false));
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_kubeconfig_goes_when_its_credentials_end() {
        let dir = tempfile::tempdir().unwrap();
        let k = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        let (st, _) = k.add_plugin_text(KC2, "short", "p.q", true, Some(now_secs() + 600)).await.unwrap();
        assert_eq!(st.contexts.len(), 1);
        let mut rx = k.subscribe();
        tokio::time::sleep(Duration::from_secs(601)).await;
        let _ = tokio::time::timeout(Duration::from_secs(5), rx.changed()).await;
        assert!(k.state().contexts.is_empty(), "{:?}", k.state().contexts);
    }

    #[tokio::test]
    async fn describes_a_plugins_kubeconfig_without_its_secrets() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("home/.kube")).unwrap();
        std::fs::write(dir.path().join("home/.kube/config"), KC2).unwrap();
        let k = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        // {"sub":"x","exp":1900000000}
        let jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4IiwiZXhwIjoxOTAwMDAwMDAwfQ.sig";
        let text = KC2.replace("secret-b", jwt).replace(r#"server: "https://b.example""#, r#"server: "https://b.example", insecure-skip-tls-verify: true"#);
        let d = k.describe_plugin_text(&text);
        assert_eq!(d.problem, None);
        assert_eq!(d.token_expires_at, Some(1_900_000_000));
        let c = &d.contexts[0];
        assert_eq!((c.name.as_str(), c.renamed_from.as_deref(), c.server.as_str(), c.user.as_str(), c.namespace.as_deref(), c.insecure),
            ("b (2)", Some("b"), "https://b.example", "u", Some("nb"), true));
        assert!(!serde_json::to_string(&d).unwrap().contains("eyJ"));
        assert!(k.describe_plugin_text("kind: Config").problem.unwrap().contains("no contexts"));
    }

    /// serve answers HTTP/1.1 requests on 127.0.0.1 with `answer(method,
    /// path, authorization, body)`, one per connection.
    async fn serve(answer: impl Fn(&str, &str, &str, &str) -> (u16, String) + Send + Sync + 'static) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let answer = Arc::new(answer);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = l.accept().await else { return };
                let answer = answer.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let (head, body) = loop {
                        let n = sock.read(&mut chunk).await.unwrap_or(0);
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&chunk[..n]);
                        let text = String::from_utf8_lossy(&buf).to_string();
                        if let Some(i) = text.find("\r\n\r\n") {
                            let head = text[..i].to_string();
                            let len = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
                            if buf.len() >= i + 4 + len {
                                break (head, String::from_utf8_lossy(&buf[i + 4..i + 4 + len]).to_string());
                            }
                        }
                    };
                    let first = head.lines().next().unwrap_or("").to_string();
                    let mut parts = first.split(' ');
                    let (m, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
                    let auth = head.lines().find_map(|l| l.split_once(':').filter(|(k, _)| k.eq_ignore_ascii_case("authorization")).map(|(_, v)| v.trim().to_string())).unwrap_or_default();
                    let (status, text) = answer(m, path, &auth, &body);
                    let res = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len());
                    let _ = sock.write_all(res.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn a_linked_context_gets_its_credentials_through_its_source() {
        use base64::Engine;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        let issued = Arc::new(AtomicUsize::new(0)); // the garden's answers
        let valid = Arc::new(AtomicUsize::new(0)); // the shoot's token that works
        let garden_ok = Arc::new(AtomicBool::new(true)); // the garden's own login
        let shoot = {
            let valid = valid.clone();
            serve(move |_, _, auth, _| {
                if auth == format!("Bearer shoot-{}", valid.load(Ordering::SeqCst)) {
                    (200, r#"{"gitVersion":"v1.31.0"}"#.into())
                } else {
                    (401, r#"{"kind":"Status","message":"Unauthorized"}"#.into())
                }
            })
            .await
        };
        let garden = {
            let (issued, valid, garden_ok, shoot) = (issued.clone(), valid.clone(), garden_ok.clone(), shoot.clone());
            serve(move |m, path, auth, body| {
                if !garden_ok.load(Ordering::SeqCst) || auth != "Bearer garden-token" {
                    return (401, r#"{"kind":"Status","message":"Unauthorized"}"#.into());
                }
                assert_eq!((m, path), ("POST", "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/viewerkubeconfig"));
                assert!(body.contains("expirationSeconds"));
                let n = issued.fetch_add(1, Ordering::SeqCst) + 1;
                valid.store(n, Ordering::SeqCst);
                let kc = format!("clusters: [{{name: s, cluster: {{server: '{shoot}'}}}}]\nusers: [{{name: u, user: {{token: shoot-{n}}}}}]\ncontexts: [{{name: c, context: {{cluster: s, user: u}}}}]\ncurrent-context: c\n");
                (201, serde_json::json!({"status": {"kubeconfig": base64::engine::general_purpose::STANDARD.encode(kc)}}).to_string())
            })
            .await
        };
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("home/.kube")).unwrap();
        let kc = format!("clusters: [{{name: g, cluster: {{server: '{garden}'}}}}]\nusers: [{{name: u, user: {{token: garden-token}}}}]\ncontexts: [{{name: garden, context: {{cluster: g, user: u}}}}]\n");
        std::fs::write(dir.path().join("home/.kube/config"), kc).unwrap();
        let k = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        let path = "/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/viewerkubeconfig";
        let body = serde_json::json!({"apiVersion": "authentication.gardener.cloud/v1alpha1", "kind": "ViewerKubeconfigRequest", "spec": {"expirationSeconds": 600}});
        let add = |p: &'static str, src: &'static str| {
            let (k, body) = (k.clone(), body.clone());
            async move { k.add_linked("a", src, "p.q", Some("viewer"), p, body, ".status.kubeconfig", None).await }
        };
        assert!(add("/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a", "garden").await.is_err());
        assert!(add(path, "nope").await.unwrap_err().contains("no context nope"));
        let (st, name, existed) = add(path, "garden").await.unwrap();
        assert_eq!((name.as_str(), existed), ("garden › a (viewer)", false));
        let c = st.contexts.iter().find(|c| c.name == name).unwrap();
        assert_eq!(c.linked.as_ref().unwrap().from, "garden");
        assert_eq!(issued.load(Ordering::SeqCst), 0, "asked for when first used");
        assert!(add(path, "garden").await.unwrap().2, "the same recipe is the same context");

        let get = KubeRequest { method: None, path: "/version".into(), query: None, headers: None, body: None };
        let sink = crate::exec::no_sink();
        assert_eq!(k.request(&name, &get, &sink).await.status, 200);
        assert_eq!(k.request(&name, &get, &sink).await.status, 200);
        assert_eq!(issued.load(Ordering::SeqCst), 1, "kept while it lasts");
        assert_eq!(k.state().contexts.iter().find(|c| c.name == name).unwrap().server, shoot);

        // Shortly before its end, it is asked for anew.
        let id = k.linked_entry(&name).unwrap().id;
        k.inner.fetched.lock().unwrap().get_mut(&id).unwrap().expires_at = now_secs() + 30;
        assert_eq!(k.request(&name, &get, &sink).await.status, 200);
        assert_eq!(issued.load(Ordering::SeqCst), 2);

        // A 401: asked for anew, and the request made again.
        valid.store(99, Ordering::SeqCst);
        assert_eq!(k.request(&name, &get, &sink).await.status, 200);
        assert_eq!(issued.load(Ordering::SeqCst), 3);

        // The garden's login is gone: the source's error, named.
        garden_ok.store(false, Ordering::SeqCst);
        valid.store(99, Ordering::SeqCst);
        let r = k.request(&name, &get, &sink).await;
        assert_eq!(r.status, 502);
        assert!(r.text.contains("garden: login needed"), "{}", r.text);
        match k.connect(&name, &sink).await {
            ConnectResult::Failed { error, kind, .. } => assert_eq!((kind, error.starts_with("garden: login needed")), (ErrorKind::Unauthorized, true)),
            other => panic!("{other:?}"),
        }

        // On disk: the recipe, never a credential.
        let settings = std::fs::read_to_string(dir.path().join("data/settings.json")).unwrap();
        assert!(settings.contains("viewerkubeconfig") && !settings.contains("shoot-") && !settings.contains("garden-token"), "{settings}");
        // After a restart: there, and asked for anew when used.
        garden_ok.store(true, Ordering::SeqCst);
        let k2 = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        assert!(k2.state().contexts.iter().any(|c| c.name == name && c.server.is_empty()));
        assert_eq!(k2.request(&name, &get, &sink).await.status, 200);
        assert_eq!(issued.load(Ordering::SeqCst), 4);
        // Removed.
        let st = k2.remove_source(&format!("linked:{id}")).await.unwrap();
        assert!(!st.contexts.iter().any(|c| c.name == name));
        assert!(!std::fs::read_to_string(dir.path().join("data/settings.json")).unwrap().contains("viewerkubeconfig"));
    }

    #[test]
    fn renames_taken_contexts() {
        let mut kc = kubeconfig::parse("current-context: a\ncontexts: [{name: a, context: {cluster: c}}, {name: a, context: {cluster: d}}, {name: z, context: {cluster: c}}]").unwrap();
        let taken: HashSet<String> = ["a".to_string(), "a (2)".to_string()].into();
        assert_eq!(kubeconfig::rename_taken(&mut kc, &taken), ["a (3)", "a (4)", "z"]);
        assert_eq!(kc.current_context.as_deref(), Some("a (3)"));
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
    async fn keeps_other_secrets_in_the_vault() {
        let dir = tempfile::tempdir().unwrap();
        let k = kube(dir.path(), None, Arc::new(FixedKeyStore([3; 32])), false).await;
        let id = "c1a0de00-7ea7-4c00-8000-000000000012";
        assert_eq!(k.unseal_secret(id), None);
        k.seal_secret(id, "sk-ant-secret").unwrap();
        assert_eq!(k.unseal_secret(id).as_deref(), Some("sk-ant-secret"));
        assert!(k.state().sources.iter().all(|s| s.kind != SourceKind::Pasted), "not a kubeconfig");
        k.remove_secret(id).unwrap();
        assert_eq!(k.unseal_secret(id), None);
        let none = kube(dir.path(), None, Arc::new(NoKeyStore), false).await;
        assert!(none.seal_secret(id, "x").is_err());
    }

    #[tokio::test]
    async fn shows_the_accounts_kubeconfigs_from_the_vault() {
        let dir = tempfile::tempdir().unwrap();
        let k = kube(dir.path(), None, Arc::new(FixedKeyStore([4; 32])), false).await;
        let id = "1b0e9a52-35c7-4d1f-9a43-5b6b0f2b7c11";
        let item = serde_json::json!({ "v": 1, "label": "prod", "kubeconfig": KC2, "prefs": {}, "createdAt": "2026-12-09T10:00:00Z" });
        k.seal_secret(id, &item.to_string()).unwrap();
        let entry = crate::settings::AccountEntry { id: id.into(), label: "prod".into() };
        let st = k.set_account_entries(vec![entry.clone()]).await.unwrap();
        let src = st.sources.iter().find(|s| s.id == format!("account:{id}")).unwrap();
        assert_eq!((src.kind, src.label.as_str(), src.contexts, src.error.as_deref()), (SourceKind::Account, "prod", 1, None));
        assert_eq!(st.contexts.iter().find(|c| c.name == "b").unwrap().source, format!("account:{id}"));
        assert!(!serde_json::to_string(&st).unwrap().contains("secret-b"));
        // kept in the settings, and read again at the next start
        drop(k);
        let k = kube(dir.path(), None, Arc::new(FixedKeyStore([4; 32])), false).await;
        assert_eq!(k.account_entries(), vec![entry]);
        assert!(k.has_context("b"));
        // an item that is not in the vault is a source with an error
        k.remove_secret(id).unwrap();
        k.reload().await;
        assert!(k.state().sources.iter().any(|s| s.kind == SourceKind::Account && s.error.is_some()));
        let st = k.set_account_entries(Vec::new()).await.unwrap();
        assert!(st.sources.iter().all(|s| s.kind != SourceKind::Account));
        assert!(k.set_account_entries(vec![crate::settings::AccountEntry { id: "../x".into(), label: "x".into() }]).await.is_err());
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
