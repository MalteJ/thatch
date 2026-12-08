// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A change, the way ADR 0007 has every change go: prepared from the
// action's templates, checked by the server with a dry run (dryRun=All),
// shown as a diff of the object before and after, and made only when the
// person confirms it, with the resourceVersion it was read at, so that a
// change made meanwhile is a conflict and not lost. Each request is made
// for the plugin (relay.js), held to what it declares and was granted.

import { pathOf } from '../kube.js';
import { apiVersionOf, findKind, servedKind } from '../kinds.js';
import { renderObject, renderText, truthy } from './template.js';
import { diff } from './diff.js';
import { holds } from './predicate.js';
import * as relay from './relay.js';

const MERGE = 'application/merge-patch+json';

const served = (kinds, group, kind, version) => servedKind(kinds, { group, kind, version });

// target is the object a change names: the action's own, or one its
// target says (group, kind, namespace, name: templates). ctx.kind is the
// action's kind as templates see it; the cluster's kinds say how to reach
// it.
function target(op, ctx, kinds) {
  const t = op.target;
  if (!t) {
    if (!ctx.object || !ctx.kind) throw new Error('the change names no object, and the action has none');
    const k = served(kinds, ctx.kind.group || '', ctx.kind.kind, ctx.kind.version);
    if (!k) throw new Error(`the cluster serves no ${ctx.kind.kind}`);
    return { kind: k, ns: ctx.object.metadata.namespace || '', name: ctx.object.metadata.name };
  }
  const group = t.group !== undefined ? t.group : ctx.kind ? ctx.kind.group : '';
  const kindName = t.kind || (ctx.kind && ctx.kind.kind);
  const k = served(kinds, group, kindName, t.version);
  if (!k) throw new Error(`the cluster serves no ${kindName}${group ? ' of ' + group : ''}`);
  return { kind: k, ns: k.namespaced ? renderText(t.namespace || '{{ ns }}', ctx) : '', name: renderText(t.name || '{{ object.metadata.name }}', ctx) };
}

// plan renders a change step's objects: [{ op, kind, ns, name, body }].
// An object whose `if` (a template) is empty or false is left out.
export function plan(step, ctx, kinds) {
  return step.objects.filter((o) => o.if === undefined || truthy(o.if, ctx)).map((o) => {
    if (o.op === 'create') {
      const body = renderObject(o.object, ctx);
      const k = body.apiVersion && body.kind ? findKind(kinds, body.apiVersion, body.kind) : null;
      if (!k) throw new Error(`the cluster serves no ${body.kind || 'kind'} of ${body.apiVersion || 'no apiVersion'}`);
      if (!body.metadata || !(body.metadata.name || body.metadata.generateName)) throw new Error(`the new ${body.kind} has no name`);
      const ns = k.namespaced ? (body.metadata.namespace || ctx.ns || '') : '';
      if (k.namespaced && !ns) throw new Error(`the new ${body.kind} needs a namespace: choose one`);
      if (k.namespaced) body.metadata.namespace = ns;
      return { op: 'create', kind: k, ns, name: body.metadata.name || '', body };
    }
    const t = target(o, ctx, kinds);
    if (o.op === 'patch') return { op: 'patch', ...t, body: renderObject(o.patch, ctx) };
    return { op: 'delete', ...t, body: null };
  });
}

// changeOf is what a follow step knows of the change it follows: the
// object's generation after it, and when it was made, by the server's
// clock (its managedFields entry of Thatch's write), else by this one's.
export function changeOf(result, now = new Date()) {
  if (!result || !result.metadata) return null;
  const mine = (result.metadata.managedFields || []).filter((f) => f.manager === 'thatch' && f.time).map((f) => f.time).sort();
  return { generation: result.metadata.generation, at: mine.length ? mine[mine.length - 1] : now.toISOString(), resourceVersion: result.metadata.resourceVersion };
}

// afterChange is a follow step's afterChange as a predicate: "generation"
// (the controller saw the change: observedGeneration ≥ its generation),
// or a time's path (it is later than the change).
export function afterChange(v) {
  if (!v) return null;
  if (v === 'generation') return { path: '.status.observedGeneration', atLeast: '{{ change.generation }}' };
  return { path: v, after: '{{ change.at }}' };
}

// seenAfter says whether o shows the change (env.change) as afterChange v
// asks. A kind without metadata.generation (IronCore's Machines, for one)
// has no observedGeneration to wait for: there "generation" holds once the
// object changed after ours (another resourceVersion) and a condition
// moved at the change or later.
export function seenAfter(v, o, env = {}) {
  if (!v) return true;
  const c = env.change;
  if (v === 'generation' && c && c.generation == null) {
    if (!o || !o.metadata || !c.at) return false;
    if (c.resourceVersion && o.metadata.resourceVersion === c.resourceVersion) return false;
    const at = Date.parse(c.at);
    return ((o.status && Array.isArray(o.status.conditions) && o.status.conditions) || [])
      .some((x) => x && x.lastTransitionTime && Date.parse(x.lastTransitionTime) >= at);
  }
  return holds(afterChange(v), o, env);
}

