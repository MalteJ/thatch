// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// JSONPath as plugins write it (docs/plugin-manifest.schema.json), the part
// of kubectl's that a manifest needs:
//
//   .status.phase                    a field
//   {.status.phase}                  kubectl's braces are allowed
//   .metadata.labels['app.io/name']  a key with dots or slashes
//   .spec.containers[0].image        an index
//   .spec.containers[*].image        every item
//   .status.conditions[?(@.type=="Ready")].reason   a filter: ==, != on a
//                                    path of @, with a string, number or
//                                    true/false/null
//
// Paths are data: they are parsed, never evaluated as code.

const cache = new Map();

// shape says whether a text looks like a JSONPath: the cheap rule that
// the backend checks too (crates/thatch-plugins, validate.rs).
export function shape(src) {
  if (typeof src !== 'string') return false;
  const s = src.trim().replace(/^\{(.*)\}$/s, '$1').trim();
  if (!s || !(s[0] === '.' || s[0] === '[')) return false;
  let depth = 0;
  let quote = '';
  for (const c of s) {
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === '\'') quote = c;
    else if (c === '[' || c === '(') depth++;
    else if (c === ']' || c === ')') { depth--; if (depth < 0) return false; }
  }
  return depth === 0 && !quote;
}

// parse makes the steps of a path: { key }, { index }, { all }, or
// { filter: { path, op, value } }. It throws on a path it cannot read.
export function parse(src) {
  if (cache.has(src)) return cache.get(src);
  if (!shape(src)) throw new Error(`${JSON.stringify(src)} is not a JSONPath`);
  const s = src.trim().replace(/^\{(.*)\}$/s, '$1').trim();
  const steps = [];
  let i = 0;
  const fail = (why) => { throw new Error(`${JSON.stringify(src)}: ${why}`); };
  const ident = () => {
    const m = /^[A-Za-z0-9_$-]+/.exec(s.slice(i));
    if (!m) fail('a name is expected at ' + i);
    i += m[0].length;
    return m[0];
  };
  const quoted = () => {
    const q = s[i];
    const end = s.indexOf(q, i + 1);
    if (end < 0) fail('an unclosed quote');
    const v = s.slice(i + 1, end);
    i = end + 1;
    return v;
  };
  const literal = (t) => {
    t = t.trim();
    if (/^(['"]).*\1$/s.test(t)) return t.slice(1, -1);
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (t === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    return fail(`${t} is not a value`);
  };
  while (i < s.length) {
    if (s[i] === '.') {
      i++;
      if (s[i] === '[' || i >= s.length) continue;
      steps.push({ key: ident() });
    } else if (s[i] === '[') {
      i++;
      if (s[i] === '\'' || s[i] === '"') {
        steps.push({ key: quoted() });
      } else if (s[i] === '*') {
        i++;
        steps.push({ all: true });
      } else if (s[i] === '?') {
        const end = s.indexOf(')]', i);
        if (end < 0 || s[i + 1] !== '(') fail('a filter is [?(@.x=="y")]');
        const body = s.slice(i + 2, end);
        i = end + 1;
        const m = /^@((?:\.[A-Za-z0-9_$-]+|\['[^']*'\])+)\s*(==|!=)\s*(.+)$/s.exec(body.trim());
        if (m) steps.push({ filter: { path: '.' + m[1].replace(/^\./, ''), op: m[2], value: literal(m[3]) } });
        else {
          const ex = /^@((?:\.[A-Za-z0-9_$-]+)+)$/.exec(body.trim());
          if (!ex) fail(`the filter ${body} is not @.path == value`);
          steps.push({ filter: { path: ex[1], op: 'exists' } });
        }
      } else {
        const m = /^-?\d+/.exec(s.slice(i));
        if (!m) fail('an index is expected at ' + i);
        i += m[0].length;
        steps.push({ index: Number(m[0]) });
      }
      if (s[i] !== ']') fail('a ] is expected at ' + i);
      i++;
    } else {
      fail(`${s[i]} at ${i}`);
    }
  }
  cache.set(src, steps);
  return steps;
}

// valid says whether a path can be read.
export function valid(src) {
  try { parse(src); return true; } catch { return false; }
}

const own = (o, k) => o != null && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);

// all is every value a path finds in an object.
export function all(obj, src) {
  let cur = [obj];
  for (const st of parse(src)) {
    const next = [];
    for (const v of cur) {
      if (v == null) continue;
      if (st.key !== undefined) { if (own(v, st.key)) next.push(v[st.key]); } else if (st.index !== undefined) {
        if (Array.isArray(v)) {
          const j = st.index < 0 ? v.length + st.index : st.index;
          if (j >= 0 && j < v.length) next.push(v[j]);
        }
      } else if (st.all) {
        if (Array.isArray(v)) next.push(...v);
        else if (typeof v === 'object') next.push(...Object.values(v));
      } else if (st.filter) {
        if (!Array.isArray(v)) continue;
        for (const it of v) {
          const got = all(it, st.filter.path);
          const hit = st.filter.op === 'exists' ? got.length > 0 && got[0] != null
            : st.filter.op === '==' ? got.length > 0 && got[0] === st.filter.value
              : !(got.length > 0 && got[0] === st.filter.value);
          if (hit) next.push(it);
        }
      }
    }
    cur = next;
  }
  return cur;
}

// get is the first value a path finds, or undefined. A path that cannot be
// read finds nothing.
export function get(obj, src) {
  if (!src) return undefined;
  try {
    const v = all(obj, src);
    return v.length ? v[0] : undefined;
  } catch {
    return undefined;
  }
}
