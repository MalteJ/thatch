// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! A Thatch account (thatch-backend, docs/spec.md): the keys a password
//! gives, the sealed vault key and items, and a client of the server's API.
//!
//! - [`keys`]: Argon2id and HKDF, from a password to the auth and wrap keys;
//! - [`seal`]: the vault key, the items it seals, and what sign-up, a reset
//!   and a password change send;
//! - [`client`]: the desktop's client of the server's API.
//!
//! `vectors.json` holds test vectors that this crate and the window's
//! `src/account/crypto.js` both check; `cargo run -p thatch-account
//! --example vectors --release > crates/thatch-account/vectors.json`
//! writes them again.

pub mod client;
pub mod keys;
#[cfg(any(test, feature = "mock"))]
pub mod mock;
pub mod seal;

pub use keys::{CryptoError, KEY_LEN, Keys, Params, SALT_LEN, b64, derive, from_b64, new_salt};
pub use seal::{
    ContextPrefs, ITEM_VERSION, Item, KeyRecord, blob_digest, Material, NONCE_LEN, VaultKey, is_item_id, new_item_id, new_vault_key, open_item,
    open_vault_key, password_change_material, reset_material, seal_item, seal_item_with_nonce, seal_vault_key, seal_vault_key_with_nonce,
    signup_material,
};
