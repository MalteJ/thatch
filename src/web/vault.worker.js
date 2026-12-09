// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The vault worker (thatch-backend docs/spec.md §10, docs/web.md): a
// dedicated worker that does all key work in the browser. It derives the
// keys from the password, keeps the vault key, seals and opens the
// account's items, reads their kubeconfigs, signs in with kubelogin's
// OIDC provider, and opens contexts on the server (POST /v1/contexts)
// itself. Its messages to the page carry names, ids, labels and public
// context info: never a key, a token, a password or a kubeconfig.
//
// The page talks to it by RPC: { id, op, args } → { id, ok, value } or
// { id, ok: false, error: { message, code, kind, status } }; it sends
// events { event: 'status' | 'contexts' | 'oidc', value } by itself. The
// workers of a browser's tabs tell each other of changes on the
// BroadcastChannel thatch-vault; the OIDC callback page reaches them on
// thatch-oidc.

import * as C from '../account/crypto.js';
import { api, ApiError } from './api.js';
import * as keystore from './keystore.js';
import { classify, contextRequest, contextsState, parseKubeconfig, resolve } from './kubeconfig.js';
import { hostOf, loopbackRedirect, tokenKey } from './kubelogin.js';
import * as oidc from './oidc.js';

const ORIGIN = self.location.origin;
const MAX_BLOB = 1024 * 1024;
const SYNC_MS = 2 * 60e3;
const CHECK_MS = 5 * 60e3;
const SIGN_IN_MS = 10 * 60e3;

const vaultChan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('thatch-vault') : null;
const oidcChan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('thatch-oidc') : null;

const st = { state: 'signedOut', email: null, syncing: false, lastSync: null, error: null };
let session = null; // { id, accountId, email }
let vaultKey = null; // Uint8Array(32)
let since = 0; // the account's revision this worker has synced to
const items = new Map(); // id → { id, revision, item, error }
const opened = new Map(); // context name → { id, expiresAt, server, namespace, token }
const tokens = new Map(); // OIDC token key → tokens
const signingIn = new Map(); // OIDC token key → Promise of tokens
const discovered = new Map(); // issuer → discovery document
let pending = null; // the OIDC sign-in waiting for the person
let syncing = null;

// --- events to the page -----------------------------------------------------

const live = () => [...items.values()].length;
const status = () => ({
  server: ORIGIN, email: st.email, state: st.state, syncing: st.syncing, lastSync: st.lastSync, error: st.error,
  items: live(), canChangeServer: false,
});
const emit = (event, value) => self.postMessage({ event, value });
const emitStatus = () => emit('status', status());
const emitContexts = () => emit('contexts', contexts());

// --- the account's items ----------------------------------------------------

const ordered = () => [...items.values()].sort((a, b) => {
  const x = (a.item && a.item.createdAt) || '';
  const y = (b.item && b.item.createdAt) || '';
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : 1;
});

function contexts() {
  return contextsState(ordered().map((e) => ({
    id: e.id,
    label: e.item ? e.item.label : 'A kubeconfig this account\'s key cannot open',
    kubeconfig: e.item ? e.item.kubeconfig : '',
    prefs: e.item ? e.item.prefs : {},
    error: e.error,
  })));
}

// accept takes an item as the server has it, opened with the vault key.
async function accept(id, revision, blobB64) {
  if (!C.isItemId(id)) return;
  let item = null;
  let error = null;
  try {
    item = await C.openItemJson(vaultKey, id, C.fromB64(blobB64));
  } catch (e) {
    error = e.code === 'itemJson' ? 'It was written by a newer Thatch: update this page.' : 'It cannot be opened with this account\'s key.';
  }
  items.set(id, { id, revision, item, error });
}

// whose is the item whose kubeconfig the window lists a context of.
function whose(name) {
  const s = contexts();
  const c = s.contexts.find((x) => x.name === name);
  if (!c) return null;
  const e = items.get(c.source.slice('account:'.length));
  if (!e || !e.item) return null;
  return { entry: e, ctx: c, r: resolve(parseKubeconfig(e.item.kubeconfig), name) };
}

function locked() {
  if (st.state !== 'ready' || !vaultKey) throw Object.assign(new Error(st.state === 'locked' ? 'The account is locked: type your password.' : 'You are not signed in.'), { kind: 'config' });
}

// signedIn wraps a call that needs the session: a 401 means it ended.
async function signedIn(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      await forget({ broadcast: true });
      e.message = 'Your session ended: sign in again.';
    }
    throw e;
  }
}

