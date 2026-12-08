// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The rules of docs/plugin-manifest.schema.json beyond a manifest's
// header, which plugins.js's problems() checks with these. The backend
// checks the same and says the same words (crates/thatch-plugins,
// validate.rs), on the cases of crates/thatch-plugins/testdata/
// manifests.json; regular expressions only the window checks.

import { shape } from './jsonpath.js';
import { sourceProblems } from './schemafrom.js';
import { problems as predicateProblems } from './predicate.js';

const isStr = (v) => typeof v === 'string';
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const strs = (v) => Array.isArray(v) && v.every(isStr);
const ID = /^[a-z0-9-]+$/;

export const TONES = ['good', 'wait', 'warn', 'sleep', 'bad', 'off'];
export const VERBS = ['get', 'list', 'watch', 'create', 'update', 'patch', 'delete', 'deletecollection', '*'];
export const WIDGETS = ['status', 'conditions', 'timeline', 'keyValues', 'events', 'yaml', 'logs', 'children', 'relations', 'labels', 'view'];
export const HOST_TABS = ['overview', 'events', 'timeline', 'children', 'yaml', 'logs'];
export const STEPS = ['explain', 'ask', 'check', 'change', 'follow'];
export const PLACES = ['page', 'row', 'perspective', 'notice', 'flow'];
export const DASH_WIDGETS = ['stat', 'distribution', 'breakdown', 'list', 'meter', 'attention', 'activity', 'text', 'view'];
export const RESULTS = ['text', 'kubeconfig'];
export const MAIN = /^(?!\/)(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9._/-]+\.m?js$/;

const gk = (v) => isObj(v) && isStr(v.group) && isStr(v.kind) && !!v.kind;

// permissionProblems are what is wrong with a manifest's permissions.
export function permissionProblems(perms) {
  if (perms === undefined) return [];
  if (!isObj(perms)) return ['permissions is not an object'];
  const p = [];
  const kube = perms.kube;
  if (kube !== undefined) {
    if (!(Array.isArray(kube) && kube.every((r) => isObj(r) && isStr(r.group) && strs(r.resources) && strs(r.verbs)))) {
      p.push('permissions.kube is not a list of { group, resources, verbs }');
    } else {
      kube.forEach((r, i) => {
        if (!r.resources.length || !r.verbs.length) p.push(`permissions.kube[${i}] names no resource or no verb`);
        if (r.verbs.some((v) => !VERBS.includes(v))) p.push(`permissions.kube[${i}].verbs has a verb other than ${VERBS.join(', ')}`);
        if (r.metadataOnly !== undefined && typeof r.metadataOnly !== 'boolean') p.push(`permissions.kube[${i}].metadataOnly is not true or false`);
      });
    }
  }
  const port = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;
  if (perms.portForward !== undefined && !(Array.isArray(perms.portForward) && perms.portForward.every((e) => isObj(e)
    && isStr(e.namespace) && !!e.namespace && isStr(e.selector) && !!e.selector && Array.isArray(e.ports) && e.ports.length && e.ports.every(port)))) {
    p.push('permissions.portForward is not a list of { namespace, selector, ports }');
  }
  if (perms.exec !== undefined && !(Array.isArray(perms.exec) && perms.exec.every((e) => isObj(e)
    && isStr(e.namespace) && !!e.namespace && isStr(e.selector) && !!e.selector))) {
    p.push('permissions.exec is not a list of { namespace, selector }');
  }
  if (perms.serviceAccountTokens !== undefined && !(Array.isArray(perms.serviceAccountTokens) && perms.serviceAccountTokens.every((e) => isObj(e)
    && strs(e.audiences) && (e.maxSeconds === undefined || (Number.isInteger(e.maxSeconds) && e.maxSeconds >= 600))))) {
    p.push('permissions.serviceAccountTokens is not a list of { audiences, maxSeconds }');
  }
  if (perms.kubeconfigs !== undefined && !(isObj(perms.kubeconfigs) && typeof perms.kubeconfigs.add === 'boolean'
    && (perms.kubeconfigs.why === undefined || isStr(perms.kubeconfigs.why)))) {
    p.push('permissions.kubeconfigs is not { add, why }');
  }
  if (perms.contexts !== undefined && !(isObj(perms.contexts) && Array.isArray(perms.contexts.link)
    && perms.contexts.link.every((x) => isStr(x) && x.startsWith('/api')) && (perms.contexts.why === undefined || isStr(perms.contexts.why)))) {
    p.push('permissions.contexts is not { link: [paths], why }');
  }
  return p;
}

