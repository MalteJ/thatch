// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// @thatch/plugin-api: what a plugin's code reaches Thatch with (ADR 0008).
//
// Thatch serves it to a plugin's frame at /_host/plugin-api.js, and the
// frame's page loads it first (crates/thatch-plugins, protocol.rs; in dev,
// vite.config.js). A plugin imports it from there rather than bundling
// Thatch's source:
//
//   import { thatch } from '/_host/plugin-api.js';
//
// The frame is sandboxed (an opaque origin, no Tauri IPC, no network: its
// CSP allows only its own files). Everything goes to the window with
// postMessage, which checks the plugin's permissions and passes its
// requests to the backend, which checks them again.
//
// The plugin's module (its manifest's `main`) exports what it offers:
//
//   export const views = { name(root, props, api) { … return { update(props) {}, dispose() {} } } };
//   export const values = { name(object, ctx) { return 'text' | { text, at, tone } } };
//   export const steps = { name(ctx) { return a JSON Schema | anything } };
//
// views draw into root (a DOM element) and may return update/dispose;
// values give a column's value of an object: text, or { text, at, late,
// title } where the host puts the time until `at` for {at} in text, as
// it ticks ("pauses {at}" → "pauses in 12s"), and shows late once it is
// past; steps give an action's step what it asks for (an ask step's
// schemaFrom). Each may be async.

const VERSION = 1;
const parent = window.parent;
// A plugin's page runs only as a frame of a window: never as a page of its
// own, which could be one with the window's rights.
if (window.top === window || parent === window) throw new Error('@thatch/plugin-api runs only in a plugin frame');
const pending = new Map();
const streams = new Map();
let next = 1;
let mod = null;
let modErr = null;
let current = null; // the view this frame draws: { name, props, handle }
const themeListeners = new Set();
let theme = { mode: 'light', vars: {} };

const post = (m) => parent.postMessage({ thatch: VERSION, ...m }, '*');

function ask(fn, args) {
  const id = next++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    post({ t: 'call', id, fn, args });
  });
}

const errText = (e) => (e && e.message) || String(e);

// ------------------------------------------------------------- the API --

