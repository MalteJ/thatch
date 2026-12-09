// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The Thatch account on the desktop (thatch-backend docs/spec.md §8,
//! `thatch.account`).
//!
//! - The window hands a password to a command once. The backend derives
//!   the keys (thatch-account), signs in as a `desktop` client, and keeps
//!   the session's token and the vault key in the OS keychain: never in a
//!   file, never in a window.
//! - `account.json` in the app's data directory holds the server, who is
//!   signed in, the account's revision, and per item its label, revision
//!   and whether it changed here: no secret.
//! - The items themselves are kept sealed in the local vault by their ids
//!   (thatch-kube), and shown as sources `account:<id>`, so that they work
//!   offline as any pasted kubeconfig does, exec plugins included.
//! - A sync reads what changed since the last revision, then writes what
//!   changed here. When both changed an item, both are kept: the server's
//!   as the item, this computer's as a new item "<label> (conflict copy)".
//!   A change wins over a deletion. It runs at sign-in, at the start,
//!   every five minutes, after a change here, and on request.
//! - account.json is written before an item's copy here is overwritten
//!   (with the conflict copy, if any), so that a sync that stops half-way
//!   loses nothing. A problem with one item does not stop the others; the
//!   revision read up to stays below an item that could not be taken in,
//!   so that each sync tries it again (and says so).
//! - A write whose answer did not come may have been done: the digest of
//!   its blob is kept, and the server having that blob is not a conflict.
//! - The first sync after the start, and one a day, read the whole vault:
//!   a vault the server restored from a backup may have passed this
//!   computer's revision again, which a revision alone does not show.
//! - Signing out (or a session the server ended) forgets the token and the
//!   key, and hides the account's kubeconfigs; their sealed copies stay,
//!   and come back at the next sign-in to the same account. What the
//!   account no longer has then (it was reset) becomes pasted kubeconfigs,
//!   which `upload` puts into the account again. Signing in to another
//!   account, or deleting the account, turns the copies into pasted
//!   kubeconfigs too: this computer never loses a kubeconfig the account
//!   cannot give back.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use thatch_account::client::{ApiError, Client, DEFAULT_SERVER, SessionInfo, check_server, normalize_email};
use thatch_account::{CryptoError, Item, VaultKey, b64, blob_digest, from_b64, is_item_id, new_item_id};
use thatch_kube::settings::AccountEntry;
use thatch_kube::{ContextsState, Kube, PrefsPatch, SourceKind};
use zeroize::Zeroizing;

use crate::state::AppState;

type Res<T> = Result<T, String>;

/// The keychain's entries: the session's token, and the vault key.
const TOKEN: &str = "account-session";
const KEY: &str = "account-vault-key";
const FILE: &str = "account.json";
/// How often the account is synced while the app runs.
const EVERY: Duration = Duration::from_secs(5 * 60);
/// How often a sync reads the whole vault while the app runs.
const FULL_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
/// The most an item's blob may be (spec §3).
const MAX_BLOB: usize = 1 << 20;
const MAX_ITEMS: usize = 200;

const ENDED: &str = "The account's session ended: the password was changed, the account was reset or deleted, or the session was ended on another device. \
Sign in again; the account's kubeconfigs come back then.";

// --- The keychain ---------------------------------------------------------

/// Where the session's token and the vault key are kept.
pub trait Secrets: Send + Sync {
    fn get(&self, name: &str) -> Result<Option<Zeroizing<String>>, String>;
    fn set(&self, name: &str, value: &str) -> Result<(), String>;
    fn delete(&self, name: &str) -> Result<(), String>;
}

/// The OS keychain, through the `keyring` crate, under the app's
/// identifier (as thatch-kube's vault key).
pub struct OsSecrets {
    service: String,
}

impl Secrets for OsSecrets {
    fn get(&self, name: &str) -> Result<Option<Zeroizing<String>>, String> {
        let e = keyring::Entry::new(&self.service, name).map_err(|e| e.to_string())?;
        match e.get_password() {
            Ok(s) => Ok(Some(Zeroizing::new(s))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn set(&self, name: &str, value: &str) -> Result<(), String> {
        let e = keyring::Entry::new(&self.service, name).map_err(|e| e.to_string())?;
        e.set_password(value).map_err(|e| e.to_string())?;
        // A store that accepts a write and forgets it is no keychain.
        match e.get_password() {
            Ok(s) if s == value => Ok(()),
            Ok(_) => Err("the keychain does not keep it".into()),
            Err(e) => Err(e.to_string()),
        }
    }

    fn delete(&self, name: &str) -> Result<(), String> {
        let e = keyring::Entry::new(&self.service, name).map_err(|e| e.to_string())?;
        match e.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        }
    }
}

/// keychain runs a keychain call off the async threads; the keychain may
/// ask the person, or hang on a Secret Service that does not answer.
async fn keychain<T: Send + 'static>(secrets: &Arc<dyn Secrets>, f: impl FnOnce(&dyn Secrets) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let s = secrets.clone();
    tokio::time::timeout(Duration::from_secs(30), tokio::task::spawn_blocking(move || f(s.as_ref())))
        .await
        .map_err(|_| "the keychain did not answer".to_string())?
        .map_err(|e| e.to_string())?
}

// --- account.json ----------------------------------------------------------

/// The account a computer's items belong to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Who {
    id: String,
    email: String,
    server: String,
}

/// What this computer knows of an item.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Meta {
    label: String,
    /// Its revision on the server as this computer last saw it; 0 for one
    /// that was never written there.
    revision: u64,
    /// Changed here, not written yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    changed: bool,
    /// Deleted here, not deleted there yet.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    deleted: bool,
    /// The digest of the blob of a write whose answer has not come
    /// (thatch_account::blob_digest): the server may have it.
    #[serde(skip_serializing_if = "Option::is_none")]
    sent: Option<String>,
}

impl Meta {
    /// sent_is says whether a blob the server has is this computer's own
    /// write, whose answer did not come.
    fn sent_is(&self, blob: Option<&[u8]>) -> bool {
        self.sent.as_deref().is_some_and(|d| blob.is_some_and(|b| blob_digest(b) == d))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct AccountFile {
    /// The server the person chose; none is the default.
    #[serde(skip_serializing_if = "Option::is_none")]
    server: Option<String>,
    /// The account the items belong to; it stays after a sign-out.
    #[serde(skip_serializing_if = "Option::is_none")]
    account: Option<Who>,
    /// The keychain holds a session of `account`.
    signed_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    /// The account's revision at the last read; 0 reads all again.
    revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_sync: Option<String>,
    items: BTreeMap<String, Meta>,
}

impl AccountFile {
    fn load(dir: &Path) -> AccountFile {
        let p = dir.join(FILE);
        match std::fs::read_to_string(&p) {
            Ok(t) => serde_json::from_str(&t).unwrap_or_else(|e| {
                tracing::warn!("{} is not valid ({e}); it is kept as {FILE}.bad", p.display());
                let _ = std::fs::rename(&p, dir.join(format!("{FILE}.bad")));
                AccountFile::default()
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => AccountFile::default(),
            Err(e) => {
                tracing::warn!("cannot read {}: {e}", p.display());
                AccountFile::default()
            }
        }
    }

    fn save(&self, dir: &Path) -> Res<()> {
        let write = || -> std::io::Result<()> {
            std::fs::create_dir_all(dir)?;
            let tmp = dir.join(format!("{FILE}.tmp"));
            std::fs::write(&tmp, serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?)?;
            std::fs::rename(&tmp, dir.join(FILE))
        };
        write().map_err(|e| format!("The account's settings cannot be saved: {e}"))
    }

    /// entries are the sources to show: the items not deleted, by label.
    fn entries(&self) -> Vec<AccountEntry> {
        if !self.signed_in {
            return Vec::new();
        }
        let mut v: Vec<AccountEntry> = self.items.iter().filter(|(_, m)| !m.deleted).map(|(id, m)| AccountEntry { id: id.clone(), label: m.label.clone() }).collect();
        v.sort_by(|a, b| (a.label.to_lowercase(), &a.id).cmp(&(b.label.to_lowercase(), &b.id)));
        v
    }

    fn live(&self) -> usize {
        self.items.values().filter(|m| !m.deleted).count()
    }
}

// --- Status ----------------------------------------------------------------

/// `AccountStatus` of spec §8, with `notice`: something the person should
/// know that is not an error (kubeconfigs kept as pasted ones).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub server: String,
    pub email: Option<String>,
    pub state: &'static str,
    pub syncing: bool,
    pub last_sync: Option<String>,
    pub error: Option<String>,
    pub notice: Option<String>,
    pub items: usize,
    pub can_change_server: bool,
}

/// What is held in memory of the keychain's entries.
struct Held {
    token: Zeroizing<String>,
    /// None: the keychain has no vault key (`locked`).
    key: Option<VaultKey>,
}

#[derive(Default)]
struct Run {
    syncing: bool,
    error: Option<String>,
    notice: Option<String>,
}

/// Why a sync or a call failed.
enum Fail {
    Api(ApiError),
    Local(String),
}

impl From<ApiError> for Fail {
    fn from(e: ApiError) -> Self {
        Fail::Api(e)
    }
}

impl From<String> for Fail {
    fn from(e: String) -> Self {
        Fail::Local(e)
    }
}

impl From<CryptoError> for Fail {
    fn from(e: CryptoError) -> Self {
        Fail::Api(ApiError::Crypto(e))
    }
}

impl std::fmt::Display for Fail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Fail::Api(e) => write!(f, "{e}"),
            Fail::Local(e) => f.write_str(e),
        }
    }
}

type Notify = Box<dyn Fn(Status) + Send + Sync>;

