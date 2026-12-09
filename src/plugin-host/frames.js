// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A plugin's code runs in frames of its own (ADR 0008): sandboxed
// iframes (sandbox="allow-scripts": an opaque origin, no Tauri IPC), whose
// pages and files the backend serves at thatch-plugin://localhost/<id>/…
// (http://thatch-plugin.localhost/<id>/… on Windows; in dev, Vite at the
// page's own origin; in the browser, the Thatch server at
// /plugin-frame/<id>/<version>/, its CSP sandboxed so that the origin is
// opaque there too). Each window has one hidden frame per plugin for its
// values and steps, and a frame for each view it shows.
//
// The window and a frame talk with postMessage, through a small RPC: the
// frame's side is @thatch/plugin-api (crates/thatch-plugins/frame/
// plugin-api.js). Messages are { thatch: 1, t, … }:
//
//   frame → window  hello                    the API has loaded
//                   call { id, fn, args }    request, stream, navigate, answer,
//                                            addKubeconfig, addLinkedContext,
//                                            clipboard.writeText
//                   cancel { id }            ends a stream
//                   resize { height }        its content's height
//                   result { id, ok, value | error }
//   window → frame  call { id, fn, args }    value, step, view, props
//                   theme { theme }          { mode, vars }
//                   result, start, chunk     answers to its calls
//
// A message is taken only from the frame's own window (event.source); a
// frame's origin is "null". Every request a frame makes goes through
// relay.js, which holds it to the plugin's permissions.

import * as relay from './relay.js';
import * as kubeconfigs from './kubeconfigs.js';
import * as clipboard from './clipboard.js';

export const VERSION = 1;

// base is where plugin files are served, by platform: 'windows' has its
// custom protocols at http://<scheme>.localhost; dev has Vite; the
// browser (web) has the Thatch server, at /plugin-frame/<id>/<version>/
// of the page's origin (thatch-backend src/plugins.rs).
export function baseFor({ dev = false, web = false, platform = 'linux', origin = '' } = {}) {
  if (web) return `${origin}/plugin-frame`;
  if (dev) return origin;
  return platform === 'windows' ? 'http://thatch-plugin.localhost' : 'thatch-plugin://localhost';
}

// frameUrl is a plugin's frame page; with its version in the browser,
// where the server serves each version of the marketplace by itself.
export const frameUrl = (base, id, version) => (version
  ? `${base}/${encodeURIComponent(id)}/${encodeURIComponent(version)}/.thatch-frame.html`
  : `${base}/${encodeURIComponent(id)}/.thatch-frame.html`);

const conns = new Map(); // a frame's window → its Conn
let listening = false;

function listen(win) {
  if (listening) return;
  listening = true;
  win.addEventListener('message', (e) => {
    const c = e.source && conns.get(e.source);
    if (!c) return;
    const m = e.data;
    if (!m || m.thatch !== VERSION || typeof m.t !== 'string') return;
    c.receive(m);
  });
}

// Conn is the window's end of one frame. host: { plugin, navigate(to),
// answer(value), onResize(height) }.
export class Conn {
  constructor(frameWindow, host, win = window) {
    this.w = frameWindow;
    this.host = host;
    this.ready = false;
    this.queue = [];
    this.calls = new Map();
    this.streams = new Map();
    this.next = 1;
    this.closed = false;
    this.readyP = new Promise((r) => { this.onReady = r; });
    conns.set(frameWindow, this);
    listen(win);
  }

  post(m) {
    if (this.closed) return;
    this.w.postMessage({ thatch: VERSION, ...m }, '*');
  }

