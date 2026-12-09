// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The vault worker (thatch-backend docs/spec.md §10, docs/web.md): a
// dedicated worker that does all key work in the browser. It derives the
// keys from the password, keeps the vault key, seals and opens the
// account's items, reads their kubeconfigs, signs in with kubelogin's
// OIDC provider, and opens contexts on the server (POST /v1/contexts)
// itself. It also keeps the contexts plugins hand the window
// (plugincontexts.js): kubeconfigs for the session and linked contexts. Its messages to the page carry names, ids, labels and public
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
import * as P from './plugincontexts.js';

const ORIGIN = self.location.origin;
const MAX_BLOB = 1024 * 1024;
const SYNC_MS = 2 * 60e3;
const CHECK_MS = 5 * 60e3;
const SIGN_IN_MS = 10 * 60e3;
const RETRY_MS = 20e3;
const BOUND_MS = 10e3;
const WEB_TTL = 12 * 3600e3;

const vaultChan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('thatch-vault') : null;
const oidcChan = typeof BroadcastChannel === 'function' ? new BroadcastChannel('thatch-oidc') : null;

const st = { state: 'signedOut', email: null, syncing: false, lastSync: null, error: null, reason: null };
// failed: st.error is a sync's or a check's that failed (the server could
// not be reached, or failed). It goes as soon as the server answers again
// (answered), and the worker asks it again until it does (again).
let failed = false;
let session = null; // { id, accountId, email, expiresAt }
// gen counts the sessions this worker held: forget() and ready() count it
// up, and a sync, write or open that started before drops its answer,
// which is another session's.
let gen = 0;
// checkedAt is when /v1/me last said the cookie holds this worker's
// session. Every tab shares the one cookie, and another may have signed
// in since (bound).
let checkedAt = 0;
// heard counts what the other tabs said of the session (signed in or out).
// An answer of /v1/me asked before the last of it may name the session
// the cookie held before: it counts as a look only while heard is what it
// was when asked (checkedHeard, fresh).
let heard = 0;
let checkedHeard = -1;
const mark = (h) => { checkedAt = Date.now(); checkedHeard = h; };
const fresh = () => checkedHeard === heard && Date.now() - checkedAt < BOUND_MS;
// owed is a sign-out the server has not heard of yet: { sessionId }.
let owed = null;
let vaultKey = null; // Uint8Array(32)
let since = 0; // the account's revision this worker has synced to
const items = new Map(); // id → { id, revision, item, error }
const opened = new Map(); // context name → { id, expiresAt, server, namespace, token }
const tokens = new Map(); // OIDC token key → tokens
const signingIn = new Map(); // OIDC token key → Promise of tokens
const discovered = new Map(); // issuer → discovery document
let pending = null; // the OIDC sign-in waiting for the person
let syncing = null;
// Contexts plugins added for this session (docs/web.md, "Plugins"):
// { id, kind: 'pasted', label, plugin, kubeconfig, prefs, expiresAt } and
// { id, kind: 'linked', name, plugin, recipe, prefs }, kept sealed with the
// session's key (keystore.saveKept); a linked context's credentials, by
// its id, in memory only: { r, until }.
let local = [];
const minted = new Map();
const LOCAL = 'plugin-contexts';

// --- events to the page -----------------------------------------------------

const live = () => [...items.values()].length;
const status = () => ({
  server: ORIGIN, email: st.email, state: st.state, syncing: st.syncing, lastSync: st.lastSync, error: st.error,
  reason: st.reason, notice: NOTICES[st.reason] || null,
  items: live(), canChangeServer: false,
});

// What the page says when this browser was signed out without the person
// asking here, by why.
const NOTICES = {
  ended: 'Your session ended: the password was changed, the account was reset or deleted, or the session was ended on another device. Sign in again.',
  expired: 'Your session expired: in a browser it lasts 12 hours. Sign in again.',
  deleted: 'The account was deleted.',
  reset: 'The account was reset: sign in with the new password.',
  pending: 'You are signed out in this browser, but the server could not be reached: it still holds the session and its open clusters until this browser reaches it again or the session expires.',
};
const emit = (event, value) => self.postMessage({ event, value });
const emitStatus = () => emit('status', status());
const emitContexts = () => emit('contexts', contexts());
// answered: the server answered a request; the error a failed sync or
// check left is gone.
function answered() {
  if (!failed) return;
  failed = false;
  st.error = null;
  emitStatus();
}