function listOf(v, at, p) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) { p.push(`${at} is not a list`); return []; }
  return v;
}

// namesOrName: a nonempty name, or a list of them (columns' names).
const namesOrName = (v) => (isStr(v) ? !!v : Array.isArray(v) && v.every((x) => isStr(x) && x));
const needsCode = (hasMain, at, p) => { if (!hasMain) p.push(`${at} needs the plugin's code (main)`); };

function kindProblems(k, at, hasMain) {
  const p = [];
  for (const f of ['displayName', 'plural', 'description']) if (k[f] !== undefined && !isStr(k[f])) p.push(`${at}.${f} is not a string`);
  listOf(k.columns, `${at}.columns`, p).forEach((c, j) => {
    const ca = `${at}.columns[${j}]`;
    if (!isObj(c) || !isStr(c.name) || !c.name) { p.push(`${ca} has no name`); return; }
    if (c.path === undefined && c.value === undefined) p.push(`${ca} has neither path nor value`);
    if (c.path !== undefined && !shape(c.path)) p.push(`${ca}.path is not a JSONPath`);
    if (c.value !== undefined) { if (!isStr(c.value)) p.push(`${ca}.value is not a name`); else needsCode(hasMain, ca, p); }
    if (c.replaces !== undefined && !namesOrName(c.replaces)) p.push(`${ca}.replaces is not a column's name or a list of them`);
  });
  if (k.hideColumns !== undefined && !(Array.isArray(k.hideColumns) && namesOrName(k.hideColumns))) p.push(`${at}.hideColumns is not a list of columns' names`);
  listOf(k.status, `${at}.status`, p).forEach((r, j) => {
    const ra = `${at}.status[${j}]`;
    if (!isObj(r)) { p.push(`${ra} is not a rule`); return; }
    if (!TONES.includes(r.tone)) p.push(`${ra}.tone is not one of ${TONES.join(', ')}`);
    p.push(...predicateProblems(r.when, `${ra}.when`));
  });
  listOf(k.relations, `${at}.relations`, p).forEach((r, j) => {
    const ra = `${at}.relations[${j}]`;
    if (!isObj(r) || !isStr(r.name) || !gk(r.target)) { p.push(`${ra} has no name and target { group, kind }`); return; }
    if (![r.namePath, r.nameTemplate, r.selector, r.fieldSelector, r.refersBack].some(isStr)) p.push(`${ra} names no way to find its objects`);
    for (const f of ['namePath', 'refersBack', 'detail']) if (r[f] !== undefined && !shape(r[f])) p.push(`${ra}.${f} is not a JSONPath`);
    if (r.where !== undefined) p.push(...predicateProblems(r.where, `${ra}.where`));
  });
  listOf(k.notices, `${at}.notices`, p).forEach((n, j) => {
    const na = `${at}.notices[${j}]`;
    if (!isObj(n) || !isStr(n.title) || !n.title) { p.push(`${na} has no title`); return; }
    p.push(...predicateProblems(n.when, `${na}.when`));
    if (n.text !== undefined && !isStr(n.text)) p.push(`${na}.text is not a string`);
    if (n.tone !== undefined && !TONES.includes(n.tone)) p.push(`${na}.tone is not one of ${TONES.join(', ')}`);
    if (n.action !== undefined && !isStr(n.action)) p.push(`${na}.action is not an action's id`);
  });
  if (k.layout !== undefined) {
    const l = k.layout;
    if (!isObj(l)) p.push(`${at}.layout is not an object`);
    else {
      const ids = [];
      listOf(l.tabs, `${at}.layout.tabs`, p).forEach((t, j) => {
        if (isStr(t) && HOST_TABS.includes(t)) { ids.push(t); return; }
        if (isObj(t) && isStr(t.id) && ID.test(t.id) && isStr(t.label) && isStr(t.view)) { ids.push(t.id); needsCode(hasMain, `${at}.layout.tabs[${j}]`, p); return; }
        p.push(`${at}.layout.tabs[${j}] is not a tab`);
      });
      // each tab once: its id is its key on the page (timeline and events
      // are two tabs since Thatch 0.4.0)
      ids.forEach((id, j) => { if (ids.slice(0, j).includes(id)) p.push(`${at}.layout.tabs lists ${id} twice`); });
      if (l.first !== undefined && !(isStr(l.first) && (!ids.length || ids.includes(l.first)))) p.push(`${at}.layout.first is not one of its tabs`);
      listOf(l.overview, `${at}.layout.overview`, p).forEach((w, j) => {
        const wa = `${at}.layout.overview[${j}]`;
        if (!isObj(w) || !WIDGETS.includes(w.widget)) { p.push(`${wa} is not a widget`); return; }
        if (w.widget === 'keyValues') {
          if (!(Array.isArray(w.items) && w.items.every((it) => isObj(it) && isStr(it.label) && (isStr(it.path) || isStr(it.template))))) {
            p.push(`${wa}.items is not a list of { label, path or template }`);
          } else w.items.forEach((it, n) => { if (it.path !== undefined && !shape(it.path)) p.push(`${wa}.items[${n}].path is not a JSONPath`); });
        }
        if (w.widget === 'view') { if (!isStr(w.view)) p.push(`${wa}.view is not a name`); else needsCode(hasMain, wa, p); }
      });
    }
  }
  return p;
}