async function sync() {
  locked();
  if (syncing) return syncing;
  syncing = (async () => {
    st.syncing = true;
    emitStatus();
    try {
      const r = await signedIn(() => api('GET', `/v1/vault?since=${since}`));
      for (const it of r.items || []) {
        if (it.deleted) items.delete(it.id);
        else if (it.blob) await accept(it.id, it.revision, it.blob);
      }
      since = Math.max(since, Number(r.revision) || 0);
      st.lastSync = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      st.error = null;
    } catch (e) {
      st.error = e.message;
      throw e;
    } finally {
      st.syncing = false;
      syncing = null;
      emitStatus();
      emitContexts();
    }
    return status();
  })();
  return syncing;
}

// write seals an item and puts it; a conflict comes back as an ApiError
// with its current { revision, blob, deleted }.
async function write(id, item, baseRevision) {
  const blob = await C.sealItemJson(vaultKey, id, item);
  if (blob.length > MAX_BLOB) throw new Error('This kubeconfig is larger than 1 MiB, the most an account keeps.');
  const r = await signedIn(() => api('PUT', `/v1/vault/items/${id}`, { blob: C.toB64(blob), baseRevision }));
  items.set(id, { id, revision: r.revision, item, error: null });
  changed();
}

const changed = () => {
  if (vaultChan) vaultChan.postMessage({ type: 'changed' });
  emitContexts();
  emitStatus();
};

async function addText(text, label) {
  locked();
  const kc = parseKubeconfig(text);
  const named = String(label || '').trim() || kc.contexts[0].name;
  const id = C.newItemId();
  await write(id, C.newItem({ label: named.slice(0, 200), kubeconfig: String(text) }), 0);
  return contexts();
}

async function removeSource(source) {
  locked();
  const id = String(source || '').replace(/^account:/, '');
  const e = items.get(id);
  if (!e) throw new Error('This kubeconfig is not in the account.');
  const del = (rev) => signedIn(() => api('DELETE', `/v1/vault/items/${id}`, { baseRevision: rev }));
  try {
    await del(e.revision);
  } catch (err) {
    // It changed on another device since: the person asked to delete it,
    // so it is deleted at its current revision.
    const cur = err instanceof ApiError && err.status === 409 && err.data && err.data.current;
    if (!cur) throw err;
    if (!cur.deleted) await del(cur.revision);
  }
  items.delete(id);
  for (const [name, o] of opened) if (contexts().contexts.every((c) => c.name !== name)) { opened.delete(name); closeOnServer(o.id); }
  changed();
  return contexts();
}

// setPrefs changes a context's preferences in its item; on a conflict the
// change is made again on the item as it is now.
async function setPrefs(name, prefs) {
  locked();
  const w = whose(name);
  if (!w) throw new Error(`There is no context ${name} in the account.`);
  const apply = (item) => {
    const all = { ...(item.prefs || {}) };
    const p = { ...(all[name] || {}) };
    if (prefs && 'readOnly' in prefs) p.readOnly = !!prefs.readOnly;
    if (prefs && 'color' in prefs) { if (prefs.color) p.color = String(prefs.color); else delete p.color; }
    all[name] = p;
    return { ...item, prefs: all };
  };
  try {
    await write(w.entry.id, apply(w.entry.item), w.entry.revision);
  } catch (err) {
    const cur = err instanceof ApiError && err.status === 409 && err.data && err.data.current;
    if (!cur || cur.deleted || !cur.blob) throw err;
    await accept(w.entry.id, cur.revision, cur.blob);
    const now = items.get(w.entry.id);
    if (!now.item) throw err;
    await write(now.id, apply(now.item), now.revision);
  }
  return contexts();
}

// --- the session -------------------------------------------------------------

const EMAIL = /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+\.[^\s@\p{Cc}]+$/u;

// normalize is an address as the server keeps it (spec §2).
function normalize(email) {
  const e = String(email || '').trim().toLowerCase();
  if (e.length > 254 || !EMAIL.test(e)) throw new Error('That is not an e-mail address.');
  return e;
}

function device() {
  const ua = (self.navigator && self.navigator.userAgent) || '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox'
    : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS'
    : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return (os ? `${browser} on ${os}` : browser).slice(0, 80);
}

