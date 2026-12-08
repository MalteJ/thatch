// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The rules of docs/plugin-manifest.schema.json beyond a manifest's
// header, which plugins.js's problems() checks with these. The backend
// checks the same and says the same words (crates/thatch-plugins,
// validate.rs), on the cases of crates/thatch-plugins/testdata/
// manifests.json; regular expressions only the window checks.

import { shape } from './jsonpath.js';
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
export const PLACES = ['page', 'row', 'perspective', 'notice'];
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
    && strs(e.audiences) && e.audiences.length && (e.maxSeconds === undefined || (Number.isInteger(e.maxSeconds) && e.maxSeconds >= 600))))) {
    p.push('permissions.serviceAccountTokens is not a list of { audiences, maxSeconds }');
  }
  return p;
}

function listOf(v, at, p) {
  if (v === undefined) return [];
  if (!Array.isArray(v)) { p.push(`${at} is not a list`); return []; }
  return v;
}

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
  });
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

function stepProblems(s, at, hasMain) {
  if (!isObj(s) || !STEPS.includes(s.type)) return [`${at}.type is not one of ${STEPS.join(', ')}`];
  const p = [];
  if (s.type === 'explain' && !isStr(s.text)) p.push(`${at} has no text`);
  if (s.type === 'ask') {
    if (s.schema === undefined && s.schemaFrom === undefined) p.push(`${at} has neither schema nor schemaFrom`);
    if (s.schema !== undefined && !(isObj(s.schema) && isObj(s.schema.properties))) p.push(`${at}.schema is not an object's schema with properties`);
    if (s.schemaFrom !== undefined) { if (!isStr(s.schemaFrom)) p.push(`${at}.schemaFrom is not a name`); else needsCode(hasMain, at, p); }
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
    if (s.timeout !== undefined && !(isStr(s.timeout) && /^(\d+(\.\d+)?(ms|s|m|h))+$/.test(s.timeout))) p.push(`${at}.timeout is not a duration`);
    if (s.progress !== undefined && !shape(s.progress)) p.push(`${at}.progress is not a JSONPath`);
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
  listOf(c.perspectives, 'contributions.perspectives', p).forEach((s, i) => {
    const at = `contributions.perspectives[${i}]`;
    if (!isObj(s) || !isStr(s.id) || !ID.test(s.id) || !isStr(s.title)) { p.push(`${at} has no id and title`); return; }
    if (!Array.isArray(s.entries) || !s.entries.length) { p.push(`${at}.entries is not a list of entries`); return; }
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
  });
  const ids = new Set();
  listOf(c.actions, 'contributions.actions', p).forEach((a, i) => {
    const at = `contributions.actions[${i}]`;
    if (!isObj(a) || !isStr(a.id) || !ID.test(a.id) || !isStr(a.title) || !a.title) { p.push(`${at} has no id and title`); return; }
    if (ids.has(a.id)) p.push(`${at}.id is there twice`);
    ids.add(a.id);
    if (a.kinds !== undefined && !(Array.isArray(a.kinds) && a.kinds.every(gk))) p.push(`${at}.kinds is not a list of { group, kind }`);
    if (a.on !== undefined && !(Array.isArray(a.on) && a.on.every((x) => PLACES.includes(x)))) p.push(`${at}.on is not a list of ${PLACES.join(', ')}`);
    if (a.entries !== undefined && !strs(a.entries)) p.push(`${at}.entries is not a list of perspective entries`);
    if (a.when !== undefined) p.push(...predicateProblems(a.when, `${at}.when`));
    if (!Array.isArray(a.steps) || !a.steps.length) { p.push(`${at}.steps is not a list of steps`); return; }
    a.steps.forEach((s, j) => p.push(...stepProblems(s, `${at}.steps[${j}]`, hasMain)));
    listOf(a.finally, `${at}.finally`, p).forEach((s, j) => {
      if (!isObj(s) || s.type !== 'change') p.push(`${at}.finally[${j}] is not a change`);
      else p.push(...stepProblems(s, `${at}.finally[${j}]`, hasMain));
    });
  });
  // A notice's action is one of the plugin's own.
  (Array.isArray(c.kinds) ? c.kinds : []).forEach((k, i) => {
    if (!isObj(k) || !Array.isArray(k.notices)) return;
    k.notices.forEach((n, j) => {
      if (isObj(n) && isStr(n.action) && !ids.has(n.action)) p.push(`contributions.kinds[${i}].notices[${j}].action is not one of its actions`);
    });
  });
  if (c.glossary !== undefined && !(isObj(c.glossary) && Object.values(c.glossary).every(isStr))) p.push('contributions.glossary is not a map of terms to words');
  return p;
}
