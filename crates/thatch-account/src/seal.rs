// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The vault key and the items it seals (spec §1).
//!
//! A random vault key seals each kubeconfig with XChaCha20-Poly1305, and
//! only the vault key is sealed with the password's wrap key, so that a
//! password change seals 32 bytes again and leaves the items alone. Each
//! sealing has a random 24-byte nonce. The associated data names what is
//! sealed (and the item's id), so that a blob cannot stand in for another.
//!
//! ```text
//! sealedVaultKey = nonce(24) || XChaCha20-Poly1305(wrapKey, nonce, vaultKey, aad = "thatch/v1/vault-key")
//! item blob      = 0x01 || nonce(24) || XChaCha20-Poly1305(vaultKey, nonce, plaintext, aad = "thatch/v1/item/" + itemId)
//! ```

use std::collections::BTreeMap;
use std::fmt;

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

use crate::keys::{CryptoError, KEY_LEN, Keys, Params, SALT_LEN, b64, derive, new_salt, random};

/// The length of a nonce.
pub const NONCE_LEN: usize = 24;
/// The first byte of an item blob: its format.
pub const ITEM_VERSION: u8 = 0x01;
/// The length of Poly1305's tag.
const TAG_LEN: usize = 16;

const VAULT_KEY_AAD: &[u8] = b"thatch/v1/vault-key";
const ITEM_AAD: &str = "thatch/v1/item/";

/// The account's vault key, which seals the items. It is wiped when dropped.
#[derive(Clone, Zeroize, ZeroizeOnDrop, PartialEq, Eq)]
pub struct VaultKey([u8; KEY_LEN]);

impl VaultKey {
    pub fn from_bytes(bytes: [u8; KEY_LEN]) -> Self {
        VaultKey(bytes)
    }

    pub fn as_bytes(&self) -> &[u8; KEY_LEN] {
        &self.0
    }

    fn cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new(&self.0.into())
    }
}

impl fmt::Debug for VaultKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("VaultKey(..)")
    }
}

/// new_vault_key makes the 32 random bytes of a new account's (or a reset
/// account's) vault key.
pub fn new_vault_key() -> Result<VaultKey, CryptoError> {
    let mut key = VaultKey([0; KEY_LEN]);
    random(&mut key.0)?;
    Ok(key)
}

fn new_nonce() -> Result<[u8; NONCE_LEN], CryptoError> {
    let mut nonce = [0u8; NONCE_LEN];
    random(&mut nonce)?;
    Ok(nonce)
}

