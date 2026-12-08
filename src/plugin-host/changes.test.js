// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A change as ADR 0007 has it go: planned from an action's templates,
// dry run, shown as a diff without managedFields, made with the
// resourceVersion read; a conflict is said.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clean, diff, hunks, lineDiff } from './diff.js';

const calls = [];
let answer = () => ({});
vi.mock('./relay.js', () => ({
  call: async (plugin, path, opts = {}) => {
    calls.push({ path, ...opts });
    return answer(path, opts);
  },
}));

const { apply, dryRun, plan, reviewsOf } = await import('./changes.js');

const KINDS = [
  { group: 'x.io', version: 'v1', kind: 'Thing', resource: 'things', namespaced: true },
  { group: '', version: 'v1', kind: 'Namespace', resource: 'namespaces', namespaced: false },
  { group: '', version: 'v1', kind: 'ServiceAccount', resource: 'serviceaccounts', namespaced: true },
];
const thing = { apiVersion: 'x.io/v1', kind: 'Thing', metadata: { name: 'a', namespace: 'e2e6', resourceVersion: '7', managedFields: [{ manager: 'x' }], finalizers: ['x.io/f'] }, spec: { idle: { pauseAfter: '30m' } } };
// the action's kind as templates see it (ActionFlow's kindCtx)
const KIND = { group: 'x.io', version: 'v1', kind: 'Thing', apiVersion: 'x.io/v1', plural: 'things', namespaced: true };
const ctx = { object: thing, started: thing, kind: KIND, ns: 'e2e6', answers: { name: 'zz-1', agent: '', on: true } };
const plugin = { id: 't.p' };

beforeEach(() => { calls.length = 0; answer = () => ({}); });

describe('the diff', () => {
  it('leaves out managedFields', () => {
    expect(clean(thing).metadata.managedFields).toBeUndefined();
    expect(thing.metadata.managedFields).toBeDefined();
    expect(clean(null)).toBe(null);
    const d = diff(thing, { ...thing, metadata: { ...thing.metadata, managedFields: [{ manager: 'y' }] } });
    expect(d.added + d.removed).toBe(0);
  });

  it('is line by line, with numbers on each side', () => {
    const l = lineDiff(['a', 'b', 'c', 'd'], ['a', 'c', 'x', 'd']);
    expect(l.map((x) => x.op + x.text)).toEqual([' a', '-b', ' c', '+x', ' d']);
    expect(l.find((x) => x.text === 'x')).toMatchObject({ a: null, b: 3 });
    expect(l.find((x) => x.text === 'b')).toMatchObject({ a: 2, b: null });
  });

  it('folds what did not change', () => {
    const a = Array.from({ length: 20 }, (_, i) => `l${i}`);
    const b = a.map((x) => (x === 'l10' ? 'L10' : x));
    const h = hunks(lineDiff(a, b), 2);
    expect(h[0]).toEqual({ fold: 8 });
    expect(h.filter((x) => !x.fold).map((x) => x.text)).toEqual(['l8', 'l9', 'l10', 'L10', 'l11', 'l12']);
    expect(h.at(-1)).toEqual({ fold: 7 });
  });

  it('of a create is all added, of a delete all removed', () => {
    expect(diff(null, { a: 1 })).toMatchObject({ added: 1, removed: 0 });
    expect(diff({ a: 1, b: 2 }, null)).toMatchObject({ added: 0, removed: 2 });
  });

  it('of a create leaves out what the server set itself', () => {
    const answer = { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'a', namespace: 'n', uid: 'u-1', creationTimestamp: '2026-12-08T00:00:00Z', generation: 1, resourceVersion: '9', managedFields: [{ manager: 'thatch' }], labels: { x: 'y' } }, status: {} };
    const text = diff(null, answer).lines.map((l) => l.text).join('\n');
    for (const k of ['uid', 'creationTimestamp', 'generation', 'resourceVersion', 'managedFields', 'status']) expect(text).not.toContain(k);
    expect(text).toContain('labels');
    // only in the diff: the server's answer itself is as it was
    expect(answer.metadata.uid).toBe('u-1');
    expect(answer.status).toEqual({});
    // a status with something in it stays
    expect(diff(null, { ...answer, status: { phase: 'Active' } }).lines.map((l) => l.text).join('\n')).toContain('phase: Active');
    // a change keeps them: they are what changed
    expect(diff({ metadata: { resourceVersion: '1' } }, { metadata: { resourceVersion: '2' } }).added).toBe(1);
  });
});

