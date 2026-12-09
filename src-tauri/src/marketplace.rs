// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The marketplace (ADR 0010): its index, read by the backend, and its
//! packages, downloaded and checked here before the window shows their
//! permissions. What is checked is in thatch_plugins::market; here is the
//! network.
//!
//! - The index is read at the start, once a day, and when the person asks
//!   (`marketplace_index` with `refresh`), from
//!   `https://thatch2000.github.io/thatch-plugins/index.json`, and kept in
//!   `<app data>/marketplace/` with its ETag, so that an unchanged index is
//!   a 304. The request carries no cookie and nothing about the person or
//!   their clusters: its User-Agent is "Thatch", and nothing else is sent.
//! - A package is downloaded only from the URL the index has for it, a
//!   release asset on GitHub, following redirects only to GitHub's
//!   storage, and is kept only when its SHA-256 is the index's.
//! - Installed plugins are updated by themselves when the index has a
//!   newer version whose permissions the person granted already; any
//!   other update waits for the person (the window's "Update").

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use thatch_plugins::market;
use url::Url;

use crate::commands::PluginInfo;
use crate::state::AppState;

type Res<T> = Result<T, String>;

/// The index is read again when it is older than this.
const STALE: u64 = 24 * 3600;
/// The updater looks at the index this often.
const EVERY: Duration = Duration::from_secs(24 * 3600);
const USER_AGENT: &str = "Thatch";

/// The index as the window gets it: the index (checked), when it was
/// read, and why it could not be read now, if it could not; then the
/// index is the one read before, if any.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexAnswer {
    pub index: Option<Value>,
    pub fetched_at: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Meta {
    etag: Option<String>,
    fetched_at: Option<String>,
    fetched_unix: Option<u64>,
}

/// The marketplace of an app: where it keeps the index and the packages.
pub struct Market {
    dir: PathBuf,
    url: String,
    thatch: String,
    lock: tokio::sync::Mutex<()>,
    /// Whether the index was read in this run of the app: the first
    /// look at it reads it.
    fetched: AtomicBool,
}

