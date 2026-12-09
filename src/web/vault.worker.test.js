// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The vault worker against a server in memory: the session it holds and
// the browser's cookie, which every tab shares; a sync that a sign-out
// overtakes; a vault put back to a lower revision; a sign-out the server
// does not hear of; a start without the server. The worker runs in this
// thread: self is globalThis, the other tabs are a BroadcastChannel of the
// test's, and the keystore (IndexedDB) and the password's derivation are
// stand-ins.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as C from '../account/crypto.js';

const ks = vi.hoisted(() => ({ current: null, signout: null }));

vi.mock('./keystore.js', () => ({
  keep: async ({ sessionId, accountId, email }, vk) => { ks.current = { sessionId, accountId, email, createdAt: Date.now(), vk: new Uint8Array(vk) }; },
  load: async (id) => {
    if (!ks.current || ks.current.sessionId !== id) { ks.current = null; return null; }
    return { vaultKey: new Uint8Array(ks.current.vk), email: ks.current.email, accountId: ks.current.accountId, createdAt: ks.current.createdAt };
  },
  peek: async () => (ks.current ? { sessionId: ks.current.sessionId, email: ks.current.email, createdAt: ks.current.createdAt } : null),
  clear: async () => { ks.current = null; },
  markSignOut: async (sessionId) => { ks.signout = { sessionId, at: Date.now() }; },
  pendingSignOut: async () => ks.signout,
  signedOutThere: async () => { ks.signout = null; },
  loadTokens: async () => null,
  saveTokens: async () => false,
  dropTokens: async () => {},
  loadKept: async () => null,
  saveKept: async () => false,
}));

// The password's keys: Argon2id at the account's parameters is slow, and
// not what is tested here. The "sealed" vault key is the vault key.
vi.mock('../account/crypto.js', async (orig) => ({
  ...(await orig()),
  derive: async () => ({ authKey: new Uint8Array(32).fill(1), wrapKey: new Uint8Array(32).fill(2) }),
  openVaultKey: async (_, sealed) => new Uint8Array(sealed),
}));

const KC = (server = 'https://kubernetes.example.invalid', name = 'one') => `apiVersion: v1
kind: Config
current-context: ${name}
clusters:
- name: c
  cluster: { server: '${server}' }
users:
- name: u
  user: { token: secret-token }
contexts:
- name: ${name}
  context: { cluster: c, user: u }
`;

// --- the server --------------------------------------------------------------