// derived are the keys of a password, with the account's salt and
// params from prelogin (which the client checks, spec §1).
async function derived(email, password) {
  const pre = await api('POST', '/v1/prelogin', { email });
  const params = C.checkParams(pre.params);
  return C.derive(password, C.fromB64(pre.salt), params);
}

// forget drops what this worker holds of the account, and the keys kept
// in this browser.
async function forget({ broadcast = false, keep = false } = {}) {
  if (vaultKey) C.wipe(vaultKey);
  vaultKey = null;
  session = null;
  items.clear();
  opened.clear();
  tokens.clear();
  since = 0;
  if (pending) { pending.reject(Object.assign(new Error('You were signed out.'), { kind: 'exec' })); pending = null; emit('oidc', null); }
  st.state = 'signedOut';
  st.email = null;
  st.syncing = false;
  st.lastSync = null;
  if (!keep) await keystore.clear().catch(() => {});
  if (broadcast && vaultChan) vaultChan.postMessage({ type: 'signedOut' });
  emitStatus();
  emitContexts();
}

async function ready(sess, vk) {
  session = sess;
  if (vaultKey && vaultKey !== vk) C.wipe(vaultKey);
  vaultKey = vk;
  st.state = 'ready';
  st.email = sess.email;
  st.error = null;
  emitStatus();
  await sync().catch(() => {});
}

let initP = null;
async function init() {
  try {
    const me = await api('GET', '/v1/me');
    const sess = { id: me.session.id, accountId: me.account.id, email: me.account.email };
    const kept = await keystore.load(sess.id).catch(() => null);
    if (kept) {
      await ready(sess, kept.vaultKey);
    } else {
      session = sess;
      st.state = 'locked';
      st.email = sess.email;
      st.error = null;
      emitStatus();
    }
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) await forget();
    else {
      st.state = 'signedOut';
      st.error = e.message;
      emitStatus();
    }
  }
  return status();
}

async function signUp(email, password) {
  const e = normalize(email);
  if ([...String(password || '')].length < 12) throw new Error('The password must be at least 12 characters long.');
  const m = await C.signupMaterial(password);
  try {
    await api('POST', '/v1/signup', { email: e, ...m.record });
  } finally {
    C.wipe(m.authKey, m.wrapKey, m.vaultKey);
  }
}

async function signIn(email, password) {
  const e = normalize(email);
  const k = await derived(e, password);
  try {
    const r = await api('POST', '/v1/signin', { email: e, authKey: C.toB64(k.authKey), client: 'web', device: device() });
    const vk = await C.openVaultKey(k.wrapKey, C.fromB64(r.sealedVaultKey));
    const sess = { id: r.session.id, accountId: r.account.id, email: r.account.email };
    const kept = await keystore.keep({ sessionId: sess.id, accountId: sess.accountId, email: sess.email }, vk).then(() => true, () => false);
    await ready(sess, vk);
    if (!kept) {
      st.error = 'This browser keeps no keys (a private window?): a reload asks for the password again.';
      emitStatus();
    }
    if (vaultChan) vaultChan.postMessage({ type: 'unlocked' });
    return status();
  } finally {
    C.wipe(k.authKey, k.wrapKey);
  }
}

// unlock signs in again with the session's address: the vault key comes
// only with a sign-in. The session it replaces is ended.
async function unlock(password) {
  if (st.state === 'ready') return status();
  if (!session) throw new Error('You are not signed in.');
  const old = session.id;
  const s = await signIn(session.email, password);
  if (session && old !== session.id) api('DELETE', `/v1/sessions/${encodeURIComponent(old)}`).catch(() => {});
  return s;
}

async function signOut() {
  try {
    await api('POST', '/v1/signout', {});
  } catch (e) {
    if (!(e instanceof ApiError) || (e.status !== 401 && e.status !== 0)) throw e;
  }
  await forget({ broadcast: true });
  return status();
}

async function changePassword(oldPassword, newPassword) {
  locked();
  if ([...String(newPassword || '')].length < 12) throw new Error('The new password must be at least 12 characters long.');
  const k = await derived(session.email, oldPassword);
  const m = await C.passwordChangeMaterial(newPassword, vaultKey);
  try {
    await api('POST', '/v1/password', { oldAuthKey: C.toB64(k.authKey), ...m.record });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) e.message = 'The current password is not right.';
    throw e;
  } finally {
    C.wipe(k.authKey, k.wrapKey, m.authKey, m.wrapKey, m.vaultKey);
  }
}

const requestReset = async (email) => { await api('POST', '/v1/reset/request', { email: normalize(email) }); };