/// The account, for the app.
pub struct Account {
    dir: PathBuf,
    secrets: Arc<dyn Secrets>,
    /// THATCH_ACCOUNT_URL, which wins over the settings.
    env_server: Option<String>,
    device: String,
    file: Mutex<AccountFile>,
    held: Mutex<Option<Held>>,
    run: Mutex<Run>,
    /// One operation at a time: a sync, a sign-in, a change.
    op: tokio::sync::Mutex<()>,
    wake: tokio::sync::Notify,
    notify: Notify,
    last: Mutex<Option<Status>>,
    /// When a sync last read the whole vault; none since the start.
    /// The wall clock: an Instant stands still while a Mac sleeps.
    full_read: Mutex<Option<std::time::SystemTime>>,
    /// Where a test stops a sync, as a crash there would: stop_at.
    #[cfg(test)]
    stop: Mutex<Option<&'static str>>,
}

fn now_rfc3339() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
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

/// device_name is this computer's name, as the account's sessions list it.
pub fn device_name() -> String {
    let run = |cmd: &str, args: &[&str]| {
        std::process::Command::new(cmd).args(args).output().ok().filter(|o| o.status.success()).map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    let name = if cfg!(windows) {
        std::env::var("COMPUTERNAME").ok()
    } else if cfg!(target_os = "macos") {
        run("scutil", &["--get", "ComputerName"]).or_else(|| run("hostname", &[]))
    } else {
        std::fs::read_to_string("/proc/sys/kernel/hostname").ok().or_else(|| run("hostname", &[]))
    };
    let name: String = name.unwrap_or_default().chars().filter(|c| !c.is_control()).take(80).collect();
    if name.trim().is_empty() { "Thatch".into() } else { name.trim().to_string() }
}

/// read_item reads an item's copy from the local vault.
fn read_item(kube: &Kube, id: &str) -> Res<Item> {
    let text = Zeroizing::new(kube.unseal_secret(id).ok_or_else(|| "A kubeconfig of the account is not on this computer.".to_string())?);
    serde_json::from_str(&text).map_err(|e| format!("A kubeconfig of the account cannot be read on this computer: {e}"))
}

/// keep_item keeps an item's copy in the local vault.
fn keep_item(kube: &Kube, id: &str, item: &Item) -> Res<()> {
    let json = Zeroizing::new(serde_json::to_string(item).map_err(|e| e.to_string())?);
    kube.seal_secret(id, &json)
}

/// adopt keeps the server's version of an item here, and makes its
/// preferences the contexts' preferences: also those it no longer has.
fn adopt(kube: &Kube, id: &str, theirs: &Item) -> Res<()> {
    let before = read_item(kube, id).ok();
    keep_item(kube, id, theirs)?;
    for name in before.iter().flat_map(|b| b.prefs.keys()).filter(|n| !theirs.prefs.contains_key(*n)) {
        if let Err(e) = kube.set_prefs(name, &PrefsPatch { read_only: Some(false), color: Some(None) }) {
            tracing::warn!("the account's preferences of a context are not kept: {e}");
        }
    }
    apply_prefs(kube, theirs);
    Ok(())
}

/// apply_prefs makes an item's preferences the contexts' preferences.
fn apply_prefs(kube: &Kube, item: &Item) {
    for (name, p) in &item.prefs {
        let patch = PrefsPatch { read_only: Some(p.read_only.unwrap_or(false)), color: Some(p.color.clone()) };
        if let Err(e) = kube.set_prefs(name, &patch) {
            tracing::warn!("the account's preferences of a context are not kept: {e}");
        }
    }
}

/// check_upload reads a kubeconfig that is to go into the account: one
/// that names files would not work anywhere else.
fn check_upload(text: &str) -> Res<()> {
    let kc = thatch_kube::kubeconfig::check_text(text)?;
    for u in &kc.auth_infos {
        if let Some(a) = &u.auth_info
            && (a.token_file.is_some() || a.client_certificate.is_some() || a.client_key.is_some())
        {
            return Err(format!(
                "The user {} reads its credentials from a file, which stays on this computer. Put them into the kubeconfig first (kubectl config view --flatten --raw).",
                u.name
            ));
        }
    }
    for c in &kc.clusters {
        if c.cluster.as_ref().is_some_and(|c| c.certificate_authority.is_some()) {
            return Err(format!(
                "The cluster {} reads its CA from a file, which stays on this computer. Put it into the kubeconfig first (kubectl config view --flatten --raw).",
                c.name
            ));
        }
    }
    Ok(())
}

impl Account {
    /// open reads account.json and the keychain. `env_server` is
    /// THATCH_ACCOUNT_URL; `notify` gets each new status.
    pub async fn open(dir: PathBuf, secrets: Arc<dyn Secrets>, env_server: Option<String>, device: String, notify: Notify) -> Account {
        let mut file = AccountFile::load(&dir);
        let mut run = Run::default();
        let env_server = match env_server.map(|u| check_server(&u)) {
            Some(Ok(u)) => Some(u),
            Some(Err(e)) => {
                run.error = Some(format!("THATCH_ACCOUNT_URL is not used: {e}"));
                None
            }
            None => None,
        };
        let mut held = None;
        if file.signed_in {
            let got = keychain(&secrets, |s| Ok((s.get(TOKEN)?, s.get(KEY)?))).await;
            match got {
                Ok((Some(token), key)) => {
                    let key = key.and_then(|k| from_b64(k.trim()).ok()).and_then(|b| <[u8; 32]>::try_from(b.as_slice()).ok()).map(VaultKey::from_bytes);
                    held = Some(Held { token, key });
                }
                Ok((None, _)) => {
                    file.signed_in = false;
                    file.session_id = None;
                    run.notice = Some("The system's keychain no longer holds the account's session. Sign in again; the account's kubeconfigs come back then.".into());
                    if let Err(e) = file.save(&dir) {
                        tracing::warn!("{e}");
                    }
                }
                Err(e) => run.error = Some(format!("The keychain cannot be reached: {e}. Unlock the account with its password.")),
            }
        }
        Account {
            dir,
            secrets,
            env_server,
            device,
            file: Mutex::new(file),
            held: Mutex::new(held),
            run: Mutex::new(run),
            op: tokio::sync::Mutex::new(()),
            wake: tokio::sync::Notify::new(),
            notify,
            last: Mutex::new(None),
            full_read: Mutex::new(None),
            #[cfg(test)]
            stop: Mutex::new(None),
        }
    }

    /// server is where the account is: the signed-in account's, else
    /// THATCH_ACCOUNT_URL, the one chosen, or the default.
    fn server(&self) -> String {
        let f = self.file.lock().unwrap();
        if f.signed_in
            && let Some(w) = &f.account
        {
            return w.server.clone();
        }
        self.env_server.clone().or_else(|| f.server.clone()).unwrap_or_else(|| DEFAULT_SERVER.to_string())
    }

    fn state_name(&self) -> &'static str {
        if !self.file.lock().unwrap().signed_in {
            "signedOut"
        } else if self.held.lock().unwrap().as_ref().is_some_and(|h| h.key.is_some()) {
            "ready"
        } else {
            "locked"
        }
    }

    pub fn status(&self) -> Status {
        let state = self.state_name();
        let server = self.server();
        let f = self.file.lock().unwrap();
        let r = self.run.lock().unwrap();
        Status {
            server,
            email: f.account.as_ref().filter(|_| f.signed_in).map(|w| w.email.clone()),
            state,
            syncing: r.syncing,
            last_sync: f.last_sync.clone().filter(|_| f.signed_in),
            error: r.error.clone(),
            notice: r.notice.clone(),
            items: if f.signed_in { f.live() } else { 0 },
            can_change_server: self.env_server.is_none() && !f.signed_in,
        }
    }

    /// changed tells the windows when the status changed.
    fn changed(&self) {
        let s = self.status();
        let mut last = self.last.lock().unwrap();
        if last.as_ref() != Some(&s) {
            *last = Some(s.clone());
            drop(last);
            (self.notify)(s);
        }
    }

    fn set_error(&self, e: Option<String>) {
        self.run.lock().unwrap().error = e;
    }

    /// commit writes account.json and shows the account's kubeconfigs as
    /// it has them.
    async fn commit(&self, kube: &Kube, f: AccountFile) -> Res<()> {
        f.save(&self.dir)?;
        let entries = f.entries();
        *self.file.lock().unwrap() = f;
        kube.set_account_entries(entries).await?;
        Ok(())
    }

    /// stop_at ends a sync where a test chose, as a crash there would;
    /// elsewhere it does nothing.
    fn stop_at(&self, _at: &str) -> Res<()> {
        #[cfg(test)]
        if *self.stop.lock().unwrap() == Some(_at) {
            return Err(format!("stopped at {_at}"));
        }
        Ok(())
    }

    /// keep writes account.json and holds it, without showing the
    /// kubeconfigs again (commit does): for a step that must be on disk
    /// before the next one.
    fn keep(&self, f: &AccountFile) -> Res<()> {
        f.save(&self.dir)?;
        *self.file.lock().unwrap() = f.clone();
        Ok(())
    }

    fn file(&self) -> AccountFile {
        self.file.lock().unwrap().clone()
    }

    /// session is a client with the session, and the vault key if at hand.
    fn session(&self) -> Res<(Client, Option<VaultKey>)> {
        let held = self.held.lock().unwrap();
        let h = held.as_ref().filter(|_| self.file.lock().unwrap().signed_in).ok_or_else(|| "Thatch is not signed in to an account.".to_string())?;
        let c = Client::new(&self.server()).map_err(|e| e.to_string())?.with_token(&h.token);
        Ok((c, h.key.clone()))
    }

    fn ready(&self) -> Res<(Client, VaultKey)> {
        match self.session()? {
            (c, Some(k)) => Ok((c, k)),
            (_, None) => Err("The account is locked: unlock it with its password.".into()),
        }
    }

    /// keep_secrets keeps a session's token and the vault key in the
    /// keychain, and in memory.
    async fn keep_secrets(&self, token: Zeroizing<String>, key: VaultKey) -> Res<()> {
        let (t, k) = (token.clone(), Zeroizing::new(b64(key.as_bytes())));
        keychain(&self.secrets, move |s| {
            s.set(TOKEN, &t)?;
            s.set(KEY, &k)
        })
        .await
        .map_err(|e| format!("The system's keychain cannot keep the account's key ({e}), so Thatch cannot stay signed in."))?;
        *self.held.lock().unwrap() = Some(Held { token, key: Some(key) });
        Ok(())
    }

    /// forget forgets the session and the vault key, and hides the
    /// account's kubeconfigs; their sealed copies stay.
    async fn forget(&self, kube: &Kube, notice: Option<&str>) -> Res<()> {
        *self.held.lock().unwrap() = None;
        if let Err(e) = keychain(&self.secrets, |s| {
            s.delete(TOKEN)?;
            s.delete(KEY)
        })
        .await
        {
            tracing::warn!("the account's session cannot be taken out of the keychain: {e}");
        }
        let mut f = self.file();
        f.signed_in = false;
        f.session_id = None;
        {
            let mut r = self.run.lock().unwrap();
            r.notice = notice.map(str::to_string);
            r.error = None;
        }
        self.commit(kube, f).await
    }

    /// to_pasted turns an item's copy into a pasted kubeconfig of this
    /// computer, and drops the copy.
    async fn to_pasted(&self, kube: &Kube, id: &str) -> Res<()> {
        let item = read_item(kube, id)?;
        kube.add_text(&item.kubeconfig, &item.label).await?;
        kube.remove_secret(id)
    }

    /// release turns every copy into a pasted kubeconfig and forgets the
    /// items; it says how many.
    async fn release(&self, kube: &Kube, f: &mut AccountFile) -> usize {
        let mut n = 0;
        for (id, m) in std::mem::take(&mut f.items) {
            if m.deleted {
                let _ = kube.remove_secret(&id);
                continue;
            }
            match self.to_pasted(kube, &id).await {
                Ok(()) => n += 1,
                Err(e) => tracing::warn!("a kubeconfig of the account is not kept as a pasted one: {e}"),
            }
        }
        n
    }

    /// failed handles an error of a call with the session: one that says
    /// the session ended signs this computer out.
    async fn failed(&self, kube: &Kube, e: ApiError) -> String {
        if e.unauthorized() {
            if let Err(x) = self.forget(kube, Some(ENDED)).await {
                tracing::warn!("{x}");
            }
            self.changed();
            return ENDED.to_string();
        }
        e.to_string()
    }

    // --- What the window calls -------------------------------------------

    pub async fn sign_up(&self, email: &str, password: &str) -> Res<()> {
        Client::new(&self.server()).map_err(|e| e.to_string())?.sign_up(email, password).await.map_err(|e| e.to_string())
    }

    pub async fn request_reset(&self, email: &str) -> Res<()> {
        Client::new(&self.server()).map_err(|e| e.to_string())?.request_reset(email).await.map_err(|e| e.to_string())
    }

    pub async fn set_server(&self, url: &str) -> Res<Status> {
        let _g = self.op.lock().await;
        if self.env_server.is_some() {
            return Err("THATCH_ACCOUNT_URL sets the account's server.".into());
        }
        if self.file.lock().unwrap().signed_in {
            return Err("Sign out first: an account belongs to its server.".into());
        }
        let url = check_server(url).map_err(|e| e.to_string())?;
        let mut f = self.file();
        f.server = (url != DEFAULT_SERVER).then_some(url);
        f.save(&self.dir)?;
        *self.file.lock().unwrap() = f;
        self.changed();
        Ok(self.status())
    }

    /// sign_in signs in, keeps the session and the vault key in the
    /// keychain, and syncs. The copies of another account become pasted
    /// kubeconfigs; those of this account are shown again.
    pub async fn sign_in(&self, kube: &Kube, email: &str, password: &str) -> Res<Status> {
        {
            let _g = self.op.lock().await;
            let signed_in_as = {
                let f = self.file.lock().unwrap();
                f.account.as_ref().filter(|_| f.signed_in).map(|w| w.email.clone())
            };
            if let Some(email) = signed_in_as {
                return Err(format!("Thatch is signed in to {email} already: sign out first."));
            }
            if !kube.encryption() {
                return Err("Thatch keeps the account's key and kubeconfigs in the system's keychain, and there is none here.".into());
            }
            let server = self.server();
            let client = Client::new(&server).map_err(|e| e.to_string())?;
            let s = client.sign_in(email, password, &self.device).await.map_err(|e| e.to_string())?;
            if let Err(e) = self.keep_secrets(s.token.clone(), s.vault_key.clone()).await {
                let _ = client.clone().with_token(&s.token).sign_out().await;
                return Err(e);
            }
            let mut f = self.file();
            let same = f.account.as_ref().is_some_and(|w| w.id == s.account.id && w.server == server);
            let mut notice = None;
            if !same && !f.items.is_empty() {
                let n = self.release(kube, &mut f).await;
                if n > 0 {
                    notice = Some(format!("{n} kubeconfig(s) of the account this computer was signed in to before stay here as pasted kubeconfigs."));
                }
            }
            f.account = Some(Who { id: s.account.id.clone(), email: normalize_email(&s.account.email), server });
            f.signed_in = true;
            f.session_id = Some(s.session.id.clone());
            // Read everything again: it also finds what the account lost.
            f.revision = 0;
            {
                let mut r = self.run.lock().unwrap();
                r.notice = notice;
                r.error = None;
            }
            self.commit(kube, f).await?;
        }
        self.changed();
        Ok(self.sync(kube).await)
    }

    /// unlock signs in again when the keychain has the session but not the
    /// vault key; the old session ends.
    pub async fn unlock(&self, kube: &Kube, password: &str) -> Res<Status> {
        {
            let _g = self.op.lock().await;
            if self.state_name() != "locked" {
                return Ok(self.status());
            }
            let who = self.file.lock().unwrap().account.clone().ok_or("Thatch is not signed in to an account.")?;
            let client = Client::new(&who.server).map_err(|e| e.to_string())?;
            let s = client.sign_in(&who.email, password, &self.device).await.map_err(|e| e.to_string())?;
            if s.account.id != who.id {
                return Err("The server answered for another account.".into());
            }
            let old = self.held.lock().unwrap().as_ref().map(|h| h.token.clone());
            self.keep_secrets(s.token.clone(), s.vault_key.clone()).await?;
            if let Some(old) = old {
                let _ = client.clone().with_token(&old).sign_out().await;
            }
            let mut f = self.file();
            f.session_id = Some(s.session.id);
            f.save(&self.dir)?;
            *self.file.lock().unwrap() = f;
            self.set_error(None);
        }
        self.changed();
        Ok(self.sync(kube).await)
    }

    /// sign_out ends the session, forgets the token and the vault key, and
    /// hides the account's kubeconfigs (their sealed copies stay).
    pub async fn sign_out(&self, kube: &Kube) -> Res<Status> {
        let _g = self.op.lock().await;
        if let Ok((c, _)) = self.session()
            && let Err(e) = c.sign_out().await
        {
            tracing::info!("the account's session is not ended on the server: {e}");
        }
        self.forget(kube, None).await?;
        self.changed();
        Ok(self.status())
    }

    pub async fn change_password(&self, kube: &Kube, old: &str, new: &str) -> Res<()> {
        let _g = self.op.lock().await;
        let (c, key) = self.ready()?;
        let email = self.file.lock().unwrap().account.as_ref().map(|w| w.email.clone()).unwrap_or_default();
        match c.change_password(&email, old, new, &key).await {
            Ok(()) => Ok(()),
            Err(e) => Err(self.failed(kube, e).await),
        }
    }

    pub async fn sessions(&self, kube: &Kube) -> Res<Vec<SessionInfo>> {
        let _g = self.op.lock().await;
        let (c, _) = self.session()?;
        match c.sessions().await {
            Ok(s) => Ok(s),
            Err(e) => Err(self.failed(kube, e).await),
        }
    }

    /// end_session ends a session of the account; this computer's own
    /// signs it out.
    pub async fn end_session(&self, kube: &Kube, id: &str) -> Res<()> {
        let _g = self.op.lock().await;
        let (c, _) = self.session()?;
        if let Err(e) = c.end_session(id).await {
            return Err(self.failed(kube, e).await);
        }
        if self.file.lock().unwrap().session_id.as_deref() == Some(id) {
            self.forget(kube, None).await?;
            self.changed();
        }
        Ok(())
    }

    /// delete_account deletes the account on the server; its kubeconfigs
    /// stay on this computer as pasted ones.
    pub async fn delete_account(&self, kube: &Kube, password: &str) -> Res<()> {
        let _g = self.op.lock().await;
        let (c, _) = self.session()?;
        let email = self.file.lock().unwrap().account.as_ref().map(|w| w.email.clone()).unwrap_or_default();
        if let Err(e) = c.delete_account(&email, password).await {
            return Err(self.failed(kube, e).await);
        }
        let mut f = self.file();
        let n = self.release(kube, &mut f).await;
        let f = AccountFile { server: f.server, ..Default::default() };
        self.commit(kube, f).await?;
        let notice = (n > 0).then(|| format!("The account is deleted. Its {n} kubeconfig(s) stay on this computer as pasted kubeconfigs."));
        self.forget(kube, notice.as_deref()).await?;
        self.changed();
        Ok(())
    }

    /// upload puts a kubeconfig file or a pasted kubeconfig into the
    /// account, with its contexts' preferences. A pasted one moves into the
    /// account; a file stays where it lies, and is read there.
    pub async fn upload(&self, kube: &Kube, source: &str) -> Res<Status> {
        {
            let _g = self.op.lock().await;
            if !self.file.lock().unwrap().signed_in {
                return Err("Sign in to the account first.".into());
            }
            let st = kube.state();
            let src = st.sources.iter().find(|s| s.id == source).ok_or_else(|| format!("There is no kubeconfig {source}."))?;
            let text = Zeroizing::new(match src.kind {
                SourceKind::File | SourceKind::Env | SourceKind::Default => {
                    let path = PathBuf::from(src.path.clone().unwrap_or_default());
                    tokio::task::spawn_blocking(move || thatch_kube::kubeconfig::read_text(&path))
                        .await
                        .map_err(|e| e.to_string())?
                        .map_err(|e| format!("{} cannot be read: {e}", src.label))?
                }
                SourceKind::Pasted if src.origin.session => return Err("A kubeconfig kept for this session only cannot be put into the account.".into()),
                SourceKind::Pasted => {
                    let id = source.strip_prefix("pasted:").unwrap_or_default();
                    kube.unseal_secret(id).ok_or("The pasted kubeconfig cannot be read.")?
                }
                SourceKind::Account => return Err("It is in the account already.".into()),
                _ => return Err("Only kubeconfig files and pasted kubeconfigs can be put into the account.".into()),
            });
            check_upload(&text)?;
            let mut f = self.file();
            if f.live() >= MAX_ITEMS {
                return Err(format!("An account holds at most {MAX_ITEMS} kubeconfigs."));
            }
            let mut item = Item::new(src.label.clone(), text.as_str(), now_rfc3339());
            for c in st.contexts.iter().filter(|c| c.source == source && (c.read_only || c.color.is_some())) {
                item.prefs.insert(c.name.clone(), thatch_account::ContextPrefs { read_only: c.read_only.then_some(true), color: c.color.clone(), extra: Default::default() });
            }
            // sealed: 1 + 24 + its JSON + 16
            if serde_json::to_vec(&item).map(|j| j.len() + 41).unwrap_or(usize::MAX) > MAX_BLOB {
                return Err("A kubeconfig in the account is at most 1 MiB.".into());
            }
            let id = new_item_id();
            keep_item(kube, &id, &item)?;
            f.items.insert(id, Meta { label: item.label.clone(), changed: true, ..Default::default() });
            self.commit(kube, f).await?;
            if src.kind == SourceKind::Pasted {
                kube.remove_source(source).await?;
            }
        }
        self.changed();
        Ok(self.sync(kube).await)
    }

    /// remove deletes an item of the account, here at once and on the
    /// server with the next sync.
    pub async fn remove(&self, kube: &Kube, source: &str) -> Res<ContextsState> {
        let id = source.strip_prefix("account:").unwrap_or_default();
        {
            let _g = self.op.lock().await;
            let mut f = self.file();
            if !f.signed_in {
                return Err("Sign in to the account first.".into());
            }
            let m = f.items.get_mut(id).filter(|m| !m.deleted).ok_or_else(|| format!("There is no kubeconfig {source}."))?;
            // One never written there goes at once; one whose write's
            // answer did not come may be there, and is deleted there too.
            if m.revision == 0 && m.sent.is_none() {
                f.items.remove(id);
            } else {
                m.deleted = true;
                m.changed = false;
            }
            kube.remove_secret(id)?;
            self.commit(kube, f).await?;
        }
        self.changed();
        self.wake.notify_one();
        Ok(kube.state())
    }

    /// prefs_changed writes a context's preferences into its item, when it
    /// is one of the account's.
    pub async fn prefs_changed(&self, kube: &Kube, name: &str) -> Res<()> {
        let st = kube.state();
        let Some(ctx) = st.contexts.iter().find(|c| c.name == name) else { return Ok(()) };
        let Some(id) = ctx.source.strip_prefix("account:") else { return Ok(()) };
        {
            let _g = self.op.lock().await;
            let mut f = self.file();
            if !f.signed_in || f.items.get(id).is_none_or(|m| m.deleted) {
                return Ok(());
            }
            let mut item = read_item(kube, id)?;
            let old = item.prefs.get(name).cloned().unwrap_or_default();
            let mut p = old.clone();
            p.read_only = ctx.read_only.then_some(true);
            p.color = ctx.color.clone();
            if p == old {
                return Ok(());
            }
            if p.read_only.is_none() && p.color.is_none() && p.extra.is_empty() {
                item.prefs.remove(name);
            } else {
                item.prefs.insert(name.to_string(), p);
            }
            keep_item(kube, id, &item)?;
            if let Some(m) = f.items.get_mut(id) {
                m.changed = true;
            }
            self.commit(kube, f).await?;
        }
        self.wake.notify_one();
        Ok(())
    }

    // --- Sync ------------------------------------------------------------

    /// sync reads what changed in the account and writes what changed
    /// here. Its error, if any, is in the status.
    pub async fn sync(&self, kube: &Kube) -> Status {
        let _g = self.op.lock().await;
        let Ok((client, key)) = self.ready() else { return self.status() };
        self.run.lock().unwrap().syncing = true;
        self.changed();
        let r = self.sync_locked(kube, &client, &key).await;
        self.run.lock().unwrap().syncing = false;
        match r {
            Ok(problems) => {
                let mut f = self.file();
                f.last_sync = Some(now_rfc3339());
                if let Err(e) = f.save(&self.dir) {
                    tracing::warn!("{e}");
                }
                *self.file.lock().unwrap() = f;
                self.set_error((!problems.is_empty()).then(|| problems.join(" ")));
            }
            Err(Fail::Api(e)) if e.unauthorized() => {
                if let Err(e) = self.forget(kube, Some(ENDED)).await {
                    tracing::warn!("{e}");
                }
            }
            Err(e) => {
                tracing::info!("the account is not synced: {e}");
                self.set_error(Some(e.to_string()));
            }
        }
        self.changed();
        self.status()
    }

    /// sync_locked pulls, then pushes; it gives the problems with single
    /// items, which do not stop the rest.
    async fn sync_locked(&self, kube: &Kube, client: &Client, key: &VaultKey) -> Result<Vec<String>, Fail> {
        let mut problems = Vec::new();
        let since = self.file.lock().unwrap().revision;
        // Once after the start and once a day, all of it: a vault restored
        // from a backup that others wrote past this computer's revision
        // again has items this computer would not read otherwise.
        let mut full = since == 0 || self.full_read.lock().unwrap().is_none_or(|t| t.elapsed().ok().is_none_or(|d| d >= FULL_EVERY));
        let mut page = client.vault(if full { 0 } else { since }).await?;
        if page.revision < since && !full {
            // The account's revision went back: read all of it again.
            page = client.vault(0).await?;
            full = true;
        }

        let mut f = self.file();
        let mut seen = HashSet::new();
        // The lowest revision of an item not taken in: the revision read
        // up to stays below it, so that the next sync reads it again.
        let mut retry: Option<u64> = None;
        let mut hold = |r: u64| retry = Some(retry.map_or(r, |x| x.min(r)));
        for it in &page.items {
            if !is_item_id(&it.id) {
                continue;
            }
            seen.insert(it.id.clone());
            let local = f.items.get(&it.id).cloned();
            if let Some(m) = local.as_ref().filter(|m| m.sent_is(it.blob.as_deref())) {
                // This computer's own write, whose answer did not come: done.
                // What changed here since still goes with the push.
                let same = || Item::open(key, &it.id, it.blob.as_deref().unwrap_or_default()).ok().zip(read_item(kube, &it.id).ok()).is_some_and(|(t, m)| t == m);
                let changed = m.changed && !m.deleted && !same();
                let m = f.items.get_mut(&it.id).unwrap();
                (m.revision, m.changed, m.sent) = (it.revision, changed, None);
                continue;
            }
            // The server has an older revision than this computer saw: it
            // went back (a restore). What is here may be newer: it is kept as
            // a change here would be.
            let behind = local.as_ref().is_some_and(|m| m.revision > it.revision);
            if it.deleted {
                match local {
                    None => {}
                    // Changed here, deleted there: the change is written
                    // again, over the tombstone.
                    Some(m) if (m.changed || behind) && !m.deleted => {
                        let m = f.items.get_mut(&it.id).unwrap();
                        (m.revision, m.changed) = (it.revision, true);
                    }
                    Some(m) => {
                        if let Err(e) = kube.remove_secret(&it.id) {
                            problems.push(format!("{}: {e}", m.label));
                            hold(it.revision);
                            continue;
                        }
                        f.items.remove(&it.id);
                    }
                }
                continue;
            }
            // Nothing new for it there (its own write, say); what changed
            // here goes with the push.
            if local.as_ref().is_some_and(|m| m.revision == it.revision) {
                continue;
            }
            // Deleted here after what the server went back to: the deletion
            // goes with the push.
            if behind && local.as_ref().is_some_and(|m| m.deleted) {
                f.items.get_mut(&it.id).unwrap().revision = it.revision;
                continue;
            }
            let theirs = match Item::open(key, &it.id, it.blob.as_deref().unwrap_or_default()) {
                Ok(i) => i,
                Err(e) => {
                    problems.push(format!("A kubeconfig of the account cannot be opened ({e}); each sync tries it again, and a newer version of Thatch may open it."));
                    hold(it.revision);
                    continue;
                }
            };
            if let Some(m) = local.as_ref().filter(|m| (m.changed || behind) && !m.deleted) {
                let mine = match read_item(kube, &it.id) {
                    Ok(i) => i,
                    Err(e) => {
                        problems.push(format!("{}: {e} Remove it here, and the account's version comes back.", m.label));
                        hold(it.revision);
                        continue;
                    }
                };
                // The same here and there (a write whose answer did not
                // come, say) is no conflict.
                if mine != theirs {
                    // Changed here and there: both are kept. account.json
                    // has the copy, and the item as not changed here, before
                    // the item's copy here is overwritten: a sync that stops
                    // in between loses nothing, and the next adopts it.
                    let copy = match self.conflict_copy(kube, &mut f, mine) {
                        Ok(c) => c,
                        Err(e) => {
                            problems.push(format!("{}: {e}", m.label));
                            hold(it.revision);
                            continue;
                        }
                    };
                    f.items.get_mut(&it.id).unwrap().changed = false;
                    if let Err(e) = self.keep(&f) {
                        let _ = kube.remove_secret(&copy);
                        return Err(e.into());
                    }
                }
            }
            // (Deleted here, changed there: the change wins.)
            if let Err(e) = adopt(kube, &it.id, &theirs) {
                problems.push(format!("{}: {e}", theirs.label));
                hold(it.revision);
                continue;
            }
            self.stop_at("adopted")?;
            f.items.insert(it.id.clone(), Meta { label: theirs.label.clone(), revision: it.revision, ..Default::default() });
        }
        f.revision = retry.map_or(page.revision, |r| page.revision.min(r.saturating_sub(1)));
        if full {
            // What the account does not know at all, it lost (a reset): it
            // stays here as a pasted kubeconfig, to be uploaded again.
            let lost: Vec<(String, Meta)> = f.items.iter().filter(|(id, m)| m.revision > 0 && !seen.contains(*id)).map(|(i, m)| (i.clone(), m.clone())).collect();
            let mut n = 0;
            for (id, m) in lost {
                if !m.deleted {
                    if let Err(e) = self.to_pasted(kube, &id).await {
                        problems.push(e);
                        continue;
                    }
                    n += 1;
                }
                let _ = kube.remove_secret(&id);
                f.items.remove(&id);
            }
            if n > 0 {
                self.run.lock().unwrap().notice = Some(format!(
                    "{n} kubeconfig(s) of this computer are no longer in the account (was it reset?). They stay here as pasted kubeconfigs, and can be put into the account again."
                ));
            }
        }
        self.commit(kube, f).await?;
        if full {
            *self.full_read.lock().unwrap() = Some(std::time::SystemTime::now());
        }

        // Push what changed here; conflict copies made on the way go in
        // the next round. An item that failed is not tried again in this
        // sync.
        let mut failed = HashSet::new();
        for _ in 0..3 {
            let pending: Vec<(String, Meta)> = self
                .file
                .lock()
                .unwrap()
                .items
                .iter()
                .filter(|(i, m)| (m.changed || m.deleted) && !failed.contains(*i))
                .map(|(i, m)| (i.clone(), m.clone()))
                .collect();
            if pending.is_empty() {
                break;
            }
            for (id, m) in pending {
                match self.push(kube, client, key, &id, &m).await {
                    Ok(()) => {}
                    Err(Fail::Api(e)) if e.unauthorized() || matches!(e, ApiError::Unreachable(_)) => return Err(Fail::Api(e)),
                    Err(e) => {
                        problems.push(format!("{}: {e}", m.label));
                        failed.insert(id);
                    }
                }
            }
        }
        Ok(problems)
    }

    /// conflict_copy keeps this computer's version of an item as a new
    /// item, to be written; it gives the new item's id.
    fn conflict_copy(&self, kube: &Kube, f: &mut AccountFile, mut mine: Item) -> Res<String> {
        let id = new_item_id();
        mine.label = format!("{} (conflict copy)", mine.label);
        keep_item(kube, &id, &mine)?;
        f.items.insert(id.clone(), Meta { label: mine.label, changed: true, ..Default::default() });
        Ok(id)
    }

    /// push writes one item's change.
    async fn push(&self, kube: &Kube, client: &Client, key: &VaultKey, id: &str, m: &Meta) -> Result<(), Fail> {
        let mut f = self.file();
        if m.deleted {
            let r = if m.revision == 0 && m.sent.is_none() { Ok(0) } else { client.delete_item(id, m.revision).await };
            match r {
                Ok(_) => {
                    f.items.remove(id);
                }
                Err(ApiError::Server(e)) if e.status == 404 => {
                    f.items.remove(id);
                }
                Err(ApiError::Conflict(cur)) if cur.deleted => {
                    f.items.remove(id);
                }
                // This computer's own write, whose answer did not come.
                Err(ApiError::Conflict(cur)) if m.sent_is(cur.blob.as_deref()) => {
                    client.delete_item(id, cur.revision).await?;
                    f.items.remove(id);
                }
                Err(ApiError::Conflict(cur)) => {
                    // Changed elsewhere: the change wins over the deletion.
                    let theirs = Item::open(key, id, cur.blob.as_deref().unwrap_or_default())?;
                    adopt(kube, id, &theirs)?;
                    f.items.insert(id.to_string(), Meta { label: theirs.label.clone(), revision: cur.revision, ..Default::default() });
                }
                Err(e) => return Err(e.into()),
            }
            if !f.items.contains_key(id) {
                let _ = kube.remove_secret(id);
            }
        } else {
            let mine = read_item(kube, id)?;
            let blob = mine.seal(key, id)?;
            // Kept before it is sent: if the answer does not come, the next
            // sync knows the blob again.
            if let Some(x) = f.items.get_mut(id) {
                x.sent = Some(blob_digest(&blob));
            }
            self.keep(&f)?;
            let rev = match client.put_item(id, &blob, m.revision).await {
                Ok(rev) => rev,
                // Deleted elsewhere: written again, over the tombstone.
                Err(ApiError::Conflict(cur)) if cur.deleted => client.put_item(id, &blob, cur.revision).await?,
                // An earlier write of this computer whose answer did not
                // come: written again, over it.
                Err(ApiError::Conflict(cur)) if m.sent_is(cur.blob.as_deref()) => client.put_item(id, &blob, cur.revision).await?,
                Err(ApiError::Conflict(cur)) => {
                    let theirs = Item::open(key, id, cur.blob.as_deref().unwrap_or_default())?;
                    // The same there (a write whose answer did not come,
                    // say) is no conflict.
                    if theirs != mine {
                        // Changed there too: the server's stays the item,
                        // and this one becomes a copy, in account.json before
                        // the item's copy here is overwritten.
                        let copy = self.conflict_copy(kube, &mut f, mine)?;
                        if let Some(x) = f.items.get_mut(id) {
                            (x.changed, x.sent) = (false, None);
                        }
                        if let Err(e) = self.keep(&f) {
                            let _ = kube.remove_secret(&copy);
                            return Err(e.into());
                        }
                        adopt(kube, id, &theirs)?;
                    }
                    cur.revision
                }
                Err(e) => return Err(e.into()),
            };
            let label = read_item(kube, id).map(|i| i.label).unwrap_or_else(|_| m.label.clone());
            f.items.insert(id.to_string(), Meta { label, revision: rev, ..Default::default() });
        }
        self.commit(kube, f).await?;
        Ok(())
    }

    /// run syncs at once, then every five minutes and after each change
    /// here, while the app runs.
    pub fn run(self: Arc<Self>, kube: Kube) {
        tauri::async_runtime::spawn(async move {
            // The account's kubeconfigs as account.json has them: shown
            // while signed in, else hidden.
            let entries = self.file.lock().unwrap().entries();
            if let Err(e) = kube.set_account_entries(entries).await {
                tracing::warn!("{e}");
            }
            self.changed();
            loop {
                self.sync(&kube).await;
                tokio::select! {
                    _ = tokio::time::sleep(EVERY) => {}
                    _ = self.wake.notified() => {}
                }
            }
        });
    }
}

