// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// An object's life on a time line, from its Kubernetes Events and a
// profile of its kind (ADR 0005, src/profiles/):
//
//   phases  an event whose reason is a phase (profile.phases: a list of
//           reasons that are their phase, or a map of reason to phase)
//           starts a span that lasts until the next one, or until an
//           operation that leaves it begins; the last lasts until now.
//   ops     an operation's event (profile.operations) is written when it
//           begins. One with a target phase ({Starting: 'Running'}) ends
//           with the next phase change, ok when it is the target. One with
//           ends ({Pulling: {ends: ['Pulled'], fails: ['Failed']}}) ends
//           with the next such event of the same part of the object
//           (involvedObject.fieldPath: a pod's container), ok when it is
//           one of ends.
//   calls   an event of a call (profile.calls) is written when the call
//           ends, and its message says how long it took (the regular
//           expression took, its first group a Go duration).
//   marks   every other event, at its time (mostly warnings). Without a
//           profile, every event is one.
//
// The event recorder folds events of the same reason and message into one,
// counted, with the first and the last time: such an event stands for a
// change at each of the two (those in between are not known any more).

// eventTime is when an event was last seen: the latest of the fields its
// reporter filled (core/v1 or events.k8s.io/v1). lastTimestamp is whole
// seconds; the control plane's eventTime, in the same second, has the
// microseconds. When the object was made is no such time: a controller may
// write the event of an operation once it is done, with the time it began.
// It counts only when no other field is there.
export function eventTime(e) {
  const ts = [e.lastTimestamp, e.series && e.series.lastObservedTime, e.eventTime, e.firstTimestamp].filter(Boolean);
  if (!ts.length) return e.metadata.creationTimestamp;
  return ts.reduce((a, b) => (new Date(b) > new Date(a) ? b : a), ts[0]);
}

export const eventCount = (e) => e.count || (e.series && e.series.count) || 1;

// times are the moments an event stands for, in ms: the last time, and the
// first as well when it was seen more than once.
export function times(e) {
  const last = new Date(eventTime(e)).getTime();
  const first = new Date(e.firstTimestamp || e.eventTime || eventTime(e)).getTime();
  return eventCount(e) > 1 && first < last ? [first, last] : [last];
}

const UNIT = { ns: 1e-6, us: 1e-3, 'µs': 1e-3, 'μs': 1e-3, ms: 1, s: 1e3, m: 60e3, h: 3600e3 };

// goDuration reads a Go duration ("3s", "131ms", "1m2.5s") as ms; NaN when
// it is none.
export function goDuration(s) {
  const parts = /^(?:[\d.]+(?:ns|us|µs|μs|ms|s|m|h))+$/.test(s || '') ? s.match(/[\d.]+(?:ns|us|µs|μs|ms|s|m|h)/g) : null;
  if (!parts) return NaN;
  return parts.reduce((sum, p) => {
    const [, n, u] = /^([\d.]+)(.+)$/.exec(p);
    return sum + parseFloat(n) * UNIT[u];
  }, 0);
}

// Regular expressions of a profile, made once each.
const RE = new Map();
function re(src) {
  if (!src) return null;
  if (!RE.has(src)) {
    let r = null;
    try { r = new RegExp(src); } catch { r = null; }
    RE.set(src, r);
  }
  return RE.get(src);
}

// callSpecs are a profile's kinds of calls, as a list.
export function callSpecs(profile) {
  const c = profile && profile.calls;
  if (!c) return [];
  return Array.isArray(c) ? c : [c];
}

