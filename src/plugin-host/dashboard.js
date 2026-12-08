// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// What a perspective's dashboard widgets show (ADR 0011), worked out of
// their queries' objects: a number, a distribution, a breakdown, rows,
// meters, what needs attention, recent activity. Data in, data out; the
// widgets (ui/Dashboard.jsx) draw it.

import { get, shape } from './jsonpath.js';
import { holds } from './predicate.js';
import { renderText } from './template.js';

const SUFFIX = { n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50 };

// quantity reads a number or a Kubernetes quantity (500m, 2Gi, 1.5); NaN
// when it is neither.
export function quantity(v) {
  if (typeof v === 'number') return v;
  const m = /^\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*([a-zA-Z]{0,2})\s*$/.exec(String(v ?? ''));
  if (!m) return NaN;
  if (!m[2]) return Number(m[1]);
  return m[2] in SUFFIX ? Number(m[1]) * SUFFIX[m[2]] : NaN;
}

const str = (v) => (v === undefined || v === null || v === '' ? '' : String(v));

// stat is a stat widget's number: the count of objects, or the sum of a
// path's values.
export function stat(items, w) {
  if (!items) return null;
  if (!w.sum) return items.length;
  let n = 0;
  for (const o of items) { const q = quantity(get(o, w.sum)); if (!Number.isNaN(q)) n += q; }
  return n;
}

// UNITS are what a stat's unit divides its sum by; a unit not here is
// only a word after the number.
const UNITS = { B: 1, KiB: 2 ** 10, MiB: 2 ** 20, GiB: 2 ** 30, TiB: 2 ** 40, PiB: 2 ** 50, Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50,
  kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15, k: 1e3, M: 1e6, G: 1e9, T: 1e12, m: 1e-3 };

// inUnit is a number in a stat's unit.
export const inUnit = (n, unit) => (n === null || n === undefined || !unit || !(unit in UNITS) ? n : n / UNITS[unit]);

