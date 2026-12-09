// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The desktop's client of the server's API (thatch-backend docs/spec.md
//! §3): JSON in and out, the session as `Authorization: Bearer <token>`,
//! no cookies, no redirects.
//!
//! Its errors carry the server's message for the person, or say in words
//! why the server could not be asked. Nothing here logs a body, a key, a
//! password or a token; [`SignedIn`]'s `Debug` hides its token and key.

use std::fmt;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::keys::{CryptoError, Keys, Params, b64, derive, from_b64};
use crate::seal::{Material, VaultKey, is_item_id, open_vault_key, password_change_material, reset_material, signup_material};

/// The server Thatch uses unless the person names another.
pub const DEFAULT_SERVER: &str = "https://cloud.thatch2000.de";

const USER_AGENT: &str = "Thatch";
/// The most an answer other than the vault's may be.
const SMALL: usize = 1 << 20;
/// The most the vault's answer may be: 200 items of 1 MiB, as base64.
const VAULT: usize = 300 << 20;

/// check_server checks a server's URL and gives it without a trailing
/// slash: https, or http only on this machine (development). No user,
/// query or fragment.
pub fn check_server(url: &str) -> Result<String, ApiError> {
    let bad = |why: &str| ApiError::Invalid(format!("{} is not a server's address: {why}", url.trim()));
    let u = url::Url::parse(url.trim()).map_err(|e| bad(&e.to_string()))?;
    let local = matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    match u.scheme() {
        "https" => {}
        "http" if local => {}
        "http" => return Err(bad("it must be https (http only for localhost)")),
        _ => return Err(bad("it must be an https:// address")),
    }
    if u.host_str().is_none_or(str::is_empty) {
        return Err(bad("it has no host"));
    }
    if !u.username().is_empty() || u.password().is_some() || u.query().is_some() || u.fragment().is_some() {
        return Err(bad("it may not carry a user, a query or a fragment"));
    }
    Ok(u.as_str().trim_end_matches('/').to_string())
}

/// normalize_email is an address as the server stores it (spec §2).
pub fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

/// What can go wrong with a call. `Display` is a message for the person.
#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    /// The server answered with an error.
    #[error("{0}")]
    Server(ServerError),
    /// A write on a revision that is not the item's (409).
    #[error("The kubeconfig changed in the account meanwhile.")]
    Conflict(Current),
    /// The server could not be asked.
    #[error("{0}")]
    Unreachable(String),
    /// The server answered something this client does not understand.
    #[error("The account's server answered something Thatch does not understand: {0}")]
    Protocol(String),
    /// The call was refused before it was made.
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    Crypto(#[from] CryptoError),
}

impl ApiError {
    /// status is the server's HTTP status, when it answered with an error.
    pub fn status(&self) -> Option<u16> {
        match self {
            ApiError::Server(e) => Some(e.status),
            ApiError::Conflict(_) => Some(409),
            _ => None,
        }
    }

    /// unauthorized says that the session is not (or no longer) valid.
    pub fn unauthorized(&self) -> bool {
        self.status() == Some(401)
    }
}

/// An error the server answered: `{ error, message }` (spec §3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerError {
    pub status: u16,
    /// `bad_request`, `unauthorized`, `forbidden`, …; empty when the answer
    /// was not the server's JSON (a proxy's page, say).
    pub code: String,
    pub message: String,
    /// Seconds, for `rate_limited`.
    pub retry_after: Option<u64>,
}

impl fmt::Display for ServerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)?;
        match self.retry_after {
            Some(s) if s >= 120 => write!(f, " (wait about {} minutes)", s.div_ceil(60)),
            Some(s) => write!(f, " (wait {s} seconds)"),
            None => Ok(()),
        }
    }
}

/// An item as the server has it now, from a 409.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Current {
    pub revision: u64,
    pub blob: Option<Vec<u8>>,
    pub deleted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    pub id: String,
    pub email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
}

/// A session, as `/v1/sessions` and `/v1/me` give it; the window gets it
/// as it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub current: bool,
}

/// `/v1/me`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Me {
    pub account: AccountInfo,
    pub session: SessionInfo,
}

/// What a sign-in gives the desktop: the session's token and the opened
/// vault key, both for the keychain only.
pub struct SignedIn {
    pub account: AccountInfo,
    pub session: SessionInfo,
    pub token: Zeroizing<String>,
    pub vault_key: VaultKey,
}

