// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import vectors from '../../crates/thatch-account/vectors.json';
import {
  CryptoError, DEFAULT_PARAMS, checkParams, derive, fromB64, isItemId, newItem, newItemId, newSalt, newVaultKey, openItem,
  openItemJson, openVaultKey, passwordChangeMaterial, resetMaterial, sealItem, sealItemJson, sealItemWithNonce, sealVaultKey,
  sealVaultKeyWithNonce, signupMaterial, toB64, wipe,
} from './crypto.js';

const ID = '0f8e6f0a-5d1c-4b7e-9a3f-2c4d5e6f7a8b';
const key = (b) => new Uint8Array(32).fill(b);
const codeOf = async (p) => { try { await p; } catch (e) { expect(e).toBeInstanceOf(CryptoError); return e.code; } return null; };

// Argon2id with 64 MiB takes a while in wasm.
const SLOW = 60_000;

describe('the vectors Rust wrote', () => {
  it('derive gives their keys', async () => {
    expect(vectors.derive.length).toBeGreaterThanOrEqual(2);
    for (const d of vectors.derive) {
      const k = await derive(d.password, fromB64(d.salt), d.params);
      expect(toB64(k.authKey)).toBe(d.authKey);
      expect(toB64(k.wrapKey)).toBe(d.wrapKey);
    }
  }, SLOW);

  it('a password and its NFKC form are the same password', async () => {
    const d = vectors.derive.find((x) => x.password !== x.passwordNfkc);
    expect(d.password.normalize('NFKC')).toBe(d.passwordNfkc);
    const k = await derive(d.passwordNfkc, fromB64(d.salt), d.params);
    expect(toB64(k.authKey)).toBe(d.authKey);
  }, SLOW);

  it('sealing the vault key gives theirs, and it opens', async () => {
    const s = vectors.vaultKey;
    const wrapKey = fromB64(vectors.derive[s.wrapKeyOf].wrapKey);
    const sealed = await sealVaultKeyWithNonce(wrapKey, fromB64(s.vaultKey), fromB64(s.nonce));
    expect(toB64(sealed)).toBe(s.sealed);
    expect(toB64(await openVaultKey(wrapKey, fromB64(s.sealed)))).toBe(s.vaultKey);
  });

  it('sealing an item gives theirs, and it opens', async () => {
    const vaultKey = fromB64(vectors.items.vaultKey);
    for (const it of vectors.items.sealed) {
      const blob = await sealItemWithNonce(vaultKey, it.itemId, it.plaintext, fromB64(it.nonce));
      expect(toB64(blob)).toBe(it.blob);
      expect(new TextDecoder().decode(await openItem(vaultKey, it.itemId, fromB64(it.blob)))).toBe(it.plaintext);
      if (it.plaintext) expect(await openItemJson(vaultKey, it.itemId, fromB64(it.blob))).toEqual(JSON.parse(it.plaintext));
    }
  });
});

describe('params', () => {
  it('outside the ranges are refused', async () => {
    expect(checkParams({ ...DEFAULT_PARAMS, extra: 1 })).toEqual(DEFAULT_PARAMS);
    expect(() => checkParams({ ...DEFAULT_PARAMS, m: 1048576, t: 10, p: 4 })).not.toThrow();
    for (const bad of [
      { alg: 'argon2i' }, { v: 16 }, { m: 65535 }, { m: 1048577 }, { t: 2 }, { t: 11 }, { p: 0 }, { p: 5 }, { m: '65536' }, { t: 3.5 },
    ]) {
      expect(() => checkParams({ ...DEFAULT_PARAMS, ...bad })).toThrow(CryptoError);
      expect(await codeOf(derive('pw', new Uint8Array(16), { ...DEFAULT_PARAMS, ...bad }))).toBe('params');
    }
    expect(() => checkParams(null)).toThrow(CryptoError);
  });

  it('the salt must be 16 bytes', async () => {
    expect(await codeOf(derive('pw', new Uint8Array(15), DEFAULT_PARAMS))).toBe('salt');
  });
});

