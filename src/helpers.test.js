// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { allows, fromAggregated, fromResourceList, kubeVersionOrder, mergeVersions, pathOf, query } from './kube.js';
import { findKind, isBuiltIn, matches, servedKind, sidebar } from './kinds.js';
import gardenDiscovery from './test-fixtures/garden-discovery.json';
import { ageOf, applyEvent, columns, humanDuration, rowTone, toneOfWord } from './tables.js';
import { ansiSegments, containersOf, logRequest, splitLine, stripAnsi } from './logs.js';
import { listPath, objectPath, parseHash } from './routes.js';

const k = (group, resource, kind, namespaced = true, more = {}) => ({
  group, version: 'v1', resource, kind, singular: '', namespaced, verbs: ['get', 'list', 'watch'], shortNames: [], categories: [], subresources: [], ...more,
});

describe('discovery', () => {
  it('reads aggregated discovery, the preferred version of each group', () => {
    const kinds = fromAggregated({ kind: 'APIGroupDiscoveryList', items: [{
      metadata: { name: 'apps' },
      versions: [{ version: 'v1', resources: [{ resource: 'deployments', responseKind: { kind: 'Deployment' }, scope: 'Namespaced',
        verbs: ['list'], shortNames: ['deploy'], subresources: [{ subresource: 'scale' }] }] }, { version: 'v1beta1', resources: [] }],
    }] });
    expect(kinds).toEqual([expect.objectContaining({ group: 'apps', version: 'v1', resource: 'deployments', kind: 'Deployment',
      namespaced: true, shortNames: ['deploy'], subresources: ['scale'] })]);
  });

  it('merges every version of a group: a kind only in v1beta1 of a group that prefers v1 is found', () => {
    const kinds = fromAggregated(gardenDiscovery);
    const of = (kind) => kinds.filter((x) => x.kind === kind);
    expect(of('Shoot')).toHaveLength(1);
    expect(of('Shoot')[0]).toMatchObject({ group: 'core.gardener.cloud', version: 'v1beta1', resource: 'shoots', namespaced: true, versions: ['v1beta1'] });
    expect(of('Shoot')[0].subresources).toEqual(['adminkubeconfig', 'binding', 'status', 'viewerkubeconfig']);
    // the preferred version when it serves the kind; the other versions kept
    expect(of('ControllerRegistration')).toEqual([expect.objectContaining({ version: 'v1', versions: ['v1', 'v1beta1'] })]);
    expect(of('CloudProfile')[0]).toMatchObject({ version: 'v1beta1', shortNames: ['cprofile', 'cpfl'] });
    expect(of('CredentialsBinding')[0]).toMatchObject({ group: 'security.gardener.cloud', version: 'v1alpha1' });
    // not preferred: the newest other version, as Kubernetes ranks them
    expect(of('Gadget')[0]).toMatchObject({ version: 'v1', verbs: ['get', 'list', 'watch', 'patch'], versions: ['v1', 'v1beta2', 'v1beta1', 'v1alpha1'] });
    expect(of('Widget')[0].version).toBe('v2');
    expect(kinds.filter((x) => x.group === 'core.gardener.cloud').map((x) => x.kind).sort())
      .toEqual(['BackupBucket', 'CloudProfile', 'ControllerDeployment', 'ControllerRegistration', 'Project', 'SecretBinding', 'Seed', 'Shoot']);
  });

  it('finds a kind in the version a plugin or an object names, when it is served in it', () => {
    const kinds = fromAggregated(gardenDiscovery);
    expect(servedKind(kinds, { group: 'core.gardener.cloud', kind: 'Shoot' }).version).toBe('v1beta1');
    expect(servedKind(kinds, { group: 'core.gardener.cloud', kind: 'ControllerRegistration', version: 'v1beta1' }).version).toBe('v1beta1');
    expect(servedKind(kinds, { group: 'core.gardener.cloud', kind: 'ControllerRegistration', version: 'v9' }).version).toBe('v1');
    expect(servedKind(kinds, { group: 'core.gardener.cloud', kind: 'Nope' })).toBeNull();
    expect(findKind(kinds, 'core.gardener.cloud/v1beta1', 'Shoot')).toMatchObject({ version: 'v1beta1', resource: 'shoots' });
    expect(findKind(kinds, 'core.gardener.cloud/v1beta1', 'ControllerRegistration').version).toBe('v1beta1');
    expect(findKind(kinds, 'example.thatch.dev/v1alpha1', 'Gadget').version).toBe('v1alpha1');
    expect(pathOf(findKind(kinds, 'example.thatch.dev/v1beta2', 'Gadget'), 'a')).toBe('/apis/example.thatch.dev/v1beta2/namespaces/a/gadgets');
    expect(sidebar(kinds, {}).custom.find((g) => g.group === 'core.gardener.cloud').items.map((x) => x.kind)).toContain('Shoot');
  });

  it('ranks versions as Kubernetes does', () => {
    const vs = ['v1alpha1', 'v1beta1', 'foo', 'v2', 'v1', 'v1beta2', 'v2alpha1', 'v10'];
    expect(vs.sort(kubeVersionOrder)).toEqual(['v10', 'v2', 'v1', 'v1beta2', 'v1beta1', 'v2alpha1', 'v1alpha1', 'foo']);
    expect(mergeVersions([])).toEqual([]);
  });

  it('reads legacy discovery, subresources to their resource', () => {
    const kinds = fromResourceList('', 'v1', { resources: [
      { name: 'pods', kind: 'Pod', namespaced: true, verbs: ['list'] }, { name: 'pods/log', kind: 'Pod', namespaced: true, verbs: ['get'] },
    ] });
    expect(kinds).toHaveLength(1);
    expect(kinds[0].subresources).toEqual(['log']);
  });

  it('makes paths and queries', () => {
    expect(pathOf(k('', 'pods', 'Pod'), 'a b', 'x')).toBe('/api/v1/namespaces/a%20b/pods/x');
    expect(pathOf(k('apps', 'deployments', 'Deployment'))).toBe('/apis/apps/v1/deployments');
    expect(pathOf(k('', 'nodes', 'Node', false), 'default', 'n')).toBe('/api/v1/nodes/n');
    expect(query({ limit: 500, labelSelector: '', continue: undefined, watch: 1 })).toBe('?limit=500&watch=1');
  });
});