impl fmt::Debug for SignedIn {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SignedIn").field("account", &self.account).field("session", &self.session).finish_non_exhaustive()
    }
}

/// An item of `/v1/vault`, its blob decoded.
#[derive(Clone, PartialEq, Eq)]
pub struct VaultItem {
    pub id: String,
    pub revision: u64,
    pub blob: Option<Vec<u8>>,
    pub deleted: bool,
    pub updated_at: Option<String>,
}

impl fmt::Debug for VaultItem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("VaultItem")
            .field("id", &self.id)
            .field("revision", &self.revision)
            .field("blob", &self.blob.as_ref().map(Vec::len))
            .field("deleted", &self.deleted)
            .finish_non_exhaustive()
    }
}

/// `/v1/vault?since=`: the items written after `since`, and the account's
/// revision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VaultPage {
    pub revision: u64,
    pub items: Vec<VaultItem>,
}

/// A client of one server, with or without a session.
#[derive(Clone)]
pub struct Client {
    server: String,
    http: reqwest::Client,
    token: Option<Zeroizing<String>>,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client").field("server", &self.server).field("session", &self.token.is_some()).finish()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreloginAnswer {
    salt: String,
    params: Params,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigninAnswer {
    account: AccountInfo,
    sealed_vault_key: String,
    session: SessionInfo,
    #[serde(default)]
    token: Option<String>,
}

#[derive(Deserialize)]
struct SessionsAnswer {
    sessions: Vec<SessionInfo>,
}

#[derive(Deserialize)]
struct RevisionAnswer {
    revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawItem {
    id: String,
    revision: u64,
    #[serde(default)]
    blob: Option<String>,
    #[serde(default)]
    deleted: bool,
    #[serde(default)]
    updated_at: Option<String>,
}

#[derive(Deserialize)]
struct RawPage {
    revision: u64,
    items: Vec<RawItem>,
}

#[derive(Deserialize)]
struct RawCurrent {
    revision: u64,
    #[serde(default)]
    blob: Option<String>,
    #[serde(default)]
    deleted: bool,
}

#[derive(Deserialize)]
struct ErrorAnswer {
    #[serde(default)]
    error: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    current: Option<RawCurrent>,
}

/// why is an error with its causes, which say why.
fn why(e: &reqwest::Error) -> String {
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(c) = src {
        s.push_str(": ");
        s.push_str(&c.to_string());
        src = c.source();
    }
    s
}

/// blocking runs key derivation off the async threads: Argon2 takes a
/// tenth of a second, more in a debug build.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, CryptoError> + Send + 'static) -> Result<T, ApiError> {
    tokio::task::spawn_blocking(f).await.map_err(|e| ApiError::Crypto(CryptoError::Derive(e.to_string())))?.map_err(ApiError::Crypto)
}

fn no_password(p: &str) -> Result<(), ApiError> {
    if p.is_empty() { Err(ApiError::Invalid("The password is empty.".into())) } else { Ok(()) }
}

fn check_email(e: &str) -> Result<String, ApiError> {
    let e = normalize_email(e);
    if e.is_empty() || !e.contains('@') {
        return Err(ApiError::Invalid("That is not an e-mail address.".into()));
    }
    Ok(e)
}

fn item_path(id: &str) -> Result<String, ApiError> {
    if !is_item_id(id) {
        return Err(ApiError::Invalid(format!("{id} is not an item's id.")));
    }
    Ok(format!("/v1/vault/items/{id}"))
}

fn decode(field: &str, s: &str) -> Result<Vec<u8>, ApiError> {
    from_b64(s).map_err(|_| ApiError::Protocol(format!("{field} is not base64")))
}

impl Client {
    /// new is a client of a server, without a session.
    pub fn new(server: &str) -> Result<Client, ApiError> {
        let server = check_server(server)?;
        // No cookie store (reqwest's cookies feature is off), no redirects:
        // the token goes to the server named and nowhere else.
        let http = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| ApiError::Unreachable(format!("No client for the account's server: {}", why(&e))))?;
        Ok(Client { server, http, token: None })
    }

    /// with_token is this client with a session's token.
    pub fn with_token(mut self, token: &str) -> Client {
        self.token = Some(Zeroizing::new(token.to_string()));
        self
    }

    pub fn server(&self) -> &str {
        &self.server
    }

