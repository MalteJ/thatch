// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Templates of a manifest's texts and objects: {{ expressions }}, read as
// data, never evaluated as code.
//
//   {{ object.metadata.name }}      the action's object
//   {{ answers.image }}             what the person answered
//   {{ started.spec.x }}            in an action, the object as it began
//   {{ ns }}, {{ kind.apiVersion }}, {{ kind.plural }}, {{ now }}
//   {{ answers.cpu | int }}         filters: default:x, int, number,
//                                   lines (one item a line), list (a line
//                                   or a comma), names ([{ name }]),
//                                   keyValues ([{ name, value }]), lower,
//                                   upper, trim, json, bool, orNull (null
//                                   when empty: a merge patch removes the
//                                   field), fromJson (a JSON text's value),
//                                   get:'.a.b' (a path into the value);
//                                   Thatch 0.4: eq:x, ne:x (true or false:
//                                   the value is x, is not x), not (true
//                                   for an empty or false value), omitIf:x
//                                   (left out when the value is x, so a
//                                   field set to false that is not set
//                                   stays out of the object: omitIf:false)
//   {{ 'text' }}                    a string
//
// renderText makes text: a value that is missing is empty. renderObject
// makes an object of a template object: a string that is one {{ }} whole
// becomes its value as it is (a number, a list), and a field whose value
// is missing or empty is left out, with the objects that are then empty.
// A literal null stays: in a merge patch it removes a field.

import { get, shape } from './jsonpath.js';

const EXPR = /\{\{\s*([\s\S]*?)\s*\}\}/g;
const WHOLE = /^\{\{\s*([\s\S]*?)\s*\}\}$/;