export const thatch = {
  version: VERSION,

  // request makes a request to the cluster, through the window: { status,
  // contentType, text }. req: { method, path, query, headers, body }.
  request: (req) => ask('request', req),

  // json makes a request and returns its body parsed, or throws with the
  // server's message.
  json: async (path, { method = 'GET', query, body, accept = 'application/json', contentType } = {}) => {
    const headers = { Accept: accept };
    if (body !== undefined) headers['Content-Type'] = contentType || 'application/json';
    const r = await ask('request', { method, path, query, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    let data = null;
    try { data = r.text ? JSON.parse(r.text) : null; } catch { data = r.text; }
    if (r.status < 200 || r.status >= 300) {
      const e = new Error((data && data.message) || `HTTP ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return data;
  },

  // stream makes a streaming request (a watch, a log): onChunk gets its
  // body as text, in pieces. It returns { done: Promise<{ status }>,
  // cancel() }.
  stream: (req, onChunk, onStart) => {
    const id = next++;
    const done = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      streams.set(id, { onChunk, onStart });
      post({ t: 'call', id, fn: 'stream', args: req });
    });
    done.finally(() => streams.delete(id)).catch(() => {});
    return { done, cancel: () => post({ t: 'cancel', id }) };
  },

  // navigate opens a route of the window: '#/kinds/…', or an object's page
  // with { group, kind, namespace, name, tab }.
  navigate: (to) => ask('navigate', to),

  ui: {
    // render draws a view of this plugin into the host's slot, when the
    // host asked this frame for none: the frame's own entry.
    render: (fn) => { if (current && current.root) fn(current.root, current.props, thatch); },
    // theme is the window's theme: { mode: 'light' | 'dark', vars }, its
    // CSS variables, which the frame's page has set on :root already.
    theme: () => theme,
    onTheme: (cb) => { themeListeners.add(cb); return () => themeListeners.delete(cb); },
    // resize tells the host the view's height; the frame does it itself
    // when its content changes.
    resize: () => sendSize(true),
  },

  // answer gives an action's step its answer, when a view of the plugin
  // takes part in a step.
  answer: (value) => ask('answer', value),
};

globalThis.thatch = thatch;

// ------------------------------------------------------------- sizing --

let lastH = -1;
function sendSize(force) {
  const root = document.getElementById('thatch-root');
  const h = Math.ceil(Math.max(root ? root.getBoundingClientRect().height : 0, document.body ? document.body.scrollHeight : 0));
  if (force || h !== lastH) { lastH = h; post({ t: 'resize', height: h }); }
}

// ------------------------------------------------------------- theme --

function applyTheme(t) {
  theme = { mode: t && t.mode === 'dark' ? 'dark' : 'light', vars: (t && t.vars) || {} };
  const s = document.documentElement.style;
  for (const [k, v] of Object.entries(theme.vars)) if (/^--[\w-]+$/.test(k)) s.setProperty(k, String(v));
  document.documentElement.dataset.theme = theme.mode;
  themeListeners.forEach((cb) => { try { cb(theme); } catch (e) { console.error(e); } });
}

// ------------------------------------------------------------- calls --

async function loadMain() {
  if (mod || modErr) return;
  const meta = document.querySelector('meta[name="thatch-main"]');
  const src = meta && meta.getAttribute('content');
  if (!src) { modErr = new Error('the frame names no plugin code'); return; }
  try {
    mod = await import(src);
  } catch (e) {
    modErr = e;
  }
}

async function showView(name, props) {
  await loadMain();
  const root = document.getElementById('thatch-root');
  if (current && current.handle && current.handle.dispose) { try { current.handle.dispose(); } catch { /* theirs */ } }
  root.textContent = '';
  current = { name, props, root, handle: null };
  if (modErr) { root.textContent = `The plugin's code did not load: ${errText(modErr)}`; return; }
  const fn = mod.views && mod.views[name];
  if (typeof fn !== 'function') { root.textContent = `The plugin has no view ${name}.`; return; }
  try {
    current.handle = (await fn(root, props, thatch)) || null;
  } catch (e) {
    root.textContent = `The view ${name} failed: ${errText(e)}`;
  }
  sendSize(true);
}

// handlers are what the window asks of the frame.
const handlers = {
  async value({ name, objects, ctx }) {
    await loadMain();
    if (modErr) throw modErr;
    const fn = mod.values && mod.values[name];
    if (typeof fn !== 'function') throw new Error(`the plugin has no value ${name}`);
    const out = [];
    for (const o of objects || []) {
      try { out.push(await fn(o, ctx || {})); } catch (e) { out.push({ text: '', error: errText(e) }); }
    }
    return out;
  },
  async step({ name, ctx }) {
    await loadMain();
    if (modErr) throw modErr;
    const fn = mod.steps && mod.steps[name];
    if (typeof fn !== 'function') throw new Error(`the plugin has no step ${name}`);
    return fn(ctx || {}, thatch);
  },
  async view({ name, props }) {
    await showView(name, props);
    return true;
  },
  async props({ props }) {
    if (!current) return false;
    current.props = props;
    if (current.handle && typeof current.handle.update === 'function') await current.handle.update(props);
    sendSize();
    return true;
  },
};

window.addEventListener('message', async (e) => {
  if (e.source !== parent) return;
  const m = e.data;
  if (!m || m.thatch !== VERSION) return;
  if (m.t === 'result') {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.value); else { const err = new Error(m.error || 'failed'); err.status = m.status; p.reject(err); }
  } else if (m.t === 'start') {
    const s = streams.get(m.id);
    if (s && s.onStart) s.onStart({ status: m.status, contentType: m.contentType });
  } else if (m.t === 'chunk') {
    const s = streams.get(m.id);
    if (s) s.onChunk(m.text);
  } else if (m.t === 'theme') {
    applyTheme(m.theme);
    sendSize();
  } else if (m.t === 'call') {
    const h = handlers[m.fn];
    try {
      if (!h) throw new Error(`the frame does not know ${m.fn}`);
      post({ t: 'result', id: m.id, ok: true, value: await h(m.args || {}) });
    } catch (err) {
      post({ t: 'result', id: m.id, ok: false, error: errText(err) });
    }
  }
});

if (typeof ResizeObserver !== 'undefined') {
  const ro = new ResizeObserver(() => sendSize());
  const watch = () => { const r = document.getElementById('thatch-root'); if (r) ro.observe(r); if (document.body) ro.observe(document.body); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch); else watch();
}

post({ t: 'hello' });
