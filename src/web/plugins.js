// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Plugins in the browser (docs/web.md, "Plugins"; ADR 0008, ADR 0010):
// what the desktop's backend keeps in its data directory, this browser
// keeps in IndexedDB (thatch-plugins): the installed plugins, each with
// its manifest and icons, whether it is turned on, and what the person
// granted it. Nothing of it is synced to the account: a grant is a
// decision about code that runs in this browser, the server never learns
// which plugins someone uses, and the desktop keeps its plugins per
// computer too.
//
// The Thatch server reads the marketplace's index (GET /v1/plugins/index),
// downloads a version's package from the URL the index has for it, checks
// it against the index's SHA-256 and unpacks it (GET
// /v1/plugins/<id>/<version>, which answers its manifest); the plugin's
// frames load its files from /plugin-frame/<id>/<version>/
// (thatch-backend src/plugins.rs). The page's relay holds a plugin's
// requests to what it declares and the person granted
// (src/plugin-host/relay.js); the server knows no grant.
//
// The tabs of a browser tell each other of a change on the
// BroadcastChannel thatch-plugins.

import { api as serverApi } from './api.js';
import { load, problems as problemsOf } from '../plugins.js';
import { parseIndex, updates } from '../marketplace.js';
import { addsKubeconfigs, mayLink, missing } from '../plugin-host/permissions.js';
import { isSvg, isSvgPath } from '../svgicon.js';

const DB = 'thatch-plugins';
const STORE = 'installed';

// idbStore keeps the installed plugins in IndexedDB, by id.
export function idbStore() {
  let dbp = null;
  const db = () => {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const r = indexedDB.open(DB, 1);
        r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'id' }); };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.onblocked = () => reject(new Error('The browser\'s plugin store is blocked by another tab.'));
      }).catch((e) => { dbp = null; throw e; });
    }
    return dbp;
  };
  const tx = (mode, fn) => db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const r = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('aborted'));
  }));
  return {
    all: () => tx('readonly', (s) => s.getAll()),
    get: (id) => tx('readonly', (s) => s.get(id)),
    put: (rec) => tx('readwrite', (s) => s.put(rec)),
    delete: (id) => tx('readwrite', (s) => s.delete(id)),
  };
}

// memoryStore is a store for tests.
export function memoryStore() {
  const m = new Map();
  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    all: async () => [...m.values()].map(copy),
    get: async (id) => copy(m.get(id)),
    put: async (rec) => { m.set(rec.id, copy(rec)); },
    delete: async (id) => { m.delete(id); },
  };
}

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const declaredOf = (m) => (isObj(m) && isObj(m.permissions) ? m.permissions : {});
// canonical is a value's JSON with its keys sorted, to compare two.
const canonical = (v) => JSON.stringify(v, (k, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x));
const enc = encodeURIComponent;
const fileUrl = (id, version, path) => `/plugin-frame/${enc(id)}/${enc(version)}/${String(path).split('/').map(enc).join('/')}`;