function makeServer() {
  const accounts = new Map();
  const sessions = new Map();
  const srv = {
    cookie: null, down: false, log: [], contextsOpened: [], hold: null, failOpen: null, wrongPassword: false,
    account(email) {
      const a = { id: `acc-${email}`, email, vk: C.newVaultKey(), items: new Map(), revision: 0 };
      accounts.set(email, a);
      return a;
    },
    session(a, { id = `s-${sessions.size + 1}-${a.email}`, expiresAt = new Date(Date.now() + 12 * 3600e3).toISOString() } = {}) {
      sessions.set(id, { account: a, expiresAt });
      return id;
    },
    sessions,
    async put(a, id, item) {
      a.revision += 1;
      a.items.set(id, { revision: a.revision, blob: C.toB64(await C.sealItemJson(a.vk, id, item)), deleted: false });
    },
  };
  const json = (status, body) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const who = () => {
    const s = srv.cookie && sessions.get(srv.cookie);
    return s ? { id: srv.cookie, ...s } : null;
  };
  srv.fetch = async (path, opts = {}) => {
    const method = opts.method || 'GET';
    srv.log.push(`${method} ${path}`);
    if (srv.down) throw new TypeError('Failed to fetch');
    const url = new URL(path, 'https://cloud.test');
    const body = opts.body ? JSON.parse(opts.body) : null;
    if (method === 'POST' && url.pathname === '/v1/prelogin') return json(200, { salt: C.toB64(new Uint8Array(16)), params: C.DEFAULT_PARAMS });
    if (method === 'POST' && url.pathname === '/v1/signin') {
      const a = accounts.get(body.email);
      if (!a) return json(401, { error: 'unauthorized', message: 'Wrong.' });
      const id = srv.session(a);
      srv.cookie = id;
      return json(200, { account: { id: a.id, email: a.email }, sealedVaultKey: C.toB64(a.vk), session: { id, expiresAt: sessions.get(id).expiresAt } });
    }
    const s = who();
    if (!s) return json(401, { error: 'unauthorized', message: 'Sign in first.' });
    const a = s.account;
    if (method === 'GET' && url.pathname === '/v1/me') {
      // The answer is the cookie's when asked, however late it arrives.
      const me = { account: { id: a.id, email: a.email }, session: { id: s.id, client: 'web', expiresAt: s.expiresAt } };
      if (srv.holdMe) await srv.holdMe;
      return json(200, me);
    }
    if (method === 'POST' && url.pathname === '/v1/signout') { sessions.delete(s.id); srv.cookie = null; return json(204, null); }
    if (method === 'DELETE' && url.pathname.startsWith('/v1/sessions/')) { sessions.delete(decodeURIComponent(url.pathname.split('/').pop())); return json(204, null); }
    // A wrong password is the server's 403 (spec §3), not a 401.
    const wrong = () => json(403, { error: 'forbidden', message: 'The password is wrong.' });
    if (method === 'POST' && url.pathname === '/v1/password') return srv.wrongPassword ? wrong() : json(204, null);
    if (method === 'DELETE' && url.pathname === '/v1/account' && srv.wrongPassword) return wrong();
    if (method === 'DELETE' && url.pathname === '/v1/account') {
      for (const [id, x] of sessions) if (x.account === a) sessions.delete(id);
      accounts.delete(a.email);
      return json(204, null);
    }
    if (method === 'GET' && url.pathname === '/v1/vault') {
      if (srv.hold) await srv.hold;
      const since = Number(url.searchParams.get('since')) || 0;
      const items = [...a.items].filter(([, it]) => it.revision > since).map(([id, it]) => ({ id, ...it }));
      return json(200, { revision: a.revision, items });
    }
    if (method === 'PUT' && url.pathname.startsWith('/v1/vault/items/')) {
      const id = url.pathname.split('/').pop();
      a.revision += 1;
      a.items.set(id, { revision: a.revision, blob: body.blob, deleted: false });
      return json(200, { revision: a.revision });
    }
    if (method === 'GET' && url.pathname === '/v1/contexts') return json(200, { contexts: [] });
    if (method === 'POST' && url.pathname === '/v1/contexts') {
      if (srv.failOpen) return json(...srv.failOpen);
      srv.contextsOpened.push({ account: a.email, session: s.id, body });
      return json(201, { id: `ctx-${srv.contextsOpened.length}`, expiresAt: new Date(Date.now() + 3600e3).toISOString() });
    }
    if (method === 'DELETE' && url.pathname.startsWith('/v1/contexts/')) return json(204, null);
    return json(404, { error: 'not_found', message: 'Not found.' });
  };
  return srv;
}

// --- the other tabs: a BroadcastChannel of this test's ----------------------

let channels = [];
class FakeChannel {
  constructor(name) { this.name = name; this.onmessage = null; channels.push(this); }
  postMessage(m) {
    if (this.dead) return;
    const data = structuredClone(m);
    for (const c of channels) {
      if (c !== this && c.name === this.name) setTimeout(() => { if (!c.dead && !this.dead && c.onmessage) c.onmessage({ data }); }, 0);
    }
  }
  close() { this.dead = true; }
}

// --- the worker --------------------------------------------------------------

let srv;
let outbox;
let tab; // the other tab's end of thatch-vault
const heard = []; // what the worker told the other tabs

const until = async (fn, what = 'the condition') => {
  for (let i = 0; i < 400; i++) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
};

async function boot() {
  vi.resetModules();
  await import('./vault.worker.js');
  const handler = globalThis.onmessage;
  let seq = 0;
  const call = (op, ...args) => new Promise((resolve, reject) => {
    const id = `${++seq}`;
    replies.set(id, { resolve, reject });
    handler({ data: { id, op, args } });
  });
  const status = () => call('status');
  await status();
  return { call, status };
}
const replies = new Map();

// What a worker of an earlier test still does after it is left lands
// here too, and is dropped.
globalThis.self = globalThis;
globalThis.location = { origin: 'https://cloud.test' };
globalThis.postMessage = (m) => {
  const r = m && m.id && replies.get(m.id);
  if (r) {
    replies.delete(m.id);
    if (m.ok) r.resolve(m.value);
    else r.reject(Object.assign(new Error(m.error.message), m.error));
  } else outbox.push(m);
};

