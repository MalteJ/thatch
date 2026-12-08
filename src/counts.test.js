// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { PARTIAL, countKinds, countOf, countText, fold, isEmpty } from './counts.js';
import { kindKey, sidebar } from './kinds.js';
import { ApiError, pathOf } from './kube.js';

const K = (group, kind, resource, namespaced = true) => ({
  group, version: 'v1', kind, resource, namespaced, verbs: ['get', 'list', 'watch'], shortNames: [], singular: kind.toLowerCase(),
});
const KINDS = [
  K('', 'Pod', 'pods'), K('', 'Service', 'services'), K('', 'ConfigMap', 'configmaps'),
  K('networking.k8s.io', 'Ingress', 'ingresses'), K('networking.k8s.io', 'IngressClass', 'ingressclasses', false),
  K('', 'Node', 'nodes', false),
  K('acme.io', 'Widget', 'widgets'), K('acme.io', 'Gadget', 'gadgets'),
  K('empty.io', 'Thing', 'things'),
];
const key = (g, r) => `${g}/${r}`;

describe('counting a kind\'s objects', () => {
  it('reads a partial list', () => {
    expect(countOf({ items: [{}], metadata: { remainingItemCount: 41, continue: 'x' } })).toEqual({ n: 42, more: false });
    expect(countOf({ items: [{}], metadata: { continue: 'x' } })).toEqual({ n: 1, more: true });
    expect(countOf({ items: [], metadata: {} })).toEqual({ n: 0, more: false });
    expect(countText({ n: 1, more: true })).toBe('1+');
    expect(countText({ n: 42, more: false })).toBe('42');
    expect(countText(undefined)).toBe('');
    expect(isEmpty({ n: 0, more: false })).toBe(true);
    expect(isEmpty(undefined)).toBe(false);
    expect(isEmpty({ error: 'x' })).toBe(false);
  });

  it('asks for one object\'s metadata of each kind, in the namespace or cluster-wide, at most 8 at a time', async () => {
    const asked = [];
    let inFlight = 0;
    let most = 0;
    const get = async (path, opts) => {
      asked.push([path, opts.accept, opts.query.limit]);
      inFlight++; most = Math.max(most, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (path.includes('services')) throw new ApiError(403, 'forbidden');
      if (path.includes('configmaps')) throw new ApiError(500, 'boom');
      if (path.includes('pods')) return { items: [{}], metadata: { remainingItemCount: 9 } };
      return { items: [], metadata: {} };
    };
    const many = [...KINDS, ...Array.from({ length: 12 }, (_, i) => K('x.io', `X${i}`, `x${i}s`))];
    const seen = [];
    const c = await countKinds(many, 'demo', { get, path: pathOf, onCount: (k) => seen.push(k) });
    expect(most).toBe(8);
    expect(seen).toHaveLength(many.length);
    expect(asked[0]).toEqual(['/api/v1/namespaces/demo/pods', PARTIAL, 1]);
    expect(asked.find((a) => a[0].includes('ingressclasses'))[0]).toBe('/apis/networking.k8s.io/v1/ingressclasses');
    expect(c.get(key('', 'pods'))).toEqual({ n: 10, more: false });
    expect(c.get(key('', 'services'))).toEqual({ denied: true });
    expect(c.get(key('', 'configmaps')).error).toMatch(/boom/);
    expect(c.get(key('acme.io', 'widgets'))).toEqual({ n: 0, more: false });
  });

  it('counts all namespaces with the cluster-wide path', async () => {
    const paths = [];
    await countKinds([K('', 'Pod', 'pods')], '', { get: async (p) => { paths.push(p); return { items: [] }; }, path: pathOf });
    expect(paths).toEqual(['/api/v1/pods']);
  });

  it('stops when aborted', async () => {
    const ctl = new AbortController();
    let n = 0;
    const get = async () => { n++; ctl.abort(); throw new Error('aborted'); };
    const c = await countKinds(KINDS, '', { get, path: pathOf, signal: ctl.signal, parallel: 1 });
    expect(n).toBe(1);
    expect(c.size).toBe(0);
  });
});

describe('folding the empty kinds away', () => {
  const counts = new Map([
    [key('', 'pods'), { n: 3, more: false }],
    [key('', 'services'), { n: 0, more: false }],
    [key('', 'configmaps'), { n: 1, more: true }],
    [key('networking.k8s.io', 'ingresses'), { n: 0, more: false }],
    [key('networking.k8s.io', 'ingressclasses'), { denied: true }],
    [key('', 'nodes'), { error: 'unreachable' }],
    [key('acme.io', 'widgets'), { n: 2, more: false }],
    [key('acme.io', 'gadgets'), { n: 0, more: false }],
    [key('empty.io', 'things'), { n: 0, more: false }],
  ]);
  const names = (items) => items.map((k) => k.resource);
  const sec = (f, k) => f.sections.find((s) => s.key === k);

  it('shows the kinds with objects, the ones not counted, and folds the rest', () => {
    const f = fold(sidebar(KINDS), counts, { ready: true });
    expect(names(sec(f, 'workloads').shown)).toEqual(['pods']);
    expect(names(sec(f, 'network').shown)).toEqual([]);
    expect(names(sec(f, 'network').empty)).toEqual(['services', 'ingresses', 'ingressclasses']);
    expect(names(sec(f, 'config').shown)).toEqual(['configmaps']);
    expect(names(sec(f, 'cluster').shown)).toEqual(['nodes']); // its count failed: it stays
    expect(f.custom.groups.map((g) => [g.group, names(g.shown), names(g.empty)])).toEqual([['acme.io', ['widgets'], ['gadgets']]]);
    expect(f.custom.emptyGroups.map((g) => g.group)).toEqual(['empty.io']);
  });

  it('always shows the current kind, and its group', () => {
    const f = fold(sidebar(KINDS), counts, { ready: true, current: kindKey(KINDS[1]) });
    expect(names(sec(f, 'network').shown)).toEqual(['services']);
    const g = fold(sidebar(KINDS), counts, { ready: true, current: key('empty.io', 'things') });
    expect(g.custom.groups.map((x) => x.group)).toEqual(['acme.io', 'empty.io']);
    expect(g.custom.emptyGroups).toEqual([]);
  });

  it('folds nothing until the first count is done, nor while searching', () => {
    for (const opts of [{ ready: false }, { ready: true, searching: true }]) {
      const f = fold(sidebar(KINDS), counts, opts);
      expect(names(sec(f, 'network').shown)).toEqual(['services', 'ingresses', 'ingressclasses']);
      expect(f.custom.emptyGroups).toEqual([]);
    }
  });
});