// callOf reads a call's event as its spec says: its name (the first group
// of spec.name, which leads the message), what it was called on and its
// result (the rest, split at the last "→ "), how it ended ('ok', 'exit'
// for one whose exit status, spec.exit's first group, is not 0, 'failed'
// for one that spec.failed matches or that is a Warning), and how long it
// took (ms; 0 when the message does not say).
export function callOf(e, spec = {}) {
  const msg = e.message || '';
  const n = re(spec.name) && re(spec.name).exec(msg);
  const tool = n ? n[1] : '';
  const rest = n ? msg.slice(n.index + n[0].length) : msg;
  const at = rest.lastIndexOf('→ ');
  const what = at >= 0 ? rest.slice(0, at).trim() : rest;
  const result = at >= 0 ? rest.slice(at + 2) : '';
  const scope = at >= 0 ? result : rest;
  let outcome = e.type === 'Warning' ? 'failed' : 'ok';
  if (re(spec.failed) && re(spec.failed).test(scope)) outcome = 'failed';
  else {
    const x = re(spec.exit) && re(spec.exit).exec(scope);
    if (x && x[1] !== '0') outcome = 'exit';
  }
  const t = re(spec.took) && re(spec.took).exec(scope);
  const ms = t ? goDuration(t[1]) : NaN;
  return { tool: tool || spec.label || e.reason || 'call', what, result, outcome, ms: Number.isFinite(ms) ? ms : 0 };
}

// phaseMap is a profile's phases as a map of reason to phase.
export function phaseMap(profile) {
  const p = profile && profile.phases;
  if (!p) return {};
  if (Array.isArray(p)) return Object.fromEntries(p.map((x) => [x, x]));
  return p;
}

// opSpec is an operation's spec: { target } or { ends, fails, leaves }.
function opSpec(profile, reason) {
  const o = profile && profile.operations && profile.operations[reason];
  if (!o) return null;
  return typeof o === 'string' ? { target: o } : o;
}

const fieldPath = (e) => (e.involvedObject && e.involvedObject.fieldPath) || (e.regarding && e.regarding.fieldPath) || '';

// lifeOf lays out an object's events as a profile of its kind tells:
// the phase spans (end null while it lasts), the operations (end null
// while they last; ok false when they ended otherwise than they should),
// the calls and the other events, each with the event it is from, and the
// first and last time of them all (ms).
export function lifeOf(events, profile = null) {
  const phaseOf = phaseMap(profile);
  const specs = callSpecs(profile);
  const changes = [];
  const calls = [];
  const opEvs = [];
  const rest = [];
  for (const e of events || []) {
    const uid = e.metadata.uid;
    const spec = specs.find((s) => s.reason === e.reason);
    if (phaseOf[e.reason]) {
      for (const t of times(e)) changes.push({ t, phase: phaseOf[e.reason], ev: e });
    } else if (opSpec(profile, e.reason)) {
      for (const t of times(e)) opEvs.push({ t, ev: e, spec: opSpec(profile, e.reason) });
    } else if (spec) {
      const c = callOf(e, spec);
      const end = times(e).at(-1);
      calls.push({ id: uid, start: end - c.ms, end, ev: e, kind: spec.reason, ...c });
    } else {
      rest.push(e);
    }
  }
  changes.sort((a, b) => a.t - b.t);

  // The events that may end an operation of the kind with ends, in time.
  const enders = (events || []).flatMap((e) => times(e).map((t) => ({ t, ev: e })))
    .filter(({ ev }) => opEvs.some((o) => o.spec.ends && [...o.spec.ends, ...(o.spec.fails || [])].includes(ev.reason)))
    .sort((a, b) => a.t - b.t);
  const used = new Set();
  const ops = opEvs.sort((a, b) => a.t - b.t).map(({ t, ev, spec }) => {
    const id = `${ev.metadata.uid}@${t}`;
    if (spec.target) {
      const done = changes.find((c) => c.t >= t);
      return {
        id, op: ev.reason, target: spec.target, leaves: true, start: t, end: done ? done.t : null, ev,
        endEv: done ? done.ev : null, ok: !done || done.phase === spec.target,
      };
    }
    const all = [...spec.ends, ...(spec.fails || [])];
    const done = enders.find((x) => x.t >= t && all.includes(x.ev.reason) && fieldPath(x.ev) === fieldPath(ev)
      && !used.has(x.ev.metadata.uid + '@' + x.t));
    if (done) used.add(done.ev.metadata.uid + '@' + done.t);
    return {
      id, op: ev.reason, target: null, leaves: !!spec.leaves, start: t, end: done ? done.t : null, ev,
      endEv: done ? done.ev : null, ok: !done || spec.ends.includes(done.ev.reason),
    };
  });
  // A change to the phase it is in already goes on with it, unless an
  // operation left it meanwhile (a container killed and started again).
  const phases = [];
  for (const c of changes) {
    const last = phases.at(-1);
    if (last && last.phase === c.phase && !ops.some((o) => o.leaves && o.start > last.start && o.start < c.t && o.target !== c.phase)) continue;
    if (last) last.end = c.t;
    phases.push({ id: `${c.ev.metadata.uid}@${c.t}`, phase: c.phase, start: c.t, end: null, ev: c.ev });
  }
  // A phase ends where an operation that leaves it begins: an object
  // that is being stopped does no more work, though its phase changes
  // only once the stop is done.
  for (const p of phases) {
    const leave = ops.find((o) => o.leaves && o.start > p.start && (p.end == null || o.start < p.end) && o.target !== p.phase);
    if (leave) p.end = leave.start;
  }
  const marks = [];
  for (const e of rest) {
    times(e).forEach((t, i) => {
      if (used.has(e.metadata.uid + '@' + t)) return;
      marks.push({ id: `${e.metadata.uid}#${i}`, start: t, end: t, ev: e, warn: e.type === 'Warning' });
    });
  }
  calls.sort((a, b) => a.start - b.start);
  marks.sort((a, b) => a.start - b.start);
  const all = [...phases.map((p) => p.start), ...ops.map((o) => o.start), ...calls.map((c) => c.start), ...marks.map((m) => m.start)];
  const ends = [...ops.filter((o) => o.end != null).map((o) => o.end), ...calls.map((c) => c.end), ...marks.map((m) => m.end)];
  return {
    phases, ops, calls, marks,
    min: all.length ? Math.min(...all) : NaN,
    max: all.length ? Math.max(...all, ...ends) : NaN,
  };
}

