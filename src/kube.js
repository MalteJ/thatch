// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The cluster's API server, as the window reaches it: through
// transport.js, which goes to the backend inside Tauri, where the context's
// credentials are added, or to /kube in a browser on `npm run dev`, which
// Vite passes to a `kubectl proxy`. The window holds no credential.

import * as transport from './transport.js';

export const TABLE = 'application/json;as=Table;g=meta.k8s.io;v=v1';
const DISCOVERY = [
  'application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList',
  'application/json;g=apidiscovery.k8s.io;v=v2beta1;as=APIGroupDiscoveryList',
  'application/json',
].join(',');

export class ApiError extends Error {
  constructor(status, message, reason = '', details = null) {
    super(message);
    this.status = status;
    this.reason = reason;
    this.details = details;
  }
}

// query makes a query string of the options that are set.
export function query(opts = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(opts)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    q.set(k, String(v));
  }
  const s = q.toString();
  return s ? '?' + s : '';
}

// clean drops the options that are not set.
const clean = (opts) => Object.fromEntries(Object.entries(opts || {}).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false));

// errorOf makes an ApiError of an answer that is not 2xx: its Status's
// message and reason when it has one.
export function errorOf(status, text) {
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  const msg = (data && data.message) || (text && text.slice(0, 500)) || `HTTP ${status}`;
  return new ApiError(status, msg, (data && data.reason) || '', data && data.details);
}

const ok = (status) => status >= 200 && status < 300;

// aborted says whether an error is a request's own signal ending it: a
// view that went away, or a request that a newer one replaced. It is no
// error to show.
export const aborted = (e) => !!e && e.name === 'AbortError';