describe('the sidebar', () => {
  const kinds = [
    k('', 'pods', 'Pod', true, { shortNames: ['po'] }), k('apps', 'deployments', 'Deployment'), k('', 'nodes', 'Node', false),
    k('', 'secrets', 'Secret'), k('events.k8s.io', 'events', 'Event'), k('', 'bindings', 'Binding', true, { verbs: ['create'] }),
    k('cert-manager.io', 'certificates', 'Certificate'), k('flowcontrol.apiserver.k8s.io', 'flowschemas', 'FlowSchema', false),
  ];
  it('puts the common kinds first, then custom groups, then the other built-in ones', () => {
    const s = sidebar(kinds);
    expect(s.sections.map((x) => [x.key, x.items.map((i) => i.resource)])).toEqual([
      ['workloads', ['pods', 'deployments']], ['config', ['secrets']], ['cluster', ['nodes']],
    ]);
    expect(s.custom.map((x) => x.group)).toEqual(['cert-manager.io']);
    expect(s.more.map((x) => x.group)).toEqual(['flowcontrol.apiserver.k8s.io']);
  });

  it('hides namespaced kinds the rules deny, and marks cluster-scoped ones', () => {
    const review = { incomplete: false, resourceRules: [{ verbs: ['list'], apiGroups: [''], resources: ['pods'] }] };
    const s = sidebar(kinds, { review });
    expect(s.sections.flatMap((x) => x.items.map((i) => [i.resource, i.denied]))).toEqual([['pods', false], ['nodes', true]]);
    expect(s.custom).toEqual([]);
    // an incomplete review hides nothing it does not allow
    expect(sidebar(kinds, { review: { ...review, incomplete: true } }).custom).toHaveLength(1);
  });

  it('finds a kind by short name or group', () => {
    expect(matches(kinds[0], 'po')).toBe(true);
    expect(matches(kinds[6], 'cert-man')).toBe(true);
    expect(sidebar(kinds, { q: 'deploy' }).sections.flatMap((x) => x.items).map((i) => i.resource)).toEqual(['deployments']);
  });

  it('reads rules with wildcards, and owner references to kinds', () => {
    const r = { incomplete: false, resourceRules: [{ verbs: ['*'], apiGroups: ['*'], resources: ['*'] }] };
    expect(allows(r, 'list', 'x.io', 'things')).toBe(true);
    expect(allows({ incomplete: false, resourceRules: [{ verbs: ['get'], apiGroups: [''], resources: ['pods'], resourceNames: ['a'] }] }, 'get', '', 'pods')).toBe(false);
    expect(findKind(kinds, 'apps/v1', 'Deployment').resource).toBe('deployments');
    expect(findKind(kinds, 'v1', 'Node').resource).toBe('nodes');
    expect(isBuiltIn('gateway.networking.k8s.io')).toBe(false);
    expect(isBuiltIn('storage.k8s.io')).toBe(true);
  });
});