    /// call makes one request and reads its JSON answer, at most `cap`
    /// bytes; an answer without a body reads as `null`.
    async fn call<T: DeserializeOwned>(&self, method: reqwest::Method, path: &str, body: Option<&Value>, cap: usize) -> Result<T, ApiError> {
        let mut req = self.http.request(method, format!("{}{path}", self.server)).header(reqwest::header::ACCEPT, "application/json");
        if cap > SMALL {
            req = req.timeout(Duration::from_secs(300));
        }
        if let Some(t) = &self.token {
            req = req.bearer_auth(t.as_str());
        }
        if let Some(b) = body {
            let bytes = serde_json::to_vec(b).map_err(|e| ApiError::Invalid(e.to_string()))?;
            req = req.header(reqwest::header::CONTENT_TYPE, "application/json").body(bytes);
        }
        let resp = req.send().await.map_err(|e| ApiError::Unreachable(format!("The account's server {} cannot be reached: {}", self.server, why(&e))))?;
        let status = resp.status().as_u16();
        let retry_after = resp.headers().get(reqwest::header::RETRY_AFTER).and_then(|v| v.to_str().ok()).and_then(|v| v.trim().parse().ok());
        let text = read_capped(resp, cap).await.map_err(|e| ApiError::Unreachable(format!("The account's server {} broke off its answer: {e}", self.server)))?;
        if (200..300).contains(&status) {
            let text: &[u8] = if text.iter().all(u8::is_ascii_whitespace) { b"null" } else { &text };
            return serde_json::from_slice(text).map_err(|e| ApiError::Protocol(e.to_string()));
        }
        let ans: Option<ErrorAnswer> = serde_json::from_slice(&text).ok();
        if status == 409
            && let Some(c) = ans.as_ref().and_then(|a| a.current.as_ref())
        {
            let blob = c.blob.as_deref().map(|b| decode("current.blob", b)).transpose()?;
            return Err(ApiError::Conflict(Current { revision: c.revision, deleted: c.deleted || blob.is_none(), blob }));
        }
        let (code, message) = match ans {
            Some(a) if !a.message.is_empty() => (a.error, a.message),
            _ => (String::new(), format!("The account's server answered {status}.")),
        };
        Err(ApiError::Server(ServerError { status, code, message, retry_after }))
    }

    async fn post<T: DeserializeOwned>(&self, path: &str, body: &Value) -> Result<T, ApiError> {
        self.call(reqwest::Method::POST, path, Some(body), SMALL).await
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, ApiError> {
        self.call(reqwest::Method::GET, path, None, SMALL).await
    }

    /// derive asks the server for the address's salt and parameters, and
    /// derives the keys with them; parameters weaker than the defaults are
    /// refused (spec §1).
    async fn derive(&self, email: &str, password: &str) -> Result<(Keys, Vec<u8>, Params), ApiError> {
        let pre: PreloginAnswer = self.post("/v1/prelogin", &json!({ "email": email })).await?;
        let salt = decode("salt", &pre.salt)?;
        pre.params.check()?;
        let pw = Zeroizing::new(password.to_string());
        let (s, p) = (salt.clone(), pre.params.clone());
        let keys = blocking(move || derive(&pw, &s, &p)).await?;
        Ok((keys, salt, pre.params))
    }

    /// sign_up makes an account: a new salt and vault key, the keys the
    /// password gives; the server sends a mail to confirm the address.
    pub async fn sign_up(&self, email: &str, password: &str) -> Result<(), ApiError> {
        let email = check_email(email)?;
        no_password(password)?;
        let pw = Zeroizing::new(password.to_string());
        let m: Material = blocking(move || signup_material(&pw, &Params::default())).await?;
        let mut body = serde_json::to_value(m.record()).map_err(|e| ApiError::Invalid(e.to_string()))?;
        body["email"] = email.into();
        let _: Value = self.post("/v1/signup", &body).await?;
        Ok(())
    }

    /// confirm_signup confirms an address with the token of its mail.
    pub async fn confirm_signup(&self, token: &str) -> Result<String, ApiError> {
        #[derive(Deserialize)]
        struct A {
            email: String,
        }
        let a: A = self.post("/v1/signup/confirm", &json!({ "token": token })).await?;
        Ok(a.email)
    }

    /// sign_in starts a desktop session and opens the vault key.
    pub async fn sign_in(&self, email: &str, password: &str, device: &str) -> Result<SignedIn, ApiError> {
        let email = check_email(email)?;
        no_password(password)?;
        let (keys, _, _) = self.derive(&email, password).await?;
        let device: String = device.chars().filter(|c| !c.is_control()).take(80).collect();
        let body = json!({ "email": email, "authKey": b64(&keys.auth_key), "client": "desktop", "device": device.trim() });
        let a: SigninAnswer = self.post("/v1/signin", &body).await?;
        let token = Zeroizing::new(a.token.ok_or_else(|| ApiError::Protocol("the sign-in gave no token".into()))?);
        let sealed = decode("sealedVaultKey", &a.sealed_vault_key)?;
        let vault_key = open_vault_key(&keys.wrap_key, &sealed).map_err(|e| match e {
            CryptoError::WrongPassword => ApiError::Protocol("the account's key does not open with this password".into()),
            e => ApiError::Crypto(e),
        })?;
        Ok(SignedIn { account: a.account, session: a.session, token, vault_key })
    }

    /// sign_out ends this client's session.
    pub async fn sign_out(&self) -> Result<(), ApiError> {
        let _: Value = self.post("/v1/signout", &json!({})).await?;
        Ok(())
    }

    pub async fn me(&self) -> Result<Me, ApiError> {
        self.get("/v1/me").await
    }

    pub async fn sessions(&self) -> Result<Vec<SessionInfo>, ApiError> {
        let a: SessionsAnswer = self.get("/v1/sessions").await?;
        Ok(a.sessions)
    }

    /// end_session ends one of the account's sessions.
    pub async fn end_session(&self, id: &str) -> Result<(), ApiError> {
        let ok = uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == id);
        if !ok {
            return Err(ApiError::Invalid(format!("{id} is not a session's id.")));
        }
        let _: Value = self.call(reqwest::Method::DELETE, &format!("/v1/sessions/{id}"), None, SMALL).await?;
        Ok(())
    }