// --- the account's items ----------------------------------------------------

const ordered = () => [...items.values()].sort((a, b) => {
  const x = (a.item && a.item.createdAt) || '';
  const y = (b.item && b.item.createdAt) || '';
  return x < y ? -1 : x > y ? 1 : a.id < b.id ? -1 : 1;
});

const alive = (l) => !l.expiresAt || l.expiresAt * 1000 > Date.now();

function contexts() {
  const s = contextsState([
    ...ordered().map((e) => ({
      id: e.id,
      label: e.item ? e.item.label : 'A kubeconfig this account\'s key cannot open',
      kubeconfig: e.item ? e.item.kubeconfig : '',
      prefs: e.item ? e.item.prefs : {},
      error: e.error,
    })),
    ...local.filter((l) => l.kind === 'pasted' && alive(l)).map((l) => ({
      id: l.id, label: l.label, kubeconfig: l.kubeconfig, prefs: l.prefs, error: null,
      source: { id: `pasted:${l.id}`, kind: 'pasted', plugin: l.plugin, session: true, ...(l.expiresAt ? { expiresAt: l.expiresAt } : {}) },
    })),
  ]);
  // Linked contexts come after them (ADR 0011).
  for (const l of local.filter((x) => x.kind === 'linked')) {
    const id = `linked:${l.id}`;
    const taken = s.contexts.some((c) => c.name === l.name);
    const m = minted.get(l.id);
    const p = (l.prefs || {})[l.name] || {};
    if (!taken) {
      s.contexts.push({
        name: l.name, cluster: m ? m.r.clusterName : l.name, server: m ? m.r.cluster.server : '', user: l.recipe.badge || 'linked',
        namespace: m ? m.r.namespace : null, exec: false, execCommand: null, source: id,
        linked: { id: l.id, from: l.recipe.source, plugin: l.plugin, badge: l.recipe.badge },
        readOnly: !!p.readOnly, color: typeof p.color === 'string' && p.color ? p.color : null, oidcIssuer: null, unavailable: null,
      });
    }
    s.sources.push({ id, kind: 'linked', path: null, label: l.name, error: taken ? 'A context of this name is there already.' : null,
      contexts: taken ? 0 : 1, plugin: l.plugin, session: true });
  }
  return s;
}

// loadLocal reads the contexts plugins added for this session, as this
// browser keeps them.
async function loadLocal() {
  const kept = await keystore.loadKept(LOCAL).catch(() => null);
  local = Array.isArray(kept) ? kept.filter(alive) : local.filter(alive);
}

async function saveLocal() {
  local = local.filter(alive);
  await keystore.saveKept(LOCAL, local).catch(() => false);
  if (vaultChan) vaultChan.postMessage({ type: 'local' });
  emitContexts();
}

// accept takes an item as the server has it, opened with the vault key;
// not when the session changed meanwhile (g).
async function accept(id, revision, blobB64, g = gen) {
  if (!C.isItemId(id)) return;
  let item = null;
  let error = null;
  try {
    item = await C.openItemJson(vaultKey, id, C.fromB64(blobB64));
  } catch (e) {
    error = e.code === 'itemJson' ? 'It was written by a newer Thatch: update this page.' : 'It cannot be opened with this account\'s key.';
  }
  if (g !== gen) return;
  items.set(id, { id, revision, item, error });
}

// whose is where a context the window lists comes from: the account's
// item ({ entry }), or a kubeconfig or linked context a plugin added for
// the session ({ local }); r is the context resolved in its kubeconfig (a
// linked one has none until its credentials are fetched).
function whose(name) {
  const s = contexts();
  const c = s.contexts.find((x) => x.name === name);
  if (!c) return null;
  if (c.source.startsWith('account:')) {
    const e = items.get(c.source.slice('account:'.length));
    if (!e || !e.item) return null;
    return { kind: 'account', entry: e, ctx: c, r: resolve(parseKubeconfig(e.item.kubeconfig), name) };
  }
  const l = local.find((x) => `${x.kind}:${x.id}` === c.source);
  if (!l) return null;
  if (l.kind === 'linked') return { kind: 'linked', local: l, ctx: c, r: null };
  return { kind: 'pasted', local: l, ctx: c, r: resolve(parseKubeconfig(l.kubeconfig), name) };
}

const NOT_READY = { locked: 'The account is locked: type your password.', offline: 'The server cannot be reached.' };