describe('tables', () => {
  const table = {
    columnDefinitions: [
      { name: 'Name', type: 'string', priority: 0 }, { name: 'Ready', type: 'string', priority: 0 },
      { name: 'Status', type: 'string', priority: 0 }, { name: 'Age', type: 'string', priority: 0 }, { name: 'IP', type: 'string', priority: 1 },
    ],
  };
  it('shows priority 0 columns, and takes Age and dates for ages', () => {
    expect(columns(table).map((c) => c.name)).toEqual(['Name', 'Ready', 'Status', 'Age']);
    expect(columns(table, { all: true })).toHaveLength(5);
    const [, , , age] = columns(table);
    expect(age.age).toBe(true);
    expect(ageOf(age, '5d', { creationTimestamp: '2026-12-01T00:00:00Z' }, 0)).toBe(Date.parse('2026-12-01T00:00:00Z'));
    expect(ageOf({ name: 'Last use' }, '4m37s', {}, 1e6)).toBe(1e6 - 277e3);
    expect(humanDuration('5d16h')).toBe(5 * 86400e3 + 16 * 3600e3);
    expect(humanDuration('<unknown>')).toBeNaN();
  });

  it('gives a status its tone from its words', () => {
    expect(['Running', 'Pending', 'CrashLoopBackOff', 'Completed', 'Ready,SchedulingDisabled', '1/1', '1/2', '0/0', 'True', 'False', 'Unknown', 'Bound']
      .map((w) => toneOfWord(w))).toEqual(['good', 'wait', 'bad', 'off', 'warn', 'good', 'warn', 'off', 'good', 'bad', 'wait', 'good']);
    expect(toneOfWord('Suspended', { tones: { Suspended: 'sleep' } })).toBe('sleep');
    const cols = columns(table);
    expect(rowTone(cols, { cells: ['a', '0/1', 'Error', '1m'] })).toBe('bad');
    const rs = [{ name: 'Name', i: 0 }, { name: 'Desired', i: 1 }, { name: 'Current', i: 2 }, { name: 'Ready', i: 3 }];
    expect([rowTone(rs, { cells: ['a', 2, 2, 2] }), rowTone(rs, { cells: ['a', 2, 2, 1] }), rowTone(rs, { cells: ['a', 0, 0, 0] })]).toEqual(['good', 'warn', 'off']);
  });

  it('applies a Table watch\'s events by UID', () => {
    const row = (uid, status) => ({ cells: [uid, '1/1', status], object: { metadata: { uid } } });
    const ev = (type, r) => ({ type, object: { kind: 'Table', rows: [r] } });
    let rows = [row('a', 'Running')];
    rows = applyEvent(rows, ev('ADDED', row('b', 'Pending')));
    rows = applyEvent(rows, ev('MODIFIED', row('b', 'Running')));
    expect(rows.map((r) => r.cells[2])).toEqual(['Running', 'Running']);
    rows = applyEvent(rows, ev('DELETED', row('a', 'Running')));
    expect(rows.map((r) => r.cells[0])).toEqual(['b']);
    expect(applyEvent(rows, ev('MODIFIED', row('c', 'x')), { addUnknown: false })).toHaveLength(1);
  });
});

describe('logs', () => {
  it('splits a line\'s time from its text', () => {
    expect(splitLine('2026-12-08T13:01:55.345332909Z hello world')).toEqual({ ts: '2026-12-08T13:01:55.345332909Z', text: 'hello world' });
    expect(splitLine('no time')).toEqual({ ts: '', text: 'no time' });
  });

  it('maps ANSI colours to classes, and strips them', () => {
    const s = '\x1b[32mok\x1b[0m plain \x1b[1;31mbad\x1b[m\x1b[2K';
    expect(stripAnsi(s)).toBe('ok plain bad');
    expect(ansiSegments(s)).toEqual([['ok', 'ansi-green'], [' plain ', ''], ['bad', 'ansi-red ansi-bold']]);
    expect(ansiSegments('\x1b[38;5;208mx')).toEqual([['x', '']]);
  });

  it('makes a log\'s path, and lists a pod\'s containers', () => {
    expect(logRequest('ns', 'p', { container: 'c', follow: true })).toEqual({ path: '/api/v1/namespaces/ns/pods/p/log', query: { timestamps: 'true', tailLines: '500', container: 'c', follow: 'true' } });
    const pod = { spec: { containers: [{ name: 'a' }], initContainers: [{ name: 'i' }] }, status: { containerStatuses: [{ name: 'a', restartCount: 2 }] } };
    expect(containersOf(pod)).toEqual([{ name: 'a', kind: 'container', restarts: 2 }, { name: 'i', kind: 'init', restarts: 0 }]);
  });
});

describe('routes', () => {
  it('goes from a kind to the hash and back', () => {
    const pods = k('', 'pods', 'Pod');
    expect(listPath(pods)).toBe('#/kinds/core/v1/pods');
    const r = parseHash(objectPath(pods, 'fechat', 'web-1', 'logs'));
    expect(r).toMatchObject({ view: 'object', group: '', version: 'v1', resource: 'pods', ns: 'fechat', name: 'web-1', tab: 'logs' });
    expect(parseHash(objectPath(k('', 'nodes', 'Node', false), '', 'n1'))).toMatchObject({ view: 'object', ns: '', name: 'n1' });
    expect(parseHash('#/')).toMatchObject({ view: 'home' });
  });
});