// reviewsOf are the access reviews a planned change needs.
export function reviewsOf(planned) {
  return planned.map((c) => ({
    verb: c.op, group: c.kind.group, resource: c.kind.resource, namespace: c.ns, name: c.op === 'create' ? '' : c.name,
  }));
}

async function send(plugin, c, { dryRun, before }) {
  const q = dryRun ? { dryRun: 'All' } : {};
  if (c.op === 'create') {
    return relay.call(plugin, pathOf(c.kind, c.ns), { method: 'POST', body: c.body, query: { ...q, fieldManager: 'thatch' } });
  }
  const path = pathOf(c.kind, c.ns, c.name);
  if (c.op === 'patch') {
    // The resourceVersion read makes the server refuse the patch when the
    // object changed meanwhile.
    const body = { ...c.body, metadata: { ...(c.body.metadata || {}), resourceVersion: before.metadata.resourceVersion } };
    return relay.call(plugin, path, { method: 'PATCH', body, contentType: MERGE, query: { ...q, fieldManager: 'thatch' } });
  }
  // A delete's DeleteOptions in its body win over its query: the dry run
  // must be said in the body too, or the server deletes.
  return relay.call(plugin, path, {
    method: 'DELETE', query: q,
    body: { apiVersion: 'v1', kind: 'DeleteOptions', propagationPolicy: 'Background',
      ...(dryRun ? { dryRun: ['All'] } : {}),
      preconditions: { uid: before.metadata.uid, resourceVersion: before.metadata.resourceVersion } },
  });
}

// dryRun prepares each planned change: the object before (read now), the
// server's answer to the dry run, and their diff. An error of one (a
// webhook's refusal, a validation) is kept with it.
export async function dryRun(plugin, planned) {
  const out = [];
  const newNs = new Set(); // namespaces this change makes
  for (const c of planned) {
    const r = { ...c, before: null, after: null, error: null };
    if (c.op === 'create' && c.kind.group === '' && c.kind.kind === 'Namespace') newNs.add(c.name);
    if (c.op === 'create' && c.ns && newNs.has(c.ns)) {
      // The server cannot check an object in a namespace that is not
      // there yet: it checks it when the namespace is made, in order.
      r.after = c.body;
      r.note = `${c.ns} is made first: the server checks this when it is there`;
      r.diff = diff(null, c.body, { body: c.body });
      r.title = `Create ${c.kind.kind} ${c.ns}/${c.name}`;
      r.apiVersion = apiVersionOf(c.kind);
      r.finalizers = [];
      out.push(r);
      continue;
    }
    try {
      if (c.op !== 'create') r.before = await relay.call(plugin, pathOf(c.kind, c.ns, c.name));
      const ans = await send(plugin, c, { dryRun: true, before: r.before });
      // A delete's answer is the object as it goes (with its finalizers
      // it stays, with a deletionTimestamp) or a Status.
      r.after = c.op === 'delete' ? (ans && ans.metadata && ans.metadata.finalizers && ans.metadata.finalizers.length ? ans : null) : ans;
      r.finalizers = (r.before && r.before.metadata.finalizers) || [];
    } catch (e) {
      // An object to make that is there already is left as it is, so
      // that a flow can be gone through again (ADR 0011); it is said.
      let there = null;
      if (c.op === 'create' && c.name && e.status === 409 && (!e.reason || e.reason === 'AlreadyExists')) {
        there = await relay.call(plugin, pathOf(c.kind, c.ns, c.name)).catch(() => null);
      }
      if (there) {
        r.exists = true;
        r.before = there;
        r.after = there;
        r.finalizers = [];
        r.note = 'it is there already: left as it is';
      } else r.error = e;
    }
    r.diff = diff(r.before, r.after, { body: c.body });
    r.title = r.exists ? `${c.kind.kind} ${c.ns ? c.ns + '/' : ''}${c.name}` : `${c.op === 'create' ? 'Create' : c.op === 'patch' ? 'Change' : 'Delete'} ${c.kind.kind} ${c.ns ? c.ns + '/' : ''}${c.name || (c.body && c.body.metadata && c.body.metadata.generateName) || ''}`;
    r.apiVersion = apiVersionOf(c.kind);
    out.push(r);
  }
  return out;
}

// apply makes the changes a dry run prepared, in order, each with the
// resourceVersion read for its dry run. It stops at the first that fails;
// a conflict (409) says that the object changed meanwhile.
export async function apply(plugin, prepared) {
  const done = [];
  for (const r of prepared) {
    if (r.exists) { done.push({ ...r, result: r.before, error: null }); continue; }
    try {
      const ans = await send(plugin, r, { dryRun: false, before: r.before });
      done.push({ ...r, result: ans, error: null });
    } catch (e) {
      done.push({ ...r, result: null, error: e, conflict: e.status === 409 });
      break;
    }
  }
  return done;
}

// followTimeout is a follow step's timeout: a duration, or a template
// that gives one (Thatch 0.4.2: "{{ answers.wait }}"); undefined, for the
// default, when it gives none.
export function followTimeout(t, ctx) {
  if (typeof t !== 'string' || !t) return undefined;
  let v = t;
  if (t.includes('{{')) { try { v = renderText(t, ctx).trim(); } catch { v = ''; } }
  return /^(\d+(\.\d+)?(ms|s|m|h))+$/.test(v) ? v : undefined;
}
