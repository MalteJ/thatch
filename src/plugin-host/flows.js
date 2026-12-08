// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Flows (ADR 0011): a plugin's processes across several objects, run as
// a stepper page and kept per context in the window's storage, so that a
// reload or a crash does not lose them. A run holds the answers and, of
// each step, the objects it made, chose or acted on, slimmed: never a
// Secret's data, never a token. Templates of a flow see flow.answers,
// steps.<id>.{answers, object, objects, new} and ns.

import { answersUsed, renderText } from './template.js';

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
  const r = { ...run, steps: { ...run.steps }, answers: { ...run.answers }, updated: new Date().toISOString(), asksAgain: undefined };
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
// at most MAX_RUNS, the newest. secretOf(run) are the names of its secret
// answers, which are not kept (storable).
export function runStore(context, storage = globalThis.localStorage, { secretOf } = {}) {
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
    put: (run) => { const runs = read().filter((r) => r.id !== run.id); runs.push(secretOf ? storable(run, secretOf(run)) : run); write(runs); return run; },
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

// Secret answers (Thatch 0.4): what a person types into a field that is
// secret is never kept in the window's storage. A field is secret when its
// schema says so (secret: true, x-secret, format: password, writeOnly), or
// when the answer ends up in a Secret: a create of a Secret, or a patch of
// one, that reads it. A run is kept without them; after a reload the flow
// goes back to the first step that gave one, which asks again.

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// isSecretField says whether a schema field's answer is secret.
export const isSecretField = (f) => isObj(f) && (f.secret === true || f['x-secret'] === true || f.format === 'password' || f.writeOnly === true);

const fieldsOf = (schema) => Object.entries((isObj(schema) && isObj(schema.properties) && schema.properties) || {});

const intoSecret = (o) => (o.op === 'create' && isObj(o.object) && o.object.kind === 'Secret' && /^v1$/.test(String(o.object.apiVersion || 'v1')))
  || (o.op === 'patch' && o.kind === 'Secret' && !o.group);

// secretAnswers are the names of a plugin's answers that are secret: in
// its actions' and flows' forms, and those its actions put into a Secret;
// a flow's answer that an action step hands to a secret one is secret too.
export function secretAnswers(contributions) {
  const c = isObj(contributions) ? contributions : {};
  const out = new Set();
  for (const a of c.actions || []) {
    for (const s of (isObj(a) && a.steps) || []) {
      if (s.type === 'ask') for (const [k, f] of fieldsOf(s.schema)) if (isSecretField(f)) out.add(k);
      if (s.type === 'change') {
        for (const o of s.objects || []) {
          if (!isObj(o) || !intoSecret(o)) continue;
          // what goes into its values; a name in its metadata is no secret
          const body = (o.op === 'create' ? o.object : o.patch) || {};
          for (const n of answersUsed({ data: body.data, stringData: body.stringData })) out.add(n);
        }
      }
    }
  }
  for (const f of c.flows || []) {
    for (const s of (isObj(f) && f.steps) || []) {
      for (const [k, fl] of fieldsOf(s.ask)) if (isSecretField(fl)) out.add(k);
    }
  }
  // what a flow step hands to a secret answer of an action or a sub-flow
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of c.flows || []) {
      for (const s of (isObj(f) && f.steps) || []) {
        for (const [k, t] of Object.entries((isObj(s) && isObj(s.answers) && s.answers) || {})) {
          if (!out.has(k)) continue;
          for (const n of answersUsed(t)) if (!out.has(n)) { out.add(n); grew = true; }
        }
      }
    }
  }
  return out;
}

const strip = (answers, secret) => {
  if (!isObj(answers)) return { answers, lost: false };
  const a = { ...answers };
  let lost = false;
  for (const k of Object.keys(a)) if (secret.has(k)) { delete a[k]; lost = true; }
  return { answers: a, lost };
};

// storable is a run as it is kept: without its secret answers. A step
// that gave one is marked forgot; a sub-flow's run that had one is left
// out, to start again.
export function storable(run, secret) {
  if (!run || !secret || !secret.size) return run;
  const r = { ...run, steps: {} };
  const top = strip(run.answers, secret);
  r.answers = top.answers;
  if (top.lost) r.forgot = true;
  for (const [id, st] of Object.entries(run.steps || {})) {
    const s = { ...st };
    const a = strip(st.answers, secret);
    s.answers = a.answers;
    if (isObj(st.applied)) {
      const b = strip(st.applied.answers, secret);
      s.applied = { ...st.applied, answers: b.answers };
      if (b.lost) s.forgot = true;
    }
    if (a.lost) s.forgot = true;
    r.steps[id] = s;
  }
  if (isObj(run.subs)) {
    r.subs = {};
    for (const [id, sub] of Object.entries(run.subs)) {
      const kept = storable(sub, secret);
      if (kept.forgot || Object.values(kept.steps || {}).some((x) => x.forgot)) r.forgot = true;
      else r.subs[id] = kept;
    }
  }
  return r;
}

// resume is a run as read back: when it forgot secret answers, it goes back
// to the first step that gave one, which asks again.
export function resume(flow, run) {
  if (!run || !flow) return run;
  const i = flow.steps.findIndex((s) => run.steps && run.steps[s.id] && run.steps[s.id].forgot);
  if (i < 0) {
    if (!run.forgot) return run;
    const { forgot, ...rest } = run; // a sub-flow in progress starts again
    return rest;
  }
  const steps = { ...run.steps };
  for (let j = i; j < flow.steps.length; j++) delete steps[flow.steps[j].id];
  const answers = {};
  for (const s of flow.steps.slice(0, i)) Object.assign(answers, (steps[s.id] && steps[s.id].answers) || {});
  const subs = { ...(run.subs || {}) };
  for (let j = i; j < flow.steps.length; j++) delete subs[flow.steps[j].id];
  const { forgot, ...rest } = run;
  return { ...rest, at: i, steps, answers, subs, ended: false, asksAgain: true };
}