async function confirmReset(token, newPassword) {
  if ([...String(newPassword || '')].length < 12) throw new Error('The password must be at least 12 characters long.');
  const m = await C.resetMaterial(newPassword);
  try {
    await api('POST', '/v1/reset/confirm', { token: String(token || ''), ...m.record });
  } finally {
    C.wipe(m.authKey, m.wrapKey, m.vaultKey);
  }
  await forget({ broadcast: true });
}

const confirmSignup = (token) => api('POST', '/v1/signup/confirm', { token: String(token || '') });

const sessions = async () => (await signedIn(() => api('GET', '/v1/sessions'))).sessions || [];

async function endSession(id) {
  await signedIn(() => api('DELETE', `/v1/sessions/${encodeURIComponent(id)}`));
  if (session && id === session.id) await forget({ broadcast: true });
}

async function deleteAccount(password) {
  if (!session) throw new Error('You are not signed in.');
  const k = await derived(session.email, password);
  try {
    await api('DELETE', '/v1/account', { authKey: C.toB64(k.authKey) });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) e.message = 'The password is not right.';
    throw e;
  } finally {
    C.wipe(k.authKey, k.wrapKey);
  }
  await forget({ broadcast: true });
}

// --- OIDC: kubelogin's sign-in, in a popup (spec §9) -----------------------

async function discover(issuer) {
  if (discovered.has(issuer)) return discovered.get(issuer);
  let meta;
  try {
    meta = await signedIn(() => api('POST', '/v1/oidc/discover', { issuer }));
  } catch (e) {
    throw Object.assign(new Error(`${hostOf(issuer)} cannot be asked how to sign in: ${e.message}`), { kind: 'exec' });
  }
  oidc.checkDiscovery(meta, issuer);
  discovered.set(issuer, meta);
  return meta;
}

// tokenCall is a token request through the server, which keeps and logs
// nothing of it; the provider's own error is said.
async function tokenCall(body, host) {
  try {
    return await api('POST', '/v1/oidc/token', body);
  } catch (e) {
    const d = e instanceof ApiError && e.data;
    // The provider's error ({ error, error_description }) is passed on as
    // it came; the server's own has a message.
    const provider = !!(d && d.error && !d.message);
    if (!provider && e instanceof ApiError && e.status === 401) {
      await forget({ broadcast: true });
      throw Object.assign(new Error('Your session ended: sign in again.'), { kind: 'exec' });
    }
    throw Object.assign(new Error(provider ? `${host} refused: ${d.error_description || d.error}` : e.message), { kind: 'exec' });
  }
}

const prompt = (p) => (p ? { host: p.host, issuer: p.params.issuer, url: p.url, mode: p.mode, redirectUri: p.redirectUri, error: p.error || null } : null);

async function prepare(p, mode) {
  p.mode = mode;
  p.redirectUri = mode === 'loopback' ? loopbackRedirect(p.params) : `${ORIGIN}/oidc/callback`;
  p.state = oidc.random();
  p.nonce = oidc.random();
  p.verifier = oidc.random();
  p.pkce = oidc.usePkce(p.params, p.meta);
  if (!p.pkce) throw Object.assign(new Error(`${p.host} does not offer PKCE (S256), which the browser's sign-in needs: this context opens in the desktop app.`), { kind: 'exec' });
  p.url = oidc.authUrl(p.meta, p.params, {
    redirectUri: p.redirectUri, state: p.state, nonce: p.nonce, codeChallenge: p.pkce ? await oidc.challenge(p.verifier) : null,
  });
}

// interactive waits for the person to sign in at the provider: the page
// shows the prompt (the event 'oidc') with a button that opens the popup.
async function interactive(meta, params) {
  if (pending) pending.reject(Object.assign(new Error('Another sign-in started.'), { kind: 'exec' }));
  const p = { meta, params, host: hostOf(params.issuer), error: null };
  await prepare(p, 'callback');
  pending = p;
  emit('oidc', prompt(p));
  try {
    return await new Promise((res, rej) => {
      p.resolve = res;
      p.reject = rej;
      p.timer = setTimeout(() => rej(Object.assign(new Error(`The sign-in at ${p.host} did not finish within 10 minutes.`), { kind: 'exec' })), SIGN_IN_MS);
    });
  } finally {
    clearTimeout(p.timer);
    if (pending === p) { pending = null; emit('oidc', null); }
  }
}

