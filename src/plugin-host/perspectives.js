// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Perspectives (ADR 0011): the views a window can switch between, their
// routes, and what a perspective's sidebar entries and namespace picker
// are. Kubernetes is the built-in one; each active, granted plugin may
// bring more.
//
//   #/p/<plugin>.<perspective>                     its home
//   #/p/<plugin>.<perspective>/page/<page>         a page
//   #/p/<plugin>.<perspective>/list/<entry>        a list entry
//   #/p/<plugin>.<perspective>/flow/<flow>[/<run>] a flow, a run of it
//   #/p/<plugin>.<perspective>/kinds/…             a route of routes.js, in it
//
// A plugin's id has one dot, so <plugin>.<perspective> has two, and a
// sidebar section's route (#/p/<plugin>/<entry>, routes.js) has one.

import { svgOf } from '../svgicon.js';
import { isGranted } from '../plugins.js';
import { holds } from './predicate.js';
import { all } from './jsonpath.js';

export const KUBERNETES = 'kubernetes';

const enc = encodeURIComponent;

// perspectiveKey is a plugin's perspective's key: maltej.feos.feos.
export const perspectiveKey = (pluginId, id) => `${pluginId}.${id}`;

// splitKey is a key's plugin id and perspective id, or null.
export function splitKey(key) {
  const parts = String(key || '').split('.');
  if (parts.length !== 3 || parts.some((x) => !/^[a-z0-9-]+$/.test(x))) return null;
  return { plugin: `${parts[0]}.${parts[1]}`, id: parts[2] };
}