    /// change_password seals the vault key with the new password's keys;
    /// the items stay as they are, and the server ends every other session.
    pub async fn change_password(&self, email: &str, old: &str, new: &str, vault_key: &VaultKey) -> Result<(), ApiError> {
        let email = check_email(email)?;
        no_password(new)?;
        let (old_keys, _, params) = self.derive(&email, old).await?;
        let (pw, vk) = (Zeroizing::new(new.to_string()), vault_key.clone());
        let m = blocking(move || password_change_material(&pw, &vk, &params)).await?;
        let mut body = serde_json::to_value(m.record()).map_err(|e| ApiError::Invalid(e.to_string()))?;
        body["oldAuthKey"] = b64(&old_keys.auth_key).into();
        let _: Value = self.post("/v1/password", &body).await?;
        Ok(())
    }

    /// request_reset asks for a reset's mail; the answer is the same for
    /// every address.
    pub async fn request_reset(&self, email: &str) -> Result<(), ApiError> {
        let email = check_email(email)?;
        let _: Value = self.post("/v1/reset/request", &json!({ "email": email })).await?;
        Ok(())
    }

    /// confirm_reset sets a new password with a reset's token: a new vault
    /// key, and the server deletes every item.
    pub async fn confirm_reset(&self, token: &str, new_password: &str) -> Result<(), ApiError> {
        no_password(new_password)?;
        let pw = Zeroizing::new(new_password.to_string());
        let m = blocking(move || reset_material(&pw, &Params::default())).await?;
        let mut body = serde_json::to_value(m.record()).map_err(|e| ApiError::Invalid(e.to_string()))?;
        body["token"] = token.into();
        let _: Value = self.post("/v1/reset/confirm", &body).await?;
        Ok(())
    }

    /// delete_account deletes the account and everything in it.
    pub async fn delete_account(&self, email: &str, password: &str) -> Result<(), ApiError> {
        let email = check_email(email)?;
        let (keys, _, _) = self.derive(&email, password).await?;
        let _: Value = self.call(reqwest::Method::DELETE, "/v1/account", Some(&json!({ "authKey": b64(&keys.auth_key) })), SMALL).await?;
        Ok(())
    }

    /// vault gives the items written after revision `since` (all for 0),
    /// tombstones included.
    pub async fn vault(&self, since: u64) -> Result<VaultPage, ApiError> {
        let path = if since == 0 { "/v1/vault".to_string() } else { format!("/v1/vault?since={since}") };
        let raw: RawPage = self.call(reqwest::Method::GET, &path, None, VAULT).await?;
        let mut items = Vec::with_capacity(raw.items.len());
        for i in raw.items {
            let blob = match (&i.blob, i.deleted) {
                (Some(b), false) => Some(decode("blob", b)?),
                _ => None,
            };
            items.push(VaultItem { deleted: blob.is_none(), id: i.id, revision: i.revision, blob, updated_at: i.updated_at });
        }
        Ok(VaultPage { revision: raw.revision, items })
    }