function locked() {
  if (st.state !== 'ready' || !vaultKey) throw Object.assign(new Error(NOT_READY[st.state] || 'You are not signed in.'), { kind: 'config' });
}

// endedWhy is why a session the server no longer knows ended, as far as
// this browser can tell: its time was up, or it was ended.
function endedWhy(s) {
  if (!s) return null;
  const end = s.expiresAt ? Date.parse(s.expiresAt) : s.createdAt ? s.createdAt + WEB_TTL : NaN;
  return Number.isFinite(end) && end <= Date.now() + 60e3 ? 'expired' : 'ended';
}

// signedIn wraps a call that needs the session: a 401 means it ended.
async function signedIn(fn) {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      const why = endedWhy(session) || 'ended';
      await forget({ broadcast: true, reason: why });
      e.message = NOTICES[why];
    }
    throw e;
  }
}

const switched = () => Object.assign(new Error('This browser was signed in again, in another tab: try again.'), { kind: 'config' });

// bound makes sure the cookie still holds this worker's session before the
// vault is read or written, or the server gets a context's credentials:
// the tabs share one cookie, and another tab may have signed in since.
// Then this worker takes that session (adopt) and the call fails.
async function bound() {
  if (fresh()) return;
  const g = gen;
  const h = heard;
  const me = await signedIn(() => api('GET', '/v1/me'));
  if (g !== gen) throw switched();
  // Another tab signed in or out meanwhile: asked again.
  if (h !== heard) return bound();
  if (!isOurs(me)) {
    await adopt(me, h);
    throw switched();
  }
  mark(h);
}

async function sync() {
  locked();
  if (syncing) return syncing;
  const g = gen;
  const run = (async () => {
    st.syncing = true;
    emitStatus();
    try {
      await bound();
      let full = since === 0;
      let r = await signedIn(() => api('GET', `/v1/vault?since=${since}`));
      // The account's revision went below this worker's: the vault was
      // replaced (the server's database put back from a backup), and what
      // was written since then may have revisions this worker passed. It is
      // read again, whole.
      if (!full && (Number(r.revision) || 0) < since) {
        full = true;
        r = await signedIn(() => api('GET', '/v1/vault?since=0'));
      }
      if (g !== gen) return status();
      const before = full ? new Set(items.keys()) : null;
      const seen = new Set();
      for (const it of r.items || []) {
        seen.add(it.id);
        if (it.deleted) items.delete(it.id);
        else if (it.blob) await accept(it.id, it.revision, it.blob, g);
        if (g !== gen) return status();
      }
      if (before) for (const id of before) if (!seen.has(id)) items.delete(id);
      since = full ? Number(r.revision) || 0 : Math.max(since, Number(r.revision) || 0);
      st.lastSync = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      st.error = null;
      failed = false;
    } catch (e) {
      if (g === gen) { st.error = e.message; failed = true; }
      throw e;
    } finally {
      if (syncing === run) syncing = null;
      if (g === gen) {
        st.syncing = false;
        emitStatus();
        emitContexts();
      }
    }
    return status();
  })();
  syncing = run;
  return run;
}

