// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// connect in the browser (webbridge.js): it opens the tab's context on the
// server, then asks the cluster who the person is, as the desktop's
// cluster_connect.
//
// The server runs only so many requests of an account at once (watches
// and logs included), across all its tabs; past that it answers 429 with
// Retry-After. connect then asks again a few times, and else says the
// server is busy (kind 'busy'), not that the cluster cannot be reached.
// Another 429 (the API server's own, or the server's limit on attempts to
// open a context) is kind 'limited': no one is told to close tabs.

import { versionFailed } from './webtransport.js';

// BUSY is how often and how long connect asks a busy server again: at most
// tries requests, waits of at most within ms in all (each at most most ms,
// from a Retry-After), and none begun after until ms. The server holds a
// request up to 10 s before its 429, so a busy server is asked about three
// times in some 30 s; one that answers at once, five times in some 5 s.
export const BUSY = { tries: 5, within: 15e3, most: 5e3, until: 30e3 };

const ok = (s) => s >= 200 && s < 300;
const messageOf = (r) => { try { return JSON.parse(r.text).message || `HTTP ${r.status}`; } catch { return `HTTP ${r.status}`; } };
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// limitOf is the kind of a 429 by its message: the Thatch server's limits
// on what runs at once all begin "At most N" (spec §5); any other is
// 'limited'.
export const limitOf = (message) => (/^At most \d/.test(String(message || '')) ? 'busy' : 'limited');

// waitOf is how long a busy answer asks to wait, in ms: its Retry-After,
// in seconds or as a date; 1 s without one.
export function waitOf(r, now = Date.now()) {
  const v = r && r.retryAfter != null ? String(r.retryAfter).trim() : '';
  let ms = 1000;
  if (/^\d+$/.test(v)) ms = Number(v) * 1000;
  else if (v && Number.isFinite(Date.parse(v))) ms = Math.max(0, Date.parse(v) - now);
  return Math.min(ms, BUSY.most);
}

// patient makes a request, and again while it is answered 429 (by the
// Thatch server or the API server): at most BUSY.tries times, as BUSY
// says. onBusy hears of each wait, with the number of the attempt that
// follows.
export async function patient(request, req, { sleep = delay, now = Date.now, onBusy } = {}) {
  const began = now();
  let waited = 0;
  for (let n = 1; ; n++) {
    const r = await request(req);
    if (r.status !== 429 || n >= BUSY.tries) return r;
    const ms = waitOf(r, now());
    if (waited + ms > BUSY.within || now() - began + ms > BUSY.until) return r;
    if (onBusy) onBusy(n + 1);
    await sleep(ms);
    waited += ms;
  }
}

const limited = (r) => ({ ok: false, kind: limitOf(messageOf(r)), error: messageOf(r) });

// connectContext is connect for a context: open(context) opens it on the
// server (the worker), setContext gives its id to the transport, request
// is the transport's. onBusy hears that a request was answered 429 and
// connect asks again.
export async function connectContext({ context, open, setContext, request, sleep, now, onBusy }) {
  if (!context) return { ok: false, kind: 'config', error: 'This tab has no context.' };
  let o;
  try {
    o = await open(context);
  } catch (e) {
    // Opening is not asked again: the server's limits there (contexts
    // open, attempts) do not pass in a few seconds.
    return { ok: false, kind: e.status === 429 ? limitOf(e.message) : e.kind || 'unreachable', error: e.message };
  }
  setContext(o.id);
  const ask = (req) => patient(request, req, { sleep, now, onBusy });
  const v = await ask({ path: '/version', headers: { Accept: 'application/json' } });
  if (v.status === 429) return limited(v);
  if (v.status === 401) return { ok: false, kind: 'unauthorized', error: messageOf(v) };
  if (!ok(v.status) && v.status !== 403) return { ok: false, kind: 'unreachable', error: versionFailed(v) };
  let version = '';
  try { version = JSON.parse(v.text).gitVersion || ''; } catch { /* none */ }
  let user = { username: null, groups: [] };
  const r = await ask({
    method: 'POST', path: '/apis/authentication.k8s.io/v1/selfsubjectreviews',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' }),
  });
  if (r.status === 429) return limited(r);
  if (ok(r.status)) {
    try {
      const u = JSON.parse(r.text).status.userInfo;
      user = { username: u.username || null, groups: u.groups || [] };
    } catch { /* none */ }
  }
  return { ok: true, server: o.server, version, user, namespace: o.namespace || 'default' };
}