    /// put_item writes an item over the revision it was changed from (0 for
    /// a new one), and gives its new revision; [`ApiError::Conflict`] has
    /// the item as it is when that is not its revision.
    pub async fn put_item(&self, id: &str, blob: &[u8], base_revision: u64) -> Result<u64, ApiError> {
        let body = json!({ "blob": b64(blob), "baseRevision": base_revision });
        let a: RevisionAnswer = self.call(reqwest::Method::PUT, &item_path(id)?, Some(&body), SMALL).await?;
        Ok(a.revision)
    }

    /// delete_item deletes an item, leaving a tombstone; as put_item.
    pub async fn delete_item(&self, id: &str, base_revision: u64) -> Result<u64, ApiError> {
        let a: RevisionAnswer = self.call(reqwest::Method::DELETE, &item_path(id)?, Some(&json!({ "baseRevision": base_revision })), SMALL).await?;
        Ok(a.revision)
    }
}

/// read_capped reads an answer's body, at most `cap` bytes.
async fn read_capped(mut resp: reqwest::Response, cap: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| why(&e))? {
        if out.len() + chunk.len() > cap {
            return Err(format!("the answer is larger than {} MiB", cap >> 20));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mock::Mock;
    use crate::seal::{Item, new_item_id};

    #[allow(deprecated)]
    fn tls() {
        let _ = rustls::crypto::ring::default_provider().install_default();
    }

    #[test]
    fn checks_servers() {
        assert_eq!(check_server("https://cloud.thatch2000.de/").unwrap(), "https://cloud.thatch2000.de");
        assert_eq!(check_server(" https://x.example/thatch/ ").unwrap(), "https://x.example/thatch");
        assert_eq!(check_server("http://localhost:8080").unwrap(), "http://localhost:8080");
        assert_eq!(check_server("http://127.0.0.1:8080").unwrap(), "http://127.0.0.1:8080");
        assert!(check_server("http://cloud.example").is_err());
        assert!(check_server("ftp://cloud.example").is_err());
        assert!(check_server("https://u:p@cloud.example").is_err());
        assert!(check_server("https://cloud.example/?a=b").is_err());
        assert!(check_server("cloud.example").is_err());
        assert_eq!(normalize_email("  Ada@Example.ORG "), "ada@example.org");
    }

    #[test]
    fn says_how_long_to_wait() {
        let e = ServerError { status: 429, code: "rate_limited".into(), message: "Too many attempts.".into(), retry_after: Some(600) };
        assert_eq!(e.to_string(), "Too many attempts. (wait about 10 minutes)");
        let e = ServerError { retry_after: Some(30), ..e };
        assert_eq!(e.to_string(), "Too many attempts. (wait 30 seconds)");
    }

    #[tokio::test]
    async fn signs_up_in_and_out() {
        tls();
        let mock = Mock::start().await;
        let c = Client::new(&mock.url).unwrap();
        c.sign_up(" Ada@Example.org ", "correct horse").await.unwrap();
        // The server never sees the password: it stores what the keys give.
        assert!(!mock.bodies().iter().any(|b| b.contains("correct horse")));

        let wrong = c.sign_in("ada@example.org", "wrong", "laptop").await.unwrap_err();
        assert!(wrong.unauthorized(), "{wrong:?}");
        assert_eq!(wrong.to_string(), "The address or the password is wrong.");

        let s = c.sign_in("ada@example.org", "correct horse", "laptop\u{7}").await.unwrap();
        assert_eq!(s.account.email, "ada@example.org");
        assert!(!format!("{s:?}").contains(s.token.as_str()));
        let authed = c.clone().with_token(&s.token);
        let me = authed.me().await.unwrap();
        assert_eq!(me.session.device.as_deref(), Some("laptop"));
        assert_eq!(me.session.client.as_deref(), Some("desktop"));
        assert_eq!(authed.sessions().await.unwrap().len(), 1);
        // The token went as a bearer token.
        assert!(mock.heads().iter().any(|h| h.to_ascii_lowercase().contains(&format!("authorization: bearer {}", s.token.as_str()).to_ascii_lowercase())));

        authed.sign_out().await.unwrap();
        assert!(authed.me().await.unwrap_err().unauthorized());
    }

    #[tokio::test]
    async fn an_unconfirmed_address_cannot_sign_in() {
        tls();
        let mock = Mock::start().await;
        mock.set_auto_confirm(false);
        let c = Client::new(&mock.url).unwrap();
        c.sign_up("bo@example.org", "pw").await.unwrap();
        // Until it is confirmed, prelogin gives another salt (spec §3), so
        // the password does not fit.
        let e = c.sign_in("bo@example.org", "pw", "d").await.unwrap_err();
        assert!(e.unauthorized(), "{e:?}");
        let token = mock.confirm_token("bo@example.org").unwrap();
        assert_eq!(c.confirm_signup(&token).await.unwrap(), "bo@example.org");
        c.sign_in("bo@example.org", "pw", "d").await.unwrap();
    }

    #[tokio::test]
    async fn writes_items_with_revisions_and_conflicts() {
        tls();
        let mock = Mock::start().await;
        let c = Client::new(&mock.url).unwrap();
        c.sign_up("ada@example.org", "pw").await.unwrap();
        let s = c.sign_in("ada@example.org", "pw", "a").await.unwrap();
        let a = c.clone().with_token(&s.token);

        let id = new_item_id();
        let item = Item::new("prod", "apiVersion: v1\nkind: Config\n", "2026-12-09T10:00:00Z");
        let r1 = a.put_item(&id, &item.seal(&s.vault_key, &id).unwrap(), 0).await.unwrap();
        assert_eq!(r1, 1);
        // a second "new" write of the same id is a conflict, with the item
        let Err(ApiError::Conflict(cur)) = a.put_item(&id, &item.seal(&s.vault_key, &id).unwrap(), 0).await else { panic!() };
        assert_eq!(cur.revision, 1);
        assert_eq!(Item::open(&s.vault_key, &id, cur.blob.as_deref().unwrap()).unwrap(), item);

        let page = a.vault(0).await.unwrap();
        assert_eq!(page.revision, 1);
        assert_eq!(page.items.len(), 1);
        assert_eq!(a.vault(1).await.unwrap().items.len(), 0);

        let r2 = a.delete_item(&id, r1).await.unwrap();
        assert_eq!(r2, 2);
        let page = a.vault(1).await.unwrap();
        assert!(page.items[0].deleted && page.items[0].blob.is_none());
        let Err(ApiError::Conflict(cur)) = a.delete_item(&id, r1).await else { panic!() };
        assert!(cur.deleted);

        assert!(matches!(a.put_item("../x", b"\x01", 0).await, Err(ApiError::Invalid(_))));
        assert!(matches!(a.end_session("x/../y").await, Err(ApiError::Invalid(_))));
    }

    #[tokio::test]
    async fn changes_the_password_and_keeps_the_vault_key() {
        tls();
        let mock = Mock::start().await;
        let c = Client::new(&mock.url).unwrap();
        c.sign_up("ada@example.org", "old").await.unwrap();
        let s = c.sign_in("ada@example.org", "old", "a").await.unwrap();
        let other = c.sign_in("ada@example.org", "old", "b").await.unwrap();
        let a = c.clone().with_token(&s.token);

        let e = a.change_password("ada@example.org", "nope", "new", &s.vault_key).await.unwrap_err();
        assert_eq!(e.status(), Some(403));
        a.change_password("ada@example.org", "old", "new", &s.vault_key).await.unwrap();
        // this session stays, the other ends
        a.me().await.unwrap();
        assert!(c.clone().with_token(&other.token).me().await.unwrap_err().unauthorized());
        let again = c.sign_in("ada@example.org", "new", "c").await.unwrap();
        assert_eq!(again.vault_key, s.vault_key);
        assert!(c.sign_in("ada@example.org", "old", "c").await.is_err());

        let e = a.delete_account("ada@example.org", "old").await.unwrap_err();
        assert_eq!(e.status(), Some(403));
        a.delete_account("ada@example.org", "new").await.unwrap();
        assert!(a.me().await.unwrap_err().unauthorized());
    }

    #[tokio::test]
    async fn says_when_the_server_cannot_be_reached() {
        tls();
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        drop(l);
        let e = Client::new(&url).unwrap().request_reset("ada@example.org").await.unwrap_err();
        assert!(matches!(e, ApiError::Unreachable(_)));
        assert!(e.to_string().contains("cannot be reached"), "{e}");
    }
}