fn seal(cipher: &XChaCha20Poly1305, nonce: &[u8; NONCE_LEN], msg: &[u8], aad: &[u8], prefix: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let sealed = cipher
        .encrypt(&XNonce::from(*nonce), Payload { msg, aad })
        .map_err(|_| CryptoError::Malformed("too long to seal"))?;
    let mut out = Vec::with_capacity(prefix.len() + NONCE_LEN + sealed.len());
    out.extend_from_slice(prefix);
    out.extend_from_slice(nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

/// seal_vault_key seals the vault key with the password's wrap key.
pub fn seal_vault_key(wrap_key: &[u8; KEY_LEN], vault_key: &VaultKey) -> Result<Vec<u8>, CryptoError> {
    seal_vault_key_with_nonce(wrap_key, vault_key, &new_nonce()?)
}

/// seal_vault_key_with_nonce is [`seal_vault_key`] with a given nonce, for
/// the test vectors. A nonce must never be used twice with the same key.
pub fn seal_vault_key_with_nonce(wrap_key: &[u8; KEY_LEN], vault_key: &VaultKey, nonce: &[u8; NONCE_LEN]) -> Result<Vec<u8>, CryptoError> {
    let cipher = XChaCha20Poly1305::new(&(*wrap_key).into());
    seal(&cipher, nonce, &vault_key.0, VAULT_KEY_AAD, &[])
}

/// open_vault_key opens the sealed vault key with the password's wrap key.
/// Failing means that the password is wrong (or the blob was changed).
pub fn open_vault_key(wrap_key: &[u8; KEY_LEN], sealed: &[u8]) -> Result<VaultKey, CryptoError> {
    if sealed.len() != NONCE_LEN + KEY_LEN + TAG_LEN {
        return Err(CryptoError::Malformed("a sealed vault key is 72 bytes"));
    }
    let (nonce, ct) = sealed.split_at(NONCE_LEN);
    let nonce = XNonce::try_from(nonce).map_err(|_| CryptoError::Malformed("nonce"))?;
    let cipher = XChaCha20Poly1305::new(&(*wrap_key).into());
    let key = Zeroizing::new(cipher.decrypt(&nonce, Payload { msg: ct, aad: VAULT_KEY_AAD }).map_err(|_| CryptoError::WrongPassword)?);
    let bytes: [u8; KEY_LEN] = key.as_slice().try_into().map_err(|_| CryptoError::Malformed("vault key length"))?;
    Ok(VaultKey(bytes))
}

/// is_item_id says whether `id` is an item's id: a UUID v4 (RFC 9562
/// variant) in its lowercase hyphenated form, as the client makes them.
pub fn is_item_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| {
        u.get_version_num() == 4 && u.get_variant() == uuid::Variant::RFC4122 && u.hyphenated().to_string() == id
    })
}

/// new_item_id makes the id of a new item.
pub fn new_item_id() -> String {
    uuid::Uuid::new_v4().hyphenated().to_string()
}

/// blob_digest is a blob's SHA-256, in base64: it knows a blob again (one
/// whose write's answer did not come) without keeping it. Each sealing has
/// its own nonce, so equal items do not have equal digests.
pub fn blob_digest(blob: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    b64(&Sha256::digest(blob))
}

fn item_aad(item_id: &str) -> Result<Vec<u8>, CryptoError> {
    if !is_item_id(item_id) {
        return Err(CryptoError::ItemId(item_id.to_string()));
    }
    Ok(format!("{ITEM_AAD}{item_id}").into_bytes())
}

/// seal_item seals an item's plaintext with the vault key, bound to its id.
pub fn seal_item(vault_key: &VaultKey, item_id: &str, plaintext: &[u8]) -> Result<Vec<u8>, CryptoError> {
    seal_item_with_nonce(vault_key, item_id, plaintext, &new_nonce()?)
}

/// seal_item_with_nonce is [`seal_item`] with a given nonce, for the test
/// vectors. A nonce must never be used twice with the same key.
pub fn seal_item_with_nonce(vault_key: &VaultKey, item_id: &str, plaintext: &[u8], nonce: &[u8; NONCE_LEN]) -> Result<Vec<u8>, CryptoError> {
    let aad = item_aad(item_id)?;
    seal(&vault_key.cipher(), nonce, plaintext, &aad, &[ITEM_VERSION])
}

/// open_item opens an item blob that the vault key sealed for `item_id`.
pub fn open_item(vault_key: &VaultKey, item_id: &str, blob: &[u8]) -> Result<Zeroizing<Vec<u8>>, CryptoError> {
    let aad = item_aad(item_id)?;
    let Some((&version, rest)) = blob.split_first() else {
        return Err(CryptoError::Malformed("an item blob is empty"));
    };
    if version != ITEM_VERSION {
        return Err(CryptoError::Malformed("an item blob of an unknown format"));
    }
    if rest.len() < NONCE_LEN + TAG_LEN {
        return Err(CryptoError::Malformed("an item blob is too short"));
    }
    let (nonce, ct) = rest.split_at(NONCE_LEN);
    let nonce = XNonce::try_from(nonce).map_err(|_| CryptoError::Malformed("nonce"))?;
    let plain = vault_key.cipher().decrypt(&nonce, Payload { msg: ct, aad: &aad }).map_err(|_| CryptoError::Item)?;
    Ok(Zeroizing::new(plain))
}