beforeEach(() => {
  for (const c of channels) c.dead = true;
  channels = [];
  heard.length = 0;
  ks.current = null;
  ks.signout = null;
  srv = makeServer();
  outbox = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-09T10:00:00Z'));
  vi.stubGlobal('BroadcastChannel', FakeChannel);
  vi.stubGlobal('fetch', (p, o) => srv.fetch(p, o));
  tab = new FakeChannel('thatch-vault');
  tab.onmessage = (e) => heard.push(e.data);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// signedInAs makes the browser's cookie a session of a, with its vault key
// kept, as a tab that signed in leaves it.
function signedInAs(a, opts) {
  const id = srv.session(a, opts);
  srv.cookie = id;
  ks.current = { sessionId: id, accountId: a.id, email: a.email, createdAt: Date.now(), vk: new Uint8Array(a.vk) };
  return id;
}

const later = (ms) => vi.setSystemTime(new Date(Date.now() + ms));

describe('the session the worker holds is the cookie\'s', () => {
  it('takes over the session another tab signed in, even when it is ready', async () => {
    const A = srv.account('a@example.org');
    const B = srv.account('b@example.org');
    await srv.put(A, C.newItemId(), C.newItem({ label: 'a', kubeconfig: KC() }));
    signedInAs(A);
    const w = await boot();
    expect((await w.status()).email).toBe('a@example.org');
    expect((await w.status()).state).toBe('ready');

    // Another tab signs in as B: the cookie, and the kept key, are B's.
    const b1 = signedInAs(B);
    tab.postMessage({ type: 'unlocked', session: b1 });
    await until(async () => (await w.status()).email === 'b@example.org', 'the switch to B');
    const s = await w.status();
    expect(s.state).toBe('ready');
    expect(s.items).toBe(0);

    // What it writes now is B's, sealed with B's key.
    await w.call('addText', KC(), 'for b');
    expect(B.items.size).toBe(1);
    const [[id, it]] = [...B.items];
    expect((await C.openItemJson(B.vk, id, C.fromB64(it.blob))).label).toBe('for b');
  });

  it('checks the cookie before it writes or opens, and never sends A\'s kubeconfig as B', async () => {
    const A = srv.account('a@example.org');
    const B = srv.account('b@example.org');
    await srv.put(A, C.newItemId(), C.newItem({ label: 'a', kubeconfig: KC() }));
    signedInAs(A);
    const w = await boot();
    expect((await w.call('contexts')).contexts.map((c) => c.name)).toEqual(['one']);

    // B signs in elsewhere, and the 'unlocked' message is lost (a tab of
    // an older Thatch).
    signedInAs(B);
    later(11e3);
    await expect(w.call('open', 'one')).rejects.toThrow(/signed in again/);
    expect(srv.contextsOpened).toEqual([]);
    later(11e3);
    await expect(w.call('addText', KC(), 'x')).resolves.toBeTruthy();
    expect(A.items.size).toBe(1);
    const [[id, it]] = [...B.items];
    await expect(C.openItemJson(B.vk, id, C.fromB64(it.blob))).resolves.toBeTruthy();
    expect((await w.status()).email).toBe('b@example.org');
  });

  it('looks again when another tab signs in while its own look is on its way', async () => {
    const A = srv.account('a@example.org');
    const B = srv.account('b@example.org');
    signedInAs(A);
    const w = await boot();

    // A look at the cookie starts (A's), then another tab signs in as B.
    let release;
    srv.holdMe = new Promise((r) => { release = r; });
    const retry = w.call('retry');
    await until(() => srv.log.filter((l) => l === 'GET /v1/me').length >= 2, 'the look');
    const b1 = signedInAs(B);
    tab.postMessage({ type: 'unlocked', session: b1 });
    await new Promise((r) => setTimeout(r, 10));
    srv.holdMe = null;
    release();
    await retry;
    // A write at once is B's, sealed with B's key, or none: the answer
    // asked before B signed in says A, and is not taken as the cookie's.
    await w.call('addText', KC(), 'x').catch(() => {});
    for (const [id, it] of B.items) await expect(C.openItemJson(B.vk, id, C.fromB64(it.blob))).resolves.toBeTruthy();
    expect(A.items.size).toBe(0);
    await until(async () => (await w.status()).email === 'b@example.org', 'the switch to B');
    await w.call('addText', KC(), 'y');
    expect(B.items.size).toBeGreaterThan(0);
    for (const [id, it] of B.items) await expect(C.openItemJson(B.vk, id, C.fromB64(it.blob))).resolves.toBeTruthy();
  });

  it('says why at the start when the session it kept ended, and tells the other tabs', async () => {
    const A = srv.account('a@example.org');
    const a1 = signedInAs(A);
    srv.sessions.delete(a1);
    const w = await boot();
    const s = await w.status();
    expect(s.state).toBe('signedOut');
    expect(s.reason).toBe('ended');
    expect(s.notice).toMatch(/Your session ended/);
    await until(() => heard.length > 0, 'the broadcast');
    expect(heard[0]).toEqual({ type: 'signedOut', session: a1, reason: 'ended' });
  });

  it('says the session expired when its 12 hours are up', async () => {
    const A = srv.account('a@example.org');
    const a1 = signedInAs(A);
    later(12 * 3600e3 + 1000);
    srv.sessions.delete(a1);
    const w = await boot();
    expect((await w.status()).reason).toBe('expired');
  });

  it('signs out at once when another tab says its own session ended', async () => {
    const A = srv.account('a@example.org');
    const a1 = signedInAs(A);
    const w = await boot();
    tab.postMessage({ type: 'signedOut', session: a1, reason: 'deleted' });
    await until(async () => (await w.status()).state === 'signedOut', 'the sign-out');
    expect((await w.status()).notice).toBe('The account was deleted.');
  });
});

describe('a sign-out overtakes a sync', () => {
  it('drops the sync\'s answer, and the next session reads the vault from the start', async () => {
    const A = srv.account('a@example.org');
    for (let i = 0; i < 3; i++) await srv.put(A, C.newItemId(), C.newItem({ label: `a${i}`, kubeconfig: KC('https://k.example.org', `c${i}`) }));
    const a1 = signedInAs(A);
    const w = await boot();
    expect((await w.status()).items).toBe(3);

    // Another device writes; this tab's sync of it is on its way when
    // another tab signs out.
    await srv.put(A, C.newItemId(), C.newItem({ label: 'a3', kubeconfig: KC('https://k.example.org', 'c3') }));
    let release;
    srv.hold = new Promise((r) => { release = r; });
    later(11e3);
    const syncing = w.call('sync').catch((e) => e);
    await until(() => srv.log.some((l) => l.startsWith('GET /v1/vault?since=3')), 'the sync');
    tab.postMessage({ type: 'signedOut', session: a1, reason: null });
    await until(async () => (await w.status()).state === 'signedOut', 'the sign-out');
    srv.hold = null;
    release();
    await syncing;
    expect((await w.status()).items).toBe(0);
    expect((await w.call('contexts')).contexts).toEqual([]);

    // Signing in again reads all four, from revision 0.
    srv.log.length = 0;
    await w.call('signIn', 'a@example.org', 'a long enough password');
    expect(srv.log).toContain('GET /v1/vault?since=0');
    expect((await w.status()).items).toBe(4);
    expect((await w.call('contexts')).contexts.every((c) => !c.error)).toBe(true);
  });
});

describe('a vault put back to a lower revision', () => {
  it('is read again whole', async () => {
    const A = srv.account('a@example.org');
    const keep = C.newItemId();
    await srv.put(A, keep, C.newItem({ label: 'kept', kubeconfig: KC('https://k.example.org', 'kept') }));
    for (let i = 0; i < 4; i++) await srv.put(A, C.newItemId(), C.newItem({ label: `gone${i}`, kubeconfig: KC('https://k.example.org', `gone${i}`) }));
    signedInAs(A);
    const w = await boot();
    expect((await w.status()).items).toBe(5);

    // The server's database is restored to revision 1, and a new item is
    // written at revision 2: below this tab's cursor (5).
    for (const id of [...A.items.keys()]) if (id !== keep) A.items.delete(id);
    A.revision = 1;
    await srv.put(A, C.newItemId(), C.newItem({ label: 'new', kubeconfig: KC('https://k.example.org', 'new') }));
    later(11e3);
    srv.log.length = 0;
    await w.call('sync');
    expect(srv.log).toContain('GET /v1/vault?since=0');
    expect((await w.call('contexts')).contexts.map((c) => c.name).sort()).toEqual(['kept', 'new']);
  });
});

describe('signing out while the server cannot be reached', () => {
  it('forgets here, says the server has not heard, and tells it once it can', async () => {
    const A = srv.account('a@example.org');
    const a1 = signedInAs(A);
    const w = await boot();
    srv.down = true;
    const s = await w.call('signOut');
    expect(s.state).toBe('signedOut');
    expect(s.reason).toBe('pending');
    expect(s.notice).toMatch(/could not be reached/);
    expect(ks.current).toBe(null);
    expect(ks.signout).toEqual({ sessionId: a1, at: expect.any(Number) });
    expect(srv.sessions.has(a1)).toBe(true);

    // Back online: the worker asks again by itself.
    srv.down = false;
    vi.advanceTimersByTime(20e3);
    await until(() => !srv.sessions.has(a1), 'the sign-out on the server');
    expect(srv.cookie).toBe(null);
    await until(async () => (await w.status()).reason === null, 'the notice to go');
    expect(ks.signout).toBe(null);
  });

  it('shows nobody signed in after a reload while the server is still away', async () => {
    const A = srv.account('a@example.org');
    const a1 = signedInAs(A);
    ks.current = null;
    ks.signout = { sessionId: a1, at: Date.now() };
    srv.down = true;
    const w = await boot();
    const s = await w.status();
    expect(s.state).toBe('signedOut');
    expect(s.email).toBe(null);
    expect(s.reason).toBe('pending');

    // The server is back: the reload's check ends the session there first.
    srv.down = false;
    await w.call('retry');
    expect(srv.sessions.has(a1)).toBe(false);
    expect((await w.status()).state).toBe('signedOut');
  });

  it('does not end a session another tab signed in since', async () => {
    const A = srv.account('a@example.org');
    const a1 = signedInAs(A);
    ks.current = null;
    ks.signout = { sessionId: a1, at: Date.now() };
    const a2 = signedInAs(A);
    const w = await boot();
    expect(srv.sessions.has(a1)).toBe(false);
    expect(srv.sessions.has(a2)).toBe(true);
    expect((await w.status()).state).toBe('ready');
  });
});

describe('a start without the server', () => {
  it('is offline, not signed out, and opens once the server answers', async () => {
    const A = srv.account('a@example.org');
    signedInAs(A);
    srv.down = true;
    const w = await boot();
    let s = await w.status();
    expect(s.state).toBe('offline');
    expect(s.email).toBe('a@example.org');
    expect(ks.current).not.toBe(null);
    srv.down = false;
    s = await w.call('retry');
    expect(s.state).toBe('ready');
  });
});

describe('opening a context', () => {
  it('takes a name the server cannot resolve (502) as unreachable, not as a broken kubeconfig', async () => {
    const A = srv.account('a@example.org');
    await srv.put(A, C.newItemId(), C.newItem({ label: 'a', kubeconfig: KC() }));
    signedInAs(A);
    const w = await boot();
    srv.failOpen = [502, { error: 'bad_gateway', message: 'The API server kubernetes.example.invalid does not resolve.' }];
    const e = await w.call('open', 'one').catch((x) => x);
    expect(e.kind).toBe('unreachable');
    expect(e.message).toMatch(/does not resolve/);
  });

  it('sends the context to the server as the session it holds', async () => {
    const A = srv.account('a@example.org');
    await srv.put(A, C.newItemId(), C.newItem({ label: 'a', kubeconfig: KC() }));
    const a1 = signedInAs(A);
    const w = await boot();
    later(11e3);
    await w.call('open', 'one');
    expect(srv.contextsOpened.map((c) => c.session)).toEqual([a1]);
  });
});

describe('deleting the account', () => {
  it('signs out with the reason, here and in the other tabs', async () => {
    const A = srv.account('a@example.org');
    const a1 = signedInAs(A);
    const w = await boot();
    await w.call('deleteAccount', 'a long enough password');
    const s = await w.status();
    expect(s.state).toBe('signedOut');
    expect(s.reason).toBe('deleted');
    await until(() => heard.some((m) => m.type === 'signedOut'), 'the broadcast');
    expect(heard.find((m) => m.type === 'signedOut')).toEqual({ type: 'signedOut', session: a1, reason: 'deleted' });
  });
});

describe('a wrong password', () => {
  it('is the server\'s 403: said as such, and the session stays', async () => {
    const A = srv.account('a@example.org');
    signedInAs(A);
    const w = await boot();
    srv.wrongPassword = true;
    const e1 = await w.call('changePassword', 'not the password', 'a new long enough password').catch((x) => x);
    expect(e1.status).toBe(403);
    expect(e1.message).toBe('The current password is not right.');
    const e2 = await w.call('deleteAccount', 'not the password').catch((x) => x);
    expect(e2.status).toBe(403);
    expect(e2.message).toBe('The password is not right.');
    expect((await w.status()).state).toBe('ready');
  });
});

describe('a context\'s preferences', () => {
  it('leave readOnly out when it is off, as the desktop does, and keep what else is there', async () => {
    const A = srv.account('a@example.org');
    const id = C.newItemId();
    await srv.put(A, id, C.newItem({ label: 'a', kubeconfig: KC(), prefs: { one: { readOnly: true, color: '#e5484d', xFuturePref: 'keep-me' } } }));
    signedInAs(A);
    const w = await boot();
    const stored = async () => (await C.openItemJson(A.vk, id, C.fromB64(A.items.get(id).blob))).prefs.one;
    await w.call('setPrefs', 'one', { readOnly: false });
    expect(await stored()).toEqual({ color: '#e5484d', xFuturePref: 'keep-me' });
    await w.call('setPrefs', 'one', { readOnly: true });
    expect(await stored()).toEqual({ color: '#e5484d', xFuturePref: 'keep-me', readOnly: true });
  });

  it('leave no entry for a context with none left, as the desktop does', async () => {
    const A = srv.account('a@example.org');
    const id = C.newItemId();
    await srv.put(A, id, C.newItem({ label: 'a', kubeconfig: KC(), prefs: { one: { readOnly: true } } }));
    signedInAs(A);
    const w = await boot();
    await w.call('setPrefs', 'one', { readOnly: false });
    expect((await C.openItemJson(A.vk, id, C.fromB64(A.items.get(id).blob))).prefs).toEqual({});
  });
});

describe('a sync that failed while the server was away', () => {
  it('leaves its error only until the browser is back online', async () => {
    const on = {};
    vi.stubGlobal('addEventListener', (type, fn) => { on[type] = fn; });
    const A = srv.account('a@example.org');
    signedInAs(A);
    const w = await boot();
    const first = (await w.status()).lastSync;
    srv.down = true;
    later(60e3);
    await expect(w.call('sync')).rejects.toThrow('The server cannot be reached.');
    expect((await w.status()).error).toBe('The server cannot be reached.');
    srv.down = false;
    on.online();
    await until(async () => (await w.status()).error === null, 'the error to go');
    const s = await w.status();
    expect(s.state).toBe('ready');
    expect(Date.parse(s.lastSync)).toBeGreaterThan(Date.parse(first));
  });

  it('goes when a later write gets through, and is asked again without online', async () => {
    const A = srv.account('a@example.org');
    await srv.put(A, C.newItemId(), C.newItem({ label: 'a', kubeconfig: KC() }));
    signedInAs(A);
    const w = await boot();
    srv.down = true;
    await w.call('sync').catch(() => {});
    expect((await w.status()).error).toBe('The server cannot be reached.');
    srv.down = false;
    later(11e3);
    await w.call('setPrefs', 'one', { color: '#5fcf8e' });
    expect((await w.status()).error).toBe(null);
    // and with no write, the retry every 20 s syncs again
    srv.down = true;
    await w.call('sync').catch(() => {});
    srv.down = false;
    const n = srv.log.length;
    vi.advanceTimersByTime(20e3);
    await until(async () => (await w.status()).error === null, 'the retry');
    expect(srv.log.slice(n).some((l) => l.startsWith('GET /v1/vault?'))).toBe(true);
  });
});