// write seals an item and puts it; a conflict comes back as an ApiError
// with its current { revision, blob, deleted }.
async function write(id, item, baseRevision) {
  const g = gen;
  await bound();
  if (g !== gen) throw switched();
  const blob = await C.sealItemJson(vaultKey, id, item);
  if (blob.length > MAX_BLOB) throw new Error('This kubeconfig is larger than 1 MiB, the most an account keeps.');
  const r = await signedIn(() => api('PUT', `/v1/vault/items/${id}`, { blob: C.toB64(blob), baseRevision }));
  if (g !== gen) throw switched();
  items.set(id, { id, revision: r.revision, item, error: null });
  answered();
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

// closeGone closes on the server the open contexts the window no longer
// lists.
function closeGone() {
  const names = new Set(contexts().contexts.map((c) => c.name));
  for (const [name, o] of opened) if (!names.has(name)) { opened.delete(name); closeOnServer(o.id); }
}

async function removeSource(source) {
  locked();
  const s = String(source || '');
  if (/^(pasted|linked):/.test(s)) {
    const before = local.length;
    local = local.filter((l) => `${l.kind}:${l.id}` !== s);
    if (local.length === before) throw new Error('This context is not here any more.');
    minted.delete(s.replace(/^linked:/, ''));
    closeGone();
    await saveLocal();
    return contexts();
  }
  const id = s.replace(/^account:/, '');
  const e = items.get(id);
  if (!e) throw new Error('This kubeconfig is not in the account.');
  await bound();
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
  closeGone();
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
    // Not read-only is no key at all, as the desktop writes it.
    if (prefs && 'readOnly' in prefs) { if (prefs.readOnly) p.readOnly = true; else delete p.readOnly; }
    if (prefs && 'color' in prefs) { if (prefs.color) p.color = String(prefs.color); else delete p.color; }
    // and a context with no preferences left has no entry, as there.
    if (Object.keys(p).length) all[name] = p;
    else delete all[name];
    return { ...item, prefs: all };
  };
  if (w.kind !== 'account') {
    // A plugin's context for the session keeps its preferences with it.
    Object.assign(w.local, apply(w.local));
    await saveLocal();
    return contexts();
  }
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
// in this browser. reason says why, to the person (NOTICES); quiet tells
// the page nothing, for a session that another takes over at once.
async function forget({ broadcast = false, keep = false, reason = null, quiet = false, endedId = null } = {}) {
  const ended = (session && session.id) || endedId;
  gen += 1;
  syncing = null;
  checkedAt = 0;
  if (vaultKey) C.wipe(vaultKey);
  vaultKey = null;
  session = null;
  items.clear();
  opened.clear();
  tokens.clear();
  local = [];
  minted.clear();
  since = 0;
  if (pending) { pending.reject(Object.assign(new Error('You were signed out.'), { kind: 'exec' })); pending = null; emit('oidc', null); }
  st.state = 'signedOut';
  st.email = null;
  st.syncing = false;
  st.lastSync = null;
  st.error = null;
  failed = false;
  st.reason = NOTICES[reason] ? reason : null;
  if (!keep) await keystore.clear().catch(() => {});
  if (broadcast && vaultChan) vaultChan.postMessage({ type: 'signedOut', session: ended || null, reason });
  if (quiet) return;
  emitStatus();
  emitContexts();
}

// ready starts a session with its vault key: the vault is read from the
// start, whatever the worker held before.
async function ready(sess, vk, h = heard) {
  gen += 1;
  syncing = null;
  items.clear();
  opened.clear();
  since = 0;
  session = sess;
  if (vaultKey && vaultKey !== vk) C.wipe(vaultKey);
  vaultKey = vk;
  mark(h);
  st.state = 'ready';
  st.email = sess.email;
  st.error = null;
  failed = false;
  st.reason = null;
  emitStatus();
  await loadLocal();
  await sync().catch(() => {});
}

const sessionOf = (me) => ({ id: me.session.id, accountId: me.account.id, email: me.account.email, expiresAt: me.session.expiresAt || null });
const isOurs = (me) => !!session && me.session.id === session.id && me.account.id === session.accountId;

// adopt binds this worker to the session the cookie holds (/v1/me). A
// session that is not the one it held (another tab signed in, to this
// account or another) drops what it held first: the vault key, the items
// and the cursor belong to that one. h is heard when /v1/me was asked.
async function adopt(me, h) {
  if (isOurs(me) && (st.state === 'ready' || st.state === 'locked')) {
    session.expiresAt = me.session.expiresAt || session.expiresAt;
    mark(h);
    answered();
    return;
  }
  const sess = sessionOf(me);
  if (session || vaultKey) await forget({ keep: true, quiet: true });
  const kept = await keystore.load(sess.id).catch(() => null);
  if (kept) {
    await ready(sess, kept.vaultKey, h);
    return;
  }
  gen += 1;
  session = sess;
  mark(h);
  st.state = 'locked';
  st.email = sess.email;
  st.error = null;
  failed = false;
  st.reason = null;
  emitStatus();
  emitContexts();
}

// offline: /v1/me failed, not with a 401 (no network, or the server
// failed). The person may well be signed in still: the page says the
// server cannot be reached and tries again, instead of asking for the
// password.
async function offline(e) {
  const kept = await keystore.peek().catch(() => null);
  st.state = 'offline';
  st.email = (kept && kept.email) || null;
  st.syncing = false;
  st.error = e.message;
  emitStatus();
}

// flushSignOut tells the server of a sign-out it has not heard of; false
// while it cannot be reached. Only the session that was signed out is
// ended: when the cookie holds another by now, that one stays.
let flushing = null;
function flushSignOut() {
  if (flushing) return flushing;
  flushing = (async () => {
    const p = (await keystore.pendingSignOut().catch(() => null)) || owed;
    if (!p) return true;
    try {
      const me = await api('GET', '/v1/me');
      if (!p.sessionId || me.session.id === p.sessionId) await api('POST', '/v1/signout', {});
      else await api('DELETE', `/v1/sessions/${encodeURIComponent(p.sessionId)}`).catch(() => {});
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 401) return false;
    }
    owed = null;
    await keystore.signedOutThere().catch(() => {});
    if (st.reason === 'pending') { st.reason = null; emitStatus(); }
    return true;
  })().finally(() => { flushing = null; });
  return flushing;
}

