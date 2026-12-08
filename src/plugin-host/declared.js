// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// What the active plugins of a window declare (ADR 0008), found by kind,
// by perspective and by place: plugins.js loads the manifests, this reads
// their contributions against the kinds the cluster serves. The first
// plugin that declares a kind wins it.

import { holds } from './predicate.js';
import { renderText } from './template.js';
import { get } from './jsonpath.js';
import { isGranted } from '../plugins.js';
import { servedKind } from '../kinds.js';

const memo = new WeakMap();

const gkKey = (group, kind) => `${group || ''}/${kind}`;

// declared is the index of a window's active plugins' contributions,
// kept for as long as the same list of plugins is.
// MAX_BUTTONS is how many actions a page's head shows as buttons.
export const MAX_BUTTONS = 3;

// splitActions orders a page's actions and splits them: { buttons, menu,
// danger }. The ones marked primary: true are buttons (at most
// MAX_BUTTONS); when none is marked, the first two by order (all of them
// when there are no more than MAX_BUTTONS). Order is the manifest's order
// (lower first), then first: true, then as declared. The rest go into the
// ⋯ menu; a destructive one (danger: true) always does, apart and red.
export function splitActions(list) {
  const rank = (a) => [a.primary ? 0 : 1, Number.isFinite(a.order) ? a.order : Infinity, a.first ? 0 : 1];
  const cmp = (a, b) => {
    const x = rank(a);
    const y = rank(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  };
  const safe = list.filter((a) => !a.danger).map((a, i) => ({ a, i })).sort((p, q) => cmp(p.a, q.a) || p.i - q.i).map((p) => p.a);
  const marked = safe.filter((a) => a.primary);
  const n = marked.length ? Math.min(marked.length, MAX_BUTTONS) : safe.length <= MAX_BUTTONS ? safe.length : 2;
  return { buttons: safe.slice(0, n), menu: safe.slice(n), danger: list.filter((a) => a.danger) };
}

export function declared(plugins, kinds) {
  const list = plugins || [];
  let byKinds = memo.get(list);
  if (!byKinds) { byKinds = new WeakMap(); memo.set(list, byKinds); }
  const ks = kinds || [];
  let d = byKinds.get(ks);
  if (!d) { d = build(list, ks); byKinds.set(ks, d); }
  return d;
}

function build(plugins, kinds) {
  const served = (gk) => servedKind(kinds, gk);
  const kindDecls = new Map();
  const actions = [];
  const sections = [];
  const glossary = {};
  for (const p of plugins) {
    for (const k of p.kinds) {
      const key = gkKey(k.group, k.kind);
      if (!kindDecls.has(key)) kindDecls.set(key, { ...k, plugin: p });
    }
    for (const a of p.actions) actions.push({ ...a, plugin: p, key: `${p.id}/${a.id}` });
    for (const s of p.sections || []) {
      const entries = s.entries.map((e) => {
        const gk = e.kind || e.list || null;
        const kind = gk ? served(gk) : null;
        return { ...e, type: e.view ? 'view' : e.list ? 'list' : 'kind', plugin: p, kind, gk, served: !gk || !!kind };
      }).filter((e) => e.served);
      if (entries.length) sections.push({ ...s, plugin: p, key: `${p.id}/${s.id}`, entries });
    }
    for (const [t, w] of Object.entries(p.glossary)) if (!(t in glossary)) glossary[t] = w;
  }
  return {
    plugins,
    // the sections of the Kubernetes perspective's sidebar (ADR 0011)
    sections,
    glossary,
    // kind is what a plugin declares of a group's kind, or null.
    kind: (group, kind) => kindDecls.get(gkKey(group, kind)) || null,
    // actionsFor are the actions on a kind's page or its rows, the first
    // ones first.
    actionsFor: (k, place) => actions
      .filter((a) => (a.on || ['page', 'row']).includes(place) && (a.kinds || []).some((x) => (x.group || '') === k.group && x.kind === k.kind))
      .sort((a, b) => (b.first ? 1 : 0) - (a.first ? 1 : 0)),
    // action is a plugin's action by its id, or null.
    action: (pluginId, id) => actions.find((a) => a.plugin.id === pluginId && a.id === id) || null,
    // actionsOfEntry are the actions of a perspective's entry.
    actionsOfEntry: (pluginId, entryId) => actions.filter((a) => a.plugin.id === pluginId
      && (a.on || []).includes('perspective') && (a.entries || []).includes(entryId))
      .sort((a, b) => (b.first ? 1 : 0) - (a.first ? 1 : 0)),
    entry: (pluginId, entryId) => {
      for (const s of sections) {
        if (s.plugin.id !== pluginId) continue;
        const e = s.entries.find((x) => x.id === entryId);
        if (e) return { ...e, perspective: s };
      }
      return null;
    },
    served,
  };
}

// changes says whether an action changes anything: a read-only context
// offers none that does (ADR 0007).
export const changes = (a) => (a.steps || []).some((s) => s.type === 'change');

// offered says whether an action is offered for an object: its `when`
// holds, the context may change, and the plugin's grant covers what it
// declares.
export function offered(a, obj, { readOnly = false } = {}) {
  if (readOnly && changes(a)) return false;
  if (!isGranted(a.plugin)) return false;
  return !a.when || (obj ? holds(a.when, obj) : false);
}

// statusOf is what a kind's status rules say of an object: { tone,
// label, text }, or null when none holds. label is the phase by default.
export function statusOf(decl, obj, phaseField = '.status.phase') {
  if (!decl || !obj) return null;
  for (const r of decl.status || []) {
    if (!holds(r.when, obj)) continue;
    const ctx = { object: obj };
    const phase = get(obj, phaseField);
    return {
      tone: r.tone,
      label: r.label ? renderText(r.label, ctx) : (phase == null ? '' : String(phase)),
      text: r.text ? renderText(r.text, ctx) : '',
    };
  }
  return null;
}

// noticesOf are a kind's notices whose `when` holds of an object.
export const noticesOf = (decl, obj) => (decl && obj ? (decl.notices || []).filter((n) => holds(n.when, obj)) : []);

// displayName is a kind's name in a plugin's words, singular or plural.
export function displayName(decl, k, plural = false) {
  if (decl && plural && decl.plural) return decl.plural;
  if (decl && !plural && decl.displayName) return decl.displayName;
  return null;
}

// glossTerms finds the glossary's terms in a text: [[start, end, term]],
// whole words, case left as written, the longest first where they
// overlap.
export function glossTerms(text, glossary) {
  const terms = Object.keys(glossary || {}).sort((a, b) => b.length - a.length);
  if (!terms.length || typeof text !== 'string') return [];
  const out = [];
  const taken = new Array(text.length).fill(false);
  for (const t of terms) {
    const re = new RegExp(`(?<![\\w-])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'gi');
    for (const m of text.matchAll(re)) {
      const s = m.index;
      const e = s + m[0].length;
      if (taken.slice(s, e).some(Boolean)) continue;
      for (let i = s; i < e; i++) taken[i] = true;
      out.push([s, e, t]);
    }
  }
  return out.sort((a, b) => a[0] - b[0]);
}

// listColumns are a kind's list's columns (Thatch 0.4.1): the plugin's
// columns added to the host's (the server's table, without Name), not in
// their place. A plugin column with replaces (a host column's name, or a
// list) takes that column's place; hideColumns leaves host columns out.
// "status" names the host's status column, whatever it is called
// (statusCol). Each is { decl } or { host }.
export function listColumns(decl, hostCols, statusCol = null) {
  const lower = (v) => [].concat(v || []).map((x) => String(x).toLowerCase());
  const dcols = (decl && decl.columns) || [];
  const hidden = new Set(lower(decl && decl.hideColumns));
  const names = (h) => [h.name.toLowerCase(), ...(statusCol && h.name === statusCol.name ? ['status'] : [])];
  const by = (h) => dcols.filter((c) => lower(c.replaces).some((r) => names(h).includes(r)));
  const out = dcols.filter((c) => c.replaces === undefined).map((c) => ({ decl: c }));
  const placed = new Set();
  for (const h of hostCols || []) {
    const rs = by(h).filter((c) => !placed.has(c));
    if (rs.length || by(h).length) {
      for (const c of rs) { placed.add(c); out.push({ decl: c }); }
      continue;
    }
    if (names(h).some((n) => hidden.has(n))) continue;
    out.push({ host: h });
  }
  // what replaces a column the server does not have is added still
  for (const c of dcols) if (c.replaces !== undefined && !placed.has(c)) out.push({ decl: c });
  return out;
}
