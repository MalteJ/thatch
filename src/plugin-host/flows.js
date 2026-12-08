// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Flows (ADR 0011): a plugin's processes across several objects, run as
// a stepper page and kept per context in the window's storage, so that a
// reload or a crash does not lose them. A run holds the answers and, of
// each step, the objects it made, chose or acted on, slimmed: never a
// Secret's data, never a token. Templates of a flow see flow.answers,
// steps.<id>.{answers, object, objects, new} and ns.

import { renderText } from './template.js';

const MAX_RUNS = 20;

// slim keeps of an object what later steps and the end may name: its
// kind, metadata (no managedFields) and spec and status; of a Secret only
// its metadata.
export function slim(o) {
  if (!o || typeof o !== 'object' || !o.metadata) return o ?? null;
  const m = { ...o.metadata };
  delete m.managedFields;
  if (m.annotations) {
    m.annotations = { ...m.annotations };
    delete m.annotations['kubectl.kubernetes.io/last-applied-configuration'];
  }
  const out = { apiVersion: o.apiVersion, kind: o.kind, metadata: m };
  if (o.kind === 'Secret' || o.kind === 'TokenRequest') return out;
  if (o.spec !== undefined) out.spec = o.spec;
  if (o.status !== undefined) out.status = o.status;
  if (o.roleRef !== undefined) out.roleRef = o.roleRef;
  if (o.subjects !== undefined) out.subjects = o.subjects;
  return out;
}