describe('sealing', () => {
  it('a vault key opens with its wrap key only', async () => {
    const vk = newVaultKey();
    const sealed = await sealVaultKey(key(1), vk);
    expect(sealed.length).toBe(72);
    expect(await openVaultKey(key(1), sealed)).toEqual(vk);
    expect(await codeOf(openVaultKey(key(2), sealed))).toBe('wrongPassword');
    const changed = sealed.slice();
    changed[30] ^= 1;
    expect(await codeOf(openVaultKey(key(1), changed))).toBe('wrongPassword');
    expect(await codeOf(openVaultKey(key(1), sealed.subarray(0, 71)))).toBe('malformed');
  });

  it('two sealings differ', async () => {
    expect(toB64(await sealItem(key(3), ID, 'x'))).not.toBe(toB64(await sealItem(key(3), ID, 'x')));
  });

  it('an item is bound to its key and id', async () => {
    const blob = await sealItem(key(1), ID, 'apiVersion: v1');
    expect(blob[0]).toBe(1);
    expect(blob.length).toBe(1 + 24 + 14 + 16);
    expect(new TextDecoder().decode(await openItem(key(1), ID, blob))).toBe('apiVersion: v1');
    expect(await codeOf(openItem(key(2), ID, blob))).toBe('item');
    expect(await codeOf(openItem(key(1), newItemId(), blob))).toBe('item');
    const changed = blob.slice();
    changed[changed.length - 1] ^= 1;
    expect(await codeOf(openItem(key(1), ID, changed))).toBe('item');
    const v2 = blob.slice();
    v2[0] = 2;
    expect(await codeOf(openItem(key(1), ID, v2))).toBe('malformed');
    expect(await codeOf(openItem(key(1), ID, new Uint8Array(0)))).toBe('malformed');
    expect(await codeOf(openItem(key(1), ID, blob.subarray(0, 40)))).toBe('malformed');
  });

  it('item ids are lowercase UUID v4', async () => {
    expect(isItemId(ID)).toBe(true);
    for (let i = 0; i < 50; i++) expect(isItemId(newItemId())).toBe(true);
    for (const bad of [ID.toUpperCase(), ID.replaceAll('-', ''), '0f8e6f0a-5d1c-1b7e-9a3f-2c4d5e6f7a8b',
      '0f8e6f0a-5d1c-4b7e-ca3f-2c4d5e6f7a8b', '../x', '', null]) {
      expect(isItemId(bad)).toBe(false);
      expect(await codeOf(sealItem(key(1), bad, 'x'))).toBe('itemId');
    }
  });

  it('an item keeps fields it does not know', async () => {
    const item = {
      v: 1, label: 'prod', kubeconfig: 'k', prefs: { a: { readOnly: true, color: '#e5484d', pinned: 1 } },
      createdAt: '2026-12-09T10:00:00Z', folder: 'x',
    };
    const back = await openItemJson(key(5), ID, await sealItemJson(key(5), ID, item));
    expect(back).toEqual(item);
  });

  it('an item of another format is refused', async () => {
    const blob = await sealItem(key(5), ID, '{"v":2,"label":"l","kubeconfig":"k","createdAt":"t"}');
    expect(await codeOf(openItemJson(key(5), ID, blob))).toBe('itemJson');
  });

  it('newItem is a v1 item with an RFC 3339 time', () => {
    const it = newItem({ label: 'l', kubeconfig: 'k' });
    expect(it).toMatchObject({ v: 1, label: 'l', kubeconfig: 'k', prefs: {} });
    expect(it.createdAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  });
});

describe('material', () => {
  it('a password change keeps the vault key, a reset does not', async () => {
    const first = await signupMaterial('old password');
    expect(first.salt.length).toBe(16);
    expect(first.record).toEqual({
      salt: toB64(first.salt), params: DEFAULT_PARAMS, authKey: toB64(first.authKey), sealedVaultKey: toB64(first.sealedVaultKey),
    });
    const changed = await passwordChangeMaterial('new password', first.vaultKey);
    expect(toB64(changed.salt)).not.toBe(toB64(first.salt));
    const k = await derive('new password', changed.salt, changed.params);
    expect(toB64(k.authKey)).toBe(changed.record.authKey);
    expect(await openVaultKey(k.wrapKey, changed.sealedVaultKey)).toEqual(first.vaultKey);
    const reset = await resetMaterial('new password');
    expect(toB64(reset.vaultKey)).not.toBe(toB64(first.vaultKey));
  }, SLOW);

  it('newSalt and newVaultKey are random', () => {
    expect(newSalt().length).toBe(16);
    expect(newVaultKey().length).toBe(32);
    expect(toB64(newVaultKey())).not.toBe(toB64(newVaultKey()));
  });
});

describe('base64', () => {
  it('is standard with padding, strictly', () => {
    expect(toB64(Uint8Array.of(0xfb, 0xff))).toBe('+/8=');
    expect(fromB64('+/8=')).toEqual(Uint8Array.of(0xfb, 0xff));
    for (const bad of ['-_8', '+/8', '+/9=', ' +/8=', 'a===']) expect(() => fromB64(bad)).toThrow(CryptoError);
    expect(fromB64('')).toEqual(new Uint8Array(0));
  });

  it('wipe zeroes', () => {
    const a = key(7);
    wipe(a, null);
    expect(a).toEqual(new Uint8Array(32));
  });
});