fn now_unix() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// rfc3339 is a time in seconds since the epoch as `2026-12-08T17:03:05Z`.
fn rfc3339(secs: u64) -> String {
    let days = (secs / 86400) as i64;
    let rem = secs % 86400;
    // civil from days (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

/// index_url is where the index is read: THATCH_MARKETPLACE_URL when it is
/// https (or http on this machine, for tests), else the marketplace's.
fn index_url() -> String {
    match std::env::var("THATCH_MARKETPLACE_URL") {
        Ok(u) if Url::parse(&u).is_ok_and(|x| x.scheme() == "https" || (x.scheme() == "http" && matches!(x.host_str(), Some("127.0.0.1" | "localhost")))) => u,
        Ok(u) => {
            tracing::warn!("THATCH_MARKETPLACE_URL {u:?} is neither https nor this machine; the marketplace's index is read");
            market::INDEX_URL.to_string()
        }
        Err(_) => market::INDEX_URL.to_string(),
    }
}

async fn read_capped(mut resp: reqwest::Response, cap: u64, what: &str) -> Res<Vec<u8>> {
    if resp.content_length().is_some_and(|n| n > cap) {
        return Err(format!("{what} is larger than {} MB", cap / 1024 / 1024));
    }
    let mut buf = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("{what} cannot be read: {e}"))? {
        buf.extend_from_slice(&chunk);
        if buf.len() as u64 > cap {
            return Err(format!("{what} is larger than {} MB", cap / 1024 / 1024));
        }
    }
    Ok(buf)
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Res<()> {
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

impl Market {
    /// new is the marketplace kept in `dir`, for this version of Thatch.
    pub fn new(dir: PathBuf, thatch: &str) -> Self {
        Self::with_url(dir, thatch, index_url())
    }

    fn with_url(dir: PathBuf, thatch: &str, url: String) -> Self {
        Self { dir, url, thatch: thatch.to_string(), lock: tokio::sync::Mutex::new(()), fetched: AtomicBool::new(false) }
    }

    fn meta(&self) -> Meta {
        std::fs::read(self.dir.join("meta.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    /// cached is the index read before, if any.
    fn cached(&self) -> Option<Value> {
        let b = std::fs::read(self.dir.join("index.json")).ok()?;
        market::parse_index(&b).map_err(|e| tracing::warn!("the marketplace's cached index: {e}")).ok()
    }

    fn client(redirect: reqwest::redirect::Policy) -> Res<reqwest::Client> {
        // No cookie store (reqwest's cookies feature is off), no headers
        // but the User-Agent.
        reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .redirect(redirect)
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120))
            .build()
            .map_err(|e| format!("no HTTP client: {e}"))
    }

    /// index is the index: the one kept, or read anew when `refresh`,
    /// when it was not read yet in this run, or when it is a day old.
    pub async fn index(&self, refresh: bool) -> IndexAnswer {
        let _one = self.lock.lock().await;
        let cached = self.cached();
        let mut meta = self.meta();
        let old = meta.fetched_unix.is_none_or(|t| now_unix().saturating_sub(t) > STALE);
        if !(refresh || cached.is_none() || old || !self.fetched.load(Ordering::SeqCst)) {
            return IndexAnswer { index: cached, fetched_at: meta.fetched_at, error: None };
        }
        self.fetched.store(true, Ordering::SeqCst);
        match self.fetch(cached.as_ref().and(meta.etag.as_deref())).await {
            Ok(Fetched::Unchanged) => {
                let t = now_unix();
                meta.fetched_unix = Some(t);
                meta.fetched_at = Some(rfc3339(t));
                self.save_meta(&meta);
                IndexAnswer { index: cached, fetched_at: meta.fetched_at, error: None }
            }
            Ok(Fetched::New { index, etag }) => {
                let t = now_unix();
                let meta = Meta { etag, fetched_at: Some(rfc3339(t)), fetched_unix: Some(t) };
                if let Err(e) = std::fs::create_dir_all(&self.dir)
                    .map_err(|e| e.to_string())
                    .and_then(|_| write_atomic(&self.dir.join("index.json"), &serde_json::to_vec_pretty(&index).unwrap_or_default()))
                {
                    tracing::warn!("the marketplace's index is not kept: {e}");
                }
                self.save_meta(&meta);
                IndexAnswer { index: Some(index), fetched_at: meta.fetched_at, error: None }
            }
            Err(e) => {
                tracing::warn!("the marketplace's index: {e}");
                IndexAnswer { index: cached, fetched_at: meta.fetched_at, error: Some(e) }
            }
        }
    }

    fn save_meta(&self, meta: &Meta) {
        let r = std::fs::create_dir_all(&self.dir)
            .map_err(|e| e.to_string())
            .and_then(|_| write_atomic(&self.dir.join("meta.json"), &serde_json::to_vec_pretty(meta).unwrap_or_default()));
        if let Err(e) = r {
            tracing::warn!("the marketplace's index: {e}");
        }
    }

    async fn fetch(&self, etag: Option<&str>) -> Res<Fetched> {
        let client = Self::client(reqwest::redirect::Policy::none())?;
        let mut req = client.get(&self.url);
        if let Some(e) = etag {
            req = req.header(reqwest::header::IF_NONE_MATCH, e);
        }
        let resp = req.send().await.map_err(|e| format!("the marketplace cannot be reached: {e}"))?;
        if resp.status() == reqwest::StatusCode::NOT_MODIFIED {
            return Ok(Fetched::Unchanged);
        }
        if !resp.status().is_success() {
            return Err(format!("the marketplace answers {}", resp.status()));
        }
        let etag = resp.headers().get(reqwest::header::ETAG).and_then(|v| v.to_str().ok()).map(str::to_string);
        let bytes = read_capped(resp, market::MAX_INDEX, "the index").await?;
        Ok(Fetched::New { index: market::parse_index(&bytes)?, etag })
    }

    fn package_path(&self, id: &str, version: &str) -> PathBuf {
        self.dir.join("packages").join(format!("{id}-{version}.thatch"))
    }

    /// package is a version's package, downloaded from where the index
    /// says, checked against its SHA-256 and kept; one kept before is
    /// checked again. Its manifest must be that version of that plugin.
    pub async fn package(&self, id: &str, version: &str) -> Res<(PathBuf, String)> {
        if !thatch_plugins::is_plugin_id(id) || version.is_empty() || version.contains(['/', '\\']) || version.contains("..") {
            return Err(format!("{id} {version} is not a plugin's version"));
        }
        let index = match self.cached() {
            Some(i) => i,
            None => self.index(false).await.index.ok_or("the marketplace's index cannot be read")?,
        };
        let entry = market::entry(&index, id).ok_or_else(|| format!("{id} is not in the marketplace"))?;
        let v = market::version_of(entry, version).ok_or_else(|| format!("the marketplace has no version {version} of {id}"))?;
        if !market::released(v) {
            return Err(format!("{id} {version} is not released yet"));
        }
        let url_s = v["url"].as_str().unwrap_or_default();
        let want = v["sha256"].as_str().unwrap_or_default().to_string();
        let url = Url::parse(url_s).map_err(|e| format!("{id} {version}: its URL is not one: {e}"))?;
        if !market::is_package_url(&url) {
            return Err(format!("{id} {version}: Thatch downloads packages only from GitHub releases, not from {url}"));
        }
        let path = self.package_path(id, version);
        if let Ok(b) = std::fs::read(&path) {
            if market::check_sha256(&b, &want).is_ok() {
                return Ok((path, want));
            }
            let _ = std::fs::remove_file(&path);
        }
        let policy = reqwest::redirect::Policy::custom(|a| {
            if a.previous().len() > market::MAX_REDIRECTS {
                a.error("too many redirects")
            } else if market::is_redirect_url(a.url()) {
                a.follow()
            } else {
                let to = a.url().to_string();
                a.error(format!("a redirect to {to}, where Thatch does not download from"))
            }
        });
        let resp = Self::client(policy)?
            .get(url)
            .send()
            .await
            .map_err(|e| format!("{id} {version} cannot be downloaded: {}", reqwest_why(&e)))?;
        if !resp.status().is_success() {
            return Err(format!("{id} {version} cannot be downloaded: {}", resp.status()));
        }
        let bytes = read_capped(resp, thatch_plugins::MAX_UNPACKED, "the package").await?;
        market::check_sha256(&bytes, &want)?;
        std::fs::create_dir_all(path.parent().unwrap_or(&self.dir)).map_err(|e| e.to_string())?;
        write_atomic(&path, &bytes)?;
        let p = path.clone();
        let m = tauri::async_runtime::spawn_blocking(move || thatch_plugins::inspect_file(&p)).await.map_err(|e| e.to_string())?;
        match m {
            Ok(m) if m.id == id && m.version == version => Ok((path, want)),
            Ok(m) => {
                let _ = std::fs::remove_file(&path);
                Err(format!("the package is {} {}, not {id} {version}: it is not installed", m.id, m.version))
            }
            Err(e) => {
                let _ = std::fs::remove_file(&path);
                Err(e)
            }
        }
    }
}

/// reqwest_why is a request's error with its causes, which say why.
fn reqwest_why(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(c) = src {
        s.push_str(": ");
        s.push_str(&c.to_string());
        src = c.source();
    }
    s
}

enum Fetched {
    Unchanged,
    New { index: Value, etag: Option<String> },
}

// --- Commands -------------------------------------------------------------------

#[tauri::command]
pub async fn marketplace_index(market: State<'_, Market>, refresh: Option<bool>) -> Res<IndexAnswer> {
    Ok(market.index(refresh == Some(true)).await)
}

/// A package from the marketplace, read without installing it, for the
/// permissions dialog: as plugins_inspect_file's, with its SHA-256.
#[derive(Serialize)]
pub struct Inspected {
    path: String,
    id: String,
    version: String,
    manifest: Value,
    problems: Vec<String>,
    installed: Option<String>,
    granted: Option<Value>,
    sha256: String,
}

#[tauri::command]
pub async fn marketplace_inspect(state: State<'_, AppState>, market: State<'_, Market>, id: String, version: String) -> Res<Inspected> {
    let (path, sha256) = market.package(&id, &version).await?;
    let p = path.clone();
    let m = tauri::async_runtime::spawn_blocking(move || thatch_plugins::inspect_file(&p)).await.map_err(|e| e.to_string())??;
    let installed = state.plugins().installed(&m.id).map(|i| i.version);
    let granted = crate::plugin_host::grants(&state).get(&m.id).map(|g| g.permissions);
    Ok(Inspected {
        path: path.to_string_lossy().into_owned(),
        id: m.id,
        version: m.version,
        manifest: m.manifest,
        problems: m.problems,
        installed,
        granted,
        sha256,
    })
}

/// marketplace_install installs a version from the marketplace: its
/// package, checked against the index's SHA-256 again; granted what it
/// declares when the person agreed in the permissions dialog.
#[tauri::command]
pub async fn marketplace_install<R: Runtime>(
    app: AppHandle<R>,
    state: State<'_, AppState>,
    market: State<'_, Market>,
    id: String,
    version: String,
    grant: Option<bool>,
) -> Res<Vec<PluginInfo>> {
    let (path, _) = market.package(&id, &version).await?;
    let plugins = state.plugins();
    let m = tauri::async_runtime::spawn_blocking(move || plugins.install_file(&path)).await.map_err(|e| e.to_string())??;
    if grant == Some(true) {
        crate::plugin_host::grant_installed(&state, &m.id)?;
    }
    crate::commands::plugins_changed(&app, &state).await
}

// --- Updates --------------------------------------------------------------------

/// start reads the index now and once a day, and updates the installed
/// plugins that may be updated without asking.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            update_once(&app).await;
            tokio::time::sleep(EVERY).await;
        }
    });
}