// newRun starts a run of a flow.
export function newRun(plugin, flow, { now = new Date().toISOString(), id } = {}) {
  return {
    id: id || `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    plugin, flow: flow.id, title: flow.title, started: now, updated: now,
    at: 0, // the step it is on (an index of flow.steps), or steps.length at the end
    steps: {}, // id → { answers, object, objects, new, skipped, done }
    answers: {},
    ended: false,
  };
}

// ctxOf is what a run's templates see.
export function ctxOf(run, ns) {
  return { flow: { answers: run.answers }, steps: run.steps, ns: ns || '', now: new Date().toISOString() };
}

// skips says whether a step's if makes it be skipped: it renders empty or
// false.
export function skips(step, ctx) {
  if (step.if === undefined) return false;
  let v;
  try { v = renderText(step.if, ctx).trim(); } catch { v = ''; }
  return v === '' || v === 'false' || v === '0' || v === 'null' || v === 'undefined';
}

// advance moves a run past the step it is on, with what that step gave,
// and past the steps whose if is false after it; at the end it is ended.
// applied notes in a run that its step's action made its change (the
// object, slimmed, and the action's answers), before the step is done: a
// reload then goes on from there, and does not make it again.
export function applied(run, stepId, object, answers = {}) {
  return { ...run, steps: { ...run.steps, [stepId]: { applied: slim(object), answers } }, updated: new Date().toISOString() };
}

export function advance(flow, run, got = {}, ns = '') {
  const step = flow.steps[run.at];
  const r = { ...run, steps: { ...run.steps }, answers: { ...run.answers }, updated: new Date().toISOString() };
  if (step) {
    r.steps[step.id] = {
      answers: got.answers || {},
      object: slim(got.object || null),
      objects: (got.objects || (got.object ? [got.object] : [])).map(slim),
      new: !!got.new,
      done: true,
    };
    Object.assign(r.answers, got.answers || {});
  }
  r.at = run.at + 1;
  return skipFrom(flow, r, ns);
}

// skipFrom marks the steps from the run's current one whose if is false
// as skipped, up to the first that runs.
export function skipFrom(flow, run, ns = '') {
  const r = { ...run, steps: { ...run.steps } };
  while (r.at < flow.steps.length && skips(flow.steps[r.at], ctxOf(r, ns))) {
    r.steps[flow.steps[r.at].id] = { skipped: true, done: true, answers: {}, object: null, objects: [] };
    r.at += 1;
  }
  if (r.at >= flow.steps.length) r.ended = true;
  return r;
}

// back goes to the step before the current one that was not skipped,
// forgetting what the steps from there gave (a step that changed objects
// is not undone: going back over it is not offered).
export function back(flow, run) {
  let i = run.at - 1;
  while (i >= 0 && run.steps[flow.steps[i].id] && run.steps[flow.steps[i].id].skipped) i--;
  if (i < 0) return run;
  const steps = { ...run.steps };
  for (let j = i; j < flow.steps.length; j++) delete steps[flow.steps[j].id];
  const answers = {};
  for (const s of flow.steps.slice(0, i)) Object.assign(answers, (steps[s.id] && steps[s.id].answers) || {});
  return { ...run, at: i, steps, answers, ended: false, updated: new Date().toISOString() };
}

// renderAnswers fills an action's or a flow's answers from templates.
export function renderAnswers(tmpl, ctx) {
  const out = {};
  for (const [k, v] of Object.entries(tmpl || {})) {
    if (typeof v === 'string') { const s = renderText(v, ctx); if (s !== '') out[k] = s; } else out[k] = v;
  }
  return out;
}

// RUNS_CHANGED is the window's event when a run is kept or removed.
export const RUNS_CHANGED = 'thatch:flow-runs';

// runStore keeps a context's runs in localStorage (thatch:<context>:flows):
// at most MAX_RUNS, the newest.
export function runStore(context, storage = globalThis.localStorage) {
  const key = `thatch:${context}:flows`;
  const read = () => {
    try { const v = JSON.parse(storage.getItem(key)); return Array.isArray(v) ? v : []; } catch { return []; }
  };
  const write = (runs) => {
    try { storage.setItem(key, JSON.stringify(runs.slice(-MAX_RUNS))); } catch { /* full: kept in memory */ }
    // the sidebar's count of open runs follows
    if (typeof window !== 'undefined' && window.dispatchEvent) window.dispatchEvent(new Event(RUNS_CHANGED));
  };
  return {
    all: read,
    get: (id) => read().find((r) => r.id === id) || null,
    put: (run) => { const runs = read().filter((r) => r.id !== run.id); runs.push(run); write(runs); return run; },
    remove: (id) => write(read().filter((r) => r.id !== id)),
    // open are the runs of a flow that have not ended, newest first.
    open: (plugin, flow) => read().filter((r) => r.plugin === plugin && r.flow === flow && !r.ended).reverse(),
  };
}

// kubeconfig is a kubeconfig for a service account with a token: the
// window's cluster's server and CA.
export function kubeconfig({ server, ca, insecure, namespace, name, token }) {
  const id = `${name}@${namespace}`;
  const cluster = { server };
  if (ca) cluster['certificate-authority-data'] = ca;
  if (insecure) cluster['insecure-skip-tls-verify'] = true;
  const doc = {
    apiVersion: 'v1', kind: 'Config',
    clusters: [{ name: 'cluster', cluster }],
    users: [{ name: id, user: { token } }],
    contexts: [{ name: id, context: { cluster: 'cluster', user: id, namespace } }],
    'current-context': id,
  };
  return yaml(doc);
}

// yaml writes the small objects of a kubeconfig as YAML.
function yaml(v, indent = '') {
  if (Array.isArray(v)) return v.map((x) => `${indent}- ${yaml(x, indent + '  ').trimStart()}`).join('\n');
  if (v && typeof v === 'object') {
    return Object.entries(v).map(([k, x]) => (x && typeof x === 'object'
      ? `${indent}${k}:\n${yaml(x, indent + '  ')}`
      : `${indent}${k}: ${scalar(x)}`)).join('\n');
  }
  return `${indent}${scalar(v)}`;
}
const scalar = (x) => (typeof x === 'string' && !/^[A-Za-z0-9_./@:+=-]+$/.test(x) ? JSON.stringify(x) : String(x));
