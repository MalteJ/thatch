// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// What a list shows of the server's Table (ADR 0004): its columns, its
// ages, and a status dot from a column's words or a profile's tones.

// The tones a dot has: good, wait, warn, sleep, bad, off.

const UNITS = { y: 365 * 86400e3, d: 86400e3, h: 3600e3, m: 60e3, s: 1e3 };

// humanDuration reads the server's printed age ("5d16h", "4m37s", "28m",
// "3y20d") as ms; NaN when it is none.
export function humanDuration(s) {
  if (typeof s !== 'string' || !/^(\d+[ydhms])+$/.test(s)) return NaN;
  return s.match(/\d+[ydhms]/g).reduce((sum, p) => sum + parseInt(p, 10) * UNITS[p.at(-1)], 0);
}

// columns are the Table's columns to show: priority 0 only, unless all;
// each with its index in the row's cells. A column of the type date, or
// Age, is an age.
export function columns(table, { all = false } = {}) {
  return ((table && table.columnDefinitions) || [])
    .map((c, i) => ({ ...c, i, age: c.type === 'date' || c.name === 'Age' }))
    .filter((c) => all || !c.priority);
}

// cellAt is a cell as a time when its column is an age: the object's
// creation for Age, else the time the printed age stands for, counted
// back from when the table was read (seen, ms). Other cells as they are.
export function ageOf(col, cell, meta, seen) {
  if (col.name === 'Age' && meta && meta.creationTimestamp) return new Date(meta.creationTimestamp).getTime();
  if (typeof cell === 'string' && /^\d{4}-\d\d-\d\dT/.test(cell)) return new Date(cell).getTime();
  const d = humanDuration(cell);
  return Number.isFinite(d) ? seen - d : null;
}

// cellText is a cell as text.
export function cellText(v) {
  if (v === null || v === undefined || v === '') return '';
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

const STATUS_COLS = ['status', 'phase', 'state', 'ready', 'synced', 'available'];

// statusColumn is the column a dot is made from: Status, Phase, State,
// or Ready.
export function statusColumn(cols) {
  for (const n of STATUS_COLS) {
    const c = cols.find((x) => x.name.toLowerCase() === n);
    if (c) return c;
  }
  return null;
}

const GOOD = /^(ready|true|running|succeeded|active|available|bound|healthy|complete|completed|established|synced|ok|up|normal|deployed|valid|issued|accepted|programmed)$/i;
const WAIT = /^(pending|unknown|progressing|containercreating|podinitializing|init:.*|waiting|creating|provisioning|reconciling|terminating|updating|starting|scheduled)$/i;
const BAD = /^(failed|false|error|crashloopbackoff|imagepullbackoff|errimagepull|createcontainerconfigerror|oomkilled|lost|notready|evicted|degraded|unhealthy|invalid|denied|rejected|.*error.*|.*failed.*)$/i;
const OFF = /^(completed|succeeded|terminated|<none>|none|unknown)$/i;

// toneOfWord is a status word's tone: Ready/True/Running/Succeeded are
// good, Pending/Unknown wait, Failed/False/Error bad; a count of ready
// ones ("1/2") is good when all are, warn when some are not, off for none.
export function toneOfWord(word, profile = null) {
  const w = cellText(word).trim();
  if (!w) return 'off';
  const tones = profile && profile.tones;
  if (tones && tones[w]) return tones[w];
  const n = /^(\d+)\/(\d+)$/.exec(w);
  if (n) {
    const [a, b] = [Number(n[1]), Number(n[2])];
    if (b === 0) return 'off';
    return a === b ? 'good' : a === 0 ? 'bad' : 'warn';
  }
  const first = w.split(/[,\s]+/)[0];
  if (/SchedulingDisabled/.test(w) && GOOD.test(first)) return 'warn';
  if (OFF.test(first) && !GOOD.test(first)) return /^unknown$/i.test(first) ? 'wait' : 'off';
  if (GOOD.test(first)) return /^(completed|succeeded)$/i.test(first) ? 'off' : 'good';
  if (BAD.test(first)) return 'bad';
  if (WAIT.test(first)) return 'wait';
  return 'off';
}

// rowTone is a row's dot: from its status column, or none.
export function rowTone(cols, row, profile = null) {
  const c = statusColumn(cols);
  if (!c) return null;
  const v = cellText(row.cells[c.i]);
  // A count of ready ones next to a count desired (a ReplicaSet's).
  const want = cols.find((x) => x.name === 'Desired');
  if (/^\d+$/.test(v) && want) return toneOfWord(`${v}/${cellText(row.cells[want.i])}`, profile);
  return toneOfWord(v, profile);
}

// The Dot component's classes for the tones of profiles and words.
export const DOT = { good: 'ok', wait: 'busy', warn: 'idle', sleep: 'sleep', bad: 'bad', off: 'off' };

export const rowUid = (row) => (row.object && row.object.metadata && row.object.metadata.uid) || cellText(row.cells[0]);

// applyEvent applies a Table watch's event to rows (by UID); returns the
// new rows. Unknown rows that are MODIFIED are added only when addUnknown.
export function applyEvent(rows, ev, { addUnknown = true } = {}) {
  const row = ev.object && ev.object.rows && ev.object.rows[0];
  if (!row) return rows;
  const uid = rowUid(row);
  const i = rows.findIndex((r) => rowUid(r) === uid);
  if (ev.type === 'DELETED') return i < 0 ? rows : [...rows.slice(0, i), ...rows.slice(i + 1)];
  if (i >= 0) {
    const next = rows.slice();
    next[i] = row;
    return next;
  }
  if (ev.type === 'ADDED' || addUnknown) return [...rows, row];
  return rows;
}

// sortRows sorts by a column (index; -1 for the namespace), names last
// as ties.
export function sortRows(rows, col, desc = false, ageCol = null) {
  const key = (r) => {
    if (col === -1) return (r.object && r.object.metadata && r.object.metadata.namespace) || '';
    if (ageCol && ageCol.i === col) return -new Date(r.object && r.object.metadata && r.object.metadata.creationTimestamp || 0).getTime();
    return r.cells[col];
  };
  const out = rows.slice().sort((a, b) => {
    const x = key(a);
    const y = key(b);
    let c;
    if (typeof x === 'number' && typeof y === 'number') c = x - y;
    else c = cellText(x).localeCompare(cellText(y), undefined, { numeric: true });
    if (c === 0) c = cellText(a.cells[0]).localeCompare(cellText(b.cells[0]));
    return c;
  });
  return desc ? out.reverse() : out;
}