  // call asks the frame for something: a value, a step, a view.
  call(fn, args, { timeout = 15000 } = {}) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const t = timeout ? setTimeout(() => {
        this.calls.delete(id);
        reject(new Error(`the plugin's code did not answer ${fn} in ${timeout / 1000} s`));
      }, timeout) : null;
      this.calls.set(id, { resolve, reject, t });
      const m = { t: 'call', id, fn, args };
      if (this.ready) this.post(m); else this.queue.push(m);
    });
  }

  setTheme(theme) {
    this.theme = theme;
    if (this.ready) this.post({ t: 'theme', theme });
  }

  receive(m) {
    if (m.t === 'hello') {
      this.ready = true;
      if (this.theme) this.post({ t: 'theme', theme: this.theme });
      for (const q of this.queue.splice(0)) this.post(q);
      this.onReady();
    } else if (m.t === 'result') {
      const c = this.calls.get(m.id);
      if (!c) return;
      this.calls.delete(m.id);
      clearTimeout(c.t);
      if (m.ok) c.resolve(m.value); else c.reject(new Error(m.error || 'the plugin\'s code failed'));
    } else if (m.t === 'resize') {
      if (this.host.onResize && Number.isFinite(m.height)) this.host.onResize(m.height);
    } else if (m.t === 'cancel') {
      const s = this.streams.get(m.id);
      if (s) s.abort();
    } else if (m.t === 'call') {
      this.serve(m.id, m.fn, m.args);
    }
  }

  async serve(id, fn, args) {
    const reply = (ok, value, error, status) => this.post({ t: 'result', id, ok, value, error, status });
    try {
      if (fn === 'request') {
        const a = args || {};
        reply(true, await relay.request(this.host.plugin, { method: a.method, path: a.path, query: a.query, headers: a.headers, body: a.body }));
      } else if (fn === 'stream') {
        const a = args || {};
        const ctl = new AbortController();
        this.streams.set(id, ctl);
        try {
          const head = await relay.stream(this.host.plugin, { method: 'GET', path: a.path, query: a.query, headers: a.headers, signal: ctl.signal },
            (text) => this.post({ t: 'chunk', id, text }),
            (h) => this.post({ t: 'start', id, status: h.status, contentType: h.contentType }));
          reply(true, head);
        } finally {
          this.streams.delete(id);
        }
      } else if (fn === 'navigate') {
        if (!this.host.navigate) throw new Error('this frame cannot navigate');
        reply(true, await this.host.navigate(args));
      } else if (fn === 'addKubeconfig') {
        reply(true, await kubeconfigs.addKubeconfig(this.host.plugin, args));
      } else if (fn === 'addLinkedContext') {
        const { thatch } = await import('../bridge.js');
        reply(true, await kubeconfigs.addLinkedContext(this.host.plugin, args, { context: (await thatch.window()).context }));
      } else if (fn === 'clipboard.writeText') {
        reply(true, await clipboard.writeText(this.w, args));
      } else if (fn === 'answer') {
        if (!this.host.answer) throw new Error('no step waits for an answer');
        reply(true, await this.host.answer(args));
      } else {
        throw new Error(`the window does not know ${fn}`);
      }
    } catch (e) {
      reply(false, undefined, (e && e.message) || String(e), e && e.status);
    }
  }

  close() {
    this.closed = true;
    conns.delete(this.w);
    for (const s of this.streams.values()) s.abort();
    for (const c of this.calls.values()) { clearTimeout(c.t); c.reject(new Error('the frame is gone')); }
    this.calls.clear();
  }
}

// THEME_VARS are the theme's CSS variables a frame gets.
export const THEME_VARS = ['--bg0', '--panel', '--panel2', '--panel3', '--border', '--border-soft', '--text', '--muted', '--faint',
  '--accent', '--accent-rgb', '--accent-ink', '--ok', '--warn', '--danger', '--sleep', '--sky', '--net', '--straw', '--radius', '--radius-sm', '--shadow'];

// themeOf reads the window's theme for a frame.
export function themeOf(doc = document) {
  const cs = getComputedStyle(doc.documentElement);
  const vars = {};
  for (const v of THEME_VARS) {
    const x = cs.getPropertyValue(v).trim();
    if (x) vars[v] = x;
  }
  return { mode: doc.documentElement.dataset.theme === 'dark' ? 'dark' : 'light', vars };
}

// makeFrame makes a sandboxed iframe of a plugin's page.
export function makeFrame(doc, url, { hidden = false, title = '' } = {}) {
  const f = doc.createElement('iframe');
  f.setAttribute('sandbox', 'allow-scripts');
  f.setAttribute('referrerpolicy', 'no-referrer');
  f.setAttribute('title', title);
  f.className = 'plugin-frame';
  if (hidden) {
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    Object.assign(f.style, { position: 'absolute', width: '0', height: '0', border: '0', visibility: 'hidden' });
  }
  f.src = url;
  return f;
}
