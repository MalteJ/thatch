// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! An in-memory server of the API (thatch-backend docs/spec.md §3), on
//! 127.0.0.1, for tests: of the client here, and of the app's sync (the
//! `mock` feature). It follows the spec's answers and revisions, without
//! mail, limits or a database; the auth check is kept as the auth key
//! itself, which a real server must never do.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::keys::{Params, b64};
use crate::seal::reset_material;

#[derive(Clone)]
struct Item {
    revision: u64,
    blob: Option<String>,
}

struct Account {
    id: String,
    salt: String,
    params: Value,
    auth_key: String,
    sealed_vault_key: String,
    confirmed: bool,
    revision: u64,
    items: BTreeMap<String, Item>,
}

struct Session {
    id: String,
    email: String,
    client: String,
    device: String,
}

#[derive(Default)]
struct State {
    auto_confirm: bool,
    offline: bool,
    /// Vault writes are done, and their answers dropped.
    lose_write_answers: bool,
    accounts: HashMap<String, Account>,
    /// By token.
    sessions: HashMap<String, Session>,
    confirm: HashMap<String, String>,
    heads: Vec<String>,
    bodies: Vec<String>,
}

/// An account's vault at one moment: [`Mock::backup`].
#[derive(Clone)]
pub struct Backup {
    revision: u64,
    items: BTreeMap<String, Item>,
}

/// A running mock server; it stops with the test's runtime.
#[derive(Clone)]
pub struct Mock {
    /// `http://127.0.0.1:<port>`
    pub url: String,
    state: Arc<Mutex<State>>,
}

fn uuid() -> String {
    uuid::Uuid::new_v4().hyphenated().to_string()
}

const NOW: &str = "2026-12-09T10:00:00Z";

impl Mock {
    /// start listens on a free port. Sign-ups are confirmed at once unless
    /// [`Mock::set_auto_confirm`] says otherwise.
    pub async fn start() -> Mock {
        let l = TcpListener::bind("127.0.0.1:0").await.expect("a port for the mock");
        let url = format!("http://{}", l.local_addr().unwrap());
        let state = Arc::new(Mutex::new(State { auto_confirm: true, ..Default::default() }));
        let st = state.clone();
        tokio::spawn(async move {
            while let Ok((s, _)) = l.accept().await {
                let st = st.clone();
                tokio::spawn(async move {
                    let _ = serve(s, st).await;
                });
            }
        });
        Mock { url, state }
    }

    pub fn set_auto_confirm(&self, on: bool) {
        self.state.lock().unwrap().auto_confirm = on;
    }

    /// set_offline makes the server drop each connection without an answer.
    pub fn set_offline(&self, on: bool) {
        self.state.lock().unwrap().offline = on;
    }

    /// set_lose_write_answers makes the server do each vault write and then
    /// drop the connection without an answer, as a link that breaks after
    /// the server committed.
    pub fn set_lose_write_answers(&self, on: bool) {
        self.state.lock().unwrap().lose_write_answers = on;
    }

    /// backup is an account's vault as it is now, for [`Mock::restore`].
    pub fn backup(&self, email: &str) -> Backup {
        let s = self.state.lock().unwrap();
        let a = s.accounts.get(email).expect("an account");
        Backup { revision: a.revision, items: a.items.clone() }
    }

    /// restore puts an account's vault back as a backup has it, revision
    /// included, as an operator's restore of the database would.
    pub fn restore(&self, email: &str, b: &Backup) {
        let mut s = self.state.lock().unwrap();
        let a = s.accounts.get_mut(email).expect("an account");
        a.revision = b.revision;
        a.items = b.items.clone();
    }

    /// confirm_token is the token of the confirmation mail to an address.
    pub fn confirm_token(&self, email: &str) -> Option<String> {
        self.state.lock().unwrap().confirm.iter().find(|(_, e)| *e == email).map(|(t, _)| t.clone())
    }

    /// heads are the requests' heads so far.
    pub fn heads(&self) -> Vec<String> {
        self.state.lock().unwrap().heads.clone()
    }

    /// bodies are the requests' bodies so far.
    pub fn bodies(&self) -> Vec<String> {
        self.state.lock().unwrap().bodies.clone()
    }

    /// live_items are the ids of an account's items that are not deleted.
    pub fn live_items(&self, email: &str) -> Vec<String> {
        let s = self.state.lock().unwrap();
        s.accounts.get(email).map(|a| a.items.iter().filter(|(_, i)| i.blob.is_some()).map(|(id, _)| id.clone()).collect()).unwrap_or_default()
    }