// conditionLanes are an object's conditions as lanes: each from its last
// transition to now, with its status.
export function conditionLanes(conditions) {
  return (conditions || []).filter((c) => c && c.type && c.lastTransitionTime).map((c) => ({
    id: 'cond:' + c.type, type: c.type, status: c.status, reason: c.reason || '', message: c.message || '',
    start: new Date(c.lastTransitionTime).getTime(), end: null,
  })).filter((c) => Number.isFinite(c.start));
}

// toneOf is the tone of a phase or an operation in a profile: its own, or
// an operation's target phase's.
export function toneOf(profile, name, target) {
  const t = (profile && profile.tones) || {};
  return t[name] || (target && t[target]) || '';
}

// pack puts items that overlap in time on different rows, top to bottom,
// the earliest that is free; gap is the least time (ms) between two on a
// row, so that marks and short spans keep apart on screen. Items sorted by
// start; returns the row of each id and the number of rows.
export function pack(items, gap = 0) {
  const ends = [];
  const row = new Map();
  for (const it of items) {
    let r = ends.findIndex((end) => end + gap <= it.start);
    if (r === -1) { r = ends.length; ends.push(0); }
    ends[r] = Math.max(it.end, it.start);
    row.set(it.id, r);
  }
  return { row, n: Math.max(1, ends.length) };
}

// The steps of the axis, the smallest that leaves `target` ticks or fewer.
const STEPS = [1e3, 2e3, 5e3, 10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 21600e3, 86400e3];
export function tickStep(rangeMs, target = 8) {
  return STEPS.find((s) => s >= rangeMs / target) || STEPS.at(-1);
}

const pad = (n) => String(n).padStart(2, '0');

// clock is a time of day in UTC, as the events show their times: to the
// second when the step is under a minute.
export function clock(ms, step = 1000) {
  const d = new Date(ms);
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return step < 60e3 ? `${hm}:${pad(d.getUTCSeconds())}` : hm;
}

// span says how long ms is, briefly.
export function span(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60e3) return `${(ms / 1000).toFixed(ms < 10e3 ? 1 : 0)}s`;
  const s = Math.round(ms / 1000);
  if (s < 3600) return `${Math.floor(s / 60)}m${s % 60 ? ` ${s % 60}s` : ''}`;
  const m = Math.round(s / 60);
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}
