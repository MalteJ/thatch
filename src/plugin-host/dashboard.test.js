// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The dashboard widgets' queries' results (ADR 0011).

import { describe, expect, it } from 'vitest';
import { activity, attention, breakdown, distribution, inUnit, lookedUp, meters, quantity, queriesOf, rows, stat } from './dashboard.js';

const o = (name, ns, phase, extra = {}) => ({ kind: 'Order', metadata: { name, namespace: ns, uid: `${ns}/${name}`, creationTimestamp: extra.t || '2026-12-01T00:00:00Z' },
  status: { phase, ...(extra.status || {}) }, spec: extra.spec || {} });
const ORDERS = [o('a', 'x', 'Open'), o('b', 'x', 'Shipped'), o('c', 'y', 'Failed', { t: '2026-12-02T00:00:00Z' }), o('d', 'y', 'Open'), o('e', 'y')];

describe('widgets', () => {
  it('stat: a count, or a sum of quantities', () => {
    expect(stat(ORDERS, {})).toBe(5);
    expect(stat(null, {})).toBe(null);
    expect(stat([{ spec: { cpu: '500m' } }, { spec: { cpu: 2 } }, { spec: {} }], { sum: '.spec.cpu' })).toBe(2.5);
    expect([quantity('2Gi'), quantity('1k'), quantity('x'), quantity('3')]).toEqual([2 ** 31, 1000, NaN, 3]);
  });
  it('distribution: by a path, in its order, with tones', () => {
    const d = distribution(ORDERS, { by: '.status.phase', order: ['Open', 'Shipped', 'Failed'], tones: { Failed: 'bad', Open: 'wait' } });
    expect(d.map((x) => [x.value, x.count, x.tone])).toEqual([['Open', 2, 'wait'], ['Shipped', 1, 'off'], ['Failed', 1, 'bad'], ['—', 1, 'off']]);
  });
  it('breakdown: per value, with keys at zero, most first', () => {
    const keys = [{ metadata: { name: 'x' } }, { metadata: { name: 'y' } }, { metadata: { name: 'z' } }];
    expect(breakdown(ORDERS, { by: '.metadata.namespace', keys: { path: '.metadata.name' } }, keys))
      .toEqual([{ key: 'y', count: 3 }, { key: 'x', count: 2 }, { key: 'z', count: 0 }]);
    expect(breakdown(ORDERS, { by: '.metadata.namespace', limit: 1 })).toEqual([{ key: 'y', count: 3 }]);
  });
  it('rows: filtered, sorted and limited', () => {
    const w = { columns: [{ name: 'Phase', path: '.status.phase' }], sort: { path: '.metadata.name', desc: true }, limit: 3 };
    expect(rows(ORDERS, w).map((r) => r.object.metadata.name)).toEqual(['e', 'd', 'c']);
    expect(rows(ORDERS, w, 'open').map((r) => [r.object.metadata.name, r.cells[0]])).toEqual([['d', 'Open'], ['a', 'Open']]);
    expect(rows(ORDERS, { sort: { path: '.metadata.creationTimestamp', desc: true } })[0].object.metadata.name).toBe('c');
  });
  it('meters: a path of a max, or a count of the objects that name it', () => {
    const nodes = [{ metadata: { name: 'n1' }, status: { capacity: { sandboxes: '10' } } }, { metadata: { name: 'n2' }, status: { capacity: {} } }];
    const sbs = [{ status: { node: 'n1' } }, { status: { node: 'n1' } }, { status: { node: 'n2' } }];
    const m = meters(nodes, { count: { refersBack: '.status.node' }, max: '.status.capacity.sandboxes' }, sbs);
    expect(m.map((r) => [r.label, r.value, r.max, r.share])).toEqual([['n1', 2, 10, 0.2], ['n2', 1, null, null]]);
  });
  it('attention: the first rule of each object, the most severe first', () => {
    const w = { rules: [
      { when: { path: '.status.phase', equals: 'Failed' }, title: '{{ object.metadata.name }} failed', tone: 'bad' },
      { when: { path: '.status.phase', exists: false }, title: 'No phase yet', tone: 'wait' },
      { when: { path: '.status.phase', in: ['Failed', 'Open'] }, title: 'open or failed', tone: 'warn' },
    ] };
    const a = attention(w, () => ORDERS);
    expect(a.map((x) => [x.object.metadata.name, x.title, x.tone])).toEqual([
      ['c', 'c failed', 'bad'], ['a', 'open or failed', 'warn'], ['d', 'open or failed', 'warn'], ['e', 'No phase yet', 'wait'],
    ]);
  });
  it('stat: a sum of quantities in a unit', () => {
    const vols = [{ spec: { resources: { storage: '32Gi' } } }, { spec: { resources: { storage: '512Mi' } } }, { spec: {} }];
    const n = stat(vols, { sum: '.spec.resources.storage' });
    expect(n).toBe(32 * 2 ** 30 + 512 * 2 ** 20);
    expect(inUnit(n, 'GiB')).toBe(32.5);
    expect(inUnit(n, 'Gi')).toBe(32.5);
    expect(inUnit(2000, 'cores')).toBe(2000);
    expect(inUnit(null, 'GiB')).toBe(null);
  });
  it('attention: a rule\'s own query gives its rows their kind; a pill path', () => {
    const machines = [{ kind: 'Machine', metadata: { uid: 'm1', name: 'vm', namespace: 'n' }, status: { state: 'Error' } }];
    const w = { rules: [
      { when: { path: '.status.phase', equals: 'Failed' }, title: 'failed', tone: 'bad' },
      { query: { group: 'compute.ironcore.dev', kind: 'Machine' }, when: { path: '.status.state', equals: 'Error' }, title: 'broken', tone: 'bad', pill: '.status.state' },
    ] };
    const a = attention(w, (r) => (r.query ? machines : ORDERS));
    const vm = a.find((x) => x.object.metadata.name === 'vm');
    expect(vm.kind).toEqual({ group: 'compute.ironcore.dev', kind: 'Machine' });
    expect(vm.pill).toBe('Error');
    const c = a.find((x) => x.object.metadata.name === 'c');
    expect([c.kind, c.pill]).toEqual([null, null]);
  });
  it('activity: the events of the kind\'s objects, newest first', () => {
    const ev = (n, kind, apiVersion, t) => ({ metadata: { name: n }, involvedObject: { kind, apiVersion }, lastTimestamp: t });
    const evs = [ev('1', 'Order', 'shop.example.io/v1', '2026-12-01T00:00:01Z'), ev('2', 'Pod', 'v1', '2026-12-01T00:00:02Z'),
      ev('3', 'Order', 'shop.example.io/v1', '2026-12-01T00:00:03Z'), ev('4', 'Order', 'other.io/v1', '2026-12-01T00:00:04Z')];
    expect(activity(evs, { group: 'shop.example.io', kind: 'Order' }).map((e) => e.metadata.name)).toEqual(['3', '1']);
    expect(activity(evs, { group: '', kind: 'Pod' }).map((e) => e.metadata.name)).toEqual(['2']);
    expect(activity(evs, null, 2).map((e) => e.metadata.name)).toEqual(['4', '3']);
  });
});