// --- The app's end ----------------------------------------------------------

/// The app's account, opened on first use: opening it asks the keychain.
pub struct Accounts {
    dir: PathBuf,
    service: String,
    cell: tokio::sync::OnceCell<Arc<Account>>,
}

impl Accounts {
    pub fn new(data_dir: PathBuf, identifier: String) -> Self {
        Self { dir: data_dir, service: identifier, cell: tokio::sync::OnceCell::new() }
    }

    pub async fn get<R: Runtime>(&self, app: &AppHandle<R>) -> Arc<Account> {
        self.cell
            .get_or_init(|| async {
                let secrets: Arc<dyn Secrets> = Arc::new(OsSecrets { service: self.service.clone() });
                let device = tokio::task::spawn_blocking(device_name).await.unwrap_or_else(|_| "Thatch".into());
                let app = app.clone();
                let notify: Notify = Box::new(move |s: Status| {
                    let _ = app.emit("account-changed", s);
                });
                let env = std::env::var("THATCH_ACCOUNT_URL").ok().filter(|u| !u.trim().is_empty());
                Arc::new(Account::open(self.dir.clone(), secrets, env, device, notify).await)
            })
            .await
            .clone()
    }
}

/// start shows the account's kubeconfigs and syncs, once the kubeconfigs
/// are read.
pub fn start<R: Runtime>(app: &AppHandle<R>, kube: Kube) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let acc = app.state::<Accounts>().get(&app).await;
        acc.run(kube);
    });
}