async fn update_once<R: Runtime>(app: &AppHandle<R>) {
    let market = app.state::<Market>();
    let state = app.state::<AppState>();
    let ans = market.index(false).await;
    let _ = app.emit("marketplace-changed", &ans);
    let Some(index) = ans.index else { return };
    let mut changed = false;
    for p in state.plugins().list() {
        let Some(v) = market::update_for(&index, &p.id, &p.version, &market.thatch) else { continue };
        let to = v["version"].as_str().unwrap_or_default().to_string();
        let path = match market.package(&p.id, &to).await {
            Ok((path, _)) => path,
            Err(e) => {
                tracing::warn!("{} {to} from the marketplace: {e}", p.id);
                continue;
            }
        };
        let pp = path.clone();
        let m = match tauri::async_runtime::spawn_blocking(move || thatch_plugins::inspect_file(&pp)).await {
            Ok(Ok(m)) => m,
            Ok(Err(e)) => {
                tracing::warn!("{} {to} from the marketplace: {e}", p.id);
                continue;
            }
            Err(e) => {
                tracing::warn!("{} {to} from the marketplace: {e}", p.id);
                continue;
            }
        };
        let granted = crate::plugin_host::grants(&state).get(&p.id).map(|g| g.permissions);
        if !market::may_update_alone(&m, granted.as_ref()) {
            tracing::info!("{} {to} asks for more than was granted: it waits for the person", p.id);
            continue;
        }
        let plugins = state.plugins();
        match tauri::async_runtime::spawn_blocking(move || plugins.install_file(&path)).await {
            Ok(Ok(_)) => {
                tracing::info!("{} updated from {} to {to}", p.id, p.version);
                changed = true;
            }
            Ok(Err(e)) => tracing::warn!("{} {to} is not installed: {e}", p.id),
            Err(e) => tracing::warn!("{} {to} is not installed: {e}", p.id),
        }
    }
    if changed {
        let _ = crate::commands::plugins_changed(app, &state).await;
        let _ = app.emit("marketplace-changed", market.index(false).await);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    #[test]
    fn writes_times_as_rfc3339() {
        assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
        assert_eq!(rfc3339(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(rfc3339(1_796_749_385), "2026-12-08T17:03:05Z");
    }

    const INDEX: &str = r#"{"schema":1,"generated":"g","signed":false,"plugins":[{"id":"maltej.feos","name":"FeOS","publisher":{"id":"maltej","name":"M"},"versions":[]}]}"#;

    /// serve answers HTTP requests on this machine: 200 with an ETag, or
    /// 304 when the request names it; it keeps each request's head.
    fn serve(heads: Arc<Mutex<Vec<String>>>) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = l.local_addr().unwrap();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { continue };
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let head = String::from_utf8_lossy(&buf[..n]).to_string();
                let lower = head.to_ascii_lowercase();
                heads.lock().unwrap().push(head);
                let resp = if lower.contains("if-none-match: \"v1\"") {
                    "HTTP/1.1 304 Not Modified\r\nETag: \"v1\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else {
                    format!("HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{INDEX}", INDEX.len())
                };
                let _ = s.write_all(resp.as_bytes());
            }
        });
        format!("http://{addr}/index.json")
    }

    #[tokio::test]
    async fn reads_the_index_once_then_asks_with_its_etag() {
        thatch_kube::init_tls();
        let heads = Arc::new(Mutex::new(Vec::new()));
        let url = serve(heads.clone());
        let dir = tempfile::tempdir().unwrap();
        let m = Market::with_url(dir.path().join("marketplace"), "0.1.2", url.clone());

        let a = m.index(false).await;
        assert_eq!(a.error, None);
        assert_eq!(a.index.as_ref().unwrap()["plugins"][0]["id"], "maltej.feos");
        assert!(a.fetched_at.as_deref().is_some_and(|t| t.ends_with('Z')));
        // read once in this run: the next look keeps it
        let b = m.index(false).await;
        assert_eq!(b.index, a.index);
        assert_eq!(heads.lock().unwrap().len(), 1);
        // asked again: with its ETag, and a 304 keeps it
        let c = m.index(true).await;
        assert_eq!(c.error, None);
        assert_eq!(c.index, a.index);
        let hs = heads.lock().unwrap().clone();
        assert_eq!(hs.len(), 2);
        assert!(hs[1].to_ascii_lowercase().contains("if-none-match: \"v1\""), "{}", hs[1]);
        for h in &hs {
            let l = h.to_ascii_lowercase();
            assert!(l.contains("user-agent: thatch\r\n"), "{h}");
            assert!(!l.contains("cookie"), "{h}");
        }
        // a new run reads it once again, with its ETag
        let m2 = Market::with_url(dir.path().join("marketplace"), "0.1.2", url);
        assert_eq!(m2.index(false).await.index, a.index);
        assert_eq!(heads.lock().unwrap().len(), 3);
    }

    #[tokio::test]
    async fn keeps_the_index_it_had_when_the_marketplace_is_away() {
        thatch_kube::init_tls();
        let heads = Arc::new(Mutex::new(Vec::new()));
        let dir = tempfile::tempdir().unwrap();
        let m = Market::with_url(dir.path().join("marketplace"), "0.1.2", serve(heads));
        let a = m.index(false).await;
        // nothing listens there
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let gone = format!("http://{}/index.json", l.local_addr().unwrap());
        drop(l);
        let m2 = Market::with_url(dir.path().join("marketplace"), "0.1.2", gone);
        let b = m2.index(true).await;
        assert!(b.error.as_deref().is_some_and(|e| e.contains("cannot be reached")), "{:?}", b.error);
        assert_eq!(b.index, a.index);
    }

    #[tokio::test]
    async fn downloads_nothing_the_index_does_not_name() {
        thatch_kube::init_tls();
        let heads = Arc::new(Mutex::new(Vec::new()));
        let dir = tempfile::tempdir().unwrap();
        let m = Market::with_url(dir.path().join("marketplace"), "0.1.2", serve(heads));
        m.index(false).await;
        assert_eq!(m.package("maltej.feos", "0.2.0").await.unwrap_err(), "the marketplace has no version 0.2.0 of maltej.feos");
        assert_eq!(m.package("acme.x", "1.0.0").await.unwrap_err(), "acme.x is not in the marketplace");
        assert!(m.package("maltej.feos", "../../x").await.is_err());
    }
}
