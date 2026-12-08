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
//   ?update   an update that is ready
//   ?fail     connect() fails as if the server could not be reached
//   ?demo     more kubeconfigs: an exec plugin's context, a read-only
//             one, and a file that cannot be read
//   ?noplugins  no plugins (else those that THATCH_DEV_PLUGINS names)
//   ?grant    the dev plugins are granted what they declare
//   ?version=<v>  Thatch's version, as plugins' engines.thatch see it
// openContext and openStart keep ?demo, ?noplugins, ?noencrypt, ?update, ?grant, ?version.

import pkg from '../package.json';

const params = new URLSearchParams(location.search);
const PREFS = 'thatch-dev-prefs';
const CONTEXT = 'feos-sandboxes';

const listeners = { contexts: new Set(), exec: new Set(), update: new Set(), drop: new Set(), plugins: new Set() };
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

function state() {
  const p = prefs()[CONTEXT] || {};
  return {
    contexts: [{
      name: CONTEXT, cluster: CONTEXT, server: location.origin + '/kube', user: 'feos-sandboxes-admin', namespace: 'default',
      exec: false, execCommand: null, source: 'env:/home/dev/.kube/feos-sandboxes.yaml',
      readOnly: !!p.readOnly, color: p.color || null,
    }, ...DEMO.contexts.map((c) => ({ ...c, ...(prefs()[c.name] || {}) }))],
    current: CONTEXT,
    sources: [
      { id: 'env:/home/dev/.kube/feos-sandboxes.yaml', kind: 'env', path: '/home/dev/.kube/feos-sandboxes.yaml',
        label: 'kubectl proxy on :8001 (npm run dev)', error: null, contexts: 1 },
      ...DEMO.sources,
      ...extra,
    ],
    encryption: !params.has('noencrypt') && !params.has('demo'),
  };
}

let update = params.has('update')
  ? { status: 'ready', auto: true, version: '0.1.1', notes: 'Fixes.' }
  : { status: 'unsupported', auto: true, version: '0.1.1', url: 'https://github.com/MalteJ/thatch/releases' };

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

async function devPlugins() {
  if (params.has('noplugins')) return [];
  let list = [];
  try {
    const r = await fetch('/__dev/plugins');
    if (r.ok) list = await r.json();
  } catch { /* no dev server: none */ }
  const off = new Set(readJSON(PLUGINS_OFF, []));
  const granted = readJSON(PLUGINS_GRANTED, {});
  // ?grant: every dev plugin is granted what it declares.
  return list.map((p) => ({ ...p, enabled: !off.has(p.id),
    granted: params.has('grant') ? p.manifest.permissions || {} : (granted[p.id] && granted[p.id].permissions) || null }));
}

// devURL is this page's URL for another view, with the dev flags kept.
const FLAGS = ['demo', 'noplugins', 'noencrypt', 'update', 'grant', 'version'];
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
  // ?version=<v> plays another version, for plugins' engines.thatch.
  version: async () => params.get('version') || `${pkg.version}-dev`,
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
  removePlugin: async () => {
    throw new Error('The dev bridge removes no plugins: take the plugin\'s directory out of THATCH_DEV_PLUGINS.');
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
  removeSource: async (id) => {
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

  connect: async () => {
    if (params.has('exec')) {
      emit(listeners.exec, { text: 'To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code DEV-1234 to authenticate.' });
      await later(2500);
    }
    if (params.has('fail')) return { ok: false, kind: 'unreachable', error: 'dial tcp 10.0.0.1:443: i/o timeout' };
    try {
      const r = await fetch('/kube/version');
      if (!r.ok) return { ok: false, kind: r.status === 401 ? 'unauthorized' : 'unreachable', error: `${r.status} ${r.statusText}` };
      const v = await r.json();
      return { ok: true, server: location.origin + '/kube', version: v.gitVersion, user: { username: null, groups: [] }, namespace: 'default' };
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