// schemaFromProblems: a step of the plugin's code (a name), or a source
// (schemafrom.js), which may name one too.
function schemaFromProblems(v, at, hasMain, stepAt) {
  const p = [];
  if (isStr(v)) needsCode(hasMain, stepAt, p);
  else {
    p.push(...sourceProblems(v, at));
    if (isObj(v) && isStr(v.function)) needsCode(hasMain, stepAt, p);
  }
  return p;
}

// lookupProblems: an attention rule's lookup (Thatch 0.4; dashboard.js),
// as the backend's lookup_problems.
function lookupProblems(v, at) {
  const list = Array.isArray(v) ? v : [v];
  const p = [];
  if (!list.length) p.push(`${at} is not a lookup`);
  list.forEach((l, i) => {
    const la = Array.isArray(v) ? `${at}[${i}]` : at;
    if (!isObj(l) || !isStr(l.kind) || !l.kind || (l.group !== undefined && !isStr(l.group))) { p.push(`${la} is not { group, kind, name, path, as }`); return; }
    for (const f of ['name', 'namespace']) if ((f === 'name' || l[f] !== undefined) && !shape(l[f])) p.push(`${la}.${f} is not a JSONPath`);
    if (!(isStr(l.path) && (l.path.includes('{{') || shape(l.path)))) p.push(`${la}.path is not a JSONPath`);
    if (!(isStr(l.as) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(l.as))) p.push(`${la}.as is not a name`);
  });
  return p;
}

function stepProblems(s, at, hasMain) {
  if (!isObj(s) || !STEPS.includes(s.type)) return [`${at}.type is not one of ${STEPS.join(', ')}`];
  const p = [];
  if (s.type === 'explain' && !isStr(s.text)) p.push(`${at} has no text`);
  if (s.type === 'ask') {
    if (s.schema === undefined && s.schemaFrom === undefined) p.push(`${at} has neither schema nor schemaFrom`);
    if (s.schema !== undefined && !(isObj(s.schema) && isObj(s.schema.properties))) p.push(`${at}.schema is not an object's schema with properties`);
    if (s.schemaFrom !== undefined) p.push(...schemaFromProblems(s.schemaFrom, `${at}.schemaFrom`, hasMain, at));
  }
  if (s.type === 'check') {
    if (s.access === undefined && s.predicates === undefined) p.push(`${at} has neither access nor predicates`);
    if (s.access !== undefined && s.access !== 'change' && !(Array.isArray(s.access) && s.access.every((a) => isObj(a) && isStr(a.verb) && isStr(a.resource)))) {
      p.push(`${at}.access is neither change nor a list of { verb, resource }`);
    }
    listOf(s.predicates, `${at}.predicates`, p).forEach((q, j) => p.push(...predicateProblems(q, `${at}.predicates[${j}]`)));
  }
  if (s.type === 'change') {
    if (!Array.isArray(s.objects) || !s.objects.length) p.push(`${at}.objects is not a list of changes`);
    else s.objects.forEach((o, j) => {
      const oa = `${at}.objects[${j}]`;
      if (!isObj(o) || !['create', 'patch', 'delete'].includes(o.op)) { p.push(`${oa}.op is not one of create, patch, delete`); return; }
      if (o.op === 'create' && !isObj(o.object)) p.push(`${oa} has no object`);
      if (o.op === 'patch' && !isObj(o.patch)) p.push(`${oa} has no patch`);
      if (o.target !== undefined && !isObj(o.target)) p.push(`${oa}.target is not an object`);
      if (o.if !== undefined && !isStr(o.if)) p.push(`${oa}.if is not a template`);
    });
  }
  if (s.type === 'follow') {
    if (s.until === undefined && s.gone !== true) p.push(`${at} has neither until nor gone`);
    if (s.until !== undefined) p.push(...predicateProblems(s.until, `${at}.until`));
    // a duration, or (Thatch 0.4.2) a template that gives one
    if (s.timeout !== undefined && !(isStr(s.timeout) && (/^(\d+(\.\d+)?(ms|s|m|h))+$/.test(s.timeout) || s.timeout.includes('{{')))) p.push(`${at}.timeout is not a duration`);
    if (s.progress !== undefined && !shape(s.progress)) p.push(`${at}.progress is not a JSONPath`);
    if (s.afterChange !== undefined && !(s.afterChange === 'generation' || shape(s.afterChange))) p.push(`${at}.afterChange is not generation nor a JSONPath`);
  }
  return p;
}

