// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The diff of a change (ADR 0007): an object before and after, as YAML,
// without managedFields, line by line.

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

// SERVER_SET are the fields the server gives a new object itself.
const SERVER_SET = ['uid', 'creationTimestamp', 'generation', 'resourceVersion', 'managedFields'];

// created is a new object as a create's diff shows it: what the person
// asked for, without what the server set itself (its uid, its
// resourceVersion, an empty status). Only the diff leaves them out; what
// is sent is as it was.
export function created(obj) {
  if (obj == null) return null;
  const c = clean(obj);
  if (c.metadata) for (const k of SERVER_SET) delete c.metadata[k];
  if (c.status && typeof c.status === 'object' && !Object.keys(c.status).length) delete c.status;
  return c;
}

// diff is the diff of two objects (either may be null: a create, a
// delete): { lines, added, removed }.
export function diff(before, after) {
  const lines = lineDiff(linesOf(before), linesOf(before == null ? created(after) : after));
  return {
    lines,
    added: lines.filter((l) => l.op === '+').length,
    removed: lines.filter((l) => l.op === '-').length,
  };
}
