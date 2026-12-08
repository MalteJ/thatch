// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Perspectives' routes, the switcher's order and keys, the remembered
// perspective, sidebar entries and the namespace picker (ADR 0011).

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { load } from '../plugins.js';
import { currentOf, entryOn, fromQueries, innerHash, namespacesOf, parsePerspectiveRoute, perspectivePath, perspectivesOf, remembered,
  sidebarEntries, splitKey, switcherItems, within } from './perspectives.js';
import { parsePluginRoute } from './routes.js';

const EX = JSON.parse(readFileSync(new URL('../test-fixtures/perspective-example.json', import.meta.url), 'utf8'));
const loaded = (granted = true, extra = {}) => load([{ id: EX.id, version: EX.version, enabled: true, manifest: { ...EX, ...extra },
  granted: granted ? EX.permissions : null }], () => {}, '0.3.0');

describe('routes', () => {
  it('read a perspective\'s home, pages, lists, flows and inner routes', () => {
    expect(parsePerspectiveRoute('#/p/example.shop.shop')).toEqual({ key: 'example.shop.shop', sub: { type: 'home' } });
    expect(parsePerspectiveRoute('#/p/example.shop.shop/page/report').sub).toEqual({ type: 'page', id: 'report' });
    expect(parsePerspectiveRoute('#/p/example.shop.shop/list/open').sub).toEqual({ type: 'list', id: 'open' });
    expect(parsePerspectiveRoute('#/p/example.shop.shop/flow/open-store/k1').sub).toEqual({ type: 'flow', flow: 'open-store', run: 'k1' });
    expect(parsePerspectiveRoute('#/p/example.shop.shop/kinds/shop.example.io/v1/orders/a/b?x=1').sub)
      .toEqual({ type: 'inner', hash: '#/kinds/shop.example.io/v1/orders/a/b?x=1' });
  });
  it('tell a perspective from a sidebar section\'s entry and from Kubernetes', () => {
    expect(parsePerspectiveRoute('#/p/example.shop/orders')).toBe(null);
    expect(parsePluginRoute('#/p/example.shop/orders')).toEqual({ plugin: 'example.shop', entry: 'orders' });
    expect(parsePerspectiveRoute('#/kinds/core/v1/pods')).toBe(null);
    expect(splitKey('a.b.c')).toEqual({ plugin: 'a.b', id: 'c' });
    expect(splitKey('a.b')).toBe(null);
  });
  it('keep a Kubernetes route in a perspective, and read it back', () => {
    const h = within('example.shop.shop', '#/kinds/core/v1/pods/a/p');
    expect(h).toBe('#/p/example.shop.shop/kinds/core/v1/pods/a/p');
    expect(innerHash(h)).toBe('#/kinds/core/v1/pods/a/p');
    expect(within('kubernetes', '#/kinds/core/v1/pods')).toBe('#/kinds/core/v1/pods');
    expect(within('example.shop.shop', '#/p/x.y/z')).toBe('#/p/x.y/z');
    expect(innerHash('#/p/example.shop.shop')).toBe('#/');
    expect(perspectivePath('example.shop.shop', 'flow', 'open-store', '')).toBe('#/p/example.shop.shop/flow/open-store');
  });
});

describe('the switcher', () => {
  it('offers Kubernetes, then each perspective, with Ctrl/Cmd-1…9', () => {
    const ps = perspectivesOf(loaded());
    const items = switcherItems(ps);
    expect(items.map((i) => [i.key, i.shortcut])).toEqual([['kubernetes', 1], ['example.shop.shop', 2]]);
    expect(items[1]).toMatchObject({ title: 'Shop', description: 'Stores and their orders', disabled: false });
  });
  it('offers a plugin not granted yet, disabled', () => {
    const ps = perspectivesOf(loaded(false));
    expect(ps[0].disabled).toBe(true);
    expect(currentOf('#/p/example.shop.shop', ps)).toBe(null);
  });
  it('remembers a context\'s perspective while its plugin is active there', () => {
    const ps = perspectivesOf(loaded());
    expect(currentOf('#/p/example.shop.shop/page/report', ps).key).toBe('example.shop.shop');
    expect(remembered('#/p/example.shop.shop/page/report', ps)).toBe('#/p/example.shop.shop/page/report');
    expect(remembered('#/p/example.shop.shop', [])).toBe(null);
    expect(remembered('#/kinds/core/v1/pods', ps)).toBe(null);
  });
  it('reads Thatch 0.2\'s perspectives as sections, not as perspectives', () => {
    const old = { perspectives: [{ id: 'w', title: 'W', entries: [{ id: 'a', label: 'A', kind: { group: 'shop.example.io', kind: 'Order' } }] }] };
    const [p] = load([{ id: EX.id, enabled: true, manifest: { ...EX, engines: { thatch: '>=0.2.0' }, contributions: old }, granted: EX.permissions }], () => {}, '0.3.0');
    expect(p.problems).toEqual([]);
    expect(p.perspectives).toEqual([]);
    expect(p.sections.map((s) => s.id)).toEqual(['w']);
  });
});