// isLegacySection says whether an item of perspectives is Thatch 0.2's
// sidebar section (it has entries), read as a sidebarSections item.
export const isLegacySection = (s) => isObj(s) && s.entries !== undefined && s.sidebar === undefined;

// handsContexts says whether permissions ask for what Thatch 0.4 brought:
// to add kubeconfigs or linked contexts (ADR 0011, Contract changes 0.4).
export const handsContexts = (perm) => isObj(perm) && (perm.kubeconfigs !== undefined || perm.contexts !== undefined);

// usesPerspectives says whether contributions use ADR 0011's fields,
// which need Thatch 0.3.0.
export const usesPerspectives = (c) => isObj(c) && (c.flows !== undefined || c.sidebarSections !== undefined
  || (Array.isArray(c.perspectives) && c.perspectives.some((s) => !isLegacySection(s))));

function sectionProblems(s, at, hasMain) {
  const p = [];
  if (!isObj(s) || !isStr(s.id) || !ID.test(s.id) || !isStr(s.title)) return [`${at} has no id and title`];
  if (!Array.isArray(s.entries) || !s.entries.length) return [`${at}.entries is not a list of entries`];
  const seen = new Set();
  s.entries.forEach((e, j) => {
    const ea = `${at}.entries[${j}]`;
    if (!isObj(e) || !isStr(e.id) || !ID.test(e.id) || !isStr(e.label)) { p.push(`${ea} has no id and label`); return; }
    if (seen.has(e.id)) p.push(`${ea}.id is there twice`);
    seen.add(e.id);
    const ways = ['kind', 'list', 'view'].filter((w) => e[w] !== undefined);
    if (ways.length !== 1) { p.push(`${ea} is not one of kind, list or view`); return; }
    if (e.kind !== undefined && !gk(e.kind)) p.push(`${ea}.kind has no group and kind`);
    if (e.list !== undefined) {
      if (!gk(e.list)) p.push(`${ea}.list has no group and kind`);
      else if (e.list.where !== undefined) p.push(...predicateProblems(e.list.where, `${ea}.list.where`));
    }
    if (e.view !== undefined) { if (!isStr(e.view)) p.push(`${ea}.view is not a name`); else needsCode(hasMain, ea, p); }
  });
  return p;
}

// queryProblems: a dashboard's or a namespace picker's query.
export function queryProblems(q, at) {
  if (!gk(q)) return [`${at} has no group and kind`];
  const p = [];
  for (const f of ['namespace', 'selector', 'fieldSelector']) if (q[f] !== undefined && !isStr(q[f])) p.push(`${at}.${f} is not a string`);
  if (q.where !== undefined) p.push(...predicateProblems(q.where, `${at}.where`));
  return p;
}

const NEEDS = { stat: ['query'], distribution: ['query', 'by'], breakdown: ['query', 'by'], list: ['query'], meter: ['query', 'max'],
  attention: ['query', 'rules'], activity: ['query'], text: ['text'], view: ['view'] };

