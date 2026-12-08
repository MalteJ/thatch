// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// An action's finally steps: they put back what it changed for a while,
// on the object as it is then, tried again on a conflict; and a kind's
// notice says what was left when they could not.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

let calls = [];
let server;
vi.mock('./relay.js', () => ({
  call: async (plugin, path, opts = {}) => {
    calls.push({ path, ...opts });
    return server(path, opts);
  },
}));

const { runFinally } = await import('./finally.js');
const { plan } = await import('./changes.js');
const { noticesOf } = await import('./declared.js');
const { evaluate } = await import('./template.js');
const { holds } = await import('./predicate.js');

const KINDS = [{ group: 'x.io', version: 'v1', kind: 'Thing', resource: 'things', namespaced: true }];
const KIND = { group: 'x.io', version: 'v1', kind: 'Thing', apiVersion: 'x.io/v1', plural: 'things', namespaced: true };
const NOTE = 'acme.io/idle-before';
const plugin = { id: 't.p' };

const status = (code) => Object.assign(new Error(`status ${code}`), { status: code });

// A server of one object: GET answers it, PATCH merges into it (and
// refuses a stale resourceVersion), each write bumps its version.
function oneObject(obj, { conflicts = 0 } = {}) {
  let cur = structuredClone(obj);
  let left = conflicts;
  const merge = (a, b) => {
    if (b === null) return undefined;
    if (typeof b !== 'object' || Array.isArray(b) || typeof a !== 'object' || a == null) return b;
    const out = { ...a };
    for (const [k, v] of Object.entries(b)) { const m = merge(a[k], v); if (m === undefined) delete out[k]; else out[k] = m; }
    return out;
  };
  return {
    get now() { return cur; },
    handle(path, opts) {
      if (!cur) throw status(404);
      if (!opts.method) return structuredClone(cur);
      if (opts.method === 'PATCH') {
        if (opts.body.metadata.resourceVersion !== cur.metadata.resourceVersion) throw status(409);
        if (!opts.query.dryRun && left > 0) {
          // someone else changes it just before
          left--;
          cur = { ...cur, metadata: { ...cur.metadata, resourceVersion: String(Number(cur.metadata.resourceVersion) + 1) } };
          throw status(409);
        }
        const { resourceVersion: _, ...meta } = opts.body.metadata;
        const next = merge(cur, { ...opts.body, metadata: meta });
        if (opts.query.dryRun) return next;
        cur = { ...next, metadata: { ...next.metadata, resourceVersion: String(Number(cur.metadata.resourceVersion) + 1) } };
        return cur;
      }
      throw new Error('not here');
    },
    gone() { cur = null; },
  };
}

const shortened = (before) => ({
  apiVersion: 'x.io/v1', kind: 'Thing',
  metadata: { name: 'a', namespace: 'n', uid: 'u1', resourceVersion: '5', annotations: { [NOTE]: JSON.stringify(before), keep: 'me' } },
  spec: { idle: { ...(before || {}), pauseAfter: '1s' } },
});

const RESTORE = {
  type: 'change', title: 'Its pauseAfter back',
  objects: [{
    op: 'patch', if: `{{ object.metadata.annotations['${NOTE}'] }}`,
    patch: {
      metadata: { annotations: { [NOTE]: null } },
      spec: { idle: { pauseAfter: `{{ object.metadata.annotations['${NOTE}'] | fromJson | get:'.pauseAfter' | orNull }}` } },
    },
  }],
};

beforeEach(() => { calls = []; });

describe('the template filters fromJson and get', () => {
  it('read a JSON text and a path into it', () => {
    const ctx = { o: { a: '{"x":{"y":"10m"}}', bad: '{', none: '' } };
    expect(evaluate("o.a | fromJson | get:'.x.y'", ctx)).toBe('10m');
    expect(evaluate('o.bad | fromJson', ctx)).toBeUndefined();
    expect(evaluate('o.none | fromJson', ctx)).toBeUndefined();
    expect(evaluate("o.a | fromJson | get:'.x.z' | orNull", ctx)).toBeTypeOf('symbol'); // kept as null in an object
    expect(evaluate("o.a | get:'.x'", ctx)).toBeUndefined(); // text has no paths
    expect(evaluate("o.a | fromJson | get:'nopath'", ctx)).toBeUndefined();
  });
});