// distribution counts objects by a path's value: [{ value, count, tone }],
// in the widget's order, then the others by count; a missing value is
// "—".
export function distribution(items, w) {
  const counts = new Map();
  for (const o of items || []) {
    const v = str(get(o, w.by)) || '—';
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  const order = w.order || [];
  const rank = (v) => { const i = order.indexOf(v); return i < 0 ? order.length : i; };
  return [...counts.entries()]
    .map(([value, count]) => ({ value, count, tone: (w.tones && w.tones[value]) || 'off' }))
    .sort((a, b) => rank(a.value) - rank(b.value) || b.count - a.count || (a.value < b.value ? -1 : 1));
}

// breakdown counts objects by a path's value, with a row for each key
// (the values of keys.path in keyItems) even at zero: [{ key, count }],
// most first.
export function breakdown(items, w, keyItems) {
  const counts = new Map();
  if (w.keys && keyItems) for (const o of keyItems) { const k = str(get(o, w.keys.path)); if (k) counts.set(k, 0); }
  for (const o of items || []) {
    const k = str(get(o, w.by)) || '—';
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const rows = [...counts.entries()].map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || (a.key < b.key ? -1 : 1));
  return w.limit ? rows.slice(0, w.limit) : rows;
}

// rows are a list widget's objects: filtered by text (in the name, the
// namespace and the columns' values), sorted, limited; each { object,
// cells }.
export function rows(items, w, filter = '') {
  const f = String(filter || '').trim().toLowerCase();
  let out = (items || []).map((o) => ({ object: o, cells: (w.columns || []).map((c) => str(get(o, c.path))) }));
  if (f) out = out.filter((r) => [r.object.metadata.name, r.object.metadata.namespace || '', ...r.cells].join(' ').toLowerCase().includes(f));
  const s = w.sort || { path: '.metadata.name' };
  const key = (o) => { const v = get(o, s.path); const q = quantity(v); return Number.isNaN(q) || typeof v === 'string' && /[T:-]/.test(v) ? str(v) : q; };
  out.sort((a, b) => {
    const x = key(a.object);
    const y = key(b.object);
    const d = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
    return s.desc ? -d : d;
  });
  return w.limit ? out.slice(0, w.limit) : out;
}

// meters are a meter widget's rows: { object, label, value, max, share
// (0…1, or null when there is no max) }. value is a path's, or the count
// of countItems that name the object at count.refersBack.
export function meters(items, w, countItems) {
  return (items || []).map((o) => {
    let value;
    if (w.count) {
      const name = o.metadata.name;
      value = (countItems || []).filter((x) => str(get(x, w.count.refersBack)) === name).length;
    } else value = quantity(get(o, w.value));
    const max = quantity(get(o, w.max));
    const label = w.label ? renderText(w.label, { object: o }) : o.metadata.name;
    return { object: o, label, value: Number.isNaN(value) ? null : value, max: Number.isNaN(max) ? null : max,
      share: !Number.isNaN(value) && max > 0 ? Math.min(1, value / max) : null };
  }).sort((a, b) => (b.share ?? -1) - (a.share ?? -1) || (a.label < b.label ? -1 : 1));
}

const SEVERITY = { bad: 0, warn: 1, wait: 2, sleep: 3, off: 4, good: 5 };

const lookupsOf = (r) => (!r.lookup ? [] : Array.isArray(r.lookup) ? r.lookup : [r.lookup]);

// lookedUp is what a rule's lookups (Thatch 0.4) find for an object: by
// each one's as, the value at its path (a template over object) in the
// object of its kind whose name is at its name path in this one (and, for
// one in a namespace, whose namespace is at its namespace path, the
// object's own by default). objectsOf(j) are the j-th lookup's objects.
//
//   "lookup": { "group": "core.gardener.cloud", "kind": "CloudProfile",
//     "name": ".spec.cloudProfileName", "as": "expires",
//     "path": ".spec.kubernetes.versions[?(@.version=='{{ object.spec.kubernetes.version }}')].expirationDate" }
//   "when": { "path": ".lookup.expires", "within": "720h" }
export function lookedUp(r, o, objectsOf) {
  const out = {};
  lookupsOf(r).forEach((l, j) => {
    const name = get(o, l.name);
    if (name == null || name === '') return;
    const ns = l.namespace ? get(o, l.namespace) : o.metadata.namespace;
    const hit = (objectsOf(j) || []).find((x) => x.metadata.name === name && (!x.metadata.namespace || x.metadata.namespace === ns));
    if (!hit) return;
    const path = l.path.includes('{{') ? renderText(l.path, { object: o }) : l.path;
    if (!shape(path)) return;
    try { out[l.as] = get(hit, path); } catch { /* a path that cannot be read finds nothing */ }
  });
  return out;
}

// attention are the objects that need attention: of each object, the
// first rule that holds (rule.query's objects, or the widget's), with its
// title and tone; the most severe first, then the newest. A rule's when
// and title read what its lookups found as .lookup (and lookup).
// lookupItems(r, i, j) are the objects of rule i's j-th lookup.
export function attention(w, itemsOf, lookupItems = () => [], now = new Date().toISOString()) {
  const out = [];
  const seen = new Set();
  w.rules.forEach((r, i) => {
    for (const o of itemsOf(r, i) || []) {
      const id = o.metadata.uid || `${o.kind}/${o.metadata.namespace}/${o.metadata.name}`;
      if (seen.has(id)) continue;
      const lookup = r.lookup ? lookedUp(r, o, (j) => lookupItems(r, i, j)) : null;
      const env = { object: o, lookup, now };
      if (!holds(r.when, lookup ? { ...o, lookup } : o, env)) continue;
      seen.add(id);
      // a rule with a query of its own lists objects of its kind; its pill
      // may name a path (.status.state)
      const pill = r.pill ? get(o, r.pill) : undefined;
      out.push({
        object: o, title: renderText(r.title, env), tone: r.tone || 'warn',
        kind: r.query ? { group: r.query.group || '', kind: r.query.kind } : null,
        pill: pill === undefined || pill === null || pill === '' ? null : String(pill),
      });
    }
  });
  const t = (o) => String(o.metadata.creationTimestamp || '');
  return out.sort((a, b) => (SEVERITY[a.tone] ?? 9) - (SEVERITY[b.tone] ?? 9) || (t(a.object) < t(b.object) ? 1 : t(a.object) > t(b.object) ? -1 : 0));
}

// eventTime is when an event last happened.
export const eventTime = (e) => e.lastTimestamp || e.eventTime || (e.series && e.series.lastObservedTime) || e.firstTimestamp || e.metadata.creationTimestamp || '';

// activity are the recent events of a kind's objects: their involved
// object is of the kind (its group, from apiVersion); newest first.
export function activity(events, kind, limit = 10) {
  const group = kind ? kind.group || '' : null;
  return (events || [])
    .filter((e) => e.involvedObject && (!kind || (e.involvedObject.kind === kind.kind
      && (String(e.involvedObject.apiVersion || '').includes('/') ? e.involvedObject.apiVersion.split('/')[0] : '') === group)))
    .sort((a, b) => (eventTime(a) < eventTime(b) ? 1 : eventTime(a) > eventTime(b) ? -1 : 0))
    .slice(0, limit);
}

const EVENTS = { group: '', kind: 'Event' };

// queriesOf are the queries a widget reads: its query first, then those
// of: of, keys, count, the rules' own, and the events of activity. A view
// or a text without a query reads nothing.
export function queriesOf(w) {
  if ((w.widget === 'view' || w.widget === 'text') && !w.query) return [];
  if (w.widget === 'activity') return [{ ...EVENTS, namespace: (w.query && w.query.namespace) || 'current' }];
  const qs = [w.query || null];
  if (w.of) qs.push(w.of);
  if (w.keys) qs.push(w.keys.query);
  if (w.count) qs.push(w.count.query);
  for (const r of w.rules || []) {
    if (r.query) qs.push(r.query);
    for (const l of lookupsOf(r)) qs.push({ group: l.group || '', kind: l.kind, namespace: 'all' });
  }
  return qs;
}
