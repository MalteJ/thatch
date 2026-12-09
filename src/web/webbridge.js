// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The bridge in the browser (docs/bridge.md, "The bridge"; docs/web.md):
// the web build's `thatch`, which bridge.js exports there. What the
// desktop's backend does, the vault worker (vault.worker.js) and the
// server do here: the worker holds the keys and the kubeconfigs and
// opens contexts on the server; this page gets names, ids and public
// context info, and reaches a cluster only through webtransport.js.
//
// The URL says what to show: / is the list of contexts, ?context=<name>
// a context; /account/confirm and /account/reset are the mails' links
// (views/Account.jsx). There is one tab per context: openContext switches
// this tab, or opens a new one.

import pkg from '../../package.json';
import { forgetPlaces, leaving } from './places.js';
import { createPlugins } from './plugins.js';
import { onReopen, request, setContext, versionFailed } from './webtransport.js';

const DESKTOP_ONLY = 'This is in the desktop app only.';
const PLUGIN_FILES = 'A plugin\'s package from a file is installed in the desktop app; the browser installs plugins from the marketplace.';
const MAX_FILE = 1024 * 1024;

const params = new URLSearchParams(location.search);
const context = params.get('context') || null;

const listeners = { status: new Set(), contexts: new Set(), oidc: new Set(), drop: new Set() };
const sub = (set) => (cb) => { set.add(cb); return () => set.delete(cb); };
const emit = (set, v) => set.forEach((cb) => { try { cb(v); } catch (e) { console.error(e); } });

// --- the worker --------------------------------------------------------------

const worker = new Worker(new URL('./vault.worker.js', import.meta.url), { type: 'module', name: 'thatch-vault' });
let seq = 0;
const calls = new Map();
let lastStatus = null;
let lastPrompt = null;

worker.onmessage = (e) => {
  const m = e.data || {};
  if (m.event) {
    if (m.event === 'status') {
      // The contexts' places go with the account, before the window shows
      // the sign-in.
      if (leaving(lastStatus, m.value)) forgetPlaces();
      lastStatus = m.value;
      emit(listeners.status, m.value);
    }
    else if (m.event === 'contexts') emit(listeners.contexts, m.value);
    else if (m.event === 'oidc') { lastPrompt = m.value; emit(listeners.oidc, m.value); }
    return;
  }
  const c = calls.get(m.id);
  if (!c) return;
  calls.delete(m.id);
  if (m.ok) c.resolve(m.value);
  else c.reject(Object.assign(new Error(m.error.message), { code: m.error.code, kind: m.error.kind, status: m.error.status }));
};
worker.onerror = (e) => {
  const err = new Error(`The vault worker failed: ${e.message || 'it could not start'}`);
  for (const c of calls.values()) c.reject(err);
  calls.clear();
  lastStatus = { ...(lastStatus || {}), server: location.origin, state: 'signedOut', error: err.message };
  emit(listeners.status, lastStatus);
};

const call = (op, ...args) => new Promise((resolve, reject) => {
  const id = ++seq;
  calls.set(id, { resolve, reject });
  worker.postMessage({ id, op, args });
});

// The vault follows other devices when the tab is looked at again; a
// server that could not be reached is asked again.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !lastStatus) return;
  if (lastStatus.state === 'ready') call('sync').catch(() => {});
  else if (lastStatus.state === 'offline') call('retry').catch(() => {});
});
// The connection is back: the worker asks again at once, rather than at
// its next retry.
window.addEventListener('online', () => { call('online').catch(() => {}); });

// --- this tab's context --------------------------------------------------------

let reopening = null;
onReopen((why) => {
  if (!context) return Promise.resolve(null);
  // Many requests may fail at once: one reopen serves them all.
  if (!reopening) {
    reopening = call('reopen', context, why).then((o) => {
      if (o) setContext(o.id);
      return o ? o.id : null;
    }).finally(() => { setTimeout(() => { reopening = null; }, 2000); });
  }
  return reopening;
});

const ok = (s) => s >= 200 && s < 300;
const messageOf = (r) => { try { return JSON.parse(r.text).message || `HTTP ${r.status}`; } catch { return `HTTP ${r.status}`; } };