describe('finally', () => {
  it('puts back what the note says, on the object as it is then, after a dry run', async () => {
    const s = oneObject(shortened({ pauseAfter: '10m', expireAfter: '1h' }));
    server = (p, o) => s.handle(p, o);
    const r = await runFinally(plugin, [RESTORE], { object: { ...s.now, metadata: { ...s.now.metadata, resourceVersion: '1' } }, kind: KIND, ns: 'n' }, KINDS);
    expect(r).toEqual([{ title: 'Its pauseAfter back', ok: true }]);
    expect(s.now.spec.idle).toEqual({ pauseAfter: '10m', expireAfter: '1h' });
    expect(s.now.metadata.annotations).toEqual({ keep: 'me' });
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches.map((c) => c.query.dryRun)).toEqual(['All', undefined]);
    // with the resourceVersion read then, not the flow's old one
    expect(patches[1].body.metadata.resourceVersion).toBe('5');
  });

  it('removes a field that was not there before', async () => {
    const s = oneObject(shortened(null));
    server = (p, o) => s.handle(p, o);
    const r = await runFinally(plugin, [RESTORE], { object: s.now, kind: KIND, ns: 'n' }, KINDS);
    expect(r[0].ok).toBe(true);
    expect(s.now.spec.idle).toEqual({});
    const sent = calls.find((c) => c.method === 'PATCH' && !c.query.dryRun);
    expect(sent.body.spec.idle).toEqual({ pauseAfter: null });
  });

  it('is tried again on a conflict, read anew', async () => {
    const s = oneObject(shortened({ pauseAfter: '10m' }), { conflicts: 1 });
    server = (p, o) => s.handle(p, o);
    const r = await runFinally(plugin, [RESTORE], { object: s.now, kind: KIND, ns: 'n' }, KINDS);
    expect(r[0].ok).toBe(true);
    expect(s.now.spec.idle.pauseAfter).toBe('10m');
    // two tries, each reading it anew (and once more for its dry run)
    expect(calls.filter((c) => !c.method).length).toBe(4);
    expect(calls.filter((c) => c.method === 'PATCH' && !c.query.dryRun).length).toBe(2);
  });

  it('gives up after three conflicts, and says so', async () => {
    const s = oneObject(shortened({ pauseAfter: '10m' }), { conflicts: 5 });
    server = (p, o) => s.handle(p, o);
    const r = await runFinally(plugin, [RESTORE], { object: s.now, kind: KIND, ns: 'n' }, KINDS);
    expect(r[0]).toMatchObject({ ok: false });
    expect(r[0].error.status).toBe(409);
    expect(s.now.spec.idle.pauseAfter).toBe('1s');
    expect(s.now.metadata.annotations[NOTE]).toBeDefined(); // the notice shows then
  });

  it('does nothing when there is no note (it was put back already)', async () => {
    const o = shortened({ pauseAfter: '10m' });
    delete o.metadata.annotations[NOTE];
    const s = oneObject(o);
    server = (p, x) => s.handle(p, x);
    const r = await runFinally(plugin, [RESTORE], { object: o, kind: KIND, ns: 'n' }, KINDS);
    expect(r).toEqual([{ title: 'Its pauseAfter back', ok: true, skipped: true }]);
    expect(calls.some((c) => c.method)).toBe(false);
  });

  it('does nothing to an object that is gone', async () => {
    const s = oneObject(shortened({ pauseAfter: '10m' }));
    s.gone();
    server = (p, o) => s.handle(p, o);
    const r = await runFinally(plugin, [RESTORE], { object: shortened({}), kind: KIND, ns: 'n' }, KINDS);
    expect(r[0]).toMatchObject({ ok: true, skipped: true, gone: true });
  });

  it('does not throw: an error is said', async () => {
    server = () => { throw status(403); };
    const r = await runFinally(plugin, [RESTORE], { object: shortened({}), kind: KIND, ns: 'n' }, KINDS);
    expect(r[0]).toMatchObject({ ok: false });
    expect(r[0].error.status).toBe(403);
  });
});