function widgetProblems(w, at, hasMain) {
  if (!isObj(w) || !DASH_WIDGETS.includes(w.widget)) return [`${at}.widget is not one of ${DASH_WIDGETS.join(', ')}`];
  const p = [];
  for (const f of NEEDS[w.widget]) if (w[f] === undefined) p.push(`${at} has no ${f}`);
  if (w.query !== undefined) p.push(...queryProblems(w.query, `${at}.query`));
  if (w.of !== undefined) p.push(...queryProblems(w.of, `${at}.of`));
  if (w.span !== undefined && ![1, 2, 3, 4].includes(w.span)) p.push(`${at}.span is not 1, 2, 3 or 4`);
  for (const f of ['by', 'sum', 'max', 'value']) if (w[f] !== undefined && !shape(w[f])) p.push(`${at}.${f} is not a JSONPath`);
  if (w.tone !== undefined && !TONES.includes(w.tone)) p.push(`${at}.tone is not one of ${TONES.join(', ')}`);
  if (w.tones !== undefined && !(isObj(w.tones) && Object.values(w.tones).every((t) => TONES.includes(t)))) p.push(`${at}.tones is not a map of values to tones`);
  if (w.order !== undefined && !strs(w.order)) p.push(`${at}.order is not a list of values`);
  if (w.as !== undefined && !['bar', 'tiles', 'both'].includes(w.as)) p.push(`${at}.as is not one of bar, tiles, both`);
  if (w.keys !== undefined) {
    if (!isObj(w.keys) || !shape(w.keys.path)) p.push(`${at}.keys has no query and path`);
    else p.push(...queryProblems(w.keys.query, `${at}.keys.query`));
  }
  listOf(w.columns, `${at}.columns`, p).forEach((c, j) => {
    // a column is a path's, or (Thatch 0.4) a value of the plugin's code
    if (isObj(c) && isStr(c.name) && c.name && c.path === undefined && c.value !== undefined) {
      if (isStr(c.value)) needsCode(hasMain, `${at}.columns[${j}]`, p); else p.push(`${at}.columns[${j}].value is not a name`);
    } else if (!isObj(c) || !isStr(c.name) || !c.name || !shape(c.path)) p.push(`${at}.columns[${j}] has no name and path`);
  });
  if (w.sort !== undefined && !(isObj(w.sort) && shape(w.sort.path))) p.push(`${at}.sort has no path`);
  if (w.limit !== undefined && !(Number.isInteger(w.limit) && w.limit >= 1)) p.push(`${at}.limit is not a number from 1`);
  if (w.widget === 'meter' && (w.value === undefined) === (w.count === undefined)) p.push(`${at} has not exactly one of value and count`);
  if (w.count !== undefined) {
    if (!isObj(w.count) || !shape(w.count.refersBack)) p.push(`${at}.count has no query and refersBack`);
    else p.push(...queryProblems(w.count.query, `${at}.count.query`));
  }
  if (w.rules !== undefined) {
    if (!Array.isArray(w.rules) || !w.rules.length) p.push(`${at}.rules is not a list of rules`);
    else w.rules.forEach((r, j) => {
      const ra = `${at}.rules[${j}]`;
      if (!isObj(r) || !isStr(r.title)) { p.push(`${ra} has no title`); return; }
      p.push(...predicateProblems(r.when, `${ra}.when`));
      if (r.tone !== undefined && !TONES.includes(r.tone)) p.push(`${ra}.tone is not one of ${TONES.join(', ')}`);
      if (r.query !== undefined) p.push(...queryProblems(r.query, `${ra}.query`));
      if (r.lookup !== undefined) p.push(...lookupProblems(r.lookup, `${ra}.lookup`));
      if (r.pill !== undefined && !shape(r.pill)) p.push(`${ra}.pill is not a path`);
    });
  }
  if (w.unit !== undefined && !(isStr(w.unit) && w.unit)) p.push(`${at}.unit is not a unit`);
  if (w.text !== undefined && !isStr(w.text)) p.push(`${at}.text is not a string`);
  if (w.widget === 'view' && w.view !== undefined) { if (!isStr(w.view)) p.push(`${at}.view is not a name`); else needsCode(hasMain, at, p); }
  return p;
}