// connect opens the tab's context on the server (the worker signs in with
// kubelogin's provider first, when it must), then asks the cluster who
// the person is, as the desktop's cluster_connect.
async function connect() {
  if (!context) return { ok: false, kind: 'config', error: 'This tab has no context.' };
  let o;
  try {
    o = await call('open', context);
  } catch (e) {
    return { ok: false, kind: e.kind || 'unreachable', error: e.message };
  }
  setContext(o.id);
  const v = await request({ path: '/version', headers: { Accept: 'application/json' } });
  if (v.status === 401) return { ok: false, kind: 'unauthorized', error: messageOf(v) };
  if (!ok(v.status) && v.status !== 403) return { ok: false, kind: 'unreachable', error: versionFailed(v) };
  let version = '';
  try { version = JSON.parse(v.text).gitVersion || ''; } catch { /* none */ }
  let user = { username: null, groups: [] };
  const r = await request({
    method: 'POST', path: '/apis/authentication.k8s.io/v1/selfsubjectreviews',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' }),
  });
  if (ok(r.status)) {
    try {
      const u = JSON.parse(r.text).status.userInfo;
      user = { username: u.username || null, groups: u.groups || [] };
    } catch { /* none */ }
  }
  return { ok: true, server: o.server, version, user, namespace: o.namespace || 'default' };
}

// A file dropped on the page is read here and its text goes to the
// worker: a browser gives no path.
document.addEventListener('dragover', (e) => { if (listeners.drop.size) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  if (!listeners.drop.size) return;
  e.preventDefault();
  const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
  if (files.length) emit(listeners.drop, files);
});

async function addFile(file) {
  if (file.size > MAX_FILE) throw new Error(`${file.name} is larger than 1 MiB: it is not a kubeconfig.`);
  return call('addText', await file.text(), file.name);
}

// pick asks for a file with the browser's file picker. It must start in
// the click's turn, so it awaits nothing before input.click().
function pick() {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.style.display = 'none';
    const done = (p) => { input.remove(); p.then(resolve, reject); };
    input.addEventListener('change', () => done(input.files && input.files[0] ? addFile(input.files[0]) : call('contexts')));
    input.addEventListener('cancel', () => done(call('contexts')));
    document.body.appendChild(input);
    input.click();
  });
}

const reject = (msg) => () => Promise.reject(new Error(msg));
const plugins = createPlugins({ thatchVersion: async () => pkg.version });
const platform = (() => {
  const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || navigator.userAgent || '';
  return /Mac|iPhone|iPad|iPod/i.test(p) ? 'macos' : /Win/i.test(p) ? 'windows' : 'linux';
})();