// parsePerspectiveRoute reads a hash of a perspective: { key, sub }, sub
// one of { type: home }, { type: page, id }, { type: list, id }, { type:
// flow, flow, run }, { type: inner, hash } (a routes.js route in it); or
// null when the hash is not a perspective's.
export function parsePerspectiveRoute(hash) {
  const [p, q] = String(hash || '').replace(/^#/, '').split('?');
  const raw = p.split('/').filter(Boolean);
  if (raw[0] !== 'p' || raw.length < 2) return null;
  const key = decodeURIComponent(raw[1]);
  if (!splitKey(key)) return null;
  const rest = raw.slice(2);
  const seg = rest.map(decodeURIComponent);
  let sub = { type: 'home' };
  if (seg[0] === 'page' && seg[1]) sub = { type: 'page', id: seg[1] };
  else if (seg[0] === 'list' && seg[1]) sub = { type: 'list', id: seg[1] };
  else if (seg[0] === 'flow' && seg[1]) sub = { type: 'flow', flow: seg[1], run: seg[2] || '' };
  else if (seg[0] === 'kinds') sub = { type: 'inner', hash: `#/${rest.join('/')}${q !== undefined ? `?${q}` : ''}` };
  return { key, sub };
}

// perspectivePath is a perspective's route: its home, or a sub path
// (page/<id>, list/<id>, flow/<id>/<run>).
export function perspectivePath(key, ...sub) {
  return `#/p/${enc(key)}${sub.filter((x) => x !== undefined && x !== '').map((x) => `/${enc(x)}`).join('')}`;
}

// within keeps a routes.js route (#/kinds/…) in a perspective; any other
// is left as it is.
export function within(key, hash) {
  if (!key || key === KUBERNETES || !String(hash).startsWith('#/kinds/')) return hash;
  return `#/p/${enc(key)}${String(hash).slice(1)}`;
}

// innerHash is what routes.js reads of a hash: a perspective's inner route,
// or the hash itself.
export function innerHash(hash) {
  const r = parsePerspectiveRoute(hash);
  if (!r) return hash;
  return r.sub.type === 'inner' ? r.sub.hash : '#/';
}

// perspectivesOf are the perspectives of a window's active plugins, in
// the switcher's order (plugins by id, a plugin's in its order), each {
// key, plugin, ... its declaration }. A plugin not granted yet brings its
// perspectives disabled: its queries and flows would be refused.
export function perspectivesOf(plugins) {
  const out = [];
  for (const p of [...(plugins || [])].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    for (const s of p.perspectives || []) {
      // its icon: an SVG of its own, else the plugin's, else the named one
      out.push({ ...s, key: perspectiveKey(p.id, s.id), plugin: p, disabled: !isGranted(p), svg: svgOf(s.icon, p.icons) || p.icon || null });
    }
  }
  return out;
}

// switcherItems are the switcher's entries: Kubernetes first, then the
// perspectives; the first nine have Ctrl/Cmd-1…9.
export function switcherItems(perspectives) {
  const items = [{ key: KUBERNETES, title: 'Kubernetes', description: 'The cluster as Kubernetes sees it', icon: 'kubernetes' },
    ...perspectives.map((s) => ({ key: s.key, title: s.title, description: s.description || `From the plugin ${s.plugin.name}`, icon: s.icon || 'plug',
      svg: s.svg || null, disabled: s.disabled, plugin: s.plugin }))];
  return items.map((it, i) => ({ ...it, shortcut: i < 9 ? i + 1 : null }));
}

// current is the perspective a hash shows, given the window's
// perspectives: its declaration, or null for Kubernetes (also when the
// hash names one that is not here).
export function currentOf(hash, perspectives) {
  const r = parsePerspectiveRoute(hash);
  if (!r) return null;
  return perspectives.find((s) => s.key === r.key && !s.disabled) || null;
}

// remembered is where a context opens: its last perspective's route, when
// that perspective is here, else null (Kubernetes).
export function remembered(last, perspectives) {
  const r = parsePerspectiveRoute(last);
  if (!r) return null;
  return perspectives.some((s) => s.key === r.key && !s.disabled) ? last : null;
}

// sidebarEntries are a perspective's sidebar sections with each entry's
// route and the kind it lists (served: the cluster serves it), for
// served(gk) of declared.js.
export function sidebarEntries(s, served) {
  return (s.sidebar || []).map((sec, i) => ({
    key: `${i}`,
    title: sec.title || '',
    items: sec.items.map((e) => {
      const gk = e.kind || e.list || null;
      const kind = gk ? served(gk) : null;
      let to = perspectivePath(s.key);
      if (e.page) to = perspectivePath(s.key, 'page', e.page);
      else if (e.list) to = perspectivePath(s.key, 'list', e.id);
      else if (e.flow) to = perspectivePath(s.key, 'flow', e.flow);
      else if (e.kind) to = kind ? within(s.key, `#/kinds/${enc(kind.group || 'core')}/${enc(kind.version)}/${enc(kind.resource)}`) : null;
      return { ...e, type: e.home ? 'home' : e.page ? 'page' : e.list ? 'list' : e.flow ? 'flow' : 'kind', kind, to, missing: !!gk && !kind };
    }),
  }));
}

// entryOn is the sidebar entry a route is on: its id, or ''.
export function entryOn(sections, r, kindKey) {
  const all = sections.flatMap((s) => s.items);
  if (!r) return '';
  const { sub } = r;
  const hit = (f) => (all.find(f) || {}).id || '';
  if (sub.type === 'home') return hit((e) => e.type === 'home');
  if (sub.type === 'page') return hit((e) => e.page === sub.id);
  if (sub.type === 'list') return hit((e) => e.type === 'list' && e.id === sub.id);
  if (sub.type === 'flow') return hit((e) => e.flow === sub.flow);
  if (sub.type === 'inner' && kindKey) return hit((e) => e.type === 'kind' && e.kind && `${e.kind.group}/${e.kind.resource}` === kindKey);
  return '';
}

// fromQueries are a perspective's namespace.from: a list of queries, or
// one (Thatch 0.4).
export const fromQueries = (spec) => (!spec || !spec.from ? [] : Array.isArray(spec.from) ? spec.from : [spec.from]);

// namespacesOf are the namespaces a perspective's picker offers first:
// those of the objects of its namespace.from queries (each a list of
// objects; a query's where filters them), sorted; null when it names no
// query (then it offers all, as Kubernetes does). A query's path (Thatch
// 0.4) reads the namespace from each object instead, such as a Gardener
// Project's .spec.namespace.
export function namespacesOf(spec, lists) {
  const qs = fromQueries(spec);
  if (!qs.length) return null;
  const out = new Set();
  qs.forEach((q, i) => {
    for (const o of (lists && lists[i]) || []) {
      if (!o || !o.metadata) continue;
      if (q.where && !holds(q.where, o)) continue;
      if (typeof q.path === 'string') {
        let vs;
        try { vs = all(o, q.path); } catch { vs = []; }
        for (const v of vs) if (typeof v === 'string' && v) out.add(v);
        continue;
      }
      // A namespace itself, or an object in one.
      const ns = o.kind === 'Namespace' || (!o.metadata.namespace && q.kind === 'Namespace') ? o.metadata.name : o.metadata.namespace;
      if (ns) out.add(ns);
    }
  });
  return [...out].sort();
}
