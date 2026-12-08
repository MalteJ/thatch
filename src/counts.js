// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// How many objects each kind has, cheaply: one GET with limit=1 per kind,
// as PartialObjectMetadataList, so that no object's body comes back. The
// list's remainingItemCount says how many more there are; where the
// server does not say (an aggregated API, or a list it cannot count), a
// continue token says there are more: "1+".
//
// The sidebar shows the kinds with objects, and folds the empty ones
// away (fold, below).

import { kindKey } from './kinds.js';

export const PARTIAL = 'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1,application/json';
export const PARALLEL = 8;

// countOf is a list's count: { n, more }, more when there are more than n
// that the server did not count.
export function countOf(list) {
  const items = (list && list.items) || [];
  const md = (list && list.metadata) || {};
  const rest = Number(md.remainingItemCount) || 0;
  return { n: items.length + rest, more: !rest && !!md.continue };
}

// countText is a count as the sidebar shows it.
export const countText = (c) => (c && c.n != null ? `${c.n}${c.more ? '+' : ''}` : '');

// isEmpty: a count that says no object. Unknown (not counted, failed) is
// not empty: the kind keeps showing.
export const isEmpty = (c) => !!c && c.n === 0 && !c.more;

// mapLimit runs fn on each item, at most n at a time.
export async function mapLimit(items, n, fn) {
  let i = 0;
  const run = async () => { while (i < items.length) { const it = items[i++]; await fn(it); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

// countKinds counts the objects of kinds in a namespace ('' for all
// namespaces; cluster-scoped kinds are counted cluster-wide), with
// get(path, { accept, query, signal }) and path(kind, ns). It gives a
// Map of kindKey to { n, more }, { denied: true } for a 403, or
// { error } for another failure; onCount(key, count) as each comes.
export async function countKinds(kinds, ns, { get, path, signal, parallel = PARALLEL, onCount = () => {} } = {}) {
  const out = new Map();
  await mapLimit(kinds, parallel, async (k) => {
    if (signal && signal.aborted) return;
    let c;
    try {
      const l = await get(path(k, k.namespaced ? ns : ''), { accept: PARTIAL, query: { limit: 1 }, signal });
      c = countOf(l);
    } catch (e) {
      if (signal && signal.aborted) return;
      c = e && e.status === 403 ? { denied: true } : { error: (e && e.message) || String(e) };
    }
    out.set(kindKey(k), c);
    onCount(kindKey(k), c);
  });
  return out;
}

// fold splits the sidebar (kinds.js, sidebar()) by the counts. Each
// section gets shown (kinds with objects, the current kind, and those not
// counted) and empty (the others: no objects, or a 403 when counted).
// Groups (custom, more) are shown when one of their kinds is, and are
// emptyGroups otherwise. Until ready (the first count is done), and while
// searching, nothing is folded away.
export function fold(s, counts, { current = '', ready = false, searching = false } = {}) {
  const keep = (k) => {
    if (!ready || searching || kindKey(k) === current) return true;
    const c = counts && counts.get(kindKey(k));
    return !(isEmpty(c) || (c && c.denied));
  };
  const split = (items) => ({ shown: items.filter(keep), empty: items.filter((k) => !keep(k)) });
  const groups = (list) => {
    const parts = list.map((g) => ({ ...g, ...split(g.items) }));
    return { groups: parts.filter((g) => g.shown.length), emptyGroups: parts.filter((g) => !g.shown.length) };
  };
  return {
    sections: s.sections.map((sec) => ({ ...sec, ...split(sec.items) })),
    custom: groups(s.custom),
    more: groups(s.more),
  };
}