// finish exchanges a sign-in's code for its tokens.
async function finish(p, code) {
  const body = { tokenEndpoint: p.meta.token_endpoint, clientId: p.params.clientId, code, redirectUri: p.redirectUri };
  if (p.params.clientSecret) body.clientSecret = p.params.clientSecret;
  if (p.pkce) body.codeVerifier = p.verifier;
  try {
    const res = await tokenCall(body, p.host);
    p.resolve(oidc.tokensFrom(res, p.params, { nonce: p.nonce }));
  } catch (e) {
    // The code is spent: the person starts again, with what went wrong.
    await prepare(p, p.mode);
    p.error = e.message;
    if (pending === p) emit('oidc', prompt(p));
    throw e;
  }
}

async function refresh(meta, params, had) {
  const body = { tokenEndpoint: meta.token_endpoint, clientId: params.clientId, grantType: 'refresh_token', refreshToken: had.refreshToken };
  if (params.clientSecret) body.clientSecret = params.clientSecret;
  return oidc.tokensFrom(await tokenCall(body, hostOf(params.issuer)), params, { had });
}

// bearerOf is an OIDC context's bearer token: kept, refreshed, or signed in
// anew. force drops the kept one (the API server refused it).
async function bearerOf(params, { force = false } = {}) {
  const key = await tokenKey(params);
  if (signingIn.has(key)) return oidc.bearer(await signingIn.get(key), params);
  let t = tokens.get(key) || await keystore.loadTokens(key).catch(() => null);
  let b = oidc.bearer(t, params);
  if (b && oidc.fresh(b) && !force) return b;
  const run = (async () => {
    const meta = await discover(params.issuer);
    if (t && t.refreshToken) {
      try {
        const r = await refresh(meta, params, t);
        if (oidc.fresh(oidc.bearer(r, params))) return r;
      } catch { /* refused: sign in again */ }
    }
    return interactive(meta, params);
  })();
  signingIn.set(key, run);
  try {
    t = await run;
  } finally {
    signingIn.delete(key);
  }
  tokens.set(key, t);
  await keystore.saveTokens(key, t).catch(() => false);
  b = oidc.bearer(t, params);
  if (!b) throw Object.assign(new Error(`${hostOf(params.issuer)} sent no token for the API server.`), { kind: 'exec' });
  return b;
}

// onCallback takes the address the popup came back to, from the callback
// page; a worker whose sign-in it is not ignores it.
async function onCallback(href, reply) {
  const p = pending;
  if (!p || p.mode !== 'callback') return;
  let code;
  try {
    code = oidc.parseCallback(href, p.state);
  } catch (e) {
    if (/state differs/.test(e.message)) return;
    p.error = e.message;
    emit('oidc', prompt(p));
    reply({ ok: false, message: e.message });
    return;
  }
  try {
    await finish(p, code);
    reply({ ok: true });
  } catch (e) {
    reply({ ok: false, message: e.message });
  }
}

async function oidcLoopback() {
  if (!pending) throw new Error('No sign-in is waiting.');
  await prepare(pending, 'loopback');
  pending.error = null;
  emit('oidc', prompt(pending));
  return prompt(pending);
}

async function oidcPaste(address) {
  const p = pending;
  if (!p) throw new Error('No sign-in is waiting.');
  const code = oidc.parseCallback(address, p.state);
  await finish(p, code);
}

async function oidcCancel() {
  if (pending) pending.reject(Object.assign(new Error('The sign-in was cancelled.'), { kind: 'exec' }));
}

// --- contexts on the server's proxy (spec §5) ------------------------------

const closeOnServer = (id) => api('DELETE', `/v1/contexts/${encodeURIComponent(id)}`).catch(() => {});

const KIND_OF = { 400: 'config', 403: 'unreachable', 404: 'config', 409: 'unreachable', 429: 'unreachable', 502: 'unreachable', 503: 'unreachable', 504: 'unreachable' };

