// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The account's keys and sealed items (thatch-backend docs/spec.md §1),
// byte for byte as crates/thatch-account does them; both check
// crates/thatch-account/vectors.json. It runs in the browser's vault
// worker and in node (vitest): no DOM, randomness from
// crypto.getRandomValues.
//
//   master   = Argon2id(UTF-8(NFKC(password)), salt, params, 32)
//   authKey  = HKDF-SHA-256(master, no salt, "thatch/v1/auth", 32)
//   wrapKey  = HKDF-SHA-256(master, no salt, "thatch/v1/wrap", 32)
//   sealedVaultKey = nonce(24) || XChaCha20-Poly1305(wrapKey, nonce, vaultKey, "thatch/v1/vault-key")
//   item blob = 0x01 || nonce(24) || XChaCha20-Poly1305(vaultKey, nonce, plaintext, "thatch/v1/item/" + itemId)
//
// Keys are Uint8Arrays; wipe() zeroes them when they are no longer needed
// (best effort: JS copies what it likes).

import { argon2id } from 'hash-wasm';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';

export const SALT_LEN = 16;
export const KEY_LEN = 32;
export const NONCE_LEN = 24;
export const ITEM_VERSION = 1;
const TAG_LEN = 16;

/** The parameters of a new account: 64 MiB, 3 passes, 1 lane. */
export const DEFAULT_PARAMS = Object.freeze({ alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 });
/** The ranges the client accepts, so that a server cannot weaken the derivation. */
export const PARAM_RANGES = Object.freeze({ m: [65536, 1048576], t: [3, 10], p: [1, 4] });

const utf8 = new TextEncoder();
const AUTH_INFO = utf8.encode('thatch/v1/auth');
const WRAP_INFO = utf8.encode('thatch/v1/wrap');
const VAULT_KEY_AAD = utf8.encode('thatch/v1/vault-key');
const ITEM_AAD = 'thatch/v1/item/';
const ITEM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A failure of the keys or a sealed blob; `code` says which, the message says it for the person, without a secret. */
export class CryptoError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CryptoError';
    this.code = code;
  }
}

/** checkParams returns the params as {alg, v, m, t, p}, or throws if the client does not accept them. */
export function checkParams(params) {
  const bad = (what) => { throw new CryptoError('params', `the key derivation parameters are not accepted: ${what}`); };
  if (!params || typeof params !== 'object') bad('none given');
  const { alg, v, m, t, p } = params;
  if (alg !== 'argon2id') bad('alg must be argon2id');
  if (v !== 19) bad('v must be 19');
  for (const [k, x] of [['m', m], ['t', t], ['p', p]]) {
    const [lo, hi] = PARAM_RANGES[k];
    if (!Number.isInteger(x) || x < lo || x > hi) bad(`${k} must be in ${lo}..=${hi}`);
  }
  return { alg, v, m, t, p };
}

/** derive gives a password's keys, `{ authKey, wrapKey }` (32 bytes each), after checking the params and salt. */
export async function derive(password, salt, params) {
  const pr = checkParams(params);
  if (typeof password !== 'string') throw new CryptoError('derive', 'the password must be a string');
  if (!(salt instanceof Uint8Array) || salt.length !== SALT_LEN) throw new CryptoError('salt', `the salt must be ${SALT_LEN} bytes`);
  const pw = utf8.encode(password.normalize('NFKC'));
  let master;
  try {
    master = await argon2id({
      password: pw, salt, parallelism: pr.p, iterations: pr.t, memorySize: pr.m, hashLength: KEY_LEN, outputType: 'binary',
    });
  } catch (e) {
    throw new CryptoError('derive', `the key derivation failed: ${e && e.message ? e.message : e}`);
  } finally {
    pw.fill(0);
  }
  try {
    return {
      authKey: hkdf(sha256, master, undefined, AUTH_INFO, KEY_LEN),
      wrapKey: hkdf(sha256, master, undefined, WRAP_INFO, KEY_LEN),
    };
  } finally {
    master.fill(0);
  }
}

