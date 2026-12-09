// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The transport in the browser (docs/bridge.md, "The transport";
// docs/web.md): a request goes to the server's proxy,
// /kube/<contextId>/<path>, with the header X-Thatch; the server adds the
// context's credentials, which the page never has. Streams (watches, logs
// that follow) are read from fetch's ReadableStream. The contract is the
// desktop's: { status, contentType, text }, and onStart / onChunk; an
// answer with Retry-After has it as retryAfter too.
//
// An open context ends on the server (30 minutes unused, 12 hours, a
// restart): its id then answers the server's own 404. The context is then
// opened again and the request made once more. A 401 of an OIDC context
// renews its sign-in the same way (reopen decides).

let contextId = null;
let reopen = null; // async (why: 'gone' | 'unauthorized') => new id, or null

// setContext sets the open context's id; onReopen the function that opens
// it again (webbridge.js).
export function setContext(id) { contextId = id; }
export function onReopen(fn) { reopen = fn; }
export const currentContext = () => contextId;

const PATH = /^\/(api|apis|openapi|version)(\/|$|\?)/;

// kubeUrl is the proxy's URL for a request of the context: path must
// start with /api, /apis, /openapi or /version (the proxy's allowlist);
// query is an object or URLSearchParams, of which unset values are left
// out.
export function kubeUrl(id, path, query) {
  if (!id) throw new Error('No context is open.');
  const dots = String(path).split('?')[0].split('/').some((s) => s === '.' || s === '..' || /%2e%2e|^%2e$/i.test(s));
  if (!PATH.test(path) || dots) throw Object.assign(new Error(`The path ${path} is not the API server's.`), { status: 400 });
  const q = query instanceof URLSearchParams ? query : new URLSearchParams(
    Object.entries(query || {}).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false).map(([k, v]) => [k, String(v)]),
  );
  const s = q.toString();
  return `/kube/${encodeURIComponent(id)}${path}${s ? (path.includes('?') ? '&' : '?') + s : ''}`;
}

// headersOf passes on Accept and Content-Type only, and adds X-Thatch.
export function headersOf(headers) {
  const h = { 'X-Thatch': '1' };
  for (const [k, v] of Object.entries(headers || {})) if (/^(accept|content-type)$/i.test(k)) h[k] = v;
  return h;
}

const status = (code, message, reason) => ({
  status: code, contentType: 'application/json',
  text: JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Failure', message, reason, code }),
});

// versionFailed says what a failed GET /version means, for connect().
// Every Kubernetes API server answers it, so a 404 that is not the
// server's own is an address that is no API server (a wrong address, or a
// web page in front of it).
export function versionFailed(r) {
  const own = serverError(r.contentType, r.text);
  if (own) return own.message || `HTTP ${r.status}`;
  if (r.status === 404) return 'It answered like no Kubernetes API server: HTTP 404 for /version. Check the cluster\'s server address in the kubeconfig.';
  try { return JSON.parse(r.text).message || `HTTP ${r.status}`; } catch { return `HTTP ${r.status}`; }
}

// serverError reads an answer of the server itself (not the API server's):
// { error, message } and no kind. null when it is the API server's.
export function serverError(contentType, text) {
  if (!/json/i.test(contentType || '')) return null;
  try {
    const d = JSON.parse(text);
    return d && typeof d === 'object' && typeof d.error === 'string' && !d.kind ? d : null;
  } catch {
    return null;
  }
}

// asStatus makes the server's own error a Kubernetes Status, which the
// window's code reads: a 502 is ThatchConnect, as the desktop's.
export function asStatus(code, err) {
  const reason = code === 502 || code === 504 ? 'ThatchConnect' : code === 429 ? 'TooManyRequests' : 'Thatch';
  return status(code, err.message || err.error, reason);
}

const isAbort = (e) => e && e.name === 'AbortError';

// gone says whether an answer is the server's: the context is not open
// (any more).
const gone = (res, err) => res.status === 404 && err && err.error === 'not_found';

async function once({ method = 'GET', path, query, headers, body, signal }) {
  return fetch(kubeUrl(contextId, path, query), { method, headers: headersOf(headers), body, signal, credentials: 'same-origin', cache: 'no-store' });
}

// tryReopen opens the context again and says whether to retry.
async function tryReopen(why) {
  if (!reopen) return false;
  try {
    const id = await reopen(why);
    return !!id;
  } catch {
    return false;
  }
}

export async function request(req) {
  let res;
  try {
    res = await once(req);
    let text = await res.text();
    let ct = res.headers.get('content-type') || '';
    const err = serverError(ct, text);
    if ((gone(res, err) && await tryReopen('gone')) || (res.status === 401 && !err && await tryReopen('unauthorized'))) {
      res = await once(req);
      text = await res.text();
      ct = res.headers.get('content-type') || '';
    }
    const e2 = serverError(ct, text);
    const out = e2 ? asStatus(res.status, e2) : { status: res.status, contentType: ct, text };
    // A busy server (429) says when to ask again; connect.js waits so long.
    const after = res.headers.get('retry-after');
    if (after) out.retryAfter = after;
    return out;
  } catch (e) {
    if (isAbort(e)) throw e;
    if (e && e.status === 400) return status(400, e.message, 'BadRequest');
    return status(502, 'The server cannot be reached: ' + (e.message || e), 'ThatchConnect');
  }
}

export async function stream(req, onChunk, onStart) {
  const fail = (u) => {
    if (onStart) onStart({ status: u.status, contentType: u.contentType });
    onChunk(u.text);
    return { status: u.status, contentType: u.contentType };
  };
  let res;
  try {
    res = await once(req);
    if (res.status === 404 || res.status === 401) {
      // A gone context, or an OIDC token that ended: open it again, once.
      const text = await res.text();
      const err = serverError(res.headers.get('content-type'), text);
      if ((gone(res, err) && await tryReopen('gone')) || (res.status === 401 && !err && await tryReopen('unauthorized'))) res = await once(req);
      else {
        const ct = res.headers.get('content-type') || '';
        return fail(err ? asStatus(res.status, err) : { status: res.status, contentType: ct, text });
      }
    }
  } catch (e) {
    if (isAbort(e)) return { status: 499, contentType: '' };
    if (e && e.status === 400) return fail(status(400, e.message, 'BadRequest'));
    return fail(status(502, 'The server cannot be reached: ' + (e.message || e), 'ThatchConnect'));
  }
  const ct = res.headers.get('content-type') || '';
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = serverError(ct, text);
    return fail(err ? asStatus(res.status, err) : { status: res.status, contentType: ct, text });
  }
  const head = { status: res.status, contentType: ct };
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