export const thatch = {
  web: true,
  platform,
  ready: async () => {},
  version: async () => pkg.version,
  openExternal: async (url) => {
    if (!/^https:\/\//i.test(String(url))) throw new Error(`Only https: links are opened: ${url}`);
    window.open(String(url), '_blank', 'noopener,noreferrer');
  },
  // The page sets the browser's theme-color itself (web/main.jsx).
  setTheme: async () => {},
  window: async () => ({ context, label: 'main' }),

  // --- contexts: the account's kubeconfigs, read in the worker ---------------
  contexts: () => call('contexts'),
  onContexts: sub(listeners.contexts),
  // A File (dropped, or from the picker); without one, the picker opens.
  addKubeconfigFile: (file) => (file && typeof file === 'object' && 'text' in file ? addFile(file) : pick()),
  onFileDrop: sub(listeners.drop),
  addKubeconfigText: (text, label) => call('addText', String(text ?? ''), label ?? ''),
  // removeSource('account:<id>') deletes the item in the account; the
  // window confirmed it.
  removeSource: (id) => call('removeSource', id),
  setContextPrefs: (name, prefs) => call('setPrefs', name, prefs || {}),
  openContext: async (name, { newWindow = false } = {}) => {
    const url = `/?context=${encodeURIComponent(name)}`;
    if (newWindow) window.open(url, '_blank', 'noopener');
    else location.assign(url);
  },
  openStart: async () => {
    if (context) await Promise.race([call('close', context).catch(() => {}), new Promise((r) => setTimeout(r, 800))]);
    location.assign('/');
  },
  connect,
  clusterEndpoint: () => call('endpoint', context),
  // No exec plugin runs here; kubelogin's sign-in is thatch.oidc.
  onExecOutput: () => () => {},

  // --- kubelogin's sign-in (spec §9), while connect waits for it ------------
  oidc: {
    current: () => lastPrompt,
    onPrompt: sub(listeners.oidc),
    // The provider refused this page's redirect address: kubelogin's
    // loopback address instead, and the address the popup ended on pasted.
    loopback: () => call('oidcLoopback'),
    paste: (address) => call('oidcPaste', String(address || '')),
    cancel: () => call('oidcCancel'),
  },

  // --- the account (spec §8) --------------------------------------------------
  account: {
    status: () => call('status'),
    onStatus: sub(listeners.status),
    signUp: (email, password) => call('signUp', email, password),
    signIn: (email, password) => call('signIn', email, password),
    signOut: () => call('signOut'),
    unlock: (password) => call('unlock', password),
    changePassword: (oldPw, newPw) => call('changePassword', oldPw, newPw),
    requestReset: (email) => call('requestReset', email),
    confirmReset: (token, password) => call('confirmReset', token, password),
    confirmSignup: (token) => call('confirmSignup', token),
    sync: () => call('sync'),
    // The browser's only: the server is asked again after it could not be
    // reached (status 'offline').
    retry: () => call('retry'),
    sessions: () => call('sessions'),
    endSession: (id) => call('endSession', id),
    deleteAccount: (password) => call('deleteAccount', password),
    setServer: reject('The browser uses the server it was loaded from.'),
    upload: reject('Every kubeconfig in the browser is in the account already.'),
  },

  // --- plugins (docs/web.md, "Plugins"): kept in this browser (plugins.js),
  // from the marketplace the server reads; their frames load from
  // /plugin-frame/<id>/<version>/ --------------------------------------------
  plugins: () => plugins.list(),
  onPlugins: (cb) => plugins.onPlugins(cb),
  marketplaceIndex: (opts) => plugins.index(opts || {}),
  onMarketplace: (cb) => plugins.onMarketplace(cb),
  marketplaceInspect: (id, version) => plugins.inspect(String(id), String(version)),
  marketplaceInstall: (id, version, opts) => plugins.install(String(id), String(version), opts || {}),
  inspectPluginFile: reject(PLUGIN_FILES),
  installPluginFile: reject(PLUGIN_FILES),
  grantPlugin: (id) => plugins.grant(String(id)),
  removePlugin: (id) => plugins.remove(String(id)),
  setPluginEnabled: (id, on) => plugins.setEnabled(String(id), !!on),
  // What a plugin hands the window goes to the worker, which reads
  // kubeconfigs; the plugin's grant is checked again first.
  describePluginKubeconfig: (text) => call('describePlugin', String(text ?? '')),
  pluginAddKubeconfig: async (plugin, text, opts) => {
    await plugins.mayAddKubeconfigs(String(plugin));
    return call('pluginAdd', String(plugin), String(text ?? ''), opts || {});
  },
  pluginAddLinkedContext: async (plugin, a) => {
    if (!context) throw new Error('A linked context is made in a context\'s tab: its source is that context.');
    await plugins.mayLinkPath(String(plugin), String((a && a.path) || ''));
    return call('pluginLink', String(plugin), context, a || {});
  },
  // Skills are for the Claude Agent, which is in the desktop app only.
  pluginSkills: async () => [],

  // --- not in the browser (spec §11) -------------------------------------------
  agent: new Proxy({}, { get: (_, k) => (typeof k === 'string' && k !== 'then' ? reject(`The Claude Agent: ${DESKTOP_ONLY}`) : undefined) }),
  update: {
    state: async () => ({ status: 'disabled', auto: false }),
    onState: () => () => {},
    check: async () => ({ status: 'disabled', auto: false }),
    restart: async () => { location.reload(); },
    setAuto: async () => ({ status: 'disabled', auto: false }),
  },
};