// open opens a context on the server and returns its id and public facts.
// A context this session has open already (this tab's, another tab's, a
// reloaded page's) is used again, unless fresh. why 'unauthorized' renews
// an OIDC sign-in.
async function open(name, { fresh = false, why = null } = {}) {
  locked();
  const w = whose(name);
  if (!w) throw Object.assign(new Error(`There is no context ${name} in the account.`), { kind: 'config' });
  const cl = classify(w.r);
  let token = null;
  if (cl.how === 'oidc') token = (await bearerOf(cl.oidc, { force: why === 'unauthorized' })).token;
  const body = contextRequest(w.r, { token });
  const pub = (o) => ({ id: o.id, expiresAt: o.expiresAt, server: body.cluster.server, namespace: w.r.namespace, oidc: cl.how === 'oidc' });
  const have = opened.get(name);
  const usable = (o) => o && Date.parse(o.expiresAt) > Date.now() + 10e3;
  if (!fresh && usable(have) && have.token === token) return pub(have);
  if (!fresh && !have && cl.how === 'direct') {
    try {
      const list = await signedIn(() => api('GET', '/v1/contexts'));
      const c = (list.contexts || []).find((x) => x.name === name && x.server === body.cluster.server && usable(x));
      if (c) {
        opened.set(name, { id: c.id, expiresAt: c.expiresAt, token });
        return pub(c);
      }
    } catch { /* opened anew */ }
  }
  let res;
  try {
    res = await signedIn(() => api('POST', '/v1/contexts', body));
  } catch (e) {
    throw Object.assign(new Error(e.message), { kind: KIND_OF[e.status] || 'unreachable', status: e.status });
  }
  if (have && have.id !== res.id) closeOnServer(have.id);
  opened.set(name, { id: res.id, expiresAt: res.expiresAt, token });
  return pub(res);
}

// reopen opens a context again after the proxy said it is gone, or the API
// server refused an OIDC token; null when that would not help.
async function reopen(name, why) {
  const w = whose(name);
  if (!w) return null;
  if (why === 'unauthorized' && classify(w.r).how !== 'oidc') return null;
  return open(name, { fresh: true, why });
}

async function close(name) {
  const o = opened.get(name);
  if (!o) return;
  opened.delete(name);
  await closeOnServer(o.id);
}

// endpoint is a context's cluster for a kubeconfig a flow makes (ADR
// 0011): its server and CA, which are public, and nothing of the user.
function endpoint(name) {
  locked();
  const w = whose(name);
  if (!w || !w.r.cluster) throw new Error(`There is no context ${name} in the account.`);
  const ca = w.r.cluster['certificate-authority-data'];
  return { server: w.ctx.server, caData: typeof ca === 'string' ? ca.replace(/\s+/g, '') : null, insecure: w.r.cluster['insecure-skip-tls-verify'] === true };
}

// --- the page's calls --------------------------------------------------------

const OPS = {
  status: async () => status(),
  contexts: async () => contexts(),
  signUp,
  signIn,
  unlock,
  signOut,
  changePassword,
  requestReset,
  confirmReset,
  confirmSignup,
  sync: async () => { await sync(); return status(); },
  sessions,
  endSession,
  deleteAccount,
  addText,
  removeSource,
  setPrefs,
  open,
  reopen,
  close,
  endpoint,
  oidcLoopback,
  oidcPaste,
  oidcCancel,
};

self.onmessage = async (e) => {
  const { id, op, args = [] } = e.data || {};
  try {
    const fn = OPS[op];
    if (!fn) throw new Error(`The vault worker has no ${op}.`);
    await initP;
    const value = await fn(...args);
    self.postMessage({ id, ok: true, value: value === undefined ? null : value });
  } catch (err) {
    self.postMessage({ id, ok: false, error: { message: (err && err.message) || String(err), code: (err && err.code) || null, kind: (err && err.kind) || null, status: (err && err.status) || null } });
  }
};

if (vaultChan) {
  vaultChan.onmessage = (e) => {
    const m = e.data || {};
    if (m.type === 'changed' && st.state === 'ready') sync().catch(() => {});
    else if (m.type === 'signedOut') forget({ keep: true });
    else if (m.type === 'unlocked' && st.state !== 'ready') initP = init();
  };
}

if (oidcChan) {
  oidcChan.onmessage = (e) => {
    const m = e.data || {};
    if (m.type !== 'callback' || typeof m.href !== 'string') return;
    onCallback(m.href, (r) => oidcChan.postMessage({ type: 'done', ...r }));
  };
}

// The vault follows other devices, and the session is checked: one that
// ended (expired, ended elsewhere) signs this browser out.
setInterval(() => { if (st.state === 'ready') sync().catch(() => {}); }, SYNC_MS);
setInterval(() => {
  if (st.state === 'signedOut') return;
  api('GET', '/v1/me').catch((e) => { if (e instanceof ApiError && e.status === 401) forget({ broadcast: true }); });
}, CHECK_MS);

initP = init();
