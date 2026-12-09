// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The objects of a perspective's queries (ADR 0011): listed and watched
// once per path and selector, however many widgets read them, with the
// person's rights; a plugin's query only within what it declares and the
// person granted (relay.js's refusedWhy), as its frame's requests are.

import { useEffect, useMemo, useState } from 'react';
import { aborted, kube, pathOf } from '../../kube.js';
import { refusedWhy } from '../relay.js';
import { holds } from '../predicate.js';

const uidOf = (o) => o.metadata.uid || `${o.metadata.namespace}/${o.metadata.name}`;
const subs = new Map(); // key → { items: Map, state, listeners: Set, stop }
export const LINGER = 3000; // ms a query is kept after its last reader

// subscribe reads a query's objects for listener, which gets { items,
// err } at once and on each change; it returns the end of it.
export function subscribe(key, path, q, listener) {
  let s = subs.get(key);
  if (!s) {
    s = { items: new Map(), state: { items: null, err: null }, listeners: new Set(), stop: () => {} };
    subs.set(key, s);
    const sub = s;
    let alive = true;
    // A query no one reads any more is not read to its end.
    const ctl = new AbortController();
    const publish = () => {
      sub.state = { items: [...sub.items.values()], err: null };
      for (const l of sub.listeners) l(sub.state);
    };
    const first = async () => {
      const items = await kube.list(path, { ...q, signal: ctl.signal });
      sub.items.clear();
      for (const o of items) sub.items.set(uidOf(o), o);
      publish();
      return items.resourceVersion;
    };
    let stopWatch = () => {};
    first().then((rv) => {
      if (!alive) return;
      stopWatch = kube.watch(path, (ev) => {
        if (!alive || !ev.object || !ev.object.metadata) return;
        if (ev.type === 'DELETED') sub.items.delete(uidOf(ev.object)); else sub.items.set(uidOf(ev.object), ev.object);
        publish();
      }, { resourceVersion: rv, relist: first, query: q });
    }, (e) => {
      if (!alive || aborted(e)) return;
      sub.state = { items: [], err: e };
      for (const l of sub.listeners) l(sub.state);
    });
    s.stop = () => { alive = false; ctl.abort(); stopWatch(); };
  }
  s.listeners.add(listener);
  listener(s.state);
  return () => {
    s.listeners.delete(listener);
    // Kept a little, for the next page that reads the same: a watch
    // counts against the account's requests on the Thatch server, so not
    // for long.
    setTimeout(() => {
      if (!s.listeners.size && subs.get(key) === s) { s.stop(); subs.delete(key); }
    }, LINGER);
  };
}

// resolve is a query's kind, path and selectors in a namespace (the
// picker's; '' for all): { kind, path, q } or { missing } when the
// cluster serves no such kind.
export function resolve(query, served, ns) {
  const kind = query ? served(query) : null;
  if (!kind) return { missing: true };
  const where = query.namespace === 'all' ? '' : !query.namespace || query.namespace === 'current' ? ns || '' : query.namespace;
  const path = pathOf(kind, kind.namespaced ? where : '');
  const q = {};
  if (query.selector) q.labelSelector = query.selector;
  if (query.fieldSelector) q.fieldSelector = query.fieldSelector;
  return { kind, path, q };
}

// useQueries are queries' objects, each { items (null while read), err,
// refused (why the plugin may not), missing (no such kind), kind }.
export function useQueries(plugin, queries, served, ns) {
  const rs = useMemo(() => (queries || []).map((q) => {
    const r = q ? resolve(q, served, ns) : { missing: true };
    const refused = r.missing ? '' : refusedWhy(plugin, { method: 'GET', path: r.path, query: r.q });
    return { ...r, query: q, refused, key: r.missing || refused ? '' : `${r.path}?${new URLSearchParams(r.q)}` };
  }), [plugin, queries, served, ns]);
  const keys = rs.map((r) => r.key).join(' ');
  const [st, setSt] = useState({});
  useEffect(() => {
    const offs = [];
    for (const r of rs) {
      if (!r.key) continue;
      offs.push(subscribe(r.key, r.path, r.q, (s) => setSt((o) => (o[r.key] === s ? o : { ...o, [r.key]: s }))));
    }
    return () => offs.forEach((f) => f());
  }, [keys]); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => rs.map((r) => {
    if (r.missing) return { items: [], err: null, refused: '', missing: true, kind: null };
    if (r.refused) return { items: [], err: null, refused: r.refused, missing: false, kind: r.kind };
    const s = st[r.key];
    const items = s ? s.items : null;
    return { items: items && r.query.where ? items.filter((o) => holds(r.query.where, o)) : items, err: s ? s.err : null, refused: '', missing: false, kind: r.kind };
  }), [rs, st]);
}

// useQuery is one query's objects, as useQueries.
export function useQuery(plugin, query, served, ns) {
  const qs = useMemo(() => [query], [query]);
  return useQueries(plugin, qs, served, ns)[0];
}