function random(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** newSalt makes the 16 random bytes of a new account or a new password. */
export const newSalt = () => random(SALT_LEN);
/** newVaultKey makes the 32 random bytes of a new (or reset) account's vault key. */
export const newVaultKey = () => random(KEY_LEN);

/** isItemId says whether id is an item's id: a UUID v4, lowercase and hyphenated. */
export const isItemId = (id) => typeof id === 'string' && ITEM_ID.test(id);

/** newItemId makes the id of a new item. */
export function newItemId() {
  const b = random(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function key32(k, what) {
  if (!(k instanceof Uint8Array) || k.length !== KEY_LEN) throw new CryptoError('malformed', `the ${what} must be ${KEY_LEN} bytes`);
  return k;
}

function nonce24(n) {
  if (!(n instanceof Uint8Array) || n.length !== NONCE_LEN) throw new CryptoError('malformed', `a nonce must be ${NONCE_LEN} bytes`);
  return n;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}

function itemAad(itemId) {
  if (!isItemId(itemId)) throw new CryptoError('itemId', `${String(itemId)} is not an item id (a lowercase UUID v4)`);
  return utf8.encode(ITEM_AAD + itemId);
}

/** sealVaultKey seals the vault key with the password's wrap key: 72 bytes. */
export async function sealVaultKey(wrapKey, vaultKey) {
  return sealVaultKeyWithNonce(wrapKey, vaultKey, random(NONCE_LEN));
}

/** sealVaultKeyWithNonce is sealVaultKey with a given nonce, for the test vectors. A nonce must never be used twice with a key. */
export async function sealVaultKeyWithNonce(wrapKey, vaultKey, nonce) {
  const ct = xchacha20poly1305(key32(wrapKey, 'wrap key'), nonce24(nonce), VAULT_KEY_AAD).encrypt(key32(vaultKey, 'vault key'));
  return concat(nonce, ct);
}

/** openVaultKey opens a sealed vault key; a CryptoError 'wrongPassword' means the wrap key is not the one it was sealed with. */
export async function openVaultKey(wrapKey, sealed) {
  if (!(sealed instanceof Uint8Array) || sealed.length !== NONCE_LEN + KEY_LEN + TAG_LEN) {
    throw new CryptoError('malformed', 'the sealed data is malformed: a sealed vault key is 72 bytes');
  }
  try {
    return xchacha20poly1305(key32(wrapKey, 'wrap key'), sealed.subarray(0, NONCE_LEN), VAULT_KEY_AAD).decrypt(sealed.subarray(NONCE_LEN));
  } catch (e) {
    if (e instanceof CryptoError) throw e;
    throw new CryptoError('wrongPassword', 'the vault key cannot be opened: the password is not the one it was sealed with');
  }
}

const bytesOf = (plaintext) => (typeof plaintext === 'string' ? utf8.encode(plaintext) : plaintext);

/** sealItem seals an item's plaintext (bytes or a string, as UTF-8) with the vault key, bound to its id. */
export async function sealItem(vaultKey, itemId, plaintext) {
  return sealItemWithNonce(vaultKey, itemId, plaintext, random(NONCE_LEN));
}

/** sealItemWithNonce is sealItem with a given nonce, for the test vectors. A nonce must never be used twice with a key. */
export async function sealItemWithNonce(vaultKey, itemId, plaintext, nonce) {
  const aad = itemAad(itemId);
  const pt = bytesOf(plaintext);
  if (!(pt instanceof Uint8Array)) throw new CryptoError('malformed', 'the plaintext must be bytes or a string');
  const ct = xchacha20poly1305(key32(vaultKey, 'vault key'), nonce24(nonce), aad).encrypt(pt);
  return concat(Uint8Array.of(ITEM_VERSION), nonce, ct);
}

/** openItem opens an item blob that the vault key sealed for itemId, to its plaintext bytes. */
export async function openItem(vaultKey, itemId, blob) {
  const aad = itemAad(itemId);
  if (!(blob instanceof Uint8Array) || blob.length === 0) throw new CryptoError('malformed', 'the sealed data is malformed: an item blob is empty');
  if (blob[0] !== ITEM_VERSION) throw new CryptoError('malformed', 'the sealed data is malformed: an item blob of an unknown format');
  if (blob.length < 1 + NONCE_LEN + TAG_LEN) throw new CryptoError('malformed', 'the sealed data is malformed: an item blob is too short');
  try {
    return xchacha20poly1305(key32(vaultKey, 'vault key'), blob.subarray(1, 1 + NONCE_LEN), aad).decrypt(blob.subarray(1 + NONCE_LEN));
  } catch (e) {
    if (e instanceof CryptoError) throw e;
    throw new CryptoError('item', "the item cannot be opened: it was not sealed with this account's key, or it was changed");
  }
}

/** newItem is the plaintext object of a new item: { v: 1, label, kubeconfig, prefs, createdAt }. */
export function newItem({ label, kubeconfig, prefs = {}, createdAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') }) {
  return { v: ITEM_VERSION, label, kubeconfig, prefs, createdAt };
}

/** sealItemJson seals an item object as UTF-8 JSON. Fields it does not know are sealed as they are. */
export async function sealItemJson(vaultKey, itemId, item) {
  const json = utf8.encode(JSON.stringify(item));
  try {
    return await sealItem(vaultKey, itemId, json);
  } finally {
    json.fill(0);
  }
}

/** openItemJson opens an item blob to its object, and refuses one of a format other than v 1 rather than rewrite it wrongly. */
export async function openItemJson(vaultKey, itemId, blob) {
  const bytes = await openItem(vaultKey, itemId, blob);
  let item;
  try {
    item = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (e) {
    throw new CryptoError('itemJson', `the item is not valid: ${e.message}`);
  } finally {
    bytes.fill(0);
  }
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new CryptoError('itemJson', 'the item is not valid: not an object');
  if (item.v !== ITEM_VERSION) throw new CryptoError('itemJson', `the item is not valid: format ${item.v} is not known to this version of Thatch`);
  if (typeof item.label !== 'string' || typeof item.kubeconfig !== 'string') throw new CryptoError('itemJson', 'the item is not valid: label or kubeconfig missing');
  return item;
}

async function material(password, vaultKey, params) {
  const pr = checkParams(params);
  const salt = newSalt();
  const { authKey, wrapKey } = await derive(password, salt, pr);
  const sealedVaultKey = await sealVaultKey(wrapKey, vaultKey);
  return {
    salt, params: pr, authKey, wrapKey, vaultKey, sealedVaultKey,
    record: { salt: toB64(salt), params: pr, authKey: toB64(authKey), sealedVaultKey: toB64(sealedVaultKey) },
  };
}

/**
 * signupMaterial makes a new account's salt and vault key from its password:
 * { salt, params, authKey, wrapKey, vaultKey, sealedVaultKey, record }, where
 * record is { salt, params, authKey, sealedVaultKey } in base64 as the server takes it.
 */
export async function signupMaterial(password, params = DEFAULT_PARAMS) {
  return material(password, newVaultKey(), params);
}

/** resetMaterial is what a reset sends: as at sign-up, a new salt and a new vault key. */
export const resetMaterial = signupMaterial;

/**
 * passwordChangeMaterial seals the same vault key with a new password and salt.
 * The request's oldAuthKey is (await derive(oldPassword, current salt, current params)).authKey.
 */
export async function passwordChangeMaterial(newPassword, vaultKey, params = DEFAULT_PARAMS) {
  return material(newPassword, Uint8Array.from(key32(vaultKey, 'vault key')), params);
}

/** toB64 encodes bytes as the wire has them: standard base64 with padding. */
export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** fromB64 decodes standard base64 with padding, and refuses anything else. */
export function fromB64(s) {
  if (typeof s !== 'string' || !B64.test(s)) throw new CryptoError('base64', 'not valid base64');
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  // As Rust's base64 does: the unused bits of the last character must be zero.
  if (toB64(out) !== s) throw new CryptoError('base64', 'not valid base64');
  return out;
}

/** wipe zeroes the given byte arrays (keys no longer needed). */
export function wipe(...arrays) {
  for (const a of arrays) if (a instanceof Uint8Array) a.fill(0);
}