describe('a notice', () => {
  const decl = { notices: [{ when: { path: `.metadata.annotations['${NOTE}']`, exists: true }, title: 'Left' }] };
  it('holds while the note is there', () => {
    expect(noticesOf(decl, shortened({}))).toHaveLength(1);
    expect(noticesOf(decl, { metadata: { name: 'a' } })).toHaveLength(0);
    expect(noticesOf(null, shortened({}))).toHaveLength(0);
  });
});

// The FeOS plugin's manifest (a fixture), as it uses this: its pause
// keeps the idle times in a note before it shortens them, with the
// resourceVersion read; its finally and its restore put them back.
describe('the FeOS fixture', () => {
  const m = JSON.parse(readFileSync(new URL('../test-fixtures/feos-plugin.json', import.meta.url), 'utf8'));
  const SB = [{ group: 'sandbox.feos.neonephos.org', version: 'v1alpha1', kind: 'Sandbox', resource: 'sandboxes', namespaced: true }];
  const SK = { group: 'sandbox.feos.neonephos.org', version: 'v1alpha1', kind: 'Sandbox', apiVersion: 'sandbox.feos.neonephos.org/v1alpha1', plural: 'sandboxes', namespaced: true };
  const key = 'thatch-plugin-feos.maltej.github.io/idle-before';
  const sb = { apiVersion: SK.apiVersion, kind: 'Sandbox', metadata: { name: 'zz', namespace: 'e2e6', uid: 'u', resourceVersion: '3' }, spec: { idle: { pauseAfter: '10m', hibernateAfter: '20m' } }, status: { phase: 'Running' } };
  const action = (id) => m.contributions.actions.find((a) => a.id === id);

  for (const [id, field] of [['pause', 'pauseAfter'], ['hibernate', 'hibernateAfter']]) {
    it(`${id} notes the idle times, shortens ${field}, and its finally puts it back`, async () => {
      const a = action(id);
      const short = a.steps.find((s) => s.type === 'change');
      const [p] = plan(short, { object: sb, started: sb, kind: SK, ns: 'e2e6' }, SB);
      expect(JSON.parse(p.body.metadata.annotations[key])).toEqual(sb.spec.idle);
      expect(p.body.spec.idle).toEqual({ [field]: '1s' });
      expect(a.finally).toHaveLength(1);

      const s = oneObject({ ...sb, metadata: { ...sb.metadata, annotations: { [key]: JSON.stringify(sb.spec.idle) } }, spec: { idle: { ...sb.spec.idle, [field]: '1s' } } });
      server = (x, o) => s.handle(x, o);
      const r = await runFinally(plugin, a.finally, { object: sb, started: sb, kind: SK, ns: 'e2e6' }, SB);
      expect(r.every((x) => x.ok && !x.skipped)).toBe(true);
      expect(s.now.spec.idle).toEqual(sb.spec.idle);
      expect(s.now.metadata.annotations || {}).not.toHaveProperty(key);
    });
  }

  it('offers neither while a note is left; the notice offers Restore, which puts back all three', () => {
    const left = { ...sb, metadata: { ...sb.metadata, annotations: { [key]: '{"pauseAfter":"10m"}' } }, spec: { idle: { pauseAfter: '1s', hibernateAfter: '20m' } } };
    expect(holds(action('pause').when, left)).toBe(false);
    expect(holds(action('pause').when, sb)).toBe(true);
    const decl = m.contributions.kinds.find((k) => k.kind === 'Sandbox' && k.group === SK.group);
    const [n] = noticesOf(decl, left);
    expect(n.title).toBe('Idle times were shortened by Thatch and not restored');
    const restore = action(n.action);
    expect(restore.on).toEqual(['notice']);
    const ch = restore.steps.find((s) => s.type === 'change');
    const [p] = plan(ch, { object: left, kind: SK, ns: 'e2e6' }, SB);
    expect(p.body).toEqual({ metadata: { annotations: { [key]: null } }, spec: { idle: { pauseAfter: '10m', hibernateAfter: null, expireAfter: null } } });
  });
});
