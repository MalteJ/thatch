// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The keys a password gives (spec §1).
//!
//! Argon2id turns the NFKC form of the password and the account's salt
//! into a master key, and HKDF-SHA-256 splits it into the auth key, which
//! the server checks, and the wrap key, which seals the vault key and
//! never leaves the client. The parameters come from the server at
//! sign-in, so the client refuses any weaker than the defaults.

use std::fmt;

use argon2::{Algorithm, Argon2, Version};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use unicode_normalization::UnicodeNormalization as _;
use zeroize::{Zeroize, ZeroizeOnDrop, Zeroizing};

/// The length of an account's salt.
pub const SALT_LEN: usize = 16;
/// The length of every key: master, auth, wrap and vault.
pub const KEY_LEN: usize = 32;

const AUTH_INFO: &[u8] = b"thatch/v1/auth";
const WRAP_INFO: &[u8] = b"thatch/v1/wrap";

/// What can go wrong with the keys and the sealed blobs. The messages say
/// what happened without any secret in them.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum CryptoError {
    #[error("the key derivation parameters are not accepted: {0}")]
    Params(String),
    #[error("the salt must be {SALT_LEN} bytes")]
    Salt,
    #[error("the key derivation failed: {0}")]
    Derive(String),
    #[error("the system has no randomness: {0}")]
    Random(String),
    #[error("the vault key cannot be opened: the password is not the one it was sealed with")]
    WrongPassword,
    #[error("{0} is not an item id (a lowercase UUID v4)")]
    ItemId(String),
    #[error("the item cannot be opened: it was not sealed with this account's key, or it was changed")]
    Item,
    #[error("the sealed data is malformed: {0}")]
    Malformed(&'static str),
    #[error("not valid base64")]
    Base64,
    #[error("the item is not valid: {0}")]
    ItemJson(String),
}

/// Argon2id's parameters, as the server stores and sends them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Params {
    pub alg: String,
    pub v: u32,
    /// Memory in KiB.
    pub m: u32,
    pub t: u32,
    pub p: u32,
}

impl Params {
    pub const ALG: &str = "argon2id";
    pub const VERSION: u32 = 19;
    pub const M: std::ops::RangeInclusive<u32> = 65536..=1048576;
    pub const T: std::ops::RangeInclusive<u32> = 3..=10;
    pub const P: std::ops::RangeInclusive<u32> = 1..=4;

    /// check refuses parameters outside the ranges the client accepts, so
    /// that a server cannot make it derive with weaker ones.
    pub fn check(&self) -> Result<(), CryptoError> {
        let bad = |what: String| Err(CryptoError::Params(what));
        if self.alg != Self::ALG {
            return bad(format!("alg must be {}", Self::ALG));
        }
        if self.v != Self::VERSION {
            return bad(format!("v must be {}", Self::VERSION));
        }
        if !Self::M.contains(&self.m) {
            return bad(format!("m must be in {}..={}", Self::M.start(), Self::M.end()));
        }
        if !Self::T.contains(&self.t) {
            return bad(format!("t must be in {}..={}", Self::T.start(), Self::T.end()));
        }
        if !Self::P.contains(&self.p) {
            return bad(format!("p must be in {}..={}", Self::P.start(), Self::P.end()));
        }
        Ok(())
    }
}

impl Default for Params {
    /// The parameters of a new account: 64 MiB, 3 passes, 1 lane.
    fn default() -> Self {
        Params { alg: Self::ALG.into(), v: Self::VERSION, m: 65536, t: 3, p: 1 }
    }
}

/// The keys a password gives. Both are wiped when dropped.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct Keys {
    /// Sent at sign-in; the server keeps an HMAC of it.
    pub auth_key: [u8; KEY_LEN],
    /// Seals the vault key; it never leaves the client.
    pub wrap_key: [u8; KEY_LEN],
}

impl fmt::Debug for Keys {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Keys { .. }")
    }
}