function splitPipes(s) {
  const out = [];
  let cur = '';
  let quote = '';
  for (const c of s) {
    if (quote) { cur += c; if (c === quote) quote = ''; continue; }
    if (c === '\'' || c === '"') { quote = c; cur += c; continue; }
    if (c === '|') { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}

const unquote = (s) => (/^(['"]).*\1$/s.test(s) ? s.slice(1, -1) : s);

// lookup reads a name of the context: its first part names the context's
// entry, the rest is a path into it.
function lookup(expr, ctx) {
  const e = expr.trim();
  if (/^(['"]).*\1$/s.test(e)) return e.slice(1, -1);
  if (/^-?\d+(\.\d+)?$/.test(e)) return Number(e);
  const m = /^([A-Za-z_$][\w$]*)(.*)$/s.exec(e);
  if (!m) return undefined;
  const root = ctx ? ctx[m[1]] : undefined;
  if (!m[2]) return root;
  return get(root, m[2].startsWith('.') || m[2].startsWith('[') ? m[2] : '.' + m[2]);
}

// same: equal, or equal as text (false and 'false', 3 and '3').
const same = (a, b) => a === b || (a != null && b != null && typeof a !== 'object' && typeof b !== 'object' && String(a) === String(b));

const empty = (v) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

const FILTERS = {
  default: (v, arg) => (empty(v) ? arg : v),
  int: (v) => {
    if (empty(v)) return undefined;
    const n = parseInt(String(v), 10);
    return Number.isFinite(n) ? n : undefined;
  },
  number: (v) => {
    if (empty(v)) return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  },
  lines: (v) => (empty(v) ? undefined : Array.isArray(v) ? v : String(v).split(/\r?\n/).map((x) => x.trim()).filter(Boolean)),
  list: (v) => (empty(v) ? undefined : Array.isArray(v) ? v : String(v).split(/\r?\n|,/).map((x) => x.trim()).filter(Boolean)),
  orNull: (v) => (empty(v) ? NULL : v),
  keyValues: (v) => (empty(v) ? undefined : String(v).split(/\r?\n/).map((x) => x.trim()).filter(Boolean).map((l) => {
    const i = l.indexOf('=');
    return i < 0 ? { name: l } : { name: l.slice(0, i).trim(), value: l.slice(i + 1) };
  })),
  names: (v) => (empty(v) ? undefined : (Array.isArray(v) ? v : String(v).split(/\r?\n|,/)).map((x) => String(x).trim()).filter(Boolean).map((name) => ({ name }))),
  lower: (v) => (empty(v) ? v : String(v).toLowerCase()),
  upper: (v) => (empty(v) ? v : String(v).toUpperCase()),
  trim: (v) => (typeof v === 'string' ? v.trim() : v),
  json: (v) => JSON.stringify(v === undefined ? null : v),
  fromJson: (v) => {
    if (typeof v !== 'string' || !v.trim()) return undefined;
    try { return JSON.parse(v); } catch { return undefined; }
  },
  get: (v, path) => {
    if (v == null || typeof v !== 'object' || !shape(path || '')) return undefined;
    return get(v, path);
  },
  bool: (v) => (empty(v) ? undefined : v === true || v === 'true' || v === 'on' || v === 1),
  eq: (v, arg) => same(v, arg),
  ne: (v, arg) => !same(v, arg),
  not: (v) => empty(v) || v === false || v === 'false' || v === 0,
  omitIf: (v, arg) => (same(v, arg) ? undefined : v),
};

// evaluate is the value of one {{ }}'s inside.
export function evaluate(inner, ctx) {
  const [head, ...filters] = splitPipes(inner);
  let v = lookup(head, ctx);
  for (const f of filters) {
    const i = f.indexOf(':');
    const name = (i < 0 ? f : f.slice(0, i)).trim();
    const arg = i < 0 ? undefined : unquote(f.slice(i + 1).trim());
    const fn = FILTERS[name];
    if (!fn) throw new Error(`the template's filter ${name} is not known`);
    v = fn(v, arg);
  }
  return v;
}

const text = (v) => (v === undefined || v === null || v === NULL ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

// renderText makes the text of a template.
export function renderText(tpl, ctx) {
  if (typeof tpl !== 'string') return '';
  return tpl.replace(EXPR, (_, inner) => text(evaluate(inner, ctx)));
}

// renderValue is a template string's value: a whole {{ }} is its value as
// it is; text with {{ }} in it is text.
export function renderValue(tpl, ctx) {
  if (typeof tpl !== 'string') return tpl;
  const m = WHOLE.exec(tpl);
  if (m && !m[1].includes('}}')) return evaluate(m[1], ctx);
  return renderText(tpl, ctx);
}

// truthy says whether a template's value counts as yes: not empty, not
// false, not 'false'.
export function truthy(tpl, ctx) {
  const v = renderValue(tpl, ctx);
  return !(empty(v) || v === NULL || v === false || v === 'false' || v === 0);
}

const DROP = Symbol('drop');
const NULL = Symbol('null'); // orNull's: a null that is kept

function render(v, ctx) {
  if (typeof v === 'string') {
    if (!v.includes('{{')) return v;
    const r = renderValue(v, ctx);
    if (r === NULL) return null;
    return empty(r) ? DROP : r;
  }
  if (Array.isArray(v)) {
    if (!v.length) return v;
    const out = v.map((x) => render(x, ctx)).filter((x) => x !== DROP);
    return out.length ? out : DROP;
  }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v);
    if (!keys.length) return v;
    const out = {};
    for (const k of keys) {
      const r = render(v[k], ctx);
      if (r !== DROP) out[renderText(k, ctx)] = r;
    }
    return Object.keys(out).length ? out : DROP;
  }
  return v;
}

// renderObject makes an object of a template object.
export function renderObject(tpl, ctx) {
  const r = render(tpl, ctx);
  return r === DROP ? {} : r;
}

// names are the context's names a template uses: answers.x gives x.
export function answersUsed(tpl) {
  const s = typeof tpl === 'string' ? tpl : JSON.stringify(tpl || '');
  const out = new Set();
  for (const m of s.matchAll(/answers\.([A-Za-z_$][\w$]*)/g)) out.add(m[1]);
  return [...out];
}
