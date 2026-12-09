// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A fake bridge (docs/bridge.md) for a browser on `npm run dev`, where
// there is no main process: one context, feos-sandboxes, whose cluster is
// the `kubectl proxy` behind /kube (vite.config.js), which transport.js
// reaches with fetch. bridge.js exports it outside Tauri.
//
// The URL says what to show:
//   ?start    the list of contexts
//   ?context=<name>  that context (any reaches the one dev cluster);
//             without ?start or ?context, feos-sandboxes
//   ?window   a window opened on request (openStart closes it)
//   ?exec     connect() as an exec plugin would: a device code first
//   ?update   an update that is ready (?update=0.4.1: of that version)
//   ?fail     connect() fails as if the server could not be reached
//   ?busy     connect() fails as if the Thatch server were busy (web)
//   ?demo     more kubeconfigs: an exec plugin's context, a read-only
//             one, and a file that cannot be read
//   ?noplugins  no plugins (else those that THATCH_DEV_PLUGINS names)
//   ?grant    the dev plugins are granted what they declare
//   ?version=<v>  Thatch's version, as plugins' engines.thatch see it
//   ?claude=<…>  the Claude Agent's stand-in (views/claude/devagent.js)
//   ?account=<…>  the account's stand-in (devaccount.js): locked, fail, env
// openContext and openStart keep ?demo, ?noplugins, ?noencrypt, ?update, ?grant, ?version.

import { isSvg, isSvgPath } from './svgicon.js';
import pkg from '../package.json';
import { makeDevAgent } from './views/claude/devagent.js';
import { makeDevAccount } from './devaccount.js';

const params = new URLSearchParams(location.search);
const PREFS = 'thatch-dev-prefs';
const CONTEXT = 'feos-sandboxes';

const listeners = { contexts: new Set(), exec: new Set(), update: new Set(), drop: new Set(), plugins: new Set(), market: new Set() };
const sub = (set) => (cb) => { set.add(cb); return () => set.delete(cb); };
const emit = (set, v) => set.forEach((cb) => { try { cb(v); } catch { /* theirs */ } });
const later = (ms) => new Promise((r) => setTimeout(r, ms));

function prefs() {
  try { return JSON.parse(localStorage.getItem(PREFS) || '{}'); } catch { return {}; }
}

const extra = []; // sources added in this page

// DEMO are made-up contexts, for the start window only: they connect to
// nothing.
const DEMO = params.has('demo') ? {
  contexts: [
    { name: 'garden-dev--shoot-a', cluster: 'shoot-a', server: 'https://api.shoot-a.example.org', user: 'shoot-a-oidc', namespace: 'team-a',
      exec: true, execCommand: 'gardenlogin', source: 'default:/home/dev/.kube/config', readOnly: false, color: null },
    { name: 'prod-eu', cluster: 'prod-eu', server: 'https://prod-eu.example.org:6443', user: 'admin', namespace: null,
      exec: true, execCommand: 'kubelogin', source: 'default:/home/dev/.kube/config', readOnly: true, color: '#e5484d' },
  ],
  sources: [
    { id: 'default:/home/dev/.kube/config', kind: 'default', path: '/home/dev/.kube/config', label: '/home/dev/.kube/config', error: null, contexts: 2 },
    { id: 'file:/home/dev/old.yaml', kind: 'file', path: '/home/dev/old.yaml', label: '/home/dev/old.yaml',
      error: 'open /home/dev/old.yaml: no such file or directory', contexts: 0 },
  ],
} : { contexts: [], sources: [] };

// Contexts plugins added (addKubeconfig, addLinkedContext): in dev they
// reach the same proxy; linked ones are kept in localStorage, as their
// recipes are in the settings.
const LINKED = 'thatch-dev:linked';
const added = { contexts: [], sources: [] };
const linkedDev = () => readJSON(LINKED, []);
function devContextsOf() {
  const cs = [...added.contexts];
  const ss = [...added.sources];
  for (const e of linkedDev()) {
    cs.push({ name: e.name, cluster: e.name, server: '', user: e.badge || 'linked', namespace: null, exec: false, execCommand: null,
      source: 'linked:' + e.id, readOnly: false, color: null, linked: { id: e.id, from: e.source, plugin: e.plugin, badge: e.badge || null }, ...(prefs()[e.name] || {}) });
    ss.push({ id: 'linked:' + e.id, kind: 'linked', path: null, label: e.name, error: null, contexts: 1, plugin: e.plugin });
  }
  return { contexts: cs, sources: ss };
}