// createPlugins is the browser's plugins: call is the server's API
// (api.js), getText reads a public file, thatchVersion is this Thatch's.
export function createPlugins({
  store = idbStore(),
  call = serverApi,
  getText = async (url) => { const r = await fetch(url, { credentials: 'omit', cache: 'no-cache' }); if (!r.ok) throw new Error(`${url}: ${r.status}`); return r.text(); },
  thatchVersion = async () => '',
  channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('thatch-plugins') : null,
} = {}) {
  const listeners = { plugins: new Set(), market: new Set() };
  const emit = (set, v) => set.forEach((cb) => { try { cb(v); } catch (e) { console.error(e); } });
  const sub = (set) => (cb) => { set.add(cb); return () => set.delete(cb); };
  let lastIndex = null;
  let updatedFor = null; // the index's fetchedAt the updates were looked for

  // info is a plugin as thatch.plugins() gives it (docs/bridge.md).
  const info = (r) => {
    const problems = problemsOf(r.manifest);
    return {
      id: r.id, version: r.version, enabled: r.enabled !== false, manifest: r.manifest, problems,
      granted: r.granted || null, pending: problems.length ? [] : missing(r.granted, declaredOf(r.manifest)), icons: r.icons || {},
    };
  };

  async function list() {
    const all = await store.all();
    return all.map(info).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }

  async function changed() {
    const l = await list();
    emit(listeners.plugins, l);
    if (channel) channel.postMessage({ type: 'changed' });
    return l;
  }

  if (channel) {
    channel.onmessage = (e) => {
      if (!e.data || e.data.type !== 'changed') return;
      list().then((l) => emit(listeners.plugins, l), () => {});
    };
  }

  // index is the marketplace's index as the server read it.
  async function index({ refresh = false } = {}) {
    let r;
    try {
      r = await call('GET', `/v1/plugins/index${refresh ? '?refresh=1' : ''}`);
    } catch (e) {
      return { index: lastIndex && lastIndex.index, fetchedAt: lastIndex && lastIndex.fetchedAt, error: e.message };
    }
    const a = { index: r.index || null, fetchedAt: r.fetchedAt || null, error: r.error || null };
    lastIndex = a;
    if (a.index && a.fetchedAt !== updatedFor) {
      updatedFor = a.fetchedAt;
      autoUpdate(a.index).then((n) => { if (n) emit(listeners.market, a); }, (e) => console.warn(`Updating plugins: ${e.message}`));
    }
    return a;
  }

  // inspect reads a version of the marketplace without installing it,
  // for the permissions dialog: the server downloaded and checked it.
  async function inspect(id, version) {
    const r = await call('GET', `/v1/plugins/${enc(id)}/${enc(version)}`);
    const m = r && r.manifest;
    if (!isObj(m) || m.id !== id || m.version !== version) throw new Error(`the package of ${id} ${version} holds another plugin`);
    const had = await store.get(id);
    return {
      path: `marketplace:${id}@${version}`, id, version, manifest: m, problems: problemsOf(m),
      installed: had ? had.version : null, granted: had ? had.granted || null : null, sha256: r.sha256,
    };
  }

  // iconsOf reads the SVGs a manifest names as icons, as the backend's
  // icons.rs does: those of at most 64 KB that are SVGs.
  async function iconsOf(id, version, m) {
    const out = {};
    const persp = (isObj(m.contributions) && Array.isArray(m.contributions.perspectives)) ? m.contributions.perspectives : [];
    for (const p of [m.icon, ...persp.map((s) => s && s.icon)]) {
      if (!isSvgPath(p) || out[p]) continue;
      try {
        const t = await getText(fileUrl(id, version, p));
        if (isSvg(t)) out[p] = t;
      } catch { /* left out */ }
    }
    return out;
  }

  // install installs a version of the marketplace; with grant, what it
  // declares is granted. An update keeps whether it is on and its grant.
  async function install(id, version, { grant = false } = {}) {
    const r = await inspect(id, version);
    const had = await store.get(id);
    const icons = await iconsOf(id, version, r.manifest);
    await store.put({
      id, version, sha256: r.sha256, manifest: r.manifest, icons,
      enabled: had ? had.enabled !== false : true,
      granted: grant ? declaredOf(r.manifest) : (had ? had.granted || null : null),
      installedAt: (had && had.installedAt) || new Date().toISOString(),
    });
    return changed();
  }

  async function grant(id) {
    const rec = await store.get(id);
    if (!rec) throw new Error(`${id} is not installed`);
    const p = problemsOf(rec.manifest);
    if (p.length) throw new Error(`${id} cannot be granted anything: its manifest is not valid: ${p.join('; ')}`);
    await store.put({ ...rec, granted: declaredOf(rec.manifest) });
    return changed();
  }

  async function remove(id) {
    await store.delete(id);
    return changed();
  }

  async function setEnabled(id, on) {
    const rec = await store.get(id);
    if (!rec) throw new Error(`${id} is not installed`);
    await store.put({ ...rec, enabled: !!on });
    return changed();
  }

  // autoUpdate installs the updates that ask for no more than was
  // granted, as the desktop's backend does once a day; the others wait
  // for the person (the dialog's Update). It returns how many it made.
  async function autoUpdate(rawIndex) {
    const thatch = await thatchVersion();
    const parsed = parseIndex(rawIndex);
    const loaded = load(await list(), () => {}, thatch);
    let n = 0;
    for (const [id, u] of updates(loaded, parsed, thatch)) {
      const p = loaded.find((x) => x.id === id);
      if (!p || !p.granted || u.more.length) continue;
      try {
        const r = await inspect(id, u.to.version);
        if (r.problems.length || missing(p.granted, declaredOf(r.manifest)).length) continue;
        if (u.to.permissions && canonical(declaredOf(r.manifest)) !== canonical(u.to.permissions)) continue;
        await install(id, u.to.version, { grant: false });
        n++;
      } catch (e) {
        console.warn(`${id} ${u.to.version}: ${e.message}`);
      }
    }
    return n;
  }

  // usable is an installed plugin that may run: on, valid, granted all it
  // declares. Its calls that add contexts are held to it again here, as
  // the desktop's backend holds them.
  async function usable(id) {
    const rec = await store.get(id);
    if (!rec) throw new Error(`the plugin ${id} is not installed`);
    const p = info(rec);
    if (!p.enabled) throw new Error(`the plugin ${id} is turned off`);
    if (p.problems.length) throw new Error(`the plugin ${id} has a manifest that is not valid`);
    if (!p.granted || p.pending.length) throw new Error(`the plugin ${id} has not been granted what it declares`);
    return p;
  }

  return {
    list,
    onPlugins: sub(listeners.plugins),
    index,
    onMarketplace: sub(listeners.market),
    inspect,
    install,
    grant,
    remove,
    setEnabled,
    autoUpdate,
    // mayAddKubeconfigs and mayLinkPath check a plugin's grant before the
    // worker adds what it hands the window.
    mayAddKubeconfigs: async (id) => {
      const p = await usable(id);
      if (!addsKubeconfigs(p.granted)) throw new Error(`the plugin ${id} may not add kubeconfigs`);
    },
    mayLinkPath: async (id, path) => {
      const p = await usable(id);
      if (!mayLink(p.granted, path) || !mayLink(declaredOf(p.manifest), path)) throw new Error(`the plugin ${id} may not make a linked context of ${path}`);
    },
  };
}