describe('a perspective\'s sidebar', () => {
  const ORDER = { group: 'shop.example.io', version: 'v1', kind: 'Order', resource: 'orders', namespaced: true };
  const served = (gk) => (gk.group === 'shop.example.io' && gk.kind === 'Order' ? ORDER : null);
  const [s] = perspectivesOf(loaded());
  const secs = sidebarEntries(s, served);
  it('has each entry\'s route', () => {
    expect(secs.map((x) => x.title)).toEqual(['', 'Do']);
    expect(secs[0].items.map((e) => [e.id, e.type, e.to])).toEqual([
      ['overview', 'home', '#/p/example.shop.shop'],
      ['orders', 'kind', '#/p/example.shop.shop/kinds/shop.example.io/v1/orders'],
      ['open', 'list', '#/p/example.shop.shop/list/open'],
      ['report', 'page', '#/p/example.shop.shop/page/report'],
    ]);
    expect(secs[1].items[0]).toMatchObject({ type: 'flow', to: '#/p/example.shop.shop/flow/open-store' });
  });
  it('knows which entry a route is on', () => {
    expect(entryOn(secs, parsePerspectiveRoute('#/p/example.shop.shop'))).toBe('overview');
    expect(entryOn(secs, parsePerspectiveRoute('#/p/example.shop.shop/flow/open-store/x'))).toBe('new-store');
    expect(entryOn(secs, parsePerspectiveRoute('#/p/example.shop.shop/kinds/shop.example.io/v1/orders'), 'shop.example.io/orders')).toBe('orders');
  });
});

describe('the namespace picker', () => {
  it('offers the namespaces of the perspective\'s queries first', () => {
    const spec = { label: 'Store', from: [{ group: 'shop.example.io', kind: 'Store' },
      { group: 'rbac.authorization.k8s.io', kind: 'RoleBinding', where: { path: '.roleRef.name', matches: '^shop-' } }] };
    const stores = [{ metadata: { name: 's', namespace: 'b' } }, { metadata: { name: 't', namespace: 'a' } }];
    const rbs = [{ metadata: { name: 'x', namespace: 'c' }, roleRef: { name: 'shop-clerk' } }, { metadata: { name: 'y', namespace: 'd' }, roleRef: { name: 'admin' } }];
    expect(namespacesOf(spec, [stores, rbs])).toEqual(['a', 'b', 'c']);
    expect(namespacesOf({ from: [{ group: '', kind: 'Namespace' }] }, [[{ kind: 'Namespace', metadata: { name: 'n' } }]])).toEqual(['n']);
    expect(namespacesOf({ label: 'Store' }, [])).toBe(null);
  });

  it('reads them from the objects, by a path: Projects and their namespaces', () => {
    const projects = [
      { kind: 'Project', metadata: { name: 'dev' }, spec: { namespace: 'garden-dev' }, status: { phase: 'Ready' } },
      { kind: 'Project', metadata: { name: 'ops' }, spec: { namespace: 'garden-ops' }, status: { phase: 'Ready' } },
      { kind: 'Project', metadata: { name: 'new' }, spec: {}, status: { phase: 'Pending' } },
      { kind: 'Project', metadata: { name: 'old' }, spec: { namespace: 'garden-old' }, status: { phase: 'Terminating' } },
    ];
    const spec = { label: 'Project', from: { group: 'core.gardener.cloud', kind: 'Project', path: '.spec.namespace', where: { path: '.status.phase', notEquals: 'Terminating' } } };
    expect(fromQueries(spec)).toHaveLength(1);
    expect(namespacesOf(spec, [projects])).toEqual(['garden-dev', 'garden-ops']);
  });
});
