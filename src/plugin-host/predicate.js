// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Predicates: what a manifest says of an object, as data
// (docs/plugin-manifest.schema.json, $defs.predicate). A status rule's
// `when`, an action's `when`, a check's predicates, a follow's `until`
// and a perspective list's `where` are predicates.
//
//   { "path": ".status.phase", "equals": "Running" }
//   { "path": ".status.phase", "in": ["Paused", "Hibernated"] }
//   { "path": ".metadata.name", "matches": "^kube-", "message": "…" }
//   { "path": ".spec.idle", "exists": true }
//   { "condition": "Ready", "status": "False", "reason": "Paused" }
//   { "all": [ … ] }, { "any": [ … ] }, { "not": { … } }
//
// Thatch 0.4:
//   { "path": ".spec.purpose", "notEquals": "production" }
//   { "path": ".status.observedGeneration", "atLeast": "{{ change.generation }}" }
//   { "path": ".status.lastOperation.lastUpdateTime", "after": "{{ change.at }}" }
//   { "condition": "HibernationPossible", "conditions": ".status.constraints", "status": "False" }
//   { "path": ".lookup.expires", "within": "720h" }   a time before now + 30 days
// atLeast and atMost compare numbers (or quantities' numbers), after and
// before times; their values, and equals's and notEquals's, may be
// templates, worked out with what the caller gives (a follow step: the
// change, as change.generation and change.at). conditions is the path of
// the list a condition is looked for in, .status.conditions by default.

import { get, shape } from './jsonpath.js';
import { renderValue } from './template.js';
import { goDuration } from '../timeline.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

const same = (a, b) => a === b || (a != null && b != null && typeof a !== 'object' && String(a) === String(b));

function regexOf(src) {
  try { return new RegExp(src); } catch { return null; }
}

// valueOf is a predicate's value: a template's, with env, when it has one.
function valueOf(v, env) {
  if (typeof v !== 'string' || !v.includes('{{')) return v;
  if (!env) return undefined;
  try { return renderValue(v, env); } catch { return undefined; }
}

const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : NaN);
const time = (v) => (typeof v === 'string' || typeof v === 'number' ? new Date(v).getTime() : NaN);

// holds says whether a predicate holds of an object. A predicate that
// cannot be read holds of nothing. env is what its templates may read.
export function holds(p, obj, env) {
  if (!isObj(p)) return false;
  if (Array.isArray(p.all)) return p.all.every((q) => holds(q, obj, env));
  if (Array.isArray(p.any)) return p.any.some((q) => holds(q, obj, env));
  if (isObj(p.not)) return !holds(p.not, obj, env);
  if (typeof p.condition === 'string') {
    const list = typeof p.conditions === 'string' ? get(obj, p.conditions) : obj && obj.status && obj.status.conditions;
    const c = (Array.isArray(list) ? list : []).find((x) => x && x.type === p.condition);
    if (!c) return p.exists === false;
    if (p.exists === true && p.status === undefined && p.reason === undefined) return true;
    if (c.status !== (p.status === undefined ? 'True' : p.status)) return false;
    return p.reason === undefined || c.reason === p.reason;
  }
  if (typeof p.path !== 'string') return false;
  const v = get(obj, p.path);
  if (p.exists !== undefined) {
    const there = v !== undefined && v !== null;
    if (there !== p.exists) return false;
  }
  if (p.equals !== undefined && !same(v, valueOf(p.equals, env))) return false;
  if (p.notEquals !== undefined && same(v, valueOf(p.notEquals, env))) return false;
  if (p.within !== undefined) {
    const t = time(v);
    const d = goDuration(p.within);
    const now = env && env.now ? time(env.now) : Date.now();
    if (Number.isNaN(t) || Number.isNaN(d) || t > now + d) return false;
  }
  for (const [k, of, ok] of [['atLeast', num, (a, b) => a >= b], ['atMost', num, (a, b) => a <= b], ['after', time, (a, b) => a > b], ['before', time, (a, b) => a < b]]) {
    if (p[k] === undefined) continue;
    const a = of(v);
    const b = of(valueOf(p[k], env));
    if (Number.isNaN(a) || Number.isNaN(b) || !ok(a, b)) return false;
  }
  if (Array.isArray(p.in) && !p.in.some((x) => same(v, x))) return false;
  if (Array.isArray(p.notIn) && p.notIn.some((x) => same(v, x))) return false;
  if (typeof p.matches === 'string') {
    const re = regexOf(p.matches);
    if (!re || v == null || typeof v === 'object' || !re.test(String(v))) return false;
  }
  return true;
}

// problems are what is wrong with a predicate's shape. Its regular
// expressions are checked here, in the window, only: the backend's
// regular expressions are not JavaScript's.
export function problems(p, at) {
  if (!isObj(p)) return [`${at} is not a predicate`];
  const out = [];
  const list = (k) => {
    if (!Array.isArray(p[k])) { out.push(`${at}.${k} is not a list`); return; }
    p[k].forEach((q, i) => out.push(...problems(q, `${at}.${k}[${i}]`)));
  };
  if (p.all !== undefined) list('all');
  if (p.any !== undefined) list('any');
  if (p.not !== undefined) out.push(...problems(p.not, `${at}.not`));
  if (p.path !== undefined && !shape(p.path)) out.push(`${at}.path is not a JSONPath`);
  if (p.condition !== undefined && typeof p.condition !== 'string') out.push(`${at}.condition is not a string`);
  if (p.conditions !== undefined && !shape(p.conditions)) out.push(`${at}.conditions is not a JSONPath`);
  if (p.within !== undefined && Number.isNaN(goDuration(p.within))) out.push(`${at}.within is not a duration`);
  for (const k of ['atLeast', 'atMost', 'after', 'before']) {
    if (p[k] !== undefined && typeof p[k] !== 'number' && typeof p[k] !== 'string') out.push(`${at}.${k} is not a number, a time or a template`);
  }
  for (const k of ['in', 'notIn']) if (p[k] !== undefined && !Array.isArray(p[k])) out.push(`${at}.${k} is not a list`);
  if (p.exists !== undefined && typeof p.exists !== 'boolean') out.push(`${at}.exists is not true or false`);
  if (p.matches !== undefined && (typeof p.matches !== 'string' || !regexOf(p.matches))) out.push(`${at}.matches is not a regular expression`);
  if (p.all === undefined && p.any === undefined && p.not === undefined && p.path === undefined && p.condition === undefined) {
    out.push(`${at} tests nothing`);
  }
  return out;
}
