// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The transport inside Tauri (docs/bridge.md, "The transport"): the
// backend makes each request with the context's credentials, which this
// window never holds. It knows the window's context by the window's
// label, so a request names none.
//
// - request: invoke('kube_request').
// - stream: invoke('kube_stream') with a Channel, which brings `start`,
//   the chunks, and `end` or `error`; invoke('kube_cancel') ends it when
//   the signal aborts. onStart({ status, contentType }), optional, is
//   called on `start`, before the first chunk.

import { invoke, Channel } from '@tauri-apps/api/core';

// The query as pairs, so that a key may come more than once. An object's
// undefined, null, '' and false values are left out, as transport.js does.
function pairs(query) {
  if (!query) return undefined;
  if (query instanceof URLSearchParams) return [...query.entries()];
  return Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false)
    .map(([k, v]) => [k, String(v)]);
}

// Only Accept and Content-Type are passed on.
function pass(headers) {
  const h = {};
  for (const [k, v] of Object.entries(headers || {})) if (/^(accept|content-type)$/i.test(k)) h[k] = String(v);
  return h;
}

function text(body) {
  if (body == null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  return String(body);
}

const toReq = ({ method = 'GET', path, query, headers, body }) => ({ method, path, query: pairs(query), headers: pass(headers), body: text(body) });

// A request made for a plugin goes to the commands that check its grant
// again in the backend (ADR 0008); others to kube_request and kube_stream.
const requestCall = (req) => (req.plugin
  ? invoke('plugin_kube_request', { plugin: req.plugin, req: toReq(req) })
  : invoke('kube_request', { req: toReq(req) }));
const streamCall = (req, channel) => (req.plugin
  ? invoke('plugin_kube_stream', { plugin: req.plugin, req: toReq(req), onEvent: channel })
  : invoke('kube_stream', { req: toReq(req), onEvent: channel }));

const abortError = () => new DOMException('The request was aborted.', 'AbortError');
const asError = (e) => (e instanceof Error ? e : new Error(String(e)));

// request makes one request: { status, contentType, text }. An aborted
// signal rejects it with an AbortError, as fetch does.
export async function request(req) {
  const { signal } = req;
  if (signal?.aborted) throw abortError();
  const call = requestCall(req);
  if (!signal) return call;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    call.then(
      (r) => { signal.removeEventListener('abort', onAbort); resolve(r); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(asError(e)); },
    );
  });
}

// stream makes a request whose body streams. It resolves with { status,
// contentType } when the body ends, when the signal aborts it, or on an
// error after the start; it rejects on an error before the start.
export function stream(req, onChunk, onStart) {
  const { signal } = req;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve({ status: 499, contentType: '' });
      return;
    }
    let head = null;
    let id = null;
    let done = false;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      if (id != null) invoke('kube_cancel', { id }).catch(() => {});
    };
    const finish = (settle) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    const onAbort = () => {
      cancel();
      finish(() => resolve(head || { status: 499, contentType: '' }));
    };
    const channel = new Channel();
    channel.onmessage = (m) => {
      if (done) return;
      try {
        if (m.event === 'start') {
          head = { status: m.status, contentType: m.contentType || '' };
          if (onStart) onStart(head);
        } else if (m.event === 'chunk') {
          if (m.text) onChunk(m.text);
        } else if (m.event === 'end') {
          finish(() => resolve(head || { status: 499, contentType: '' }));
        } else if (m.event === 'error') {
          finish(() => (head ? resolve(head) : reject(new Error(m.message))));
        }
      } catch (e) {
        // The caller's own callback threw: end the stream with its error.
        cancel();
        finish(() => reject(e));
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    streamCall(req, channel).then(
      (i) => {
        id = i;
        // Aborted before the id came back.
        if (cancelled) invoke('kube_cancel', { id }).catch(() => {});
      },
      (e) => finish(() => reject(asError(e))),
    );
  });
}
