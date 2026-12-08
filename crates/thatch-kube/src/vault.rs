// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Pasted kubeconfigs, kept encrypted (ADR 0003).
//!
//! A random key lives in the OS keychain: the Windows Credential Manager,
//! the macOS Keychain, or the Secret Service on Linux. Each pasted text is
//! sealed with it by XChaCha20-Poly1305 in
//! `<dir>/kubeconfigs/<uuid>.enc`, with its id as associated data so that
//! two files cannot be swapped. Where there is no keychain, there is no
//! vault, and a pasted text is kept in memory for the session only.

use std::path::{Path, PathBuf};

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use chacha20poly1305::aead::{Aead, Generate, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

/// Where the vault's key is kept.
pub trait KeyStore: Send + Sync {
    /// key returns the key, and makes and stores one the first time. An
    /// error means that there is no keychain to keep it in.
    fn key(&self) -> Result<[u8; 32], String>;
}

/// The OS keychain, through the `keyring` crate.
pub struct OsKeyStore {
    pub service: String,
    pub user: String,
}

impl OsKeyStore {
    pub fn new(service: &str) -> Self {
        Self { service: service.to_string(), user: "kubeconfig-key".to_string() }
    }
}

impl KeyStore for OsKeyStore {
    fn key(&self) -> Result<[u8; 32], String> {
        let entry = keyring::Entry::new(&self.service, &self.user).map_err(|e| e.to_string())?;
        match entry.get_password() {
            Ok(s) => {
                let bytes = B64.decode(s.trim()).map_err(|e| format!("the key in the keychain is not valid: {e}"))?;
                bytes.try_into().map_err(|_| "the key in the keychain is not 32 bytes".to_string())
            }
            Err(keyring::Error::NoEntry) => {
                let mut key = [0u8; 32];
                getrandom::fill(&mut key).map_err(|e| e.to_string())?;
                entry.set_password(&B64.encode(key)).map_err(|e| e.to_string())?;
                // Read it back: a store that accepts a write and forgets it
                // is no keychain.
                match entry.get_password() {
                    Ok(s) if s.trim() == B64.encode(key) => Ok(key),
                    Ok(_) => Err("the keychain does not keep the key".into()),
                    Err(e) => Err(e.to_string()),
                }
            }
            Err(e) => Err(e.to_string()),
        }
    }
}

/// A fixed key, for tests.
pub struct FixedKeyStore(pub [u8; 32]);

impl KeyStore for FixedKeyStore {
    fn key(&self) -> Result<[u8; 32], String> {
        Ok(self.0)
    }
}

/// No keychain at all: pasted texts are kept for the session.
pub struct NoKeyStore;

impl KeyStore for NoKeyStore {
    fn key(&self) -> Result<[u8; 32], String> {
        Err("no keychain".into())
    }
}

const MAGIC: &[u8; 4] = b"TKC1";
const NONCE_LEN: usize = 24;

/// The encrypted store of pasted kubeconfigs.
pub struct Vault {
    dir: PathBuf,
    cipher: XChaCha20Poly1305,
}

/// is_pasted_id says whether an id is one the vault made: a UUID, which
/// keeps a path made of it inside the vault's directory.
pub fn is_pasted_id(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == id)
}

impl Vault {
    /// open opens the vault in `<data_dir>/kubeconfigs` with the key from
    /// `keys`, or says why there is none.
    pub fn open(data_dir: &Path, keys: &dyn KeyStore) -> Result<Vault, String> {
        let key = keys.key()?;
        let cipher = XChaCha20Poly1305::new_from_slice(&key).map_err(|e| e.to_string())?;
        Ok(Vault { dir: data_dir.join("kubeconfigs"), cipher })
    }

    fn path(&self, id: &str) -> Result<PathBuf, String> {
        if !is_pasted_id(id) {
            return Err(format!("{id} is not the id of a pasted kubeconfig"));
        }
        Ok(self.dir.join(format!("{id}.enc")))
    }

    pub fn seal(&self, id: &str, text: &str) -> Result<(), String> {
        let path = self.path(id)?;
        let nonce = XNonce::generate();
        let sealed = self.cipher.encrypt(&nonce, Payload { msg: text.as_bytes(), aad: id.as_bytes() }).map_err(|e| e.to_string())?;
        let mut out = Vec::with_capacity(MAGIC.len() + NONCE_LEN + sealed.len());
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(nonce.as_slice());
        out.extend_from_slice(&sealed);
        std::fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("enc.tmp");
        std::fs::write(&tmp, &out).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
    }

    pub fn unseal(&self, id: &str) -> Result<String, String> {
        let path = self.path(id)?;
        let data = std::fs::read(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        if data.len() < MAGIC.len() + NONCE_LEN || &data[..MAGIC.len()] != MAGIC {
            return Err("the file is not one Thatch sealed".into());
        }
        let (nonce, sealed) = data[MAGIC.len()..].split_at(NONCE_LEN);
        let nonce = XNonce::try_from(nonce).map_err(|_| "the file's nonce is not valid".to_string())?;
        let plain = self
            .cipher
            .decrypt(&nonce, Payload { msg: sealed, aad: id.as_bytes() })
            .map_err(|_| "it cannot be decrypted: the keychain's key is not the one it was sealed with".to_string())?;
        String::from_utf8(plain).map_err(|e| e.to_string())
    }

    pub fn remove(&self, id: &str) -> Result<(), String> {
        let path = self.path(id)?;
        match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seals_and_unseals() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path(), &FixedKeyStore([7; 32])).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        v.seal(&id, "token: very-secret").unwrap();
        let raw = std::fs::read(dir.path().join("kubeconfigs").join(format!("{id}.enc"))).unwrap();
        assert!(!String::from_utf8_lossy(&raw).contains("very-secret"));
        assert_eq!(v.unseal(&id).unwrap(), "token: very-secret");

        // Another key, or another id for the same file, does not open it.
        let other = Vault::open(dir.path(), &FixedKeyStore([8; 32])).unwrap();
        assert!(other.unseal(&id).unwrap_err().contains("cannot be decrypted"));
        let id2 = uuid::Uuid::new_v4().to_string();
        std::fs::copy(dir.path().join("kubeconfigs").join(format!("{id}.enc")), dir.path().join("kubeconfigs").join(format!("{id2}.enc"))).unwrap();
        assert!(v.unseal(&id2).is_err());

        v.remove(&id).unwrap();
        v.remove(&id).unwrap();
        assert!(v.unseal(&id).is_err());
    }

    #[test]
    fn refuses_ids_that_are_not_uuids() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path(), &FixedKeyStore([7; 32])).unwrap();
        assert!(v.seal("../../etc/x", "a").is_err());
        assert!(v.remove("..\\x").is_err());
        assert!(Vault::open(dir.path(), &NoKeyStore).is_err());
    }
}