// call makes one request and returns its body, parsed as JSON, or throws
// an ApiError.
async function call(path, { method = 'GET', accept = 'application/json', body, contentType, query: q, signal } = {}) {
  const headers = { Accept: accept };
  if (body !== undefined) headers['Content-Type'] = contentType || 'application/json';
  const res = await transport.request({
    method, path, query: clean(q), headers, signal,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (!ok(res.status)) throw errorOf(res.status, res.text);
  if (!res.text) return null;
  try {
    return JSON.parse(res.text);
  } catch {
    return res.text;
  }
}

export const get = (path, opts = {}) => call(path, opts);

// list returns a list's items (all pages, unless limit is given).
export async function list(path, opts = {}) {
  const { signal, ...q } = opts;
  const items = [];
  let cont = '';
  let rv = '';
  do {
    const l = await call(path, { query: { ...q, continue: cont || undefined }, signal });
    items.push(...((l && l.items) || []));
    cont = (l && l.metadata && l.metadata.continue) || '';
    rv = rv || (l && l.metadata && l.metadata.resourceVersion) || '';
  } while (cont && !q.limit);
  items.resourceVersion = rv;
  return items;
}

// table asks for a list (or one object) as the server's Table, each row
// with its object's metadata.
export function table(path, { labelSelector, fieldSelector, limit, continue: cont, includeObject = 'Metadata', signal } = {}) {
  return call(path, { accept: TABLE, query: { labelSelector, fieldSelector, limit, continue: cont, includeObject }, signal });
}

export const post = (path, body, opts = {}) => call(path, { ...opts, method: 'POST', body });

// rowObject is a Table row's object (its metadata, with includeObject).
export const rowObject = (row) => (row && row.object) || null;

// lines makes an onChunk of an onLine: it joins the pieces that split a
// line. Call its flush() at the end for a last line without a newline.
export function lines(onLine) {
  let buf = '';
  const f = (text) => {
    buf += text;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      onLine(line);
    }
  };
  f.flush = () => {
    if (buf) onLine(buf);
    buf = '';
  };
  return f;
}

// streamLines makes a streaming request and gives its body line by line;
// a status other than 2xx throws, with its body's Status as the error.
// The status is known at the start when the transport calls onStart;
// otherwise a first line that is a Status is held back until the end
// tells whether it was an error's body.
export async function streamLines(path, onLine, { accept = 'application/json', query: q, signal } = {}) {
  let status = 0;
  let errText = '';
  let held = null;
  let first = true;
  const feed = lines((line) => {
    if (first) {
      first = false;
      if (!status && /^\s*\{\s*"kind"\s*:\s*"Status"/.test(line)) { held = line; return; }
    }
    if (held !== null) { onLine(held); held = null; }
    onLine(line);
  });
  const head = await transport.stream({ method: 'GET', path, query: clean(q), headers: { Accept: accept }, signal }, (t) => {
    if (status && !ok(status)) errText += t;
    else feed(t);
  }, (h) => { status = h.status; });
  if (!ok(head.status)) {
    if (signal && signal.aborted) return head;
    feed.flush();
    throw errorOf(head.status, errText || held || '');
  }
  feed.flush();
  if (held !== null) onLine(held);
  return head;
}


// --------------------------------------------------------------- watch --

// versionOf is the resource version an event's object carries; a Table's
// is its row's object's.
export function versionOf(obj) {
  if (!obj) return '';
  const row = obj.rows && obj.rows[0];
  if (row && row.object && row.object.metadata) return row.object.metadata.resourceVersion || '';
  return (obj.metadata && obj.metadata.resourceVersion) || '';
}

const expired = (o) => o && (o.code === 410 || o.reason === 'Expired' || o.reason === 'Gone');

// watch follows a list from resourceVersion: onEvent({type, object}) for
// each ADDED, MODIFIED and DELETED. It reconnects from the last version it
// saw when the stream ends or breaks. When the version is too old (410
// Expired), it calls relist(), which lists again and returns the new
// version, or, without one, gives { type: 'EXPIRED' } to onEvent and ends.
// With table, each event's object is a Table of one row; query adds
// selectors. Returns stop().
export function watch(path, onEvent, { resourceVersion = '', table: asTable = false, query: extra = {}, relist, onError, onState } = {}) {
  let rv = resourceVersion;
  let stopped = false;
  let ctl = null;
  let failures = 0;
  let timer = null;

  let pending = null; // an ERROR event's error, which ends the stream

  const handle = (line) => {
    if (!line.trim() || pending) return;
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.type === 'ERROR') {
      const o = ev.object || {};
      pending = expired(o) ? new ApiError(410, o.message || 'expired', 'Expired') : new ApiError(o.code || 500, o.message || 'watch error', o.reason || '');
      ctl.abort();
      return;
    }
    const v = versionOf(ev.object);
    if (v) rv = v;
    if (ev.type === 'BOOKMARK') return;
    failures = 0;
    onEvent(ev);
  };

  const run = async () => {
    if (stopped) return;
    ctl = new AbortController();
    pending = null;
    const q = { ...extra, watch: 1, allowWatchBookmarks: true, resourceVersion: rv || undefined };
    if (asTable && !q.includeObject) q.includeObject = 'Metadata';
    const began = Date.now();
    try {
      if (onState) onState('live');
      await streamLines(path, handle, { accept: asTable ? TABLE : 'application/json', query: q, signal: ctl.signal });
      if (pending) throw pending;
      if (stopped) return;
      // The server ended the watch (its timeout): go on at once, unless
      // it ends them as soon as they begin.
      if (Date.now() - began > 2000) { failures = 0; run(); } else retry();
    } catch (e) {
      if (stopped || (e.name === 'AbortError' && !pending)) return;
      if (e.status === 410 || e.reason === 'Expired') {
        if (relist) {
          try {
            rv = (await relist()) || '';
          } catch (x) {
            if (onError) onError(x);
          }
          if (!stopped) retry();
        } else {
          onEvent({ type: 'EXPIRED' });
          stopped = true;
        }
        return;
      }
      if (onError) onError(e);
      if (onState) onState('retrying');
      retry();
    }
  };
  const retry = () => {
    failures += 1;
    const ms = Math.min(30e3, 500 * 2 ** Math.min(failures, 6));
    timer = setTimeout(run, ms);
  };
  run();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (ctl) ctl.abort();
  };
}