// describeDev reads a kubeconfig roughly, as the backend's describe does
// (dev only: no YAML parser in the window).
function describeDev(text) {
  if (/^\s*(exec|auth-provider)\s*:/m.test(text)) return { contexts: [], tokenExpiresAt: null, problem: 'A user runs a command to get its credentials; a plugin\'s kubeconfig must carry them.' };
  if (/^\s*(tokenFile|client-certificate|client-key|certificate-authority)\s*:/m.test(text)) return { contexts: [], tokenExpiresAt: null, problem: 'It reads its credentials from a file; a plugin\'s kubeconfig must carry them.' };
  const all = (re) => [...text.matchAll(re)].map((m) => m[1].trim().replace(/^['"]|['"]$/g, ''));
  const servers = all(/server\s*:\s*(\S+)/g);
  const names = all(/-\s*(?:context\s*:[\s\S]*?)?name\s*:\s*(\S+)/g);
  const ctxNames = all(/contexts\s*:\s*\n\s*-\s*(?:context[\s\S]*?\n\s*)?name\s*:\s*(\S+)/g);
  const users = all(/user\s*:\s*([^\s{]+)\s*$/gm);
  let exp = null;
  for (const t of all(/token\s*:\s*(\S+)/g)) {
    try { const c = JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); if (c.exp) exp = exp ? Math.min(exp, c.exp) : c.exp; } catch { /* not a JWT */ }
  }
  const name = ctxNames[0] || names[names.length - 1] || 'context';
  if (!servers.length) return { contexts: [], tokenExpiresAt: null, problem: 'This is not a kubeconfig: it has no contexts.' };
  const taken = state().contexts.map((c) => c.name);
  const free = taken.includes(name) ? `${name} (2)` : name;
  return { contexts: [{ name: free, renamedFrom: free === name ? null : name, cluster: name, server: servers[0], user: users[0] || '', namespace: null,
    insecure: /insecure-skip-tls-verify\s*:\s*true/.test(text) }], tokenExpiresAt: exp, problem: null };
}

function state() {
  const p = prefs()[CONTEXT] || {};
  return {
    contexts: [{
      name: CONTEXT, cluster: CONTEXT, server: location.origin + '/kube', user: 'feos-sandboxes-admin', namespace: import.meta.env.VITE_THATCH_DEV_NAMESPACE || 'default',
      exec: false, execCommand: null, source: 'env:/home/dev/.kube/feos-sandboxes.yaml',
      readOnly: !!p.readOnly, color: p.color || null,
    }, ...DEMO.contexts.map((c) => ({ ...c, ...(prefs()[c.name] || {}) })), ...devContextsOf().contexts, ...accountContexts()],
    current: CONTEXT,
    sources: [
      { id: 'env:/home/dev/.kube/feos-sandboxes.yaml', kind: 'env', path: '/home/dev/.kube/feos-sandboxes.yaml',
        label: 'kubectl proxy on :8001 (npm run dev)', error: null, contexts: 1 },
      ...DEMO.sources,
      ...extra,
      ...devContextsOf().sources,
      ...devAccount.sources(),
    ],
    encryption: !params.has('noencrypt') && !params.has('demo'),
  };
}

// The account's stand-in (devaccount.js): its kubeconfigs are sources of
// kind 'account'; a context whose name is taken is left out, as merging does.
const devAccount = makeDevAccount(params, {
  emitContexts: () => emit(listeners.contexts, state()),
  // takeSource gives a source's label and contexts for upload; a pasted
  // one moves into the account.
  takeSource: (id) => {
    const s = state();
    const src = s.sources.find((x) => x.id === id && ['file', 'pasted', 'env', 'default'].includes(x.kind));
    if (!src) return null;
    const contexts = s.contexts.filter((c) => c.source === id).map((c) => ({ name: c.name, server: c.server, user: c.user }));
    if (src.kind === 'pasted') {
      for (const list of [extra, added.sources, added.contexts]) {
        for (let i = list.length - 1; i >= 0; i--) if (list[i].id === id || list[i].source === id) list.splice(i, 1);
      }
    }
    return { label: src.label, contexts };
  },
});
function accountContexts() {
  const taken = new Set([CONTEXT, ...DEMO.contexts.map((c) => c.name), ...devContextsOf().contexts.map((c) => c.name)]);
  return devAccount.contexts(prefs()).filter((c) => !taken.has(c.name) && taken.add(c.name));
}

let update = params.has('update')
  ? { status: 'ready', auto: true, version: params.get('update') || '0.1.1', notes: 'Fixes.' } // ?update=<version>
  : { status: 'unsupported', auto: true, version: '0.1.1', url: 'https://github.com/thatch2000/thatch/releases' };

// A file dropped on the page has no path in a browser: the dev bridge
// makes one of its name.
if (typeof document !== 'undefined') {
  document.addEventListener('dragover', (e) => { if (listeners.drop.size) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (!listeners.drop.size) return;
    e.preventDefault();
    const paths = [...(e.dataTransfer && e.dataTransfer.files || [])].map((f) => '/home/dev/dropped/' + f.name);
    if (paths.length) emit(listeners.drop, paths);
  });
}

const PLUGINS_OFF = 'thatch-dev-plugins-off';
const PLUGINS_GRANTED = 'thatch-dev-plugins-granted'; // id → { version, permissions }
const readJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };

// Plugins installed from the dev marketplace: id → { version, manifest }.
const MARKET_INSTALLED = 'thatch-dev-market-installed';

async function devPlugins() {
  let list = [];
  if (!params.has('noplugins')) {
    try {
      const r = await fetch('/__dev/plugins');
      if (r.ok) list = await r.json();
    } catch { /* no dev server: none */ }
  }
  // Those installed from the marketplace, beside them (a directory's wins).
  for (const [id, it] of Object.entries(readJSON(MARKET_INSTALLED, {}))) {
    if (!list.some((p) => p.id === id)) list.push({ id, version: it.version, enabled: true, manifest: it.manifest, icons: it.icons || {} });
  }
  list.sort((a, b) => (a.id < b.id ? -1 : 1));
  const off = new Set(readJSON(PLUGINS_OFF, []));
  const granted = readJSON(PLUGINS_GRANTED, {});
  // ?grant: every dev plugin is granted what it declares.
  return list.map((p) => ({ ...p, enabled: !off.has(p.id),
    granted: params.has('grant') ? p.manifest.permissions || {} : (granted[p.id] && granted[p.id].permissions) || null }));
}

// The dev marketplace (vite.config.js, devMarketplace): the index and
// packages as the backend gets them, checked the same way here: a
// package's SHA-256 against the index's, its manifest's id and version
// against the entry's.
async function devIndex() {
  const r = await fetch('/__dev/marketplace/index.json');
  if (!r.ok) throw new Error(`the dev marketplace: ${r.status}`);
  return r.json();
}

async function devPackage(id, version) {
  const index = await devIndex();
  const e = (index.plugins || []).find((x) => x.id === id);
  const v = e && (e.versions || []).find((x) => x.version === version);
  if (!v || !v.url || !v.sha256) throw new Error(`${id} ${version} is not in the marketplace's index, or not released`);
  const file = v.url.split('/').pop();
  const r = await fetch(`/__dev/marketplace/packages/${encodeURIComponent(file)}`);
  if (!r.ok) throw new Error(`the package ${file} cannot be downloaded (${r.status}): build it with npm run build in its directory`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  const sum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
  if (sum !== v.sha256) throw new Error(`the package's SHA-256 is ${sum}, the index says ${v.sha256}: it is not installed`);
  const manifest = JSON.parse(await zipEntry(bytes, 'thatch-plugin.json'));
  if (manifest.id !== id || manifest.version !== version) throw new Error(`the package holds ${manifest.id} ${manifest.version}, not ${id} ${version}`);
  // its icons, as the backend reads them (icons.rs)
  const icons = {};
  for (const p of [manifest.icon, ...((manifest.contributions && manifest.contributions.perspectives) || []).map((s) => s && s.icon)]) {
    if (!isSvgPath(p) || icons[p]) continue;
    try { const t = await zipEntry(bytes, p); if (isSvg(t)) icons[p] = t; } catch { /* left out */ }
  }
  return { manifest, sha256: sum, icons };
}

// zipEntry reads one file of a zip, stored or deflated.
async function zipEntry(buf, want) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let end = buf.length - 22;
  while (end >= 0 && dv.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('the package is not a zip');
  let p = dv.getUint32(end + 16, true);
  for (let i = 0; i < dv.getUint16(end + 10, true); i++) {
    const method = dv.getUint16(p + 10, true);
    const size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const at = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    if (name !== want) continue;
    const from = at + 30 + dv.getUint16(at + 26, true) + dv.getUint16(at + 28, true);
    const raw = buf.subarray(from, from + size);
    if (method === 0) return new TextDecoder().decode(raw);
    const out = new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw')));
    return out.text();
  }
  throw new Error(`the package has no ${want} at its root`);
}

// devURL is this page's URL for another view, with the dev flags kept.
const FLAGS = ['demo', 'noplugins', 'noencrypt', 'update', 'grant', 'version', 'claude'];
function devURL(set) {
  const q = new URLSearchParams();
  for (const f of FLAGS) if (params.has(f)) q.set(f, params.get(f));
  for (const [k, v] of Object.entries(set)) q.set(k, v);
  return location.pathname + '?' + q.toString().replace(/=(?=&|$)/g, '');
}

export const thatch = {
  dev: true,
  platform: /Win/.test(navigator.userAgent) ? 'windows' : /Mac/.test(navigator.userAgent) ? 'macos' : 'linux',
  ready: async () => {},
  // package.json's version, as the app's; ?version=<v> plays another, for
  // plugins' engines.thatch.
  version: async () => params.get('version') || pkg.version,
  openExternal: async (url) => { window.open(url, '_blank', 'noopener'); },
  setTheme: async () => {}, // a browser has no title bar of its own
  // ?start is the list of contexts; ?context=<name> a context (any of them
  // reaches the one dev cluster); neither is the dev cluster's context.
  window: async () => ({
    context: params.has('start') ? null : (params.get('context') || CONTEXT),
    label: params.has('window') ? 'ctx-1' : 'main',
  }),

  contexts: async () => state(),
  // Plugins: those in the directories that THATCH_DEV_PLUGINS names,
  // which the dev server reads (vite.config.js, /__dev/plugins). ?noplugins
  // has none. Turning one off is kept in this browser's storage.
  plugins: devPlugins,
  onPlugins: sub(listeners.plugins),
  marketplaceIndex: async () => {
    try {
      return { index: await devIndex(), fetchedAt: new Date().toISOString(), error: null };
    } catch (e) {
      return { index: null, fetchedAt: null, error: e.message };
    }
  },
  onMarketplace: sub(listeners.market),
  marketplaceInspect: async (id, version) => {
    const { manifest, sha256 } = await devPackage(id, version);
    const now = (await devPlugins()).find((p) => p.id === id);
    return { path: `dev-marketplace:${id}-${version}`, id, version, manifest, problems: [], installed: now ? now.version : null,
      granted: now ? now.granted : null, sha256 };
  },
  marketplaceInstall: async (id, version, { grant } = {}) => {
    const { manifest, icons } = await devPackage(id, version);
    const all = readJSON(MARKET_INSTALLED, {});
    all[id] = { version, manifest, icons };
    localStorage.setItem(MARKET_INSTALLED, JSON.stringify(all));
    if (grant) {
      const g = readJSON(PLUGINS_GRANTED, {});
      g[id] = { version, permissions: manifest.permissions || {} };
      localStorage.setItem(PLUGINS_GRANTED, JSON.stringify(g));
    }
    const list = await devPlugins();
    emit(listeners.plugins, list);
    return list;
  },
  installPluginFile: async () => {
    throw new Error('The dev bridge installs no plugins: name the plugin\'s directory in THATCH_DEV_PLUGINS and restart npm run dev.');
  },
  inspectPluginFile: async () => {
    throw new Error('The dev bridge reads no packages: name the plugin\'s directory in THATCH_DEV_PLUGINS and restart npm run dev.');
  },
  // Granting is kept in this browser's storage.
  grantPlugin: async (id) => {
    const list = await devPlugins();
    const p = list.find((x) => x.id === id);
    if (!p) throw new Error(`There is no plugin ${id}.`);
    const all = readJSON(PLUGINS_GRANTED, {});
    all[id] = { version: p.version, permissions: p.manifest.permissions || {} };
    localStorage.setItem(PLUGINS_GRANTED, JSON.stringify(all));
    const after = await devPlugins();
    emit(listeners.plugins, after);
    return after;
  },
  removePlugin: async (id) => {
    const all = readJSON(MARKET_INSTALLED, {});
    if (!all[id]) throw new Error('The dev bridge removes no plugins of a directory: take the plugin\'s directory out of THATCH_DEV_PLUGINS.');
    delete all[id];
    localStorage.setItem(MARKET_INSTALLED, JSON.stringify(all));
    const list = await devPlugins();
    emit(listeners.plugins, list);
    return list;
  },
  setPluginEnabled: async (id, on) => {
    const off = new Set(readJSON(PLUGINS_OFF, []));
    if (on) off.delete(id); else off.add(id);
    localStorage.setItem(PLUGINS_OFF, JSON.stringify([...off]));
    const list = await devPlugins();
    emit(listeners.plugins, list);
    return list;
  },
  onContexts: sub(listeners.contexts),
  addKubeconfigFile: async (path) => {
    const p = path || '/home/dev/picked/kubeconfig';
    if (!extra.some((s) => s.path === p)) {
      extra.push({ id: 'file:' + p, kind: 'file', path: p, label: p, error: 'The dev bridge reads no files.', contexts: 0 });
    }
    const s = state();
    emit(listeners.contexts, s);
    return s;
  },
  onFileDrop: sub(listeners.drop),
  addKubeconfigText: async (text, label) => {
    if (!/\bclusters\s*:/.test(text) || !/\bcontexts\s*:/.test(text)) throw new Error('This is not a kubeconfig: it has no clusters and contexts.');
    extra.push({ id: 'pasted:' + crypto.randomUUID(), kind: 'pasted', path: null, label: label || 'pasted', error: null, contexts: 0 });
    const s = state();
    emit(listeners.contexts, s);
    return s;
  },
  describePluginKubeconfig: async (text) => describeDev(String(text)),
  pluginAddKubeconfig: async (plugin, text, { name = '', session = true, ttl } = {}) => {
    const d = describeDev(String(text));
    if (d.problem) throw new Error(d.problem);
    const id = 'pasted:' + crypto.randomUUID();
    const expiresAt = ttl ? Math.round(Date.now() / 1000) + ttl : null;
    added.sources.push({ id, kind: 'pasted', path: null, label: name || `From ${plugin}`, error: null, contexts: 1, plugin, session: !!session, expiresAt });
    added.contexts.push({ name: d.contexts[0].name, cluster: d.contexts[0].cluster, server: d.contexts[0].server, user: d.contexts[0].user, namespace: null,
      exec: false, execCommand: null, source: id, readOnly: false, color: null });
    if (session && ttl) setTimeout(() => thatch.removeSource(id), ttl * 1000);
    const s = state();
    emit(listeners.contexts, s);
    return { contexts: [d.contexts[0].name], state: s };
  },
  // The dev server reads the skills (vite.config.js, /__dev/skills),
  // without the activation check: those of every dev plugin.
  // The Claude Agent plays recorded sessions (views/claude/devagent.js).
  agent: makeDevAgent(CONTEXT),
  // The Thatch account's stand-in (devaccount.js).
  account: devAccount.api,
  pluginSkills: async () => {
    const r = await fetch('/__dev/skills');
    return r.ok ? r.json() : [];
  },
  pluginAddLinkedContext: async (plugin, { name, badge, path, body, kubeconfigPath, expiresPath }) => {
    const source = CONTEXT;
    const all = linkedDev();
    const had = all.find((e) => e.source === source && e.path === path);
    if (had) return { name: had.name, existed: true, state: state() };
    const want = badge ? `${source} › ${name} (${badge})` : `${source} › ${name}`;
    all.push({ id: crypto.randomUUID(), name: want, source, plugin, badge: badge || null, path, body, kubeconfigPath, expiresPath: expiresPath || null });
    localStorage.setItem(LINKED, JSON.stringify(all));
    const s = state();
    emit(listeners.contexts, s);
    return { name: want, existed: false, state: s };
  },
  removeSource: async (id) => {
    if (id.startsWith('account:')) devAccount.remove(id);
    if (id.startsWith('linked:')) localStorage.setItem(LINKED, JSON.stringify(linkedDev().filter((e) => 'linked:' + e.id !== id)));
    for (const list of [added.sources, added.contexts]) {
      const j = list.findIndex((x) => x.id === id || x.source === id);
      if (j >= 0) list.splice(j, 1);
    }
    const i = extra.findIndex((s) => s.id === id);
    if (i >= 0) extra.splice(i, 1);
    const s = state();
    emit(listeners.contexts, s);
    return s;
  },
  setContextPrefs: async (name, p) => {
    const all = prefs();
    all[name] = { ...(all[name] || {}), ...p };
    localStorage.setItem(PREFS, JSON.stringify(all));
    const s = state();
    emit(listeners.contexts, s);
    return s;
  },
  // In place, the page loads the context's URL; a new window opens it.
  openContext: async (name, { newWindow = false } = {}) => {
    if (newWindow) window.open(devURL({ context: name, window: '' }), '_blank');
    else location.assign(devURL({ context: name }));
  },
  openStart: async () => {
    if (params.has('window')) window.close();
    else location.assign(devURL({ start: '' }));
  },

  // The dev server's proxy holds the credential: a kubeconfig made here
  // names the proxy, without a CA (dev only).
  clusterEndpoint: async () => ({ server: location.origin + '/kube', caData: null, insecure: false }),
  connect: async () => {
    if (params.has('exec')) {
      emit(listeners.exec, { text: 'To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code DEV-1234 to authenticate.' });
      await later(2500);
    }
    if (params.has('fail')) return { ok: false, kind: 'unreachable', error: 'dial tcp 10.0.0.1:443: i/o timeout' };
    if (params.has('busy')) return { ok: false, kind: 'busy', error: 'At most 128 watches and log streams are open at once for your account, in all its tabs together. Close some views or tabs and try again.' };
    try {
      const r = await fetch('/kube/version');
      if (!r.ok) return { ok: false, kind: r.status === 401 ? 'unauthorized' : 'unreachable', error: `${r.status} ${r.statusText}` };
      const v = await r.json();
      return { ok: true, server: location.origin + '/kube', version: v.gitVersion, user: { username: null, groups: [] }, namespace: import.meta.env.VITE_THATCH_DEV_NAMESPACE || 'default' };
    } catch (e) {
      return { ok: false, kind: 'unreachable', error: 'kubectl proxy on :8001 cannot be reached: ' + e.message };
    }
  },
  onExecOutput: sub(listeners.exec),

  update: {
    state: async () => update,
    onState: sub(listeners.update),
    check: async () => {
      update = { ...update, status: 'checking' };
      emit(listeners.update, update);
      await later(800);
      update = { ...update, status: update.status === 'ready' ? 'ready' : 'none' };
      emit(listeners.update, update);
      return update;
    },
    restart: async () => { location.reload(); },
    setAuto: async (on) => {
      update = { ...update, auto: !!on };
      emit(listeners.update, update);
      return update;
    },
  },
};