// check asks the server whose session the cookie holds, and follows it:
// at the start, when another tab signed in or out, and every few minutes.
// strict: a server that cannot be reached signs this worker out too (a
// tab of an older Thatch said it signed out, and not which session).
// A check on its way that was asked before another tab last said
// something (heard), or is not strict when one should be, is followed by
// one of its own.
let checking = null; // { p, heard, strict }
function check(opts = {}) {
  if (checking && checking.heard === heard && (checking.strict || !opts.strict)) return checking.p;
  const before = checking && checking.p.catch(() => {});
  const c = { heard, strict: !!opts.strict, p: null };
  c.p = (before ? before.then(() => runCheck(opts)) : runCheck(opts)).finally(() => { if (checking === c) checking = null; });
  checking = c;
  return c.p;
}

async function runCheck({ strict = false } = {}) {
  try {
    if (!(await flushSignOut())) {
      // Signed out here, and the server has not heard of it yet: nobody
      // is shown as signed in.
      if (st.state !== 'signedOut') await forget({ keep: true, reason: 'pending' });
      else if (st.reason !== 'pending') { st.reason = 'pending'; emitStatus(); }
      return status();
    }
    const h = heard;
    await adopt(await api('GET', '/v1/me'), h);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      // The session ended: the page says why, when this browser held one.
      const had = session || await keystore.peek().catch(() => null);
      await forget({ broadcast: true, reason: endedWhy(had), endedId: had && had.sessionId });
    } else if (strict) {
      await forget({ keep: true });
    } else if (st.state === 'ready' || st.state === 'locked') {
      // A tab that is open stays so; its next call says what failed.
      st.error = e.message;
      failed = true;
      emitStatus();
    } else {
      await offline(e);
    }
  }
  return status();
}

let initP = null;
const init = () => check();

