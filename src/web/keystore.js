// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The browser's keys across reloads and tabs (thatch-backend
// docs/spec.md §10), in the vault worker only. At unlock the worker makes
// a non-extractable WebCrypto AES-GCM key, keeps it in IndexedDB
// (thatch-keys), and keeps the vault key sealed with it, tagged with the
// session's id. Script can use the key but never read it out. A page that
// finds both unlocks without the password; sign-out, a reset, a 401 from
// /v1/me, another session, or 12 hours delete them. kubelogin's tokens
// are kept in this browser the same way, sealed with that key: never in
// the account, never synced (spec §9).

const DB = 'thatch-keys';
const SESSION = 'session';
const OIDC = 'oidc';
const SIGN_OUT = 'signout';
const HOLD_MS = 12 * 3600 * 1000;

let dbp = null;
function db() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains(SESSION)) d.createObjectStore(SESSION);
        if (!d.objectStoreNames.contains(OIDC)) d.createObjectStore(OIDC);
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error('The browser\'s key store is blocked by another tab.'));
    }).catch((e) => { dbp = null; throw e; });
  }
  return dbp;
}

function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; }, reject);
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('aborted'));
  }));
}

const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

// keep stores the vault key for this session: a new AES-GCM key, which
// cannot be read out, and the vault key sealed with it.
export async function keep({ sessionId, accountId, email }, vaultKey) {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`thatch/web/vault-key/${sessionId}`) }, key, vaultKey));
  await clear();
  await tx(SESSION, 'readwrite', (s) => s.put({ sessionId, accountId, email, createdAt: Date.now(), key, iv, sealed }, 'current'));
}

// load is the kept vault key of the session, or null: none kept, of
// another session, or 12 hours old (then they are deleted).
export async function load(sessionId) {
  const rec = await tx(SESSION, 'readonly', (s) => req(s.get('current')));
  if (!rec) return null;
  if (rec.sessionId !== sessionId || !(Date.now() - rec.createdAt < HOLD_MS)) {
    await clear();
    return null;
  }
  try {
    const vk = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv, additionalData: new TextEncoder().encode(`thatch/web/vault-key/${sessionId}`) }, rec.key, rec.sealed);
    return { vaultKey: new Uint8Array(vk), email: rec.email, accountId: rec.accountId, createdAt: rec.createdAt };
  } catch {
    await clear();
    return null;
  }
}

// peek is what is kept of the session without opening it: its id, address
// and when it was kept; null when none. The page says by it whose session
// ended, or who is signed in while the server cannot be reached.
export async function peek() {
  const rec = await tx(SESSION, 'readonly', (s) => req(s.get('current')));
  return rec ? { sessionId: rec.sessionId, email: rec.email, createdAt: rec.createdAt } : null;
}

// clear deletes the kept keys and kubelogin's tokens. A sign-out the
// server has not heard of yet stays.
export async function clear() {
  await tx(SESSION, 'readwrite', (s) => s.delete('current'));
  await tx(OIDC, 'readwrite', (s) => s.clear());
}

// A sign-out that did not reach the server (offline, or it failed) is
// kept until it does: the cookie, which script cannot delete, still holds
// the session, and the server still holds its open contexts.
export const markSignOut = (sessionId) => tx(SESSION, 'readwrite', (s) => s.put({ sessionId: sessionId || null, at: Date.now() }, SIGN_OUT));
export const pendingSignOut = () => tx(SESSION, 'readonly', (s) => req(s.get(SIGN_OUT))).then((r) => r || null);
export const signedOutThere = () => tx(SESSION, 'readwrite', (s) => s.delete(SIGN_OUT));

async function sessionKey() {
  const rec = await tx(SESSION, 'readonly', (s) => req(s.get('current')));
  return rec && Date.now() - rec.createdAt < HOLD_MS ? rec : null;
}

// saveTokens keeps a sign-in's tokens, sealed with the session's key;
// false when there is none (then they live in the worker's memory only).
export async function saveTokens(name, tokens) {
  const rec = await sessionKey();
  if (!rec) return false;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`thatch/web/oidc/${name}`) }, rec.key,
    new TextEncoder().encode(JSON.stringify(tokens))));
  await tx(OIDC, 'readwrite', (s) => s.put({ iv, data }, name));
  return true;
}

// loadTokens is a sign-in's kept tokens, or null.
export async function loadTokens(name) {
  const rec = await sessionKey();
  if (!rec) return null;
  const t = await tx(OIDC, 'readonly', (s) => req(s.get(name)));
  if (!t) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: t.iv, additionalData: new TextEncoder().encode(`thatch/web/oidc/${name}`) }, rec.key, t.data);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    await dropTokens(name);
    return null;
  }
}

export async function dropTokens(name) {
  await tx(OIDC, 'readwrite', (s) => s.delete(name));
}

// saveKept keeps something else of this session the same way, sealed with
// the session's key: the contexts plugins added for the session
// (docs/web.md, "Plugins"). Signing out deletes it with the tokens. false
// when there is no key (then it lives in the worker's memory only).
export async function saveKept(name, value) {
  const rec = await sessionKey();
  if (!rec) return false;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`thatch/web/kept/${name}`) }, rec.key,
    new TextEncoder().encode(JSON.stringify(value))));
  await tx(OIDC, 'readwrite', (s) => s.put({ iv, data }, `kept:${name}`));
  return true;
}

// loadKept is what saveKept kept, or null.
export async function loadKept(name) {
  const rec = await sessionKey();
  if (!rec) return null;
  const t = await tx(OIDC, 'readonly', (s) => req(s.get(`kept:${name}`)));
  if (!t) return null;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: t.iv, additionalData: new TextEncoder().encode(`thatch/web/kept/${name}`) }, rec.key, t.data);
    return JSON.parse(new TextDecoder().decode(plain));
  } catch {
    return null;
  }
}