    /// reset resets an account as a reset's link does: a new password and
    /// vault key, no items, no sessions.
    pub fn reset(&self, email: &str, new_password: &str) {
        let m = reset_material(new_password, &Params::default()).unwrap();
        let r = m.record();
        let mut s = self.state.lock().unwrap();
        let a = s.accounts.get_mut(email).expect("an account");
        a.salt = r.salt;
        a.params = serde_json::to_value(&r.params).unwrap();
        a.auth_key = r.auth_key;
        a.sealed_vault_key = r.sealed_vault_key;
        a.items.clear();
        s.sessions.retain(|_, x| x.email != email);
    }
}

fn answer(status: u16, body: Value) -> (u16, Option<Value>) {
    (status, Some(body))
}

fn error(status: u16, code: &str, message: &str) -> (u16, Option<Value>) {
    answer(status, json!({ "error": code, "message": message }))
}

fn conflict(cur: Option<&Item>) -> (u16, Option<Value>) {
    let (revision, blob) = cur.map(|c| (c.revision, c.blob.clone())).unwrap_or((0, None));
    answer(409, json!({ "error": "conflict", "message": "The item changed since; here is how it is now.",
        "current": { "revision": revision, "deleted": blob.is_none(), "blob": blob } }))
}

async fn serve(mut s: TcpStream, st: Arc<Mutex<State>>) -> std::io::Result<()> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    let head_end = loop {
        let n = s.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let len = head
        .lines()
        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
        .unwrap_or(0);
    while buf.len() < head_end + len {
        let n = s.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = String::from_utf8_lossy(&buf[head_end..]).to_string();
    let (status, out) = {
        let mut state = st.lock().unwrap();
        if state.offline {
            return Ok(());
        }
        state.heads.push(head.clone());
        state.bodies.push(body.clone());
        let out = route(&mut state, &head, &body);
        let write = head.starts_with("PUT /v1/vault/items/") || head.starts_with("DELETE /v1/vault/items/");
        if write && state.lose_write_answers {
            return Ok(());
        }
        out
    };
    let text = out.map(|v| v.to_string()).unwrap_or_default();
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        _ => "Status",
    };
    let resp = format!("HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{text}", text.len());
    s.write_all(resp.as_bytes()).await?;
    s.shutdown().await
}

