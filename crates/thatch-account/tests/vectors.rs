// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

//! The test vectors in vectors.json (written by examples/vectors.rs), which
//! src/account/crypto.test.js checks too.

use serde_json::Value;
use thatch_account::{
    Item, Params, VaultKey, derive, from_b64, open_item, open_vault_key, seal_item_with_nonce, seal_vault_key_with_nonce,
};

fn vectors() -> Value {
    serde_json::from_str(include_str!("../vectors.json")).unwrap()
}

fn bytes(v: &Value) -> Vec<u8> {
    from_b64(v.as_str().unwrap()).unwrap()
}

fn array<const N: usize>(v: &Value) -> [u8; N] {
    bytes(v).try_into().unwrap()
}

#[test]
fn derive_gives_the_vectors_keys() {
    let v = vectors();
    let all = v["derive"].as_array().unwrap();
    assert!(all.len() >= 2);
    for d in all {
        let params: Params = serde_json::from_value(d["params"].clone()).unwrap();
        let salt = bytes(&d["salt"]);
        let keys = derive(d["password"].as_str().unwrap(), &salt, &params).unwrap();
        assert_eq!(keys.auth_key, array::<32>(&d["authKey"]), "{}", d["password"]);
        assert_eq!(keys.wrap_key, array::<32>(&d["wrapKey"]), "{}", d["password"]);
        assert_ne!(keys.auth_key, keys.wrap_key);
    }
}

#[test]
fn a_password_and_its_nfkc_form_are_the_same_password() {
    let v = vectors();
    let d = v["derive"].as_array().unwrap().iter().find(|d| d["password"] != d["passwordNfkc"]).expect("a vector that NFKC changes");
    let params: Params = serde_json::from_value(d["params"].clone()).unwrap();
    let keys = derive(d["passwordNfkc"].as_str().unwrap(), &bytes(&d["salt"]), &params).unwrap();
    assert_eq!(keys.auth_key, array::<32>(&d["authKey"]));
}

#[test]
fn the_sealed_vault_key_is_the_vectors() {
    let v = vectors();
    let s = &v["vaultKey"];
    let wrap_key = array::<32>(&v["derive"][s["wrapKeyOf"].as_u64().unwrap() as usize]["wrapKey"]);
    let vault_key = VaultKey::from_bytes(array::<32>(&s["vaultKey"]));
    let sealed = seal_vault_key_with_nonce(&wrap_key, &vault_key, &array::<24>(&s["nonce"])).unwrap();
    assert_eq!(sealed, bytes(&s["sealed"]));
    assert_eq!(open_vault_key(&wrap_key, &sealed).unwrap(), vault_key);
}

#[test]
fn the_sealed_items_are_the_vectors() {
    let v = vectors();
    let vault_key = VaultKey::from_bytes(array::<32>(&v["items"]["vaultKey"]));
    for it in v["items"]["sealed"].as_array().unwrap() {
        let id = it["itemId"].as_str().unwrap();
        let plaintext = it["plaintext"].as_str().unwrap();
        let blob = seal_item_with_nonce(&vault_key, id, plaintext.as_bytes(), &array::<24>(&it["nonce"])).unwrap();
        assert_eq!(blob, bytes(&it["blob"]), "{id}");
        assert_eq!(&open_item(&vault_key, id, &blob).unwrap()[..], plaintext.as_bytes());
        if !plaintext.is_empty() {
            let item = Item::open(&vault_key, id, &blob).unwrap();
            assert_eq!(item.v, 1);
            assert_eq!(item.prefs["prod"].read_only, Some(true));
        }
    }
}
