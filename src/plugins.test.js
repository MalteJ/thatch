// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { active, load, pluginProfile, problems, timelineProblems } from './plugins.js';
import { POD, profileFor } from './profiles/index.js';
import { feosManifest, installed } from './test-fixtures/feos.js';

const quiet = () => {};
const GROUPS = ['', 'apps', 'sandbox.feos.neonephos.org'];

// a plugin of a made-up application, which also profiles Pods
const tiny = (more = {}) => ({
  id: 'acme.widgets', name: 'Widgets', version: '1.0.0', publisher: 'acme',
  engines: { thatch: '>=0.1.0' },
  activation: { apiGroups: ['widgets.acme.io'] },
  contributions: { kinds: [
    { group: 'widgets.acme.io', kind: 'Widget', timeline: { phases: ['Ready'], tones: { Ready: 'good' } } },
    { group: '', kind: 'Pod', timeline: { phases: { Started: 'Up' } } },
  ] },
  ...more,
});
const inst = (m, enabled = true) => ({ id: m.id, version: m.version, enabled, manifest: m });

describe('loading plugins', () => {
  it('loads the FeOS manifest, data only, with a profile for each group of Sandbox', () => {
    expect(problems(feosManifest())).toEqual([]);
    const [p] = load(installed(), quiet);
    expect(p).toMatchObject({ id: 'maltej.feos', name: 'FeOS', publisher: 'maltej', enabled: true, problems: [] });
    expect(p.groups).toEqual(['sandbox.feos.neonephos.org', 'sandbox.gardener.cloud']);
    expect(p.profiles.map((x) => `${x.group}/${x.kind}`)).toEqual(['sandbox.feos.neonephos.org/Sandbox', 'sandbox.gardener.cloud/Sandbox']);
    expect(p.profiles[0].plugin).toBe('maltej.feos');
    expect(p.profiles[0].calls.reason).toBe('ToolCall');
    // JSON through and through
    expect(JSON.parse(JSON.stringify(feosManifest()))).toEqual(feosManifest());
  });

  it('skips, with a warning, a manifest that is wrong, and one that is there twice', () => {
    const warned = [];
    const bad = tiny({ id: 'acme.bad', activation: {} });
    const list = load([inst(tiny()), inst(bad), inst(tiny()), { id: 'x', version: '1', enabled: true, manifest: null }], (m) => warned.push(m));
    expect(list.map((p) => [p.id, p.problems.length > 0])).toEqual([['acme.widgets', false], ['acme.bad', true], ['acme.widgets', true], ['x', true]]);
    expect(warned).toHaveLength(3);
    expect(warned[0]).toMatch(/acme\.bad: activation\.apiGroups is missing/);
    expect(list[1].profiles).toEqual([]);
  });

  it('checks a manifest\'s fields and its profiles\' shape', () => {
    expect(problems({})).toEqual(expect.arrayContaining(['id is missing', 'engines.thatch is missing', 'activation.apiGroups is missing']));
    expect(problems(tiny({ id: 'other.widgets' }))).toEqual(['id is not publisher.name']);
    expect(problems(tiny({ permissions: { kube: [{ group: 'x', resources: '*' }] } }))).toHaveLength(1);
    expect(problems(tiny({ contributions: { kinds: [{ kind: 'Widget' }] } }))).toEqual(['contributions.kinds[0] has no group and kind']);
    expect(timelineProblems({ phases: 'Ready' })).toEqual(['timeline.phases is neither a list nor a map of names']);
    expect(timelineProblems({ tones: { Ready: 'green' } })).toHaveLength(1);
    expect(timelineProblems({ operations: { Stopping: { ends: 'Stopped' } } })).toHaveLength(1);
    expect(timelineProblems({ operations: { Stopping: 'Stopped', Starting: { ends: ['Started'], leaves: true } } })).toEqual([]);
    expect(timelineProblems({ calls: { reason: 'Call', took: '(unclosed' } })).toEqual(['timeline.calls.took is not a regular expression']);
    expect(timelineProblems({ calls: { label: 'calls' } })).toEqual(['timeline.calls has no reason']);
    expect(timelineProblems({ children: [{ kind: 'Pod' }] })).toHaveLength(1);
    expect(timelineProblems(() => {})).toEqual(['timeline is not an object']);
  });
});

describe('activating plugins', () => {
  const all = load([...installed(), inst(tiny())], quiet);

  it('is by the API groups the cluster serves', () => {
    expect(active(all, GROUPS).map((p) => p.id)).toEqual(['maltej.feos']);
    expect(active(all, ['sandbox.gardener.cloud']).map((p) => p.id)).toEqual(['maltej.feos']);
    expect(active(all, new Set(['widgets.acme.io', 'apps'])).map((p) => p.id)).toEqual(['acme.widgets']);
    expect(active(all, ['', 'apps'])).toEqual([]);
  });

  it('leaves out a plugin that is turned off, or wrong', () => {
    expect(active(load(installed(false), quiet), GROUPS)).toEqual([]);
    expect(active(load([inst(tiny({ engines: {} }))], quiet), ['widgets.acme.io'])).toEqual([]);
  });
});

describe('finding a kind\'s profile', () => {
  const plugins = active(load([...installed(), inst(tiny())], quiet), [...GROUPS, 'widgets.acme.io']);

  it('asks the active plugins, then Thatch\'s own', () => {
    expect(profileFor('sandbox.feos.neonephos.org', 'Sandbox', plugins).plugin).toBe('maltej.feos');
    expect(profileFor('sandbox.gardener.cloud', 'Sandbox', plugins).plugin).toBe('maltej.feos');
    expect(profileFor('widgets.acme.io', 'Widget', plugins).phases).toEqual(['Ready']);
    expect(profileFor('apps', 'Deployment', plugins).kind).toBe('Deployment');
  });

  it('lets a plugin win for its kind', () => {
    expect(profileFor('', 'Pod', plugins).plugin).toBe('acme.widgets');
    expect(profileFor('', 'Pod')).toBe(POD);
  });

  it('has no profile of a plugin\'s kind without the plugin', () => {
    expect(profileFor('sandbox.feos.neonephos.org', 'Sandbox')).toBeNull();
    expect(profileFor('sandbox.feos.neonephos.org', 'Sandbox', [])).toBeNull();
    expect(pluginProfile(plugins, 'example.com', 'Sandbox')).toBeNull();
  });
});