function dashboardProblems(d, at, hasMain) {
  if (!isObj(d) || (d.widgets === undefined) === (d.view === undefined)) return [`${at} has not exactly one of widgets and view`];
  const p = [];
  if (d.view !== undefined) { if (!isStr(d.view)) p.push(`${at}.view is not a name`); else needsCode(hasMain, at, p); }
  if (d.widgets !== undefined) {
    if (!Array.isArray(d.widgets) || !d.widgets.length) p.push(`${at}.widgets is not a list of widgets`);
    else d.widgets.forEach((w, j) => p.push(...widgetProblems(w, `${at}.widgets[${j}]`, hasMain)));
  }
  return p;
}

const ITEM_WAYS = ['home', 'kind', 'list', 'page', 'flow'];

function perspectiveProblems(s, at, hasMain, actionIds, flowIds) {
  if (!isObj(s) || !isStr(s.id) || !ID.test(s.id) || !isStr(s.title) || !s.title) return [`${at} has no id and title`];
  const p = [];
  for (const f of ['description', 'icon']) if (s[f] !== undefined && !isStr(s[f])) p.push(`${at}.${f} is not a string`);
  if (s.namespace !== undefined) {
    const n = s.namespace;
    if (!isObj(n)) p.push(`${at}.namespace is not an object`);
    else {
      for (const f of ['label', 'all']) if (n[f] !== undefined && !isStr(n[f])) p.push(`${at}.namespace.${f} is not a string`);
      listOf(isObj(n.from) ? [n.from] : n.from, `${at}.namespace.from`, p).forEach((q, j) => {
        p.push(...queryProblems(q, `${at}.namespace.from[${j}]`));
        if (isObj(q) && q.path !== undefined && !shape(q.path)) p.push(`${at}.namespace.from[${j}].path is not a JSONPath`);
      });
    }
  }
  const pages = new Set();
  listOf(s.pages, `${at}.pages`, p).forEach((g, j) => {
    const ga = `${at}.pages[${j}]`;
    if (!isObj(g) || !isStr(g.id) || !ID.test(g.id) || !isStr(g.title)) { p.push(`${ga} has no id and title`); return; }
    if (pages.has(g.id)) p.push(`${ga}.id is there twice`);
    pages.add(g.id);
    p.push(...dashboardProblems(g, ga, hasMain));
  });
  if (s.home === undefined) p.push(`${at} has no home`);
  else p.push(...dashboardProblems(s.home, `${at}.home`, hasMain));
  if (s.homeAll !== undefined) p.push(...dashboardProblems(s.homeAll, `${at}.homeAll`, hasMain));
  if (!Array.isArray(s.sidebar) || !s.sidebar.length) { p.push(`${at}.sidebar is not a list of sections`); return p; }
  const seen = new Set();
  s.sidebar.forEach((sec, j) => {
    const sa = `${at}.sidebar[${j}]`;
    if (!isObj(sec) || !Array.isArray(sec.items) || !sec.items.length) { p.push(`${sa}.items is not a list of entries`); return; }
    if (sec.title !== undefined && !isStr(sec.title)) p.push(`${sa}.title is not a string`);
    sec.items.forEach((e, n) => {
      const ea = `${sa}.items[${n}]`;
      if (!isObj(e) || !isStr(e.id) || !ID.test(e.id) || !isStr(e.label) || !e.label) { p.push(`${ea} has no id and label`); return; }
      if (seen.has(e.id)) p.push(`${ea}.id is there twice`);
      seen.add(e.id);
      if (ITEM_WAYS.filter((w) => e[w] !== undefined).length !== 1) { p.push(`${ea} is not one of ${ITEM_WAYS.join(', ')}`); return; }
      if (e.home !== undefined && e.home !== true) p.push(`${ea}.home is not true`);
      if (e.kind !== undefined && !gk(e.kind)) p.push(`${ea}.kind has no group and kind`);
      if (e.list !== undefined) {
        if (!gk(e.list)) p.push(`${ea}.list has no group and kind`);
        else if (e.list.where !== undefined) p.push(...predicateProblems(e.list.where, `${ea}.list.where`));
      }
      if (e.page !== undefined && !pages.has(e.page)) p.push(`${ea}.page is not one of its pages`);
      if (e.flow !== undefined && !flowIds.has(e.flow)) p.push(`${ea}.flow is not one of the plugin's flows`);
      if (e.count !== undefined && typeof e.count !== 'boolean') p.push(`${ea}.count is not true or false`);
    });
  });
  return p;
}

const STEP_WAYS = ['ask', 'explain', 'action', 'choose', 'flow'];