// stream reads a body that streams text (a pod's log), line by line, until
// it ends or is aborted.
export function stream(path, onLine, { query: q, signal } = {}) {
  return streamLines(path, onLine, { accept: '*/*', query: q, signal });
}

// ----------------------------------------------------------- discovery --

// discover lists every kind the server serves: aggregated discovery (v2,
// or v2beta1) on /api and /apis, and the legacy discovery when the server
// has neither.
export async function discover({ signal } = {}) {
  const [core, groups] = await Promise.all([
    call('/api', { accept: DISCOVERY, signal }),
    call('/apis', { accept: DISCOVERY, signal }),
  ]);
  if (core && core.kind === 'APIGroupDiscoveryList' && groups && groups.kind === 'APIGroupDiscoveryList') {
    return [...fromAggregated(core), ...fromAggregated(groups)];
  }
  return legacyDiscovery(core, groups, signal);
}

// kubeVersionOrder compares two versions of a group as Kubernetes ranks
// them: GA before beta before alpha, a higher major and then a higher
// minor first (v1 > v1beta2 > v1beta1 > v1alpha1); versions not of this
// form after them, by name. Negative when a comes first.
export function kubeVersionOrder(a, b) {
  const rank = (v) => {
    const m = /^v(\d+)(?:(alpha|beta)(\d+))?$/.exec(v);
    if (!m) return null;
    return [m[2] === 'alpha' ? 0 : m[2] === 'beta' ? 1 : 2, Number(m[1]), m[3] ? Number(m[3]) : 0];
  };
  const x = rank(a);
  const y = rank(b);
  if (x && !y) return -1;
  if (!x && y) return 1;
  if (!x && !y) return a < b ? -1 : a > b ? 1 : 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
}

// mergeVersions makes one list of a group's kinds out of the kinds of each
// of its versions (lists in the order the server gives, the preferred one
// first): a kind is taken from the preferred version when it serves it,
// else from the first other one by kubeVersionOrder. Each kind keeps
// every version that serves it, in that order, in versions; so a kind
// served only in v1beta1 of a group that prefers v1 is still found.
export function mergeVersions(perVersion) {
  if (!perVersion.length) return [];
  const [preferred, ...rest] = perVersion;
  const order = [preferred, ...rest.slice().sort((a, b) => kubeVersionOrder(a.version, b.version))];
  const out = new Map();
  for (const { version, kinds } of order) {
    for (const k of kinds) {
      const key = k.kind || k.resource;
      const had = out.get(key);
      if (had) {
        if (!had.versions.includes(version)) had.versions.push(version);
      } else {
        out.set(key, { ...k, version, versions: [version] });
      }
    }
  }
  return [...out.values()];
}

const fromDiscoveryResource = (group, version, r) => ({
  group, version, resource: r.resource,
  kind: (r.responseKind && r.responseKind.kind) || '',
  singular: r.singularResource || '',
  namespaced: r.scope === 'Namespaced',
  verbs: r.verbs || [], shortNames: r.shortNames || [], categories: r.categories || [],
  subresources: (r.subresources || []).map((s) => s.subresource),
});

// fromAggregated makes kinds of an APIGroupDiscoveryList: the resources of
// all versions of each group, merged (mergeVersions); the server lists a
// group's versions with its preferred one first.
export function fromAggregated(list) {
  const out = [];
  for (const g of (list && list.items) || []) {
    const group = (g.metadata && g.metadata.name) || '';
    out.push(...mergeVersions((g.versions || []).map((v) => ({
      version: v.version, kinds: (v.resources || []).map((r) => fromDiscoveryResource(group, v.version, r)),
    }))));
  }
  return out;
}

