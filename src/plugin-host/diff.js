// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The diff of a change (ADR 0007): an object before and after, as YAML,
// line by line, without what the server sets itself (shown). Every diff
// goes through diff(): actions, flows and Claude's proposals.

import { toYAML } from '../format.js';

// clean is an object as a diff shows it: without managedFields; null
// stays null (an object that is not there).
export function clean(obj) {
  if (obj == null) return null;
  const c = JSON.parse(JSON.stringify(obj));
  if (c.metadata) delete c.metadata.managedFields;
  return c;
}

const linesOf = (obj) => (obj == null ? [] : toYAML(clean(obj)).replace(/\n$/, '').split('\n'));

// lineDiff is the lines of a and b as { op: ' ' | '-' | '+', text, a, b }
// (the line numbers in each, from 1), by their longest common subsequence.
export function lineDiff(a, b) {
  const n = a.length;
  const m = b.length;
  // Same beginnings and ends are taken off first: most changes are small.
  let pre = 0;
  while (pre < n && pre < m && a[pre] === b[pre]) pre++;
  let post = 0;
  while (post < n - pre && post < m - pre && a[n - 1 - post] === b[m - 1 - post]) post++;
  const A = a.slice(pre, n - post);
  const B = b.slice(pre, m - post);
  const L = Array.from({ length: A.length + 1 }, () => new Uint32Array(B.length + 1));
  for (let i = A.length - 1; i >= 0; i--) {
    for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const out = [];
  for (let k = 0; k < pre; k++) out.push({ op: ' ', text: a[k], a: k + 1, b: k + 1 });
  let i = 0;
  let j = 0;
  while (i < A.length || j < B.length) {
    // What goes comes before what comes, as diffs show it.
    if (i < A.length && j < B.length && A[i] === B[j]) { out.push({ op: ' ', text: A[i], a: pre + i + 1, b: pre + j + 1 }); i++; j++; } else if (i < A.length && (j >= B.length || L[i + 1][j] >= L[i][j + 1])) {
      out.push({ op: '-', text: A[i], a: pre + i + 1, b: null }); i++;
    } else {
      out.push({ op: '+', text: B[j], a: null, b: pre + j + 1 }); j++;
    }
  }
  for (let k = 0; k < post; k++) out.push({ op: ' ', text: a[n - post + k], a: n - post + k + 1, b: m - post + k + 1 });
  return out;
}

// hunks folds the unchanged lines of a diff, keeping `context` lines
// around each change: [{ lines }] with { fold: n } between them.
export function hunks(lines, context = 3) {
  const changed = lines.map((l) => l.op !== ' ');
  const keep = lines.map((_, i) => {
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) if (changed[k]) return true;
    return false;
  });
  const out = [];
  let folded = 0;
  lines.forEach((l, i) => {
    if (keep[i]) {
      if (folded) { out.push({ fold: folded }); folded = 0; }
      out.push(l);
    } else folded++;
  });
  if (folded) out.push({ fold: folded });
  return out;
}

// SERVER_SET are the fields of metadata the server sets itself. A diff
// never shows them: a patch's generation 7 → 8 is not the person's change.
export const SERVER_SET = ['uid', 'creationTimestamp', 'generation', 'resourceVersion', 'managedFields', 'selfLink'];

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// concernsStatus says whether a change's request sets status: its body
// (a created object, or a merge patch) has a status.
export const concernsStatus = (body) => isObj(body) && body.status !== undefined;

// shown is an object as every diff shows it (actions, flows, Claude's
// proposals): without what the server sets itself (SERVER_SET), and
// without status unless the change concerns it. Only the display: what is
// sent is as it was.
export function shown(obj, { status = false } = {}) {
  if (obj == null) return null;
  const c = clean(obj);
  if (isObj(c.metadata)) for (const k of SERVER_SET) delete c.metadata[k];
  if (!status || (isObj(c.status) && !Object.keys(c.status).length)) delete c.status;
  return c;
}

// A Secret's values are never shown in a diff: each value under data and
// stringData becomes "••• (N bytes)", and one that changed "••• (M bytes,
// changed)" after, so that a change is seen without either value. A value
// masked already (crates/thatch-agent, the card of a proposal) stays.
export const MASK = '•••';

const isSecret = (o) => isObj(o) && o.kind === 'Secret' && (o.apiVersion === undefined || o.apiVersion === 'v1');

function bytes(v, field) {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? '');
  if (field === 'data') {
    const t = s.replace(/\s+/g, '').replace(/=+$/, '');
    return Math.floor((t.length * 3) / 4);
  }
  return new TextEncoder().encode(s).length;
}

const masked = (v) => typeof v === 'string' && v.startsWith(MASK);
const maskOf = (v, field, changed) => (masked(v) ? v : `${MASK} (${bytes(v, field)} bytes${changed ? ', changed' : ''})`);

// maskSecrets is the pair (before, after) with a Secret's values masked;
// either may be null.
export function maskSecrets(before, after) {
  if (!isSecret(before) && !isSecret(after)) return [before, after];
  const b = before ? { ...before } : before;
  const a = after ? { ...after } : after;
  for (const field of ['data', 'stringData']) {
    const vb = b && isObj(b[field]) ? b[field] : null;
    const va = a && isObj(a[field]) ? a[field] : null;
    if (vb) b[field] = Object.fromEntries(Object.entries(vb).map(([k, v]) => [k, maskOf(v, field, false)]));
    if (va) a[field] = Object.fromEntries(Object.entries(va).map(([k, v]) => [k, maskOf(v, field, !!vb && k in vb && vb[k] !== v)]));
  }
  return [b, a];
}

// created is a new object as a create's diff shows it (shown).
export const created = (obj) => shown(obj);

// diff is the diff of two objects (either may be null: a create, a
// delete), as shown: { lines, added, removed }. body is the change's
// request body, which says whether status is the change's.
export function diff(before, after, { body } = {}) {
  const status = concernsStatus(body);
  const [b, a] = maskSecrets(shown(before, { status }), shown(after, { status }));
  const lines = lineDiff(linesOf(b), linesOf(a));
  return {
    lines,
    added: lines.filter((l) => l.op === '+').length,
    removed: lines.filter((l) => l.op === '-').length,
  };
}