describe('a change', () => {
  it('is planned from the templates, leaving out what its if says no to', () => {
    const p = plan({ objects: [
      { op: 'patch', patch: { spec: { idle: { pauseAfter: '1s' } } } },
      { op: 'patch', patch: { spec: { idle: { pauseAfter: '{{ started.spec.idle.pauseAfter | orNull }}' } } } },
      { op: 'create', object: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: '{{ answers.name }}' } } },
      { op: 'create', if: '{{ answers.agent }}', object: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'agent' } } },
      { op: 'delete' },
    ] }, ctx, KINDS);
    expect(p.map((c) => [c.op, c.kind.kind, c.ns, c.name])).toEqual([
      ['patch', 'Thing', 'e2e6', 'a'], ['patch', 'Thing', 'e2e6', 'a'], ['create', 'ServiceAccount', 'e2e6', 'zz-1'], ['delete', 'Thing', 'e2e6', 'a'],
    ]);
    expect(p[1].body).toEqual({ spec: { idle: { pauseAfter: '30m' } } });
    expect(reviewsOf(p).map((r) => `${r.verb} ${r.resource} ${r.namespace}/${r.name}`)).toEqual([
      'patch things e2e6/a', 'patch things e2e6/a', 'create serviceaccounts e2e6/', 'delete things e2e6/a',
    ]);
  });

  it('refuses a namespaced object without a namespace', () => {
    expect(() => plan({ objects: [{ op: 'create', object: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'x' } } }] }, { ...ctx, ns: '' }, KINDS))
      .toThrow(/needs a namespace/);
  });

  it('is dry run first, then made with the resourceVersion read', async () => {
    answer = (path, o) => (o.method === 'PATCH' ? { ...thing, metadata: { ...thing.metadata, resourceVersion: '8' }, spec: { idle: { pauseAfter: '1s' } } } : thing);
    const p = plan({ objects: [{ op: 'patch', patch: { spec: { idle: { pauseAfter: '1s' } } } }] }, ctx, KINDS);
    const [r] = await dryRun(plugin, p);
    expect(calls.map((c) => [c.method || 'GET', c.path, c.query && c.query.dryRun])).toEqual([
      ['GET', '/apis/x.io/v1/namespaces/e2e6/things/a', undefined],
      ['PATCH', '/apis/x.io/v1/namespaces/e2e6/things/a', 'All'],
    ]);
    expect(calls[1].contentType).toBe('application/merge-patch+json');
    expect(calls[1].body.metadata.resourceVersion).toBe('7');
    expect(r.diff.lines.filter((l) => l.op !== ' ').map((l) => l.op + l.text.trim())).toEqual(['-resourceVersion: "7"', '+resourceVersion: "8"', '-pauseAfter: "30m"', '+pauseAfter: "1s"']);
    calls.length = 0;
    const done = await apply(plugin, [r]);
    expect(calls).toHaveLength(1);
    expect(calls[0].query.dryRun).toBeUndefined();
    expect(calls[0].body.metadata.resourceVersion).toBe('7');
    expect(done[0].error).toBe(null);
  });

  it('says a conflict when the object changed meanwhile', async () => {
    answer = (path, o) => {
      if (o.method === 'PATCH' && !o.query.dryRun) { const e = new Error('the object has been modified'); e.status = 409; throw e; }
      return thing;
    };
    const prepared = await dryRun(plugin, plan({ objects: [{ op: 'patch', patch: { spec: { x: 1 } } }, { op: 'delete' }] }, ctx, KINDS));
    const done = await apply(plugin, prepared);
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ conflict: true });
  });

  it('deletes with the uid and resourceVersion it read; its finalizers are said', async () => {
    answer = (path, o) => (o.method === 'DELETE' ? { ...thing, metadata: { ...thing.metadata, deletionTimestamp: 'now' } } : thing);
    const [r] = await dryRun(plugin, plan({ objects: [{ op: 'delete' }] }, ctx, KINDS));
    const del = calls.find((c) => c.method === 'DELETE');
    expect(del.body).toMatchObject({ propagationPolicy: 'Background', preconditions: { resourceVersion: '7' } });
    // in the body: a DELETE's DeleteOptions there win over its query
    expect(del.body.dryRun).toEqual(['All']);
    expect(del.query.dryRun).toBe('All');
    calls.length = 0;
    await apply(plugin, [r]);
    expect(calls[0].body.dryRun).toBeUndefined();
    expect(r.finalizers).toEqual(['x.io/f']);
  });

  it('leaves an object to make that is there already as it is, and says so', async () => {
    const sa = { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'agent', namespace: 'e2e6', resourceVersion: '3' } };
    answer = (path, o) => {
      if (o.method === 'POST') { const e = new Error('serviceaccounts "agent" already exists'); e.status = 409; e.reason = 'AlreadyExists'; throw e; }
      return sa;
    };
    const p = plan({ objects: [{ op: 'create', object: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'agent', namespace: 'e2e6' } } }] }, ctx, KINDS);
    const [r] = await dryRun(plugin, p);
    expect(r).toMatchObject({ exists: true, error: null, note: 'it is there already: left as it is', title: 'ServiceAccount e2e6/agent' });
    expect(r.diff.added + r.diff.removed).toBe(0);
    calls.length = 0;
    const done = await apply(plugin, [r]);
    expect(calls).toHaveLength(0);
    expect(done[0]).toMatchObject({ result: sa, error: null });
  });

  it('dry runs no object in a namespace the same change makes', async () => {
    const p = plan({ objects: [
      { op: 'create', object: { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'team-a' } } },
      { op: 'create', object: { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'agent', namespace: 'team-a' } } },
    ] }, ctx, KINDS);
    const out = await dryRun(plugin, p);
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/namespaces']);
    expect(out[1].note).toMatch(/team-a is made first/);
    expect(out[1].diff.added).toBeGreaterThan(0);
  });
});