describe('what a widget reads', () => {
  it('a view or a text without a query reads nothing; with one, it', () => {
    expect(queriesOf({ widget: 'view', view: 'calendar' })).toEqual([]);
    expect(queriesOf({ widget: 'text', text: 'x' })).toEqual([]);
    expect(queriesOf({ widget: 'view', view: 'v', query: { group: 'a', kind: 'B' } })).toEqual([{ group: 'a', kind: 'B' }]);
    expect(queriesOf({ widget: 'stat', query: { group: 'a', kind: 'B' }, of: { group: 'c', kind: 'D' } })).toHaveLength(2);
  });
});

describe('attention with a lookup (Thatch 0.4)', () => {
  const profiles = [{ metadata: { name: 'aws' }, spec: { kubernetes: { versions: [
    { version: '1.31.2' }, { version: '1.30.6', classification: 'deprecated', expirationDate: '2026-12-20T00:00:00Z' }, { version: '1.29.9', expirationDate: '2027-06-01T00:00:00Z' }] } } }];
  const shoots = [
    { metadata: { uid: '1', name: 'old', namespace: 'garden-dev' }, spec: { cloudProfileName: 'aws', kubernetes: { version: '1.30.6' } } },
    { metadata: { uid: '2', name: 'new', namespace: 'garden-dev' }, spec: { cloudProfileName: 'aws', kubernetes: { version: '1.31.2' } } },
    { metadata: { uid: '3', name: 'later', namespace: 'garden-dev' }, spec: { cloudProfileName: 'aws', kubernetes: { version: '1.29.9' } } },
    { metadata: { uid: '4', name: 'elsewhere', namespace: 'garden-dev' }, spec: { cloudProfileName: 'gcp', kubernetes: { version: '1.30.6' } } },
  ];
  const w = { widget: 'attention', query: { group: 'core.gardener.cloud', kind: 'Shoot' }, rules: [{
    lookup: { group: 'core.gardener.cloud', kind: 'CloudProfile', name: '.spec.cloudProfileName', as: 'expires',
      path: ".spec.kubernetes.versions[?(@.version=='{{ object.spec.kubernetes.version }}')].expirationDate" },
    when: { path: '.lookup.expires', within: '720h' },
    title: 'Kubernetes {{ object.spec.kubernetes.version }} expires on {{ lookup.expires }}', tone: 'warn' }] };

  it('reads the referenced object and compares with it', () => {
    expect(queriesOf(w)).toEqual([w.query, { group: 'core.gardener.cloud', kind: 'CloudProfile', namespace: 'all' }]);
    const list = attention(w, () => shoots, () => profiles, '2026-12-08T00:00:00Z');
    expect(list.map((a) => [a.object.metadata.name, a.title])).toEqual([['old', 'Kubernetes 1.30.6 expires on 2026-12-20T00:00:00Z']]);
    expect(lookedUp(w.rules[0], shoots[2], () => profiles)).toEqual({ expires: '2027-06-01T00:00:00Z' });
    expect(lookedUp(w.rules[0], shoots[3], () => profiles)).toEqual({});
  });
});