/// derive gives the keys of a password, after checking `params` and the
/// salt's length. The password is taken as it was typed: NFKC, no trimming.
pub fn derive(password: &str, salt: &[u8], params: &Params) -> Result<Keys, CryptoError> {
    params.check()?;
    if salt.len() != SALT_LEN {
        return Err(CryptoError::Salt);
    }
    let pw = Zeroizing::new(password.nfkc().collect::<String>());
    let argon = argon2::Params::new(params.m, params.t, params.p, Some(KEY_LEN)).map_err(|e| CryptoError::Params(e.to_string()))?;
    let mut master = Zeroizing::new([0u8; KEY_LEN]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, argon)
        .hash_password_into(pw.as_bytes(), salt, master.as_mut())
        .map_err(|e| CryptoError::Derive(e.to_string()))?;
    let hk = Hkdf::<Sha256>::new(None, master.as_ref());
    let mut keys = Keys { auth_key: [0; KEY_LEN], wrap_key: [0; KEY_LEN] };
    hk.expand(AUTH_INFO, &mut keys.auth_key).map_err(|e| CryptoError::Derive(e.to_string()))?;
    hk.expand(WRAP_INFO, &mut keys.wrap_key).map_err(|e| CryptoError::Derive(e.to_string()))?;
    Ok(keys)
}

/// new_salt makes the 16 random bytes of a new account or a new password.
pub fn new_salt() -> Result<[u8; SALT_LEN], CryptoError> {
    let mut salt = [0u8; SALT_LEN];
    random(&mut salt)?;
    Ok(salt)
}

pub(crate) fn random(buf: &mut [u8]) -> Result<(), CryptoError> {
    getrandom::fill(buf).map_err(|e| CryptoError::Random(e.to_string()))
}

/// b64 encodes bytes as the wire has them: standard base64 with padding.
pub fn b64(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

/// from_b64 decodes standard base64 with padding.
pub fn from_b64(s: &str) -> Result<Vec<u8>, CryptoError> {
    B64.decode(s).map_err(|_| CryptoError::Base64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn params_outside_the_ranges_are_refused() {
        assert!(Params::default().check().is_ok());
        let ok = Params { m: 1048576, t: 10, p: 4, ..Params::default() };
        assert!(ok.check().is_ok());
        for bad in [
            Params { alg: "argon2i".into(), ..Params::default() },
            Params { v: 16, ..Params::default() },
            Params { m: 65535, ..Params::default() },
            Params { m: 1048577, ..Params::default() },
            Params { t: 2, ..Params::default() },
            Params { t: 11, ..Params::default() },
            Params { p: 0, ..Params::default() },
            Params { p: 5, ..Params::default() },
        ] {
            assert!(matches!(bad.check(), Err(CryptoError::Params(_))), "{bad:?}");
            assert!(matches!(derive("pw", &[0; SALT_LEN], &bad), Err(CryptoError::Params(_))));
        }
    }

    #[test]
    fn the_salt_must_be_16_bytes() {
        assert_eq!(derive("pw", &[0; 15], &Params::default()).unwrap_err(), CryptoError::Salt);
    }

    #[test]
    fn params_are_json_as_the_spec_has_them() {
        let json = serde_json::to_string(&Params::default()).unwrap();
        assert_eq!(json, r#"{"alg":"argon2id","v":19,"m":65536,"t":3,"p":1}"#);
    }

    #[test]
    fn keys_are_not_printed() {
        let keys = Keys { auth_key: [7; KEY_LEN], wrap_key: [9; KEY_LEN] };
        assert_eq!(format!("{keys:?}"), "Keys { .. }");
    }

    #[test]
    fn base64_is_standard_with_padding() {
        assert_eq!(b64(&[0xfb, 0xff]), "+/8=");
        assert_eq!(from_b64("+/8=").unwrap(), vec![0xfb, 0xff]);
        assert_eq!(from_b64("-_8").unwrap_err(), CryptoError::Base64);
    }
}