/// A context's preferences in an item.
///
/// They are read as leniently as the browser reads them
/// (src/web/kubeconfig.js `publicContext`): what is not an object is no
/// preferences, `readOnly` is what JavaScript takes for true, and a
/// `color` that is not a non-empty string is none.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextPrefs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    /// Fields a newer Thatch wrote, kept when the item is rewritten.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl<'de> Deserialize<'de> for ContextPrefs {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let Value::Object(mut extra) = Value::deserialize(d)? else {
            return Ok(ContextPrefs::default());
        };
        let read_only = match extra.remove("readOnly") {
            None | Some(Value::Null) => None,
            Some(v) => Some(truthy(&v)),
        };
        let color = match extra.remove("color") {
            Some(Value::String(c)) if !c.is_empty() => Some(c),
            _ => None,
        };
        Ok(ContextPrefs { read_only, color, extra })
    }
}

/// truthy is what JavaScript's `!!v` gives.
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// prefs_or_none reads an item's `prefs`: `null`, or anything that is not
/// an object, is no preferences, as in the browser.
fn prefs_or_none<'de, D: serde::Deserializer<'de>>(d: D) -> Result<BTreeMap<String, ContextPrefs>, D::Error> {
    let Value::Object(m) = Value::deserialize(d)? else {
        return Ok(BTreeMap::new());
    };
    m.into_iter().map(|(k, v)| ContextPrefs::deserialize(v).map(|p| (k, p)).map_err(serde::de::Error::custom)).collect()
}

/// string_or_empty reads a string that may be missing, `null` or of
/// another type: then it is empty.
fn string_or_empty<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    Ok(match Value::deserialize(d)? {
        Value::String(s) => s,
        _ => String::new(),
    })
}

/// An item's plaintext: one kubeconfig of the account, with its label and
/// its contexts' preferences.
///
/// Only `v`, `label` and `kubeconfig` must be there, as for the browser
/// (src/account/crypto.js `openItemJson`); the rest is read leniently, so
/// an item the browser opens opens here too.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub v: u32,
    pub label: String,
    pub kubeconfig: String,
    #[serde(default, deserialize_with = "prefs_or_none")]
    pub prefs: BTreeMap<String, ContextPrefs>,
    /// RFC 3339; empty when the item has none, and then not written.
    #[serde(default, deserialize_with = "string_or_empty", skip_serializing_if = "String::is_empty")]
    pub created_at: String,
    /// Fields a newer Thatch wrote, kept when the item is rewritten.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl fmt::Debug for Item {
    /// The kubeconfig holds credentials, so it is not printed.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Item")
            .field("v", &self.v)
            .field("label", &self.label)
            .field("kubeconfig", &format_args!("<{} bytes>", self.kubeconfig.len()))
            .field("prefs", &self.prefs)
            .field("created_at", &self.created_at)
            .finish_non_exhaustive()
    }
}

impl Item {
    /// The format of the items this code writes.
    pub const VERSION: u32 = 1;

    /// new is an item of the current format with no preferences.
    pub fn new(label: impl Into<String>, kubeconfig: impl Into<String>, created_at: impl Into<String>) -> Self {
        Item {
            v: Self::VERSION,
            label: label.into(),
            kubeconfig: kubeconfig.into(),
            prefs: BTreeMap::new(),
            created_at: created_at.into(),
            extra: Map::new(),
        }
    }

    /// seal seals the item's JSON with the vault key for `item_id`.
    pub fn seal(&self, vault_key: &VaultKey, item_id: &str) -> Result<Vec<u8>, CryptoError> {
        let json = Zeroizing::new(serde_json::to_vec(self).map_err(|e| CryptoError::ItemJson(e.to_string()))?);
        seal_item(vault_key, item_id, &json)
    }