async fn parts<'a, R: Runtime>(app: &AppHandle<R>, state: &'a State<'_, AppState>) -> (Arc<Account>, &'a Kube) {
    (app.state::<Accounts>().get(app).await, state.kube().await)
}

#[tauri::command]
pub async fn account_status<R: Runtime>(app: AppHandle<R>) -> Res<Status> {
    Ok(app.state::<Accounts>().get(&app).await.status())
}

#[tauri::command]
pub async fn account_sign_up<R: Runtime>(app: AppHandle<R>, email: String, password: String) -> Res<()> {
    let password = Zeroizing::new(password);
    app.state::<Accounts>().get(&app).await.sign_up(&email, &password).await
}

#[tauri::command]
pub async fn account_sign_in<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, email: String, password: String) -> Res<Status> {
    let password = Zeroizing::new(password);
    let (acc, kube) = parts(&app, &state).await;
    acc.sign_in(kube, &email, &password).await
}

#[tauri::command]
pub async fn account_unlock<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, password: String) -> Res<Status> {
    let password = Zeroizing::new(password);
    let (acc, kube) = parts(&app, &state).await;
    acc.unlock(kube, &password).await
}

#[tauri::command]
pub async fn account_sign_out<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>) -> Res<Status> {
    let (acc, kube) = parts(&app, &state).await;
    acc.sign_out(kube).await
}

