// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The window's only way to its cluster (docs/bridge.md, "The transport").
// Inside Tauri, src/tauri-transport.js takes each request to the backend,
// which makes it with the context's credentials. Outside Tauri (a browser
// on `npm run dev`), fetch takes it to /kube, which Vite passes to a
// `kubectl proxy`. In the web build (docs/web.md), src/web/webtransport.js
// takes it to the server's proxy, /kube/<context id>.

const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
const inWeb = import.meta.env.MODE === 'web';

let web = null;
const webTransport = () => (web = web || import('./web/webtransport.js'));

let tauri = null;
const tauriTransport = () => (tauri = tauri || import('./tauri-transport.js'));

// url is /kube with the path and its query.
export function url(path, query) {
  const q = query instanceof URLSearchParams ? query : new URLSearchParams(
    Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false).map(([k, v]) => [k, String(v)]),
  );
  const s = q.toString();
  return '/kube' + path + (s ? (path.includes('?') ? '&' : '?') + s : '');
}

const pass = (headers) => {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) if (/^(accept|content-type)$/i.test(k)) h[k] = v;
  return h;
};

const unreachable = (message) => ({
  status: 502, contentType: 'application/json',
  text: JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Failure', message, reason: 'ThatchConnect', code: 502 }),
});

const isAbort = (e) => e && e.name === 'AbortError';

async function fetchRequest({ method = 'GET', path, query, headers, body, signal }) {
  let res;
  try {
    res = await fetch(url(path, query), { method, headers: pass(headers), body, signal });
  } catch (e) {
    if (isAbort(e)) throw e;
    return unreachable('The cluster cannot be reached: ' + e.message);
  }
  return { status: res.status, contentType: res.headers.get('content-type') || '', text: await res.text() };
}

async function fetchStream({ method = 'GET', path, query, headers, signal }, onChunk, onStart) {
  let res;
  try {
    res = await fetch(url(path, query), { method, headers: pass(headers), signal });
  } catch (e) {
    if (isAbort(e)) return { status: 499, contentType: '' };
    const u = unreachable('The cluster cannot be reached: ' + e.message);
    if (onStart) onStart({ status: u.status, contentType: u.contentType });
    onChunk(u.text);
    return { status: u.status, contentType: u.contentType };
  }
  const head = { status: res.status, contentType: res.headers.get('content-type') || '' };
  if (onStart) onStart(head);
  if (!res.body) {
    const t = await res.text();
    if (t) onChunk(t);
    return head;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const t = dec.decode(value, { stream: true });
      if (t) onChunk(t);
    }
    const t = dec.decode();
    if (t) onChunk(t);
  } catch (e) {
    if (!isAbort(e)) throw e;
  }
  return head;
}

// request makes one request: { status, contentType, text }. A request
// made for a plugin (ADR 0008) names it: req.plugin is its id, and inside
// Tauri the backend checks its grant again (plugin_kube_request).
export async function request(req) {
  if (inWeb) return (await webTransport()).request(req);
  if (inTauri()) return (await tauriTransport()).request(req);
  return fetchRequest(req);
}

// stream makes a request whose body streams (a watch, a log that
// follows): onChunk gets it as text, in pieces that need not end at a
// line. It resolves when the body ends, or when signal aborts it.
// onStart, optional, gets { status, contentType } before the first chunk,
// so that an error's body is known as one. req.plugin as for request.
export async function stream(req, onChunk, onStart) {
  if (inWeb) return (await webTransport()).stream(req, onChunk, onStart);
  if (inTauri()) return (await tauriTransport()).stream(req, onChunk, onStart);
  return fetchStream(req, onChunk, onStart);
}