    /// open opens an item blob and reads its JSON. An item of a format
    /// other than this code's is refused rather than rewritten wrongly.
    pub fn open(vault_key: &VaultKey, item_id: &str, blob: &[u8]) -> Result<Item, CryptoError> {
        let json = open_item(vault_key, item_id, blob)?;
        let item: Item = serde_json::from_slice(&json).map_err(|e| CryptoError::ItemJson(e.to_string()))?;
        if item.v != Self::VERSION {
            return Err(CryptoError::ItemJson(format!("format {} is not known to this version of Thatch", item.v)));
        }
        Ok(item)
    }
}

/// What a sign-up, a reset or a password change makes from a password:
/// the keys, and what the server stores.
#[derive(Debug)]
pub struct Material {
    pub salt: [u8; SALT_LEN],
    pub params: Params,
    pub keys: Keys,
    pub vault_key: VaultKey,
    pub sealed_vault_key: Vec<u8>,
}

/// The fields `POST /v1/signup`, `/v1/password` and `/v1/reset/confirm`
/// send, as the wire has them. The auth key is a credential: it is not
/// printed.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyRecord {
    pub salt: String,
    pub params: Params,
    pub auth_key: String,
    pub sealed_vault_key: String,
}

impl fmt::Debug for KeyRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KeyRecord").field("salt", &self.salt).field("params", &self.params).finish_non_exhaustive()
    }
}

impl Material {
    /// record is what goes to the server, base64 as the wire has it.
    pub fn record(&self) -> KeyRecord {
        KeyRecord {
            salt: b64(&self.salt),
            params: self.params.clone(),
            auth_key: b64(&self.keys.auth_key),
            sealed_vault_key: b64(&self.sealed_vault_key),
        }
    }
}

fn material(password: &str, vault_key: VaultKey, params: &Params) -> Result<Material, CryptoError> {
    let salt = new_salt()?;
    let keys = derive(password, &salt, params)?;
    let sealed_vault_key = seal_vault_key(&keys.wrap_key, &vault_key)?;
    Ok(Material { salt, params: params.clone(), keys, vault_key, sealed_vault_key })
}

/// signup_material makes a new account's salt and vault key from its
/// password, and derives and seals with `params` (usually the defaults).
pub fn signup_material(password: &str, params: &Params) -> Result<Material, CryptoError> {
    material(password, new_vault_key()?, params)
}

/// reset_material is what a reset sends: as at sign-up, a new salt and a
/// new vault key, since the old one is lost with the password.
pub fn reset_material(new_password: &str, params: &Params) -> Result<Material, CryptoError> {
    signup_material(new_password, params)
}