#[tauri::command]
pub async fn account_change_password<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, old_password: String, new_password: String) -> Res<()> {
    let (old, new) = (Zeroizing::new(old_password), Zeroizing::new(new_password));
    let (acc, kube) = parts(&app, &state).await;
    acc.change_password(kube, &old, &new).await
}

#[tauri::command]
pub async fn account_request_reset<R: Runtime>(app: AppHandle<R>, email: String) -> Res<()> {
    app.state::<Accounts>().get(&app).await.request_reset(&email).await
}

#[tauri::command]
pub async fn account_sync<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>) -> Res<Status> {
    let (acc, kube) = parts(&app, &state).await;
    Ok(acc.sync(kube).await)
}

#[tauri::command]
pub async fn account_sessions<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>) -> Res<Vec<SessionInfo>> {
    let (acc, kube) = parts(&app, &state).await;
    acc.sessions(kube).await
}

#[tauri::command]
pub async fn account_end_session<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, id: String) -> Res<()> {
    let (acc, kube) = parts(&app, &state).await;
    acc.end_session(kube, &id).await
}

#[tauri::command]
pub async fn account_delete<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, password: String) -> Res<()> {
    let password = Zeroizing::new(password);
    let (acc, kube) = parts(&app, &state).await;
    acc.delete_account(kube, &password).await
}