function flowProblems(f, at, actionIds, flowIds, c, hasMain) {
  if (!isObj(f) || !isStr(f.id) || !ID.test(f.id) || !isStr(f.title) || !f.title) return [`${at} has no id and title`];
  const p = [];
  if (f.perspective !== undefined && !(Array.isArray(c.perspectives) && c.perspectives.some((s) => isObj(s) && !isLegacySection(s) && s.id === f.perspective))) {
    p.push(`${at}.perspective is not one of the plugin's perspectives`);
  }
  if (!Array.isArray(f.steps) || !f.steps.length) p.push(`${at}.steps is not a list of steps`);
  else {
    const seen = new Set();
    f.steps.forEach((s, j) => {
      const sa = `${at}.steps[${j}]`;
      if (!isObj(s) || !isStr(s.id) || !ID.test(s.id) || !isStr(s.title)) { p.push(`${sa} has no id and title`); return; }
      if (seen.has(s.id)) p.push(`${sa}.id is there twice`);
      seen.add(s.id);
      // a step with schemaFrom (and no ask) asks too
      if (STEP_WAYS.filter((w) => s[w] !== undefined).length + (s.schemaFrom !== undefined && s.ask === undefined ? 1 : 0) !== 1) {
        p.push(`${sa} is not one of ${STEP_WAYS.join(', ')}`);
        return;
      }
      if (s.schemaFrom !== undefined) p.push(...schemaFromProblems(s.schemaFrom, `${sa}.schemaFrom`, hasMain, sa));
      if (s.if !== undefined && !isStr(s.if)) p.push(`${sa}.if is not a template`);
      if (s.ask !== undefined && !(isObj(s.ask) && isObj(s.ask.properties))) p.push(`${sa}.ask is not an object's schema with properties`);
      if (s.explain !== undefined && !isStr(s.explain)) p.push(`${sa}.explain is not a text`);
      if (s.action !== undefined && !actionIds.has(s.action)) p.push(`${sa}.action is not one of the plugin's actions`);
      if (s.flow !== undefined && (!flowIds.has(s.flow) || s.flow === f.id)) p.push(`${sa}.flow is not another of the plugin's flows`);
      if (s.choose !== undefined) {
        if (!isObj(s.choose)) p.push(`${sa}.choose has no query`);
        else p.push(...queryProblems(s.choose.query, `${sa}.choose.query`));
      }
      if (s.target !== undefined && !isObj(s.target)) p.push(`${sa}.target is not an object`);
      if (s.answers !== undefined && !isObj(s.answers)) p.push(`${sa}.answers is not an object`);
    });
  }
  const e = f.end;
  if (!isObj(e) || !isStr(e.title)) p.push(`${at}.end has no title`);
  else {
    if (e.text !== undefined && !isStr(e.text)) p.push(`${at}.end.text is not a template`);
    listOf(e.links, `${at}.end.links`, p).forEach((l, j) => {
      if (!isObj(l) || !isStr(l.label) || !isStr(l.kind)) p.push(`${at}.end.links[${j}] has no label and kind`);
    });
    listOf(e.results, `${at}.end.results`, p).forEach((r, j) => {
      const ra = `${at}.end.results[${j}]`;
      if (!isObj(r) || !RESULTS.includes(r.type) || !isStr(r.label)) { p.push(`${ra} has no label and type ${RESULTS.join(' or ')}`); return; }
      if (r.type === 'text' && !isStr(r.value)) p.push(`${ra} has no value`);
      if (r.type === 'kubeconfig') {
        if (!isObj(r.serviceAccount) || !isStr(r.serviceAccount.namespace) || !isStr(r.serviceAccount.name)) p.push(`${ra} has no serviceAccount { namespace, name }`);
        if (r.audiences !== undefined && !strs(r.audiences)) p.push(`${ra}.audiences is not a list of strings`);
        if (r.expirationSeconds !== undefined && !(Number.isInteger(r.expirationSeconds) && r.expirationSeconds >= 600)) p.push(`${ra}.expirationSeconds is not a number from 600`);
      }
    });
  }
  return p;
}