// fromResourceList makes kinds of a legacy APIResourceList.
export function fromResourceList(group, version, l) {
  const all = (l && l.resources) || [];
  const subs = {};
  for (const r of all) {
    const [main, sub] = r.name.split('/');
    if (sub) (subs[main] = subs[main] || []).push(sub);
  }
  return all.filter((r) => !r.name.includes('/')).map((r) => ({
    group, version, resource: r.name, kind: r.kind, singular: r.singularName || '',
    namespaced: !!r.namespaced, verbs: r.verbs || [], shortNames: r.shortNames || [], categories: r.categories || [],
    subresources: subs[r.name] || [],
  }));
}

async function legacyDiscovery(core, groups, signal) {
  const lists = [];
  const coreV = ((core && core.versions) || ['v1'])[0]; // the core group has one version
  lists.push(call(`/api/${coreV}`, { signal }).then((l) => mergeVersions([{ version: coreV, kinds: fromResourceList('', coreV, l) }])).catch(() => []));
  for (const g of (groups && groups.groups) || []) {
    const pv = g.preferredVersion || (g.versions || [])[0];
    if (!pv) continue;
    // every version of the group, the preferred one first
    const vs = [pv, ...(g.versions || []).filter((v) => v.version !== pv.version)];
    lists.push(Promise.all(vs.map((v) => call(`/apis/${v.groupVersion}`, { signal })
      .then((l) => ({ version: v.version, kinds: fromResourceList(g.name, v.version, l) }))
      .catch(() => ({ version: v.version, kinds: [] }))))
      .then(mergeVersions));
  }
  return (await Promise.all(lists)).flat();
}

// ---------------------------------------------------------------- paths --

// pathOf is the path of a kind's objects: in a namespace, or in all of
// them when ns is empty; of one object when name is given.
export function pathOf(k, ns = '', name = '') {
  let p = k.group ? `/apis/${k.group}/${k.version}/` : `/api/${k.version}/`;
  if (k.namespaced && ns) p += `namespaces/${encodeURIComponent(ns)}/`;
  p += k.resource;
  if (name) p += '/' + encodeURIComponent(name);
  return p;
}

// ---------------------------------------------------------------- rights --

const REVIEWS = '/apis/authorization.k8s.io/v1/';

// can asks whether the person may do verb on a resource, or on the one of
// that name (a SelfSubjectAccessReview).
export async function can(verb, resource, ns = '', group = '', subresource = '', name = '') {
  const r = await post(REVIEWS + 'selfsubjectaccessreviews', {
    apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
    spec: { resourceAttributes: { verb, group, resource, namespace: ns || undefined, subresource: subresource || undefined, name: name || undefined } },
  });
  return !!(r && r.status && r.status.allowed);
}

// rules asks what the person may do in a namespace (a
// SelfSubjectRulesReview): { resourceRules, incomplete }.
export async function rules(ns) {
  const r = await post(REVIEWS + 'selfsubjectrulesreviews', {
    apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectRulesReview', spec: { namespace: ns || 'default' },
  });
  const st = (r && r.status) || {};
  return { resourceRules: st.resourceRules || [], incomplete: !!st.incomplete, error: st.evaluationError || '' };
}

const has = (list, v) => (list || []).includes('*') || (list || []).includes(v);

// allows says whether rules let a person do verb on a group's resource:
// true, false, or null when the review was incomplete and its rules do
// not say yes (another authorizer may still allow it).
export function allows(review, verb, group, resource) {
  if (!review) return null;
  const yes = review.resourceRules.some((r) => has(r.verbs, verb) && has(r.apiGroups, group)
    && has(r.resources, resource) && !(r.resourceNames && r.resourceNames.length));
  if (yes) return true;
  return review.incomplete ? null : false;
}

// kube is the client, as components.jsx and the views use it.
export const kube = { get, list, table, post, watch, stream, can, rules, discover };