// settleOwed: after a sign-in the cookie holds the new session, so the one
// signed out before, which the server had not heard of, cannot be used
// from this browser any more. It is ended as far as the new session may
// (the same account's), and is not owed any longer.
async function settleOwed() {
  const p = (await keystore.pendingSignOut().catch(() => null)) || owed;
  if (!p) return;
  owed = null;
  await keystore.signedOutThere().catch(() => {});
  if (p.sessionId) api('DELETE', `/v1/sessions/${encodeURIComponent(p.sessionId)}`).catch(() => {});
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
  // A sign-out the server has not heard of goes first.
  await flushSignOut();
  const k = await derived(e, password);
  try {
    const r = await api('POST', '/v1/signin', { email: e, authKey: C.toB64(k.authKey), client: 'web', device: device() });
    await settleOwed();
    const vk = await C.openVaultKey(k.wrapKey, C.fromB64(r.sealedVaultKey));
    const sess = { id: r.session.id, accountId: r.account.id, email: r.account.email, expiresAt: (r.session && r.session.expiresAt) || null };
    const kept = await keystore.keep({ sessionId: sess.id, accountId: sess.accountId, email: sess.email }, vk).then(() => true, () => false);
    await ready(sess, vk);
    if (!kept) {
      st.error = 'This browser keeps no keys (a private window?): a reload asks for the password again.';
      emitStatus();
    }
    if (vaultChan) vaultChan.postMessage({ type: 'unlocked', session: sess.id });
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

// signOut ends the session on the server, and here. When the server
// cannot be reached (or fails), this browser forgets the account anyway,
// says that the server has not heard of it, and tells it as soon as it can
// (flushSignOut): the cookie is HttpOnly, so only the server's answer
// deletes it, and the server ends the session's open contexts.
async function signOut() {
  const was = session && session.id;
  try {
    await api('POST', '/v1/signout', {});
  } catch (e) {
    if (!(e instanceof ApiError && e.status === 401)) {
      for (const o of opened.values()) closeOnServer(o.id);
      owed = { sessionId: was || null };
      await keystore.markSignOut(was).catch(() => {});
      await forget({ broadcast: true, reason: 'pending' });
      return status();
    }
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
    // A wrong password is a 403; a 401 is a session that ended.
    if (e instanceof ApiError && e.status === 403) e.message = 'The current password is not right.';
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
  await forget({ broadcast: true, reason: 'reset' });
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
    if (e instanceof ApiError && e.status === 403) e.message = 'The password is not right.';
    throw e;
  } finally {
    C.wipe(k.authKey, k.wrapKey);
  }
  await forget({ broadcast: true, reason: 'deleted' });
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
      const why = endedWhy(session) || 'ended';
      await forget({ broadcast: true, reason: why });
      throw Object.assign(new Error(NOTICES[why]), { kind: 'exec' });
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
  // The issuer lets the server check the endpoint against the provider's
  // discovery document, also when its own memory of it is gone.
  const body = { issuer: p.params.issuer, tokenEndpoint: p.meta.token_endpoint, clientId: p.params.clientId, code, redirectUri: p.redirectUri };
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
  const body = { issuer: params.issuer, tokenEndpoint: meta.token_endpoint, clientId: params.clientId, grantType: 'refresh_token', refreshToken: had.refreshToken };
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

const KIND_OF = { 400: 'config', 403: 'unreachable', 404: 'config', 409: 'unreachable', 429: 'limited', 502: 'unreachable', 503: 'unreachable', 504: 'unreachable' };

// openFailed is a failed POST /v1/contexts as the window takes it: what
// the server could not reach (a name that does not resolve: 502; an
// address it may not connect to: 403) is not the kubeconfig's fault. A
// 429 is a limit of the server's (connect.js tells 'busy' from 'limited').
const openFailed = (e) => Object.assign(new Error(e.message), { kind: KIND_OF[e.status] || 'unreachable', status: e.status });

// opening sends a context's credentials to the server, as the session
// this worker holds; a context opened as one it no longer holds is closed.
async function opening(body) {
  const g = gen;
  await bound();
  let res;
  try {
    res = await signedIn(() => api('POST', '/v1/contexts', body));
  } catch (e) {
    throw openFailed(e);
  }
  if (g !== gen) {
    closeOnServer(res.id);
    throw switched();
  }
  return res;
}

// open opens a context on the server and returns its id and public facts.
// A context this session has open already (this tab's, another tab's, a
// reloaded page's) is used again, unless fresh. why 'unauthorized' renews
// an OIDC sign-in.
async function open(name, { fresh = false, why = null, depth = 0 } = {}) {
  locked();
  const w = whose(name);
  if (!w) throw Object.assign(new Error(`There is no context ${name} in the account.`), { kind: 'config' });
  if (w.kind === 'linked') return openLinked(w, { fresh, why, depth });
  const cl = classify(w.r);
  let token = null;
  if (cl.how === 'oidc') token = (await bearerOf(cl.oidc, { force: why === 'unauthorized' })).token;
  const body = contextRequest(w.r, { token });
  const pub = (o) => ({ id: o.id, expiresAt: o.expiresAt, server: body.cluster.server, namespace: w.r.namespace, oidc: cl.how === 'oidc' });
  const have = opened.get(name);
  const usable = (o) => o && Date.parse(o.expiresAt) > Date.now() + 10e3;
  if (!fresh && usable(have) && have.token === token) return pub(have);
  if (!fresh && !have && cl.how === 'direct') {
    await bound();
    try {
      const list = await signedIn(() => api('GET', '/v1/contexts'));
      const c = (list.contexts || []).find((x) => x.name === name && x.server === body.cluster.server && usable(x));
      if (c) {
        opened.set(name, { id: c.id, expiresAt: c.expiresAt, token });
        return pub(c);
      }
    } catch { /* opened anew */ }
  }
  const res = await opening(body);
  if (have && have.id !== res.id) closeOnServer(have.id);
  opened.set(name, { id: res.id, expiresAt: res.expiresAt, token });
  return pub(res);
}

// reopen opens a context again after the proxy said it is gone, or the API
// server refused an OIDC token; null when that would not help.
async function reopen(name, why) {
  const w = whose(name);
  if (!w) return null;
  if (why === 'unauthorized' && w.kind !== 'linked' && classify(w.r).how !== 'oidc') return null;
  return open(name, { fresh: true, why });
}

// --- contexts a plugin hands the window (ADR 0011; docs/web.md) -------------

// describePlugin tells the window what a kubeconfig a plugin hands it
// holds, for the person's dialog; no secret comes back.
function describePlugin(text) {
  return P.describe(String(text || ''), st.state === 'ready' ? contexts().contexts.map((c) => c.name) : []);
}

// The longest a plugin's kubeconfig for the session is said to last.
const MAX_TTL = 30 * 24 * 3600;

// pluginAdd adds a kubeconfig a plugin handed the window, once the person
// confirmed it there (the page checked the plugin's grant): kept in the
// account, sealed, as any kubeconfig; or with session, for this session
// only, sealed with its key in this browser, and gone after ttl seconds.
async function pluginAdd(plugin, text, { name = '', session: forSession = true, ttl } = {}) {
  locked();
  const d = describePlugin(text);
  if (d.problem) throw new Error(d.problem);
  if (!d.contexts.length) throw new Error('The kubeconfig has no context.');
  const kubeconfig = P.renamed(String(text), d);
  const label = (String(name || '').trim() || `From ${plugin}`).slice(0, 200);
  if (!forSession) {
    await addText(kubeconfig, label);
  } else {
    const secs = Number.isFinite(ttl) && ttl > 0 ? Math.min(Math.round(ttl), MAX_TTL) : null;
    local.push({ id: crypto.randomUUID(), kind: 'pasted', plugin: String(plugin), label, kubeconfig, prefs: {},
      expiresAt: secs ? Math.round(Date.now() / 1000) + secs : null });
    await saveLocal();
  }
  return { state: contexts(), contexts: d.contexts.map((c) => c.name) };
}

// pluginLink keeps a linked context's recipe, once the person confirmed
// it (the page checked the plugin's contexts.link): its source is the
// calling tab's context. One with the same source and path existed.
async function pluginLink(plugin, source, a) {
  locked();
  const recipe = P.linkedRecipe(String(source || ''), a);
  if (!whose(recipe.source)) throw new Error(`There is no context ${recipe.source}.`);
  const had = local.find((l) => l.kind === 'linked' && l.recipe.source === recipe.source && l.recipe.path === recipe.path);
  if (had) return { name: had.name, existed: true, state: contexts() };
  if (contexts().contexts.some((c) => c.name === recipe.fullName)) throw new Error(`There is a context ${recipe.fullName} already.`);
  const { fullName, ...r } = recipe;
  local.push({ id: crypto.randomUUID(), kind: 'linked', plugin: String(plugin), name: fullName, recipe: r, prefs: {} });
  await saveLocal();
  return { name: fullName, existed: false, state: contexts() };
}

// kubePost makes a linked context's request through its source's open
// context on the server's proxy: { status, text, gone } (gone: the server
// has forgotten the context).
async function kubePost(id, path, body) {
  let res;
  try {
    res = await fetch(`/kube/${encodeURIComponent(id)}${path}`, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: { 'X-Thatch': '1', Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
  } catch {
    throw Object.assign(new Error('The server cannot be reached.'), { kind: 'unreachable' });
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* not JSON */ }
  const own = data && typeof data.error === 'string' && !data.kind;
  return { status: res.status, text, data, gone: res.status === 404 && own };
}

// mint gets a linked context's credentials: its recipe's POST through its
// source, and the kubeconfig in the answer. They stay in memory.
async function mint(l, depth) {
  if (depth > 3) throw Object.assign(new Error('Linked contexts lead back to themselves.'), { kind: 'config' });
  const { source, path, body } = l.recipe;
  let src = await open(source, { depth: depth + 1 });
  let r = await kubePost(src.id, path, body);
  if (r.gone) {
    src = await open(source, { fresh: true, why: 'gone', depth: depth + 1 });
    r = await kubePost(src.id, path, body);
  }
  if (r.status < 200 || r.status >= 300) {
    const why = (r.data && r.data.message) || `HTTP ${r.status}`;
    throw Object.assign(new Error(`${source} did not give the credentials of ${l.name}: ${why}`), { kind: r.status === 401 || r.status === 403 ? 'unauthorized' : 'unreachable', status: r.status });
  }
  let m;
  try {
    m = P.kubeconfigOf(r.data, l.recipe);
  } catch (e) {
    throw Object.assign(new Error(`${l.name}: ${e.message}`), { kind: 'config' });
  }
  minted.set(l.id, m);
  emitContexts();
  return m;
}

// openLinked opens a linked context: with the credentials it has, while
// they last more than a minute, else with new ones.
async function openLinked(w, { fresh, why, depth }) {
  const l = w.local;
  const name = l.name;
  let m = minted.get(l.id);
  const have = opened.get(name);
  const usable = (o) => o && Date.parse(o.expiresAt) > Date.now() + 10e3;
  const lasting = (x) => x && x.until > Date.now() + 60e3;
  const pub = (o, x) => ({ id: o.id, expiresAt: o.expiresAt, server: x.r.cluster.server, namespace: x.r.namespace, oidc: false });
  if (!fresh && usable(have) && lasting(m) && have.minted === m) return pub(have, m);
  if (!lasting(m) || why === 'unauthorized') m = await mint(l, depth);
  const body = { ...contextRequest(m.r), name };
  const res = await opening(body);
  if (have && have.id !== res.id) closeOnServer(have.id);
  opened.set(name, { id: res.id, expiresAt: res.expiresAt, token: null, minted: m });
  return pub(res, m);
}

async function close(name) {
  const o = opened.get(name);
  if (!o) return;
  opened.delete(name);
  await closeOnServer(o.id);
}

// endpoint is a context's cluster for a kubeconfig a flow makes (ADR
// 0011): its server and CA, which are public, and nothing of the user.
async function endpoint(name) {
  locked();
  const w = whose(name);
  let r = w && w.r;
  if (w && w.kind === 'linked') r = (minted.get(w.local.id) || await mint(w.local, 0)).r;
  if (!r || !r.cluster) throw new Error(`There is no context ${name} in the account.`);
  const ca = r.cluster['certificate-authority-data'];
  return { server: r.cluster.server, caData: typeof ca === 'string' ? ca.replace(/\s+/g, '') : null, insecure: r.cluster['insecure-skip-tls-verify'] === true };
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
  // retry asks the server again, after it could not be reached.
  retry: async () => { initP = check(); return initP; },
  // online: the page heard the connection come back (a dedicated worker
  // does not get the event in every browser).
  online: async () => { again(); },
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
  describePlugin: async (text) => describePlugin(text),
  pluginAdd,
  pluginLink,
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
    else if (m.type === 'signedOut') {
      heard += 1;
      if (st.state === 'signedOut') return;
      // A tab of an older Thatch says not which session ended.
      if (!('session' in m)) check({ strict: true });
      else if (m.session && session && m.session === session.id) forget({ keep: true, reason: m.reason || null });
      else check();
    } else if (m.type === 'unlocked') {
      // Signed in in another tab: the cookie holds that session now, even
      // when this tab is open with another.
      if (!(m.session && session && m.session === session.id)) {
        heard += 1;
        initP = check();
      }
    } else if (m.type === 'local' && st.state === 'ready') loadLocal().then(() => { closeGone(); emitContexts(); }, () => {});
  };
}

// A plugin's kubeconfig for the session goes at the end of its ttl.
setInterval(() => {
  if (local.some((l) => !alive(l))) {
    local = local.filter(alive);
    closeGone();
    emitContexts();
  }
}, 30e3);

if (oidcChan) {
  oidcChan.onmessage = (e) => {
    const m = e.data || {};
    if (m.type !== 'callback' || typeof m.href !== 'string') return;
    onCallback(m.href, (r) => oidcChan.postMessage({ type: 'done', ...r }));
  };
}

// The vault follows other devices, and the session is checked: one that
// ended (expired, ended elsewhere) signs this browser out, and one another
// tab signed in is taken over. While the server cannot be reached, it is
// asked again, and so is a sign-out it has not heard of.
setInterval(() => { if (st.state === 'ready') sync().catch(() => {}); }, SYNC_MS);
setInterval(() => { if (st.state !== 'signedOut' && st.state !== 'offline') check(); }, CHECK_MS);
const again = () => {
  if (st.state === 'offline') initP = check();
  else if (st.state === 'signedOut' && (owed || st.reason === 'pending')) flushSignOut();
  else if (failed && st.state === 'ready') sync().catch(() => {});
  else if (failed && st.state === 'locked') check();
};
setInterval(again, RETRY_MS);
if (typeof self.addEventListener === 'function') self.addEventListener('online', again);

initP = init();
