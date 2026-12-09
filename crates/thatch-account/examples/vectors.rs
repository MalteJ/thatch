// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! Writes the test vectors, with fixed salts, keys and nonces, to stdout:
//!
//! ```sh
//! cargo run -p thatch-account --example vectors --release > crates/thatch-account/vectors.json
//! ```
//!
//! tests/vectors.rs and src/account/crypto.test.js check them. Write them
//! again only when the format changes on purpose: the vectors are what
//! keeps the Rust and the JS code (and old accounts) in step.

use serde_json::{Value, json};
use thatch_account::{Params, VaultKey, b64, derive, seal_item_with_nonce, seal_vault_key_with_nonce};
use unicode_normalization::UnicodeNormalization as _;

fn bytes<const N: usize>(start: u8) -> [u8; N] {
    std::array::from_fn(|i| start.wrapping_add(i as u8))
}

fn main() {
    // An ASCII password with the defaults, and one that NFKC changes
    // (fullwidth letters, a ligature, the Angstrom sign, a composed
    // accent, a circled and a superscript digit) with 2 lanes and 4 passes.
    let passwords = [
        ("correct horse battery staple", bytes::<16>(0x00), Params::default()),
        ("Ｔｈａｔｃｈ \u{FB01} \u{212B} Cafe\u{301} ①²", bytes::<16>(0xa0), Params { t: 4, p: 2, ..Params::default() }),
    ];
    let mut derived = Vec::new();
    let mut wrap_keys = Vec::new();
    for (password, salt, params) in &passwords {
        let keys = derive(password, salt, params).expect("derive");
        let nfkc: String = password.nfkc().collect();
        derived.push(json!({
            "password": password,
            "passwordNfkc": nfkc,
            "salt": b64(salt),
            "params": params,
            "authKey": b64(&keys.auth_key),
            "wrapKey": b64(&keys.wrap_key),
        }));
        wrap_keys.push(keys.wrap_key);
    }

    let vault_key = VaultKey::from_bytes(bytes::<32>(0x40));
    let vk_nonce = bytes::<24>(0x80);
    let sealed = seal_vault_key_with_nonce(&wrap_keys[0], &vault_key, &vk_nonce).expect("seal vault key");

    let item_json = concat!(
        r##"{"v":1,"label":"prod clusters · Zürich","kubeconfig":"apiVersion: v1\nkind: Config\nclusters:\n- name: prod\n  cluster:\n    server: https://k8s.example.com:6443\n","##,
        r##""prefs":{"prod":{"readOnly":true,"color":"#e5484d"}},"createdAt":"2026-12-09T10:00:00Z"}"##
    );
    let items: Vec<Value> = [
        ("3b5c4b0e-8f1a-4c2d-9e7b-6a1f0c2d3e4f", item_json, bytes::<24>(0xc0)),
        ("a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", "", bytes::<24>(0xe0)),
    ]
    .into_iter()
    .map(|(id, plaintext, nonce)| {
        let blob = seal_item_with_nonce(&vault_key, id, plaintext.as_bytes(), &nonce).expect("seal item");
        json!({ "itemId": id, "plaintext": plaintext, "nonce": b64(&nonce), "blob": b64(&blob) })
    })
    .collect();

    let out = json!({
        "about": "Thatch account test vectors (thatch-backend docs/spec.md §1). Byte strings are standard base64. Written by `cargo run -p thatch-account --example vectors --release > crates/thatch-account/vectors.json`.",
        "derive": derived,
        "vaultKey": {
            "wrapKeyOf": 0,
            "vaultKey": b64(vault_key.as_bytes()),
            "nonce": b64(&vk_nonce),
            "sealed": b64(&sealed),
        },
        "items": { "vaultKey": b64(vault_key.as_bytes()), "sealed": items },
    });
    println!("{}", serde_json::to_string_pretty(&out).expect("json"));
}