#[tauri::command]
pub async fn account_set_server<R: Runtime>(app: AppHandle<R>, url: String) -> Res<Status> {
    app.state::<Accounts>().get(&app).await.set_server(&url).await
}

#[tauri::command]
pub async fn account_upload<R: Runtime>(app: AppHandle<R>, state: State<'_, AppState>, source_id: String) -> Res<Status> {
    let (acc, kube) = parts(&app, &state).await;
    acc.upload(kube, &source_id).await
}

/// remove_source deletes an account's kubeconfig (commands.rs,
/// `contexts_remove_source` with an `account:` id).
pub async fn remove_source<R: Runtime>(app: &AppHandle<R>, kube: &Kube, id: &str) -> Res<ContextsState> {
    app.state::<Accounts>().get(app).await.remove(kube, id).await
}

/// prefs_changed writes a context's preferences into its account's item,
/// in the background (commands.rs, `contexts_set_prefs`).
pub fn prefs_changed<R: Runtime>(app: &AppHandle<R>, kube: &Kube, name: &str) {
    let (app, kube, name) = (app.clone(), kube.clone(), name.to_string());
    tauri::async_runtime::spawn(async move {
        let acc = app.state::<Accounts>().get(&app).await;
        if let Err(e) = acc.prefs_changed(&kube, &name).await {
            tracing::warn!("a context's preferences are not written into the account: {e}");
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use thatch_account::mock::Mock;
    use thatch_kube::KubeOptions;
    use thatch_kube::env::{Env, Os};
    use thatch_kube::vault::FixedKeyStore;

    #[derive(Default)]
    struct MemSecrets(Mutex<HashMap<String, String>>);

    impl Secrets for MemSecrets {
        fn get(&self, name: &str) -> Result<Option<Zeroizing<String>>, String> {
            Ok(self.0.lock().unwrap().get(name).cloned().map(Zeroizing::new))
        }
        fn set(&self, name: &str, value: &str) -> Result<(), String> {
            self.0.lock().unwrap().insert(name.into(), value.into());
            Ok(())
        }
        fn delete(&self, name: &str) -> Result<(), String> {
            self.0.lock().unwrap().remove(name);
            Ok(())
        }
    }

    const KC_A: &str = "clusters: [{name: c, cluster: {server: \"https://a.example\"}}]\nusers: [{name: u, user: {token: secret-a}}]\ncontexts: [{name: a, context: {cluster: c, user: u}}]\n";
    const KC_B: &str = "clusters: [{name: c, cluster: {server: \"https://b.example\"}}]\nusers: [{name: u, user: {exec: {command: gardenlogin, apiVersion: client.authentication.k8s.io/v1}}}]\ncontexts: [{name: b, context: {cluster: c, user: u}}]\n";

    /// A computer: its data directory, kubeconfigs, keychain and account.
    struct Desk {
        _dir: tempfile::TempDir,
        data: PathBuf,
        kube: Kube,
        secrets: Arc<MemSecrets>,
        acc: Account,
    }

    async fn desk(server: &str) -> Desk {
        thatch_kube::init_tls();
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let mut o = KubeOptions::new(data.clone(), Arc::new(FixedKeyStore([9; 32])));
        o.env = Some(Env::new(Os::current()));
        o.home = Some(dir.path().join("home"));
        o.wsl = false;
        o.watch = false;
        let kube = Kube::new(o).await;
        let secrets = Arc::new(MemSecrets::default());
        let acc = open(&data, secrets.clone(), server).await;
        Desk { _dir: dir, data, kube, secrets, acc }
    }

    async fn open(data: &Path, secrets: Arc<MemSecrets>, server: &str) -> Account {
        Account::open(data.to_path_buf(), secrets, Some(server.to_string()), "test desk".into(), Box::new(|_| {})).await
    }

    fn sources(d: &Desk, kind: SourceKind) -> Vec<String> {
        d.kube.state().sources.iter().filter(|s| s.kind == kind).map(|s| s.label.clone()).collect()
    }

    async fn signed_up(mock: &Mock) -> (Desk, Desk) {
        let a = desk(&mock.url).await;
        a.acc.sign_up("ada@example.org", "pw one").await.unwrap();
        let st = a.acc.sign_in(&a.kube, "Ada@example.org", "pw one").await.unwrap();
        assert_eq!((st.state, st.email.as_deref(), st.error.as_deref(), st.can_change_server), ("ready", Some("ada@example.org"), None, false));
        let b = desk(&mock.url).await;
        b.acc.sign_in(&b.kube, "ada@example.org", "pw one").await.unwrap();
        (a, b)
    }

    #[tokio::test]
    async fn uploads_syncs_and_keeps_nothing_in_clear() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        a.kube.add_text(KC_A, "prod").await.unwrap();
        let pasted = a.kube.state().sources.iter().find(|s| s.kind == SourceKind::Pasted).unwrap().id.clone();
        a.kube.set_prefs("a", &PrefsPatch { read_only: Some(true), color: Some(Some("#e5484d".into())) }).unwrap();
        let st = a.acc.upload(&a.kube, &pasted).await.unwrap();
        assert_eq!((st.items, st.error.as_deref()), (1, None));
        // the pasted kubeconfig moved into the account
        assert_eq!(sources(&a, SourceKind::Account), ["prod"]);
        assert!(sources(&a, SourceKind::Pasted).is_empty());
        assert_eq!(mock.live_items("ada@example.org").len(), 1);

        // the other computer gets it, with its preferences
        let st = b.acc.sync(&b.kube).await;
        assert_eq!((st.items, st.error.as_deref()), (1, None));
        let ctx = b.kube.state().contexts.into_iter().find(|c| c.name == "a").unwrap();
        assert!(ctx.source.starts_with("account:") && ctx.read_only && ctx.color.as_deref() == Some("#e5484d"));

        // Nothing in clear: not the token, the vault key or the kubeconfig,
        // neither in a file of the data directory nor to the server.
        let token = a.secrets.get(TOKEN).unwrap().unwrap();
        let key = a.secrets.get(KEY).unwrap().unwrap();
        for d in [&a, &b] {
            for e in walk(&d.data) {
                let bytes = std::fs::read(&e).unwrap();
                let text = String::from_utf8_lossy(&bytes);
                for secret in [token.as_str(), key.as_str(), "secret-a", "pw one"] {
                    assert!(!text.contains(secret), "{} holds a secret", e.display());
                }
            }
        }
        assert!(!mock.bodies().iter().any(|body| body.contains("secret-a") || body.contains("pw one")));
    }

    fn walk(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let p = e.path();
            if p.is_dir() { out.extend(walk(&p)) } else { out.push(p) }
        }
        out
    }

    #[tokio::test]
    async fn changes_and_deletions_go_both_ways_and_a_conflict_keeps_both() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        a.kube.add_text(KC_A, "prod").await.unwrap();
        let id = a.kube.state().sources.iter().find(|s| s.kind == SourceKind::Pasted).unwrap().id.clone();
        a.acc.upload(&a.kube, &id).await.unwrap();
        b.acc.sync(&b.kube).await;

        // A preference changed on b reaches a.
        b.kube.set_prefs("a", &PrefsPatch { read_only: Some(true), color: None }).unwrap();
        b.acc.prefs_changed(&b.kube, "a").await.unwrap();
        b.acc.sync(&b.kube).await;
        a.acc.sync(&a.kube).await;
        assert!(a.kube.state().contexts.iter().any(|c| c.name == "a" && c.read_only));
        // and taken back, too
        b.kube.set_prefs("a", &PrefsPatch { read_only: Some(false), color: None }).unwrap();
        b.acc.prefs_changed(&b.kube, "a").await.unwrap();
        b.acc.sync(&b.kube).await;
        a.acc.sync(&a.kube).await;
        assert!(a.kube.state().contexts.iter().any(|c| c.name == "a" && !c.read_only));

        // Both change it before they sync: both versions are kept.
        a.kube.set_prefs("a", &PrefsPatch { read_only: None, color: Some(Some("#111111".into())) }).unwrap();
        a.acc.prefs_changed(&a.kube, "a").await.unwrap();
        b.kube.set_prefs("a", &PrefsPatch { read_only: None, color: Some(Some("#222222".into())) }).unwrap();
        b.acc.prefs_changed(&b.kube, "a").await.unwrap();
        assert_eq!(a.acc.sync(&a.kube).await.error, None);
        let st = b.acc.sync(&b.kube).await;
        assert_eq!((st.items, st.error.as_deref()), (2, None));
        let mut labels = sources(&b, SourceKind::Account);
        labels.sort();
        assert_eq!(labels, ["prod", "prod (conflict copy)"]);
        assert_eq!(a.acc.sync(&a.kube).await.items, 2);
        assert_eq!(mock.live_items("ada@example.org").len(), 2);

        // A deletion here goes there, also after being offline.
        let copy = b.kube.state().sources.iter().find(|s| s.label == "prod (conflict copy)").unwrap().id.clone();
        mock.set_offline(true);
        b.acc.remove(&b.kube, &copy).await.unwrap();
        let st = b.acc.sync(&b.kube).await;
        assert!(st.error.as_deref().is_some_and(|e| e.contains("cannot be reached")), "{st:?}");
        assert_eq!(st.items, 1);
        mock.set_offline(false);
        assert_eq!(b.acc.sync(&b.kube).await.error, None);
        assert_eq!(mock.live_items("ada@example.org").len(), 1);
        a.acc.sync(&a.kube).await;
        assert_eq!(sources(&a, SourceKind::Account), ["prod"]);
    }

    #[tokio::test]
    async fn signing_out_hides_and_signing_in_again_shows_the_copies() {
        let mock = Mock::start().await;
        let (a, _b) = signed_up(&mock).await;
        let path = a._dir.path().join("kc.yaml");
        std::fs::write(&path, KC_B).unwrap();
        a.kube.add_file(path.to_str().unwrap()).await.unwrap();
        a.acc.upload(&a.kube, &format!("file:{}", path.display())).await.unwrap();
        // a file stays where it lies; the account has a copy
        assert_eq!(sources(&a, SourceKind::Account).len(), 1);
        assert_eq!(sources(&a, SourceKind::File).len(), 1);

        let st = a.acc.sign_out(&a.kube).await.unwrap();
        assert_eq!((st.state, st.items, st.email), ("signedOut", 0, None));
        assert!(sources(&a, SourceKind::Account).is_empty());
        assert!(a.secrets.get(TOKEN).unwrap().is_none() && a.secrets.get(KEY).unwrap().is_none());
        // offline, the copies come back at once with the sign-in's commit
        let st = a.acc.sign_in(&a.kube, "ada@example.org", "pw one").await.unwrap();
        assert_eq!((st.state, st.items), ("ready", 1));
        assert_eq!(sources(&a, SourceKind::Account).len(), 1);
    }

    #[tokio::test]
    async fn a_session_the_server_ended_signs_out_and_a_reset_keeps_the_copies() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        a.kube.add_text(KC_A, "prod").await.unwrap();
        let id = a.kube.state().sources.iter().find(|s| s.kind == SourceKind::Pasted).unwrap().id.clone();
        a.acc.upload(&a.kube, &id).await.unwrap();

        // b changes the password: a's session ends.
        b.acc.change_password(&b.kube, "pw one", "pw two").await.unwrap();
        let st = a.acc.sync(&a.kube).await;
        assert_eq!(st.state, "signedOut");
        assert_eq!(st.notice.as_deref(), Some(ENDED));
        assert!(sources(&a, SourceKind::Account).is_empty());
        a.acc.sign_in(&a.kube, "ada@example.org", "pw two").await.unwrap();
        assert_eq!(sources(&a, SourceKind::Account), ["prod"]);

        // A reset: the account is empty, and a keeps its copy as a pasted
        // kubeconfig, to upload again.
        mock.reset("ada@example.org", "pw three");
        assert_eq!(a.acc.sync(&a.kube).await.state, "signedOut");
        let st = a.acc.sign_in(&a.kube, "ada@example.org", "pw three").await.unwrap();
        assert_eq!((st.state, st.items), ("ready", 0));
        assert!(st.notice.as_deref().is_some_and(|n| n.contains("no longer in the account")), "{st:?}");
        assert_eq!(sources(&a, SourceKind::Pasted), ["prod"]);
        assert!(a.kube.has_context("a"));
        let again = a.kube.state().sources.iter().find(|s| s.kind == SourceKind::Pasted).unwrap().id.clone();
        assert_eq!(a.acc.upload(&a.kube, &again).await.unwrap().items, 1);
    }

    #[tokio::test]
    async fn without_the_vault_key_the_account_is_locked_until_unlocked() {
        let mock = Mock::start().await;
        let (a, _b) = signed_up(&mock).await;
        a.secrets.delete(KEY).unwrap();
        let acc = open(&a.data, a.secrets.clone(), &mock.url).await;
        assert_eq!(acc.status().state, "locked");
        assert!(acc.unlock(&a.kube, "wrong").await.is_err());
        let st = acc.unlock(&a.kube, "pw one").await.unwrap();
        assert_eq!((st.state, st.error), ("ready", None));
        assert_eq!(acc.sessions(&a.kube).await.unwrap().len(), 2, "the old session ended, b's stays");

        // without the token, it is signed out
        a.secrets.delete(TOKEN).unwrap();
        let acc = open(&a.data, a.secrets.clone(), &mock.url).await;
        assert_eq!(acc.status().state, "signedOut");
        assert!(acc.status().notice.is_some());
    }

    #[tokio::test]
    async fn deleting_the_account_keeps_its_kubeconfigs_here() {
        let mock = Mock::start().await;
        let (a, _b) = signed_up(&mock).await;
        a.kube.add_text(KC_A, "prod").await.unwrap();
        let id = a.kube.state().sources.iter().find(|s| s.kind == SourceKind::Pasted).unwrap().id.clone();
        a.acc.upload(&a.kube, &id).await.unwrap();
        assert!(a.acc.delete_account(&a.kube, "wrong").await.is_err());
        a.acc.delete_account(&a.kube, "pw one").await.unwrap();
        let st = a.acc.status();
        assert_eq!(st.state, "signedOut");
        assert!(st.notice.is_some());
        assert_eq!(sources(&a, SourceKind::Pasted), ["prod"]);
        assert!(sources(&a, SourceKind::Account).is_empty());
    }

    #[tokio::test]
    async fn checks_the_server_and_what_is_uploaded() {
        let d = desk("https://cloud.example").await;
        let acc = Account::open(d.data.clone(), d.secrets.clone(), None, "x".into(), Box::new(|_| {})).await;
        assert_eq!(acc.status().server, DEFAULT_SERVER);
        assert!(acc.set_server("http://cloud.example").await.is_err());
        assert_eq!(acc.set_server("https://own.example/").await.unwrap().server, "https://own.example");
        assert!(d.acc.set_server("https://other.example").await.is_err(), "THATCH_ACCOUNT_URL wins");
        let bad = Account::open(d.data.clone(), d.secrets.clone(), Some("http://x.example".into()), "x".into(), Box::new(|_| {})).await;
        assert!(bad.status().error.is_some());

        assert!(check_upload(KC_A).is_ok());
        assert!(check_upload(KC_B).is_ok(), "an exec plugin works on any desktop");
        let with_file = KC_A.replace("token: secret-a", "client-certificate: /home/a/cert.pem");
        assert!(check_upload(&with_file).unwrap_err().contains("--flatten"));
        assert!(check_upload("not: a kubeconfig").is_err());
        assert!(now_rfc3339().ends_with('Z'));
    }

    /// kc is KC_A with its own context and server.
    fn kc(name: &str) -> String {
        KC_A.replace("a.example", &format!("{name}.example")).replace("{name: a,", &format!("{{name: {name},"))
    }

    /// put_in pastes a kubeconfig and uploads it; it gives the item's id.
    async fn put_in(d: &Desk, text: &str, label: &str) -> String {
        d.kube.add_text(text, label).await.unwrap();
        let find = |kind| d.kube.state().sources.iter().find(|s| s.kind == kind && s.label == label).map(|s| s.id.clone());
        d.acc.upload(&d.kube, &find(SourceKind::Pasted).unwrap()).await.unwrap();
        find(SourceKind::Account).unwrap().strip_prefix("account:").unwrap().to_string()
    }

    fn color(d: &Desk, id: &str, ctx: &str) -> Option<String> {
        read_item(&d.kube, id).unwrap().prefs.get(ctx).and_then(|p| p.color.clone())
    }

    async fn set_color(d: &Desk, ctx: &str, c: &str) {
        d.kube.set_prefs(ctx, &PrefsPatch { read_only: None, color: Some(Some(c.into())) }).unwrap();
        d.acc.prefs_changed(&d.kube, ctx).await.unwrap();
    }

    fn sorted(mut v: Vec<String>) -> Vec<String> {
        v.sort();
        v
    }

    #[tokio::test]
    async fn a_conflict_is_on_disk_before_the_item_is_overwritten_and_one_bad_item_stops_nothing() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        let prod = put_in(&a, KC_A, "prod").await;
        let dev = put_in(&a, KC_B, "dev").await;
        b.acc.sync(&b.kube).await;
        // Both change both before they sync; b first.
        for (d, c) in [(&a, "#111111"), (&b, "#222222")] {
            set_color(d, "a", c).await;
            set_color(d, "b", c).await;
        }
        assert_eq!(b.acc.sync(&b.kube).await.error, None);
        // a's copy of dev cannot be read.
        a.kube.remove_secret(&dev).unwrap();
        let st = a.acc.sync(&a.kube).await;
        assert!(st.error.as_deref().is_some_and(|e| e.contains("dev")), "{st:?}");

        // prod's conflict is done all the same, and account.json has it.
        let disk = AccountFile::load(&a.data);
        let copy = disk.items.iter().find(|(_, m)| m.label == "prod (conflict copy)").map(|(i, _)| i.clone()).expect("the copy in account.json");
        assert_eq!(color(&a, &copy, "a").as_deref(), Some("#111111"));
        assert_eq!(color(&a, &prod, "a").as_deref(), Some("#222222"));
        assert!(!disk.items[&prod].changed);
        // dev stays as it was, and the revision read up to stays below
        // b's write of it (3 or 4; the copy is 5).
        assert!(disk.items[&dev].changed);
        assert!(disk.revision < 4, "{}", disk.revision);
        assert_eq!(mock.live_items("ada@example.org").len(), 3);

        // The next sync tries dev again, and makes no second copy.
        let st = a.acc.sync(&a.kube).await;
        assert!(st.error.as_deref().is_some_and(|e| e.contains("dev")), "{st:?}");
        assert_eq!(mock.live_items("ada@example.org").len(), 3);
        assert_eq!(sorted(sources(&a, SourceKind::Account)), ["dev", "prod", "prod (conflict copy)"]);

        // Removing it here brings the account's version back.
        a.acc.remove(&a.kube, &format!("account:{dev}")).await.unwrap();
        assert_eq!(a.acc.sync(&a.kube).await.error, None);
        assert_eq!(color(&a, &dev, "b").as_deref(), Some("#222222"));
        assert_eq!(AccountFile::load(&a.data).revision, 5);
    }

    #[tokio::test]
    async fn a_sync_that_stops_after_overwriting_a_conflicted_item_loses_nothing() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        let prod = put_in(&a, KC_A, "prod").await;
        b.acc.sync(&b.kube).await;
        set_color(&a, "a", "#111111").await;
        set_color(&b, "a", "#222222").await;
        assert_eq!(b.acc.sync(&b.kube).await.error, None);
        // a stops (a crash) once prod here is the server's version.
        *a.acc.stop.lock().unwrap() = Some("adopted");
        assert!(a.acc.sync(&a.kube).await.error.is_some_and(|e| e.contains("stopped")));
        assert_eq!(color(&a, &prod, "a").as_deref(), Some("#222222"));
        let disk = AccountFile::load(&a.data);
        let copy = disk.items.iter().find(|(_, m)| m.label == "prod (conflict copy)").map(|(i, _)| i.clone()).expect("the copy in account.json");
        assert_eq!(color(&a, &copy, "a").as_deref(), Some("#111111"));

        // Started again, it finishes: one copy, a's version.
        let a2 = open(&a.data, a.secrets.clone(), &mock.url).await;
        assert_eq!(a2.sync(&a.kube).await.error, None);
        assert_eq!(sorted(sources(&a, SourceKind::Account)), ["prod", "prod (conflict copy)"]);
        assert_eq!(mock.live_items("ada@example.org").len(), 2);
        assert_eq!(color(&a, &copy, "a").as_deref(), Some("#111111"));
    }

    #[tokio::test]
    async fn an_item_that_cannot_be_opened_is_read_again_at_each_sync() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        // A newer Thatch writes an item of a format this one does not know.
        let token = a.secrets.get(TOKEN).unwrap().unwrap();
        let key: [u8; 32] = from_b64(&a.secrets.get(KEY).unwrap().unwrap()).unwrap().try_into().unwrap();
        let (key, client) = (VaultKey::from_bytes(key), Client::new(&mock.url).unwrap().with_token(&token));
        let id = new_item_id();
        let mut newer = Item::new("newer", kc("n"), now_rfc3339());
        newer.v = 2;
        let rev = client.put_item(&id, &newer.seal(&key, &id).unwrap(), 0).await.unwrap();
        put_in(&a, KC_B, "dev").await;

        for _ in 0..2 {
            let st = b.acc.sync(&b.kube).await;
            assert!(st.error.as_deref().is_some_and(|e| e.contains("cannot be opened") && e.contains("tries it again")), "{st:?}");
            assert_eq!(sources(&b, SourceKind::Account), ["dev"], "the rest is taken in");
            assert_eq!(b.acc.file().revision, rev - 1);
        }
        // Once it opens, it is taken in, and the revision goes on.
        let now = Item::new("newer", kc("n"), now_rfc3339());
        let last = client.put_item(&id, &now.seal(&key, &id).unwrap(), rev).await.unwrap();
        let st = b.acc.sync(&b.kube).await;
        assert_eq!((st.error, st.items), (None, 2));
        assert_eq!(b.acc.file().revision, last);
    }

    #[tokio::test]
    async fn a_vault_restored_from_a_backup_is_read_again() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        let email = "ada@example.org";
        put_in(&a, KC_A, "prod").await;
        b.acc.sync(&b.kube).await;
        let backup = mock.backup(email);
        // After the backup: dev is new, and b changes prod.
        put_in(&a, KC_B, "dev").await;
        b.acc.sync(&b.kube).await;
        set_color(&b, "a", "#111111").await;
        assert_eq!(b.acc.sync(&b.kube).await.error, None);

        // The server is restored (revision 1), and a writes past b's
        // revision again: b's next sync reads only what is above it.
        mock.restore(email, &backup);
        for n in ["n1", "n2", "n3"] {
            put_in(&a, &kc(n), n).await;
        }
        // At the next start, b reads all of it: what the server lost of b's
        // is kept, the change to prod as a copy, dev as a pasted one.
        let b2 = open(&b.data, b.secrets.clone(), &mock.url).await;
        let st = b2.sync(&b.kube).await;
        assert_eq!(st.error, None);
        assert!(st.notice.as_deref().is_some_and(|n| n.contains("no longer in the account")), "{st:?}");
        assert_eq!(sorted(sources(&b, SourceKind::Account)), ["n1", "n2", "n3", "prod", "prod (conflict copy)"]);
        assert_eq!(sources(&b, SourceKind::Pasted), ["dev"]);
        let copy = b.kube.state().sources.iter().find(|s| s.label == "prod (conflict copy)").unwrap().id.clone();
        assert_eq!(color(&b, copy.strip_prefix("account:").unwrap(), "a").as_deref(), Some("#111111"));

        // Restored again, below b's revision: that shows at once.
        mock.restore(email, &backup);
        let st = b2.sync(&b.kube).await;
        assert_eq!(st.error, None);
        assert_eq!(sources(&b, SourceKind::Account), ["prod"]);
        assert_eq!(sorted(sources(&b, SourceKind::Pasted)), ["dev", "n1", "n2", "n3", "prod (conflict copy)"]);
    }

    #[tokio::test]
    async fn a_day_after_the_last_full_read_the_whole_vault_is_read_again() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        let email = "ada@example.org";
        put_in(&a, KC_A, "prod").await;
        b.acc.sync(&b.kube).await;
        let backup = mock.backup(email);
        put_in(&a, KC_B, "dev").await;
        b.acc.sync(&b.kube).await;
        mock.restore(email, &backup);
        for n in ["n1", "n2"] {
            put_in(&a, &kc(n), n).await;
        }
        // Within the day, b reads only what is above its revision.
        assert_eq!(b.acc.sync(&b.kube).await.error, None);
        assert!(sources(&b, SourceKind::Account).contains(&"dev".to_string()));
        // A day later (the wall clock: an Instant stands still in sleep).
        let day_ago = std::time::SystemTime::now() - FULL_EVERY - Duration::from_secs(60);
        *b.acc.full_read.lock().unwrap() = Some(day_ago);
        assert_eq!(b.acc.sync(&b.kube).await.error, None);
        assert_eq!(sorted(sources(&b, SourceKind::Account)), ["n1", "n2", "prod"]);
        assert_eq!(sources(&b, SourceKind::Pasted), ["dev"]);
        assert!(b.acc.full_read.lock().unwrap().is_some_and(|t| t > day_ago));
    }

    #[tokio::test]
    async fn a_write_whose_answer_was_lost_is_no_conflict() {
        let mock = Mock::start().await;
        let (a, b) = signed_up(&mock).await;
        let email = "ada@example.org";
        mock.set_lose_write_answers(true);
        let prod = put_in(&a, KC_A, "prod").await;
        assert!(a.acc.status().error.is_some());
        assert!(AccountFile::load(&a.data).items[&prod].sent.is_some(), "kept before it was sent");
        mock.set_lose_write_answers(false);
        assert_eq!(a.acc.sync(&a.kube).await.error, None);
        assert_eq!(sources(&a, SourceKind::Account), ["prod"]);
        assert_eq!(mock.live_items(email).len(), 1);
        assert!(AccountFile::load(&a.data).items[&prod].sent.is_none());

        // A change whose answer was lost, and one more after it: the last
        // one is written, with no copy.
        mock.set_lose_write_answers(true);
        set_color(&a, "a", "#111111").await;
        assert!(a.acc.sync(&a.kube).await.error.is_some());
        mock.set_lose_write_answers(false);
        set_color(&a, "a", "#222222").await;
        assert_eq!(a.acc.sync(&a.kube).await.error, None);
        assert_eq!(sources(&a, SourceKind::Account), ["prod"]);
        assert_eq!(mock.live_items(email).len(), 1);
        b.acc.sync(&b.kube).await;
        assert_eq!(color(&b, &prod, "a").as_deref(), Some("#222222"));

        // Removed before the next sync: it is deleted there too, and does
        // not come back.
        mock.set_lose_write_answers(true);
        let dev = put_in(&a, KC_B, "dev").await;
        mock.set_lose_write_answers(false);
        assert_eq!(mock.live_items(email).len(), 2);
        a.acc.remove(&a.kube, &format!("account:{dev}")).await.unwrap();
        assert_eq!(a.acc.sync(&a.kube).await.error, None);
        assert_eq!(mock.live_items(email), std::slice::from_ref(&prod));
        a.acc.sync(&a.kube).await;
        assert_eq!(sources(&a, SourceKind::Account), ["prod"]);
        b.acc.sync(&b.kube).await;
        assert_eq!(sources(&b, SourceKind::Account), ["prod"]);
    }
}
