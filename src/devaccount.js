// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A fake thatch.account (thatch-backend docs/spec.md §8) for the dev
// bridge on `npm run dev`: no server, no keys. The "server" is this
// browser's localStorage, so that sign-up, sign-in, sync, sessions,
// upload and deletion can be tried in views/Account.jsx and Start.jsx.
// Its kubeconfigs are sources of kind 'account', with made-up contexts
// that reach the one dev cluster as every dev context does.
//
// The URL says more:
//   ?account=locked   a signed-in account starts locked (unlock with its password)
//   ?account=fail     sync fails as if the server could not be reached
//   ?account=env      the server is set by THATCH_ACCOUNT_URL (canChangeServer false)
// The test address dev@example.org with the password "dev" is always there.

const KEY = 'thatch-dev:account';
const SERVER = 'https://cloud.thatch2000.de';
const later = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');
const uuid = () => crypto.randomUUID();

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(KEY));
    if (s && typeof s === 'object') return s;
  } catch { /* a new one */ }
  return {};
}

export function makeDevAccount(params, { emitContexts, takeSource }) {
  const flag = params.get('account') || '';
  let db = {
    server: null,
    who: null, // { email, sessionId }
    lastSync: null,
    items: [], // { id, label, contexts: [{ name, server, user }], prefs }
    accounts: { 'dev@example.org': { password: 'dev', confirmed: true } },
    sessions: [],
    ...load(),
  };
  const run = { syncing: false, error: null, notice: null, locked: flag === 'locked' && !!db.who };
  const listeners = new Set();
  const save = () => localStorage.setItem(KEY, JSON.stringify(db));

  const status = () => ({
    server: db.server || SERVER,
    email: db.who ? db.who.email : null,
    state: !db.who ? 'signedOut' : run.locked ? 'locked' : 'ready',
    syncing: run.syncing,
    lastSync: db.who ? db.lastSync : null,
    error: run.error,
    notice: run.notice,
    items: db.who ? db.items.length : 0,
    canChangeServer: flag !== 'env' && !db.who,
  });
  const changed = () => {
    save();
    const s = status();
    listeners.forEach((cb) => { try { cb(s); } catch { /* theirs */ } });
    return s;
  };
  const fail = (m) => { throw new Error(m); };
  const email = (e) => {
    const n = String(e || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(n)) fail('That is not an e-mail address.');
    return n;
  };
  const ready = () => {
    if (!db.who) fail('Thatch is not signed in to an account.');
    if (run.locked) fail('The account is locked: unlock it with its password.');
  };
  const checkPw = (address, pw) => {
    const a = db.accounts[address];
    if (!a || !a.confirmed || a.password !== pw) fail('The address or the password is wrong.');
  };

  async function sync() {
    if (!db.who || run.locked) return status();
    run.syncing = true;
    changed();
    await later(600);
    run.syncing = false;
    if (flag === 'fail') run.error = `The account's server ${status().server} cannot be reached: dev bridge (?account=fail)`;
    else { run.error = null; db.lastSync = now(); }
    return changed();
  }

  const api = {
    status: async () => status(),
    onStatus: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    signUp: async (e, pw) => {
      const address = email(e);
      if (!pw) fail('The password is empty.');
      await later(400);
      // In dev the address is confirmed at once.
      if (!db.accounts[address]) db.accounts[address] = { password: String(pw), confirmed: true };
      save();
    },
    signIn: async (e, pw) => {
      if (db.who) fail(`Thatch is signed in to ${db.who.email} already: sign out first.`);
      const address = email(e);
      await later(500);
      checkPw(address, pw);
      const sessionId = uuid();
      db.who = { email: address, sessionId };
      db.sessions = [
        { id: sessionId, client: 'desktop', device: 'This computer (dev)', createdAt: now(), lastUsedAt: now(), expiresAt: now(), current: true },
        ...db.sessions.filter((s) => s.client === 'web').map((s) => ({ ...s, current: false })),
      ];
      if (!db.sessions.some((s) => s.client === 'web')) {
        db.sessions.push({ id: uuid(), client: 'web', device: 'Firefox on Linux', createdAt: now(), lastUsedAt: now(), expiresAt: now(), current: false });
      }
      run.locked = false;
      run.notice = null;
      changed();
      emitContexts();
      return sync();
    },
    signOut: async () => {
      db.who = null;
      run.locked = false;
      run.error = null;
      const s = changed();
      emitContexts();
      return s;
    },
    unlock: async (pw) => {
      if (!db.who) fail('Thatch is not signed in to an account.');
      await later(400);
      checkPw(db.who.email, pw);
      run.locked = false;
      changed();
      return sync();
    },
    changePassword: async (oldPw, newPw) => {
      ready();
      await later(400);
      if (db.accounts[db.who.email].password !== oldPw) fail('The password is wrong.');
      if (!newPw) fail('The password is empty.');
      db.accounts[db.who.email].password = String(newPw);
      db.sessions = db.sessions.filter((s) => s.current);
      changed();
    },
    requestReset: async (e) => { email(e); await later(300); },
    confirmReset: async () => fail('A reset is confirmed in the browser, from the link in its mail.'),
    confirmSignup: async () => fail('An address is confirmed in the browser, from the link in its mail.'),
    sync,
    sessions: async () => { ready(); await later(200); return db.sessions.map((s) => ({ ...s })); },
    endSession: async (id) => {
      ready();
      const s = db.sessions.find((x) => x.id === id);
      if (!s) fail('Not found.');
      db.sessions = db.sessions.filter((x) => x.id !== id);
      if (s.current) return api.signOut().then(() => undefined);
      changed();
    },
    deleteAccount: async (pw) => {
      ready();
      await later(400);
      if (db.accounts[db.who.email].password !== pw) fail('The password is wrong.');
      delete db.accounts[db.who.email];
      const n = db.items.length;
      db.items = [];
      db.who = null;
      run.notice = n ? `The account is deleted. Its ${n} kubeconfig(s) stay on this computer as pasted kubeconfigs.` : null;
      changed();
      emitContexts();
    },
    setServer: async (url) => {
      if (flag === 'env') fail('THATCH_ACCOUNT_URL sets the account\'s server.');
      if (db.who) fail('Sign out first: an account belongs to its server.');
      let u;
      try { u = new URL(String(url).trim()); } catch { fail(`${url} is not a server's address.`); }
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) fail(`${url} is not a server's address: it must be https (http only for localhost)`);
      const s = u.href.replace(/\/+$/, '');
      db.server = s === SERVER ? null : s;
      return changed();
    },
    upload: async (sourceId) => {
      if (!db.who) fail('Sign in to the account first.');
      const src = takeSource(sourceId);
      if (!src) fail(`There is no kubeconfig ${sourceId}.`);
      const base = String(src.label || 'kubeconfig').split('/').pop().replace(/\.(ya?ml|conf)$/i, '') || 'kubeconfig';
      db.items.push({ id: uuid(), label: src.label, contexts: src.contexts.length ? src.contexts : [{ name: `${base}-ctx`, server: 'https://api.example.org', user: 'admin' }] });
      changed();
      emitContexts();
      return sync();
    },
  };

  return {
    api,
    // The account's kubeconfigs as sources and contexts, while signed in.
    sources: () => (db.who ? db.items.map((it) => ({ id: 'account:' + it.id, kind: 'account', path: null, label: it.label, error: null, contexts: it.contexts.length })) : []),
    contexts: (prefs) => (db.who ? db.items.flatMap((it) => it.contexts.map((c) => ({
      name: c.name, cluster: c.name, server: c.server, user: c.user, namespace: null, exec: false, execCommand: null,
      source: 'account:' + it.id, readOnly: false, color: null, ...(prefs[c.name] || {}),
    }))) : []),
    // remove deletes an account's kubeconfig (removeSource('account:<id>')).
    remove: (sourceId) => {
      const before = db.items.length;
      db.items = db.items.filter((it) => 'account:' + it.id !== sourceId);
      if (before === db.items.length) fail(`There is no kubeconfig ${sourceId}.`);
      changed();
      sync();
    },
  };
}