// contributionProblems are what is wrong with a manifest's contributions
// beyond its kinds' group, kind and timeline, which plugins.js checks.
export function contributionProblems(c, hasMain) {
  const p = [];
  (Array.isArray(c.kinds) ? c.kinds : []).forEach((k, i) => {
    if (isObj(k) && isStr(k.group) && isStr(k.kind) && k.kind) p.push(...kindProblems(k, `contributions.kinds[${i}]`, hasMain));
  });
  // Thatch 0.2's perspectives, an item with entries, are sections now.
  listOf(c.perspectives, 'contributions.perspectives', p).forEach((s, i) => {
    const at = `contributions.perspectives[${i}]`;
    if (isLegacySection(s)) p.push(...sectionProblems(s, at, hasMain));
  });
  listOf(c.sidebarSections, 'contributions.sidebarSections', p).forEach((s, i) => p.push(...sectionProblems(s, `contributions.sidebarSections[${i}]`, hasMain)));
  const ids = new Set();
  listOf(c.actions, 'contributions.actions', p).forEach((a, i) => {
    const at = `contributions.actions[${i}]`;
    if (!isObj(a) || !isStr(a.id) || !ID.test(a.id) || !isStr(a.title) || !a.title) { p.push(`${at} has no id and title`); return; }
    if (ids.has(a.id)) p.push(`${at}.id is there twice`);
    ids.add(a.id);
    if (a.kinds !== undefined && !(Array.isArray(a.kinds) && a.kinds.every(gk))) p.push(`${at}.kinds is not a list of { group, kind }`);
    if (a.on !== undefined && !(Array.isArray(a.on) && a.on.every((x) => PLACES.includes(x)))) p.push(`${at}.on is not a list of ${PLACES.join(', ')}`);
    if (a.entries !== undefined && !strs(a.entries)) p.push(`${at}.entries is not a list of perspective entries`);
    if (a.primary !== undefined && typeof a.primary !== 'boolean') p.push(`${at}.primary is not true or false`);
    if (a.order !== undefined && !Number.isInteger(a.order)) p.push(`${at}.order is not a whole number`);
    if (a.when !== undefined) p.push(...predicateProblems(a.when, `${at}.when`));
    if (!Array.isArray(a.steps) || !a.steps.length) { p.push(`${at}.steps is not a list of steps`); return; }
    a.steps.forEach((s, j) => p.push(...stepProblems(s, `${at}.steps[${j}]`, hasMain)));
    listOf(a.finally, `${at}.finally`, p).forEach((s, j) => {
      if (!isObj(s) || s.type !== 'change') p.push(`${at}.finally[${j}] is not a change`);
      else p.push(...stepProblems(s, `${at}.finally[${j}]`, hasMain));
    });
  });
  const flowIds = new Set();
  const flows = listOf(c.flows, 'contributions.flows', p);
  flows.forEach((f, i) => { if (isObj(f) && isStr(f.id)) { if (flowIds.has(f.id)) p.push(`contributions.flows[${i}].id is there twice`); flowIds.add(f.id); } });
  listOf(c.perspectives, 'contributions.perspectives', p).forEach((s, i) => {
    if (!isLegacySection(s)) p.push(...perspectiveProblems(s, `contributions.perspectives[${i}]`, hasMain, ids, flowIds));
  });
  flows.forEach((f, i) => p.push(...flowProblems(f, `contributions.flows[${i}]`, ids, flowIds, c, hasMain)));
  // A notice's action is one of the plugin's own.
  (Array.isArray(c.kinds) ? c.kinds : []).forEach((k, i) => {
    if (!isObj(k) || !Array.isArray(k.notices)) return;
    k.notices.forEach((n, j) => {
      if (isObj(n) && isStr(n.action) && !ids.has(n.action)) p.push(`contributions.kinds[${i}].notices[${j}].action is not one of its actions`);
    });
  });
  if (c.glossary !== undefined && !(isObj(c.glossary) && Object.values(c.glossary).every(isStr))) p.push('contributions.glossary is not a map of terms to words');
  // Skills for Claude (Thatch 0.4, skills.js): their files are checked at
  // install; here their shape.
  const skillIds = new Set();
  listOf(c.skills, 'contributions.skills', p).forEach((s, i) => {
    const at = `contributions.skills[${i}]`;
    if (!isObj(s) || !isStr(s.id) || !ID.test(s.id)) { p.push(`${at} has no id`); return; }
    if (skillIds.has(s.id)) p.push(`${at}.id is there twice`);
    skillIds.add(s.id);
    if (!(isStr(s.path) && /^skills\/[a-z0-9-]+\/?$/.test(s.path))) p.push(`${at}.path is not a folder skills/<name>`);
  });
  return p;
}