/// password_change_material seals the same vault key with a new password
/// and a new salt; the items stay as they are. The request's `oldAuthKey`
/// is `derive(old_password, current salt, current params)?.auth_key`.
pub fn password_change_material(new_password: &str, vault_key: &VaultKey, params: &Params) -> Result<Material, CryptoError> {
    material(new_password, vault_key.clone(), params)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0f8e6f0a-5d1c-4b7e-9a3f-2c4d5e6f7a8b";

    fn key(b: u8) -> VaultKey {
        VaultKey([b; KEY_LEN])
    }

    #[test]
    fn a_vault_key_opens_with_its_wrap_key_only() {
        let vk = new_vault_key().unwrap();
        let sealed = seal_vault_key(&[1; KEY_LEN], &vk).unwrap();
        assert_eq!(sealed.len(), 72);
        assert_eq!(open_vault_key(&[1; KEY_LEN], &sealed).unwrap(), vk);
        assert_eq!(open_vault_key(&[2; KEY_LEN], &sealed).unwrap_err(), CryptoError::WrongPassword);
        let mut changed = sealed.clone();
        changed[30] ^= 1;
        assert_eq!(open_vault_key(&[1; KEY_LEN], &changed).unwrap_err(), CryptoError::WrongPassword);
        assert!(matches!(open_vault_key(&[1; KEY_LEN], &sealed[..71]), Err(CryptoError::Malformed(_))));
    }

    #[test]
    fn two_sealings_differ() {
        let vk = key(3);
        assert_ne!(seal_item(&vk, ID, b"x").unwrap(), seal_item(&vk, ID, b"x").unwrap());
    }

    #[test]
    fn an_item_is_bound_to_its_key_and_id() {
        let blob = seal_item(&key(1), ID, b"apiVersion: v1").unwrap();
        assert_eq!(blob[0], ITEM_VERSION);
        assert_eq!(blob.len(), 1 + NONCE_LEN + 14 + TAG_LEN);
        assert_eq!(&open_item(&key(1), ID, &blob).unwrap()[..], b"apiVersion: v1");
        assert_eq!(open_item(&key(2), ID, &blob).unwrap_err(), CryptoError::Item);
        let other = new_item_id();
        assert_eq!(open_item(&key(1), &other, &blob).unwrap_err(), CryptoError::Item);
        let mut changed = blob.clone();
        *changed.last_mut().unwrap() ^= 1;
        assert_eq!(open_item(&key(1), ID, &changed).unwrap_err(), CryptoError::Item);
        let mut v2 = blob.clone();
        v2[0] = 2;
        assert!(matches!(open_item(&key(1), ID, &v2), Err(CryptoError::Malformed(_))));
        assert!(matches!(open_item(&key(1), ID, &[]), Err(CryptoError::Malformed(_))));
        assert!(matches!(open_item(&key(1), ID, &blob[..40]), Err(CryptoError::Malformed(_))));
    }

    #[test]
    fn item_ids_are_lowercase_uuid_v4() {
        assert!(is_item_id(ID));
        assert!(is_item_id(&new_item_id()));
        for bad in [&ID.to_uppercase(), "0f8e6f0a5d1c4b7e9a3f2c4d5e6f7a8b", "0f8e6f0a-5d1c-1b7e-9a3f-2c4d5e6f7a8b", "0f8e6f0a-5d1c-4b7e-ca3f-2c4d5e6f7a8b", "../x", ""] {
            assert!(!is_item_id(bad), "{bad}");
            assert!(matches!(seal_item(&key(1), bad, b"x"), Err(CryptoError::ItemId(_))));
        }
    }

    #[test]
    fn an_item_keeps_fields_it_does_not_know() {
        let json = r##"{"v":1,"label":"prod","kubeconfig":"k","prefs":{"a":{"readOnly":true,"color":"#e5484d","pinned":1}},"createdAt":"2026-12-09T10:00:00Z","folder":"x"}"##;
        let item: Item = serde_json::from_str(json).unwrap();
        assert_eq!(item.prefs["a"].read_only, Some(true));
        assert_eq!(item.extra["folder"], "x");
        let blob = item.seal(&key(5), ID).unwrap();
        let back = Item::open(&key(5), ID, &blob).unwrap();
        assert_eq!(back, item);
        let again: Value = serde_json::to_value(&back).unwrap();
        assert_eq!(again, serde_json::from_str::<Value>(json).unwrap());
    }

    #[test]
    fn an_item_reads_as_leniently_as_in_the_browser() {
        // What the browser's openItemJson takes: no createdAt, prefs null.
        for json in [
            r#"{"v":1,"label":"no-created","kubeconfig":"k","prefs":{}}"#,
            r#"{"v":1,"label":"no-created","kubeconfig":"k","prefs":null}"#,
            r#"{"v":1,"label":"no-created","kubeconfig":"k","createdAt":null}"#,
        ] {
            let blob = seal_item(&key(5), ID, json.as_bytes()).unwrap();
            let item = Item::open(&key(5), ID, &blob).unwrap_or_else(|e| panic!("{json}: {e}"));
            assert_eq!((item.label.as_str(), item.created_at.as_str()), ("no-created", ""));
            assert!(item.prefs.is_empty());
            // rewritten, it gains no createdAt it did not have
            assert!(serde_json::to_value(&item).unwrap().get("createdAt").is_none());
        }
        // A context's preferences of an odd shape, as the browser reads them;
        // fields it does not know are kept.
        let json = r##"{"v":1,"label":"l","kubeconfig":"k","createdAt":"2026-12-09T10:00:00Z","prefs":{
            "a":{"readOnly":1,"color":"#5fcf8e","xFuturePref":"keep-me-pref"},
            "b":{"readOnly":null,"color":7},
            "c":{"readOnly":"","color":""},
            "d":null,
            "e":"x"}}"##;
        let blob = seal_item(&key(5), ID, json.as_bytes()).unwrap();
        let item = Item::open(&key(5), ID, &blob).unwrap();
        let a = &item.prefs["a"];
        assert_eq!((a.read_only, a.color.as_deref()), (Some(true), Some("#5fcf8e")));
        assert_eq!(a.extra["xFuturePref"], "keep-me-pref");
        assert_eq!(item.prefs["b"], ContextPrefs::default());
        assert_eq!((item.prefs["c"].read_only, item.prefs["c"].color.as_deref()), (Some(false), None));
        assert_eq!(item.prefs["d"], ContextPrefs::default());
        assert_eq!(item.prefs["e"], ContextPrefs::default());
        let back = Item::open(&key(5), ID, &item.seal(&key(5), ID).unwrap()).unwrap();
        assert_eq!(back, item);
        // Without v, label or kubeconfig it is not an item, there neither.
        for json in [r#"{"label":"l","kubeconfig":"k"}"#, r#"{"v":1,"kubeconfig":"k"}"#, r#"{"v":1,"label":"l"}"#] {
            let blob = seal_item(&key(5), ID, json.as_bytes()).unwrap();
            assert!(matches!(Item::open(&key(5), ID, &blob), Err(CryptoError::ItemJson(_))), "{json}");
        }
    }

    #[test]
    fn an_item_of_another_format_is_refused() {
        let blob = seal_item(&key(5), ID, br#"{"v":2,"label":"l","kubeconfig":"k","createdAt":"t"}"#).unwrap();
        assert!(matches!(Item::open(&key(5), ID, &blob), Err(CryptoError::ItemJson(_))));
    }

    #[test]
    fn an_items_kubeconfig_is_not_printed() {
        let item = Item::new("prod", "token: secret", "2026-12-09T10:00:00Z");
        let s = format!("{item:?}");
        assert!(!s.contains("secret") && s.contains("prod"), "{s}");
    }

    #[test]
    fn a_blobs_digest_knows_that_blob_only() {
        let item = Item::new("prod", "k", "t");
        let (one, two) = (item.seal(&key(5), ID).unwrap(), item.seal(&key(5), ID).unwrap());
        assert_eq!(blob_digest(&one), blob_digest(&one.clone()));
        assert_ne!(blob_digest(&one), blob_digest(&two), "each sealing has its own nonce");
        assert_eq!(crate::from_b64(&blob_digest(&one)).unwrap().len(), 32);
    }

    #[test]
    fn a_password_change_keeps_the_vault_key() {
        let p = Params::default();
        let first = signup_material("old password", &p).unwrap();
        let changed = password_change_material("new password", &first.vault_key, &p).unwrap();
        assert_ne!(changed.salt, first.salt);
        let keys = derive("new password", &changed.salt, &p).unwrap();
        assert_eq!(open_vault_key(&keys.wrap_key, &changed.sealed_vault_key).unwrap(), first.vault_key);
        let rec = changed.record();
        assert_eq!(crate::from_b64(&rec.auth_key).unwrap(), keys.auth_key);
        assert!(!format!("{rec:?}").contains(&rec.auth_key));
        let reset = reset_material("new password", &p).unwrap();
        assert_ne!(reset.vault_key, first.vault_key);
    }
}