fn route(st: &mut State, head: &str, body: &str) -> (u16, Option<Value>) {
    let mut first = head.lines().next().unwrap_or("").split(' ');
    let (method, target) = (first.next().unwrap_or(""), first.next().unwrap_or(""));
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let b: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let s = |k: &str| b.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let token = head.lines().find_map(|l| {
        let (k, v) = l.split_once(':')?;
        if !k.trim().eq_ignore_ascii_case("authorization") {
            return None;
        }
        v.trim().strip_prefix("Bearer ").map(str::to_string)
    });

    match (method, path) {
        ("POST", "/v1/signup") => {
            let email = s("email").trim().to_lowercase();
            if st.accounts.get(&email).is_some_and(|a| a.confirmed) {
                return answer(202, json!({}));
            }
            let confirmed = st.auto_confirm;
            st.accounts.insert(
                email.clone(),
                Account {
                    id: uuid(),
                    salt: s("salt"),
                    params: b["params"].clone(),
                    auth_key: s("authKey"),
                    sealed_vault_key: s("sealedVaultKey"),
                    confirmed,
                    revision: 0,
                    items: BTreeMap::new(),
                },
            );
            st.confirm.insert(uuid(), email);
            return answer(202, json!({}));
        }
        ("POST", "/v1/signup/confirm") => {
            let Some(email) = st.confirm.remove(&s("token")) else { return error(400, "bad_request", "The link is not valid.") };
            if let Some(a) = st.accounts.get_mut(&email) {
                a.confirmed = true;
            }
            return answer(200, json!({ "email": email }));
        }
        ("POST", "/v1/prelogin") => {
            let email = s("email").trim().to_lowercase();
            return match st.accounts.get(&email).filter(|a| a.confirmed) {
                Some(a) => answer(200, json!({ "salt": a.salt, "params": a.params })),
                None => {
                    let h = Sha256::digest(format!("prelogin|{email}").as_bytes());
                    answer(200, json!({ "salt": b64(&h[..16]), "params": Params::default() }))
                }
            };
        }
        ("POST", "/v1/signin") => {
            let email = s("email").trim().to_lowercase();
            let Some(a) = st.accounts.get(&email).filter(|a| a.auth_key == s("authKey")) else {
                return error(401, "unauthorized", "The address or the password is wrong.");
            };
            if !a.confirmed {
                return error(403, "unconfirmed", "Confirm your address first.");
            }
            let (id, token) = (uuid(), uuid());
            let out = json!({ "account": { "id": a.id, "email": email }, "sealedVaultKey": a.sealed_vault_key,
                "session": { "id": id, "expiresAt": NOW }, "token": token });
            let device = s("device");
            st.sessions.insert(token, Session { id, email, client: s("client"), device: if device.is_empty() { s("client") } else { device } });
            return answer(200, out);
        }
        ("POST", "/v1/reset/request") => return answer(202, json!({})),
        _ => {}
    }

    // Everything else needs a session.
    let Some((tok, email, sid)) = token.and_then(|t| st.sessions.get(&t).map(|x| (t.clone(), x.email.clone(), x.id.clone()))) else {
        return error(401, "unauthorized", "Sign in first.");
    };
    let item_id = path.strip_prefix("/v1/vault/items/").map(str::to_string);
    let session_id = path.strip_prefix("/v1/sessions/").map(str::to_string);
    match (method, path) {
        ("POST", "/v1/signout") => {
            st.sessions.remove(&tok);
            (204, None)
        }
        ("GET", "/v1/me") => {
            let a = &st.accounts[&email];
            let x = &st.sessions[&tok];
            answer(200, json!({ "account": { "id": a.id, "email": email, "createdAt": NOW },
                "session": { "id": x.id, "client": x.client, "device": x.device, "expiresAt": NOW } }))
        }
        ("GET", "/v1/sessions") => {
            let list: Vec<Value> = st
                .sessions
                .values()
                .filter(|x| x.email == email)
                .map(|x| json!({ "id": x.id, "client": x.client, "device": x.device, "createdAt": NOW, "lastUsedAt": NOW, "expiresAt": NOW, "current": x.id == sid }))
                .collect();
            answer(200, json!({ "sessions": list }))
        }
        ("DELETE", _) if session_id.is_some() => {
            let id = session_id.unwrap();
            let n = st.sessions.len();
            st.sessions.retain(|_, x| !(x.id == id && x.email == email));
            if n == st.sessions.len() { error(404, "not_found", "Not found.") } else { (204, None) }
        }
        ("POST", "/v1/password") => {
            let a = st.accounts.get_mut(&email).unwrap();
            if a.auth_key != s("oldAuthKey") {
                return error(403, "forbidden", "The password is wrong.");
            }
            a.salt = s("salt");
            a.params = b["params"].clone();
            a.auth_key = s("authKey");
            a.sealed_vault_key = s("sealedVaultKey");
            st.sessions.retain(|t, x| x.email != email || *t == tok);
            (204, None)
        }
        ("DELETE", "/v1/account") => {
            if st.accounts[&email].auth_key != s("authKey") {
                return error(403, "forbidden", "The password is wrong.");
            }
            st.accounts.remove(&email);
            st.sessions.retain(|_, x| x.email != email);
            (204, None)
        }
        ("GET", "/v1/vault") => {
            let since: u64 = query.strip_prefix("since=").and_then(|v| v.parse().ok()).unwrap_or(0);
            let a = &st.accounts[&email];
            let mut items: Vec<(&String, &Item)> = a.items.iter().filter(|(_, i)| i.revision > since).collect();
            items.sort_by_key(|(_, i)| i.revision);
            let items: Vec<Value> = items
                .into_iter()
                .map(|(id, i)| json!({ "id": id, "revision": i.revision, "blob": i.blob, "deleted": i.blob.is_none(), "updatedAt": NOW }))
                .collect();
            answer(200, json!({ "revision": a.revision, "items": items }))
        }
        ("PUT", _) if item_id.is_some() => {
            let id = item_id.unwrap();
            let base = b["baseRevision"].as_u64().unwrap_or(u64::MAX);
            let a = st.accounts.get_mut(&email).unwrap();
            let cur = a.items.get(&id);
            if cur.map_or(0, |c| c.revision) != base {
                return conflict(cur);
            }
            let live = a.items.values().filter(|i| i.blob.is_some()).count();
            if cur.is_none_or(|c| c.blob.is_none()) && live >= 200 {
                return error(403, "forbidden", "An account holds at most 200 kubeconfigs.");
            }
            a.revision += 1;
            a.items.insert(id, Item { revision: a.revision, blob: Some(s("blob")) });
            answer(200, json!({ "revision": a.revision }))
        }
        ("DELETE", _) if item_id.is_some() => {
            let id = item_id.unwrap();
            let base = b["baseRevision"].as_u64().unwrap_or(u64::MAX);
            let a = st.accounts.get_mut(&email).unwrap();
            let Some(cur) = a.items.get(&id).cloned() else {
                return if base == 0 { error(404, "not_found", "Not found.") } else { conflict(None) };
            };
            if cur.revision != base {
                return conflict(Some(&cur));
            }
            if cur.blob.is_none() {
                return answer(200, json!({ "revision": cur.revision }));
            }
            a.revision += 1;
            a.items.insert(id, Item { revision: a.revision, blob: None });
            answer(200, json!({ "revision": a.revision }))
        }
        _ => error(404, "not_found", "Not found."),
    }
}
