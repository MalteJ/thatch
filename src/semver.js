// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Versions and the ranges a plugin's engines.thatch names (ADR 0008), as
// npm writes them: >=0.2.0, >0.2, <0.4.0, <=0.3, =0.2.1, 0.2.1, 0.2,
// 0.2.x, *, ^0.2.1, ~0.2.1, comparators side by side (all must hold), and
// sets with || (one must hold). A version's prerelease and build are left
// out on both sides: a build of 0.2.0-dev counts as 0.2.0. The backend
// reads them the same way (crates/thatch-plugins, engines.rs); the cases
// in crates/thatch-plugins/testdata/engines.json hold for both.

const PART = '(\\d+|[xX*])';
const PARTIAL = new RegExp(`^v?${PART}(?:\\.${PART})?(?:\\.${PART})?(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?$`);
const WILD = (s) => s === undefined || s === 'x' || s === 'X' || s === '*';

// parseVersion is a version's [major, minor, patch], or null.
export function parseVersion(v) {
  const m = PARTIAL.exec(String(v || '').trim());
  if (!m || [1, 2, 3].some((i) => WILD(m[i]))) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

const cmp = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// comparators are what one token of a range says, as [{ op, v }] with op
// one of >=, >, <, <=, =; null when it is not one.
function comparators(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token);
  const op = m[1] || '';
  if (!op && (m[2] === '*' || m[2] === 'x' || m[2] === 'X')) return [];
  const p = PARTIAL.exec(m[2]);
  if (!p) return null;
  const parts = [p[1], p[2], p[3]];
  const n = parts.findIndex(WILD); // how many are given: -1 all
  if (n >= 0 && parts.slice(n).some((x) => !WILD(x))) return null; // 1.x.3
  const given = n < 0 ? 3 : n;
  const [M, mi, pa] = parts.map((x) => (WILD(x) ? 0 : Number(x)));
  const v = [M, mi, pa];
  const next = given === 1 ? [M + 1, 0, 0] : [M, mi + 1, 0]; // the version after the partial one
  if (given === 0) return op === '<' || op === '>' ? [{ op: '<', v: [0, 0, 0] }] : [];
  switch (op) {
    case '': case '=':
      return given === 3 ? [{ op: '=', v }] : [{ op: '>=', v }, { op: '<', v: next }];
    case '>=': return [{ op: '>=', v }];
    case '<': return [{ op: '<', v }];
    case '>': return given === 3 ? [{ op: '>', v }] : [{ op: '>=', v: next }];
    case '<=': return given === 3 ? [{ op: '<=', v }] : [{ op: '<', v: next }];
    case '~': return [{ op: '>=', v }, { op: '<', v: given === 1 ? [M + 1, 0, 0] : [M, mi + 1, 0] }];
    case '^': {
      let up;
      if (M > 0 || given === 1) up = [M + 1, 0, 0];
      else if (mi > 0 || given === 2) up = [0, mi + 1, 0];
      else up = [0, 0, pa + 1];
      return [{ op: '>=', v }, { op: '<', v: up }];
    }
    default: return null;
  }
}

// parseRange is a range's sets of comparators, or null when it is not
// one.
export function parseRange(range) {
  if (typeof range !== 'string' || !range.trim()) return null;
  const sets = [];
  for (const s of range.split('||')) {
    const tokens = s.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;
    const set = [];
    for (const t of tokens) {
      const c = comparators(t);
      if (!c) return null;
      set.push(...c);
    }
    sets.push(set);
  }
  return sets;
}

const holds = (c, v) => {
  const d = cmp(v, c.v);
  return c.op === '>=' ? d >= 0 : c.op === '>' ? d > 0 : c.op === '<' ? d < 0 : c.op === '<=' ? d <= 0 : d === 0;
};

// satisfies says whether a version is in a range; a version or a range
// that is not one is in nothing.
export function satisfies(version, range) {
  const v = parseVersion(version);
  const sets = parseRange(range);
  if (!v || !sets) return false;
  return sets.some((set) => set.every((c) => holds(c, v)));
}

const SIGN = { '>=': '≥', '>': '>', '<': '<', '<=': '≤', '=': '' };

// needs says a range in words: "Thatch ≥ 0.2.0", "Thatch ≥ 0.2.0 and <
// 0.3.0"; one of several sets as it is written.
export function needs(range) {
  const sets = parseRange(range);
  if (!sets) return `Thatch ${range}`;
  if (sets.length > 1) return `Thatch ${range.trim()}`;
  if (!sets[0].length) return 'any Thatch';
  return 'Thatch ' + sets[0].map((c) => `${SIGN[c.op]}${SIGN[c.op] ? ' ' : ''}${c.v.join('.')}`).join(' and ');
}

// incompatible is why a plugin's engines.thatch does not take this
// Thatch, in words, or '' when it does. An unknown version of Thatch
// takes every plugin: there is nothing to hold it to.
export function incompatible(range, thatch) {
  if (!thatch) return '';
  if (satisfies(thatch, range)) return '';
  const v = parseVersion(thatch);
  return `needs ${needs(range)}${v ? `; this is Thatch ${v.join('.')}` : ''}`;
}

// compareVersions orders two versions as semver does: by their numbers,
// and a prerelease before its release (0.2.0-dev < 0.2.0); one that is
// not a version comes first.
export function compareVersions(a, b) {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return (va ? 1 : 0) - (vb ? 1 : 0);
  const d = cmp(va, vb);
  if (d) return Math.sign(d);
  const pre = (v) => (/^[^+]*-/.test(String(v).trim()) ? 1 : 0);
  return pre(b) - pre(a);
}

// takesBefore says whether a range takes a version before v: whether one
// of its sets holds of a version lower than v (ADR 0011: a manifest with
// perspectives must not be taken by a Thatch before 0.3.0).
export function takesBefore(range, v) {
  const sets = parseRange(range);
  const top = parseVersion(v);
  if (!sets || !top) return false;
  return sets.some((set) => {
    // the lowest version its lower bounds allow
    let low = [0, 0, 0];
    for (const c of set) {
      const at = c.op === '>' ? [c.v[0], c.v[1], c.v[2] + 1] : c.v;
      if ((c.op === '>=' || c.op === '>' || c.op === '=') && cmp(at, low) > 0) low = at;
    }
    return cmp(low, top) < 0 && set.every((c) => holds(c, low));
  });
}
