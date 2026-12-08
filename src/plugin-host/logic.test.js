// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { all, get, parse, shape, valid } from './jsonpath.js';
import { holds, problems as predicateProblems } from './predicate.js';
import { answersUsed, renderObject, renderText, renderValue, truthy } from './template.js';
import { check, kubeWords, missing, permits, requestInfo, words } from './permissions.js';

const OBJ = {
  metadata: { name: 'a', namespace: 'e2e6', labels: { 'app.kubernetes.io/name': 'x' } },
  spec: { containers: [{ name: 'c', image: 'busybox' }, { name: 'd', image: 'python' }], idle: { pauseAfter: '1m' } },
  status: {
    phase: 'Paused', count: 3,
    conditions: [{ type: 'Ready', status: 'False', reason: 'Paused' }, { type: 'Scheduled', status: 'True' }],
  },
};

describe('JSONPath', () => {
  it('reads fields, keys, indexes, every item and filters', () => {
    expect(get(OBJ, '.status.phase')).toBe('Paused');
    expect(get(OBJ, '{.status.phase}')).toBe('Paused');
    expect(get(OBJ, ".metadata.labels['app.kubernetes.io/name']")).toBe('x');
    expect(get(OBJ, '.spec.containers[1].image')).toBe('python');
    expect(get(OBJ, '.spec.containers[-1].name')).toBe('d');
    expect(all(OBJ, '.spec.containers[*].image')).toEqual(['busybox', 'python']);
    expect(get(OBJ, '.status.conditions[?(@.type=="Ready")].reason')).toBe('Paused');
    expect(get(OBJ, ".status.conditions[?(@.type!='Ready')].type")).toBe('Scheduled');
    expect(get(OBJ, '.status.conditions[?(@.reason)].type')).toBe('Ready');
    expect(get(OBJ, '.status.nothing.deeper')).toBeUndefined();
    expect(get(OBJ, '.spec.containers[5]')).toBeUndefined();
  });

  it('refuses what it cannot read', () => {
    for (const bad of ['status.phase', '', '.a[', '.a[?(x)]', '.a[b]', '.a)', 7]) expect(valid(bad)).toBe(false);
    expect(() => parse('.a[')).toThrow();
    expect(get(OBJ, 'nope')).toBeUndefined();
    expect(shape('[0].a')).toBe(true);
    expect(shape('.a[?(@.x=="]")]')).toBe(true);
  });
});

describe('predicates', () => {
  it('test paths, conditions and their combinations', () => {
    expect(holds({ path: '.status.phase', equals: 'Paused' }, OBJ)).toBe(true);
    expect(holds({ path: '.status.count', equals: '3' }, OBJ)).toBe(true);
    expect(holds({ path: '.status.phase', in: ['Running', 'Paused'] }, OBJ)).toBe(true);
    expect(holds({ path: '.status.phase', notIn: ['Paused'] }, OBJ)).toBe(false);
    expect(holds({ path: '.metadata.name', matches: '^a$' }, OBJ)).toBe(true);
    expect(holds({ path: '.spec.idle', exists: true }, OBJ)).toBe(true);
    expect(holds({ path: '.spec.nope', exists: false }, OBJ)).toBe(true);
    expect(holds({ condition: 'Ready' }, OBJ)).toBe(false);
    expect(holds({ condition: 'Ready', status: 'False', reason: 'Paused' }, OBJ)).toBe(true);
    expect(holds({ condition: 'Scheduled' }, OBJ)).toBe(true);
    expect(holds({ condition: 'Missing', exists: false }, OBJ)).toBe(true);
    expect(holds({ all: [{ path: '.status.phase', equals: 'Paused' }, { not: { condition: 'Ready' } }] }, OBJ)).toBe(true);
    expect(holds({ any: [{ path: '.status.phase', equals: 'Running' }, { path: '.metadata.name', equals: 'b' }] }, OBJ)).toBe(false);
    expect(holds(null, OBJ)).toBe(false);
    expect(holds({ path: '.status.phase', matches: '(' }, OBJ)).toBe(false);
  });

  it('say what is wrong with their shape', () => {
    expect(predicateProblems({ path: '.a', equals: 1 }, 'p')).toEqual([]);
    expect(predicateProblems({}, 'p')).toEqual(['p tests nothing']);
    expect(predicateProblems({ path: 'a' }, 'p')).toEqual(['p.path is not a JSONPath']);
    expect(predicateProblems({ path: '.a', matches: '(' }, 'p')).toEqual(['p.matches is not a regular expression']);
    expect(predicateProblems({ all: [{}, { path: '.a', in: 'x' }] }, 'p')).toEqual(['p.all[0] tests nothing', 'p.all[1].in is not a list']);
    expect(predicateProblems('x', 'p')).toEqual(['p is not a predicate']);
  });
});

describe('templates', () => {
  const ctx = { object: OBJ, answers: { name: 'zz-1', cpu: '2', memory: '', env: 'A=1\nB=two=2\n', ports: '80, 443' }, ns: 'e2e6', kind: { apiVersion: 'x.io/v1' } };

  it('make text, with filters', () => {
    expect(renderText('Pause {{ object.metadata.name }} in {{ns}}.', ctx)).toBe('Pause a in e2e6.');
    expect(renderText('{{ answers.memory | default:2Gi }}', ctx)).toBe('2Gi');
    expect(renderText('{{ answers.missing }}!', ctx)).toBe('!');
    expect(renderText("{{ 'x' | upper }}", ctx)).toBe('X');
    expect(renderText('{{ object.status.conditions[0].reason | lower }}', ctx)).toBe('paused');
    expect(() => renderText('{{ ns | nope }}', ctx)).toThrow(/nope/);
  });

  it('keep a whole expression\'s value', () => {
    expect(renderValue('{{ answers.cpu | int }}', ctx)).toBe(2);
    expect(renderValue('{{ answers.env | keyValues }}', ctx)).toEqual([{ name: 'A', value: '1' }, { name: 'B', value: 'two=2' }]);
    expect(renderValue('{{ answers.ports | list }}', ctx)).toEqual(['80', '443']);
    expect(renderValue('{{ answers.env | lines }}', ctx)).toEqual(['A=1', 'B=two=2']);
    expect(renderValue('{{ answers.ports | names }}', ctx)).toEqual([{ name: '80' }, { name: '443' }]);
    expect(renderValue('{{ object.spec.idle }}', ctx)).toEqual({ pauseAfter: '1m' });
  });

  it('make objects, leaving out what is empty and keeping literal nulls', () => {
    const o = renderObject({
      apiVersion: '{{ kind.apiVersion }}', kind: 'Thing',
      metadata: { name: '{{ answers.name }}', namespace: '{{ ns }}', labels: { a: '{{ answers.none }}' } },
      spec: { cpu: '{{ answers.cpu | int }}', memory: '{{ answers.memory }}', keep: null, list: ['{{ answers.none }}'], fixed: [],
        gone: '{{ answers.memory | orNull }}', back: '{{ object.spec.idle.pauseAfter | orNull }}' },
    }, ctx);
    expect(o).toEqual({
      apiVersion: 'x.io/v1', kind: 'Thing', metadata: { name: 'zz-1', namespace: 'e2e6' },
      spec: { cpu: 2, keep: null, fixed: [], gone: null, back: '1m' },
    });
    expect(truthy('{{ answers.name }}', ctx)).toBe(true);
    expect(truthy('{{ answers.memory }}', ctx)).toBe(false);
    expect(truthy('{{ answers.no | bool }}', { answers: { no: 'false' } })).toBe(false);
    expect(answersUsed({ a: '{{ answers.name }}', b: 'x {{answers.cpu|int}}' })).toEqual(['name', 'cpu']);
  });
});

const VECTORS = JSON.parse(fs.readFileSync(new URL('../../crates/thatch-plugins/testdata/permissions.json', import.meta.url), 'utf8'));

describe('permissions', () => {
  it('match every shared case as the backend does', () => {
    for (const c of VECTORS.cases) {
      const why = check(VECTORS.permissions, { method: c.method, path: c.path, query: c.query, accept: c.accept });
      expect({ why: c.why, allowed: !why }).toEqual({ why: c.why, allowed: c.allowed });
    }
  });

  it('read requests as the API server does', () => {
    expect(requestInfo('GET', '/api/v1/namespaces/a/pods/p/log')).toMatchObject({ verb: 'get', group: '', namespace: 'a', resourceName: 'pods', name: 'p', subresource: 'log' });
    expect(requestInfo('DELETE', '/apis/apps/v1/namespaces/a/deployments')).toMatchObject({ verb: 'deletecollection', group: 'apps', resourceName: 'deployments' });
    expect(requestInfo('GET', '/apis/apps')).toMatchObject({ resource: false });
  });

  it('say why they refuse', () => {
    expect(check({}, { method: 'GET', path: '/api/v1/pods' })).toBe('it may not list pods');
    expect(check(VECTORS.permissions, { path: '/api/v1/namespaces/a/secrets', accept: 'application/json' })).toMatch(/only the metadata of secrets/);
    expect(permits(VECTORS.permissions, { path: '/version' })).toBe(true);
  });

  it('find what a grant does not cover', () => {
    const declared = VECTORS.permissions;
    expect(missing(declared, declared)).toEqual([]);
    expect(missing(null, { kube: [{ group: '', resources: ['secrets'], verbs: ['list'], metadataOnly: true }] }))
      .toEqual(['list secrets, without their values']);
    const more = { kube: [{ group: 'x.io', resources: ['things'], verbs: ['get', 'list', 'watch', 'create', 'patch', 'delete'] }] };
    expect(missing({ kube: [{ group: 'x.io', resources: ['things'], verbs: ['get', 'list', 'watch'] }] }, more))
      .toEqual(['read and create, change, delete things of x.io']);
    expect(missing({ kube: [{ group: 'x.io', resources: ['*'], verbs: ['*'] }] }, more)).toEqual([]);
    // a grant of metadata only does not cover a read of everything
    expect(missing({ kube: [{ group: '', resources: ['secrets'], verbs: ['list'], metadataOnly: true }] }, { kube: [{ group: '', resources: ['secrets'], verbs: ['list'] }] })).toHaveLength(1);
    const pf = { portForward: [{ namespace: 'n', selector: 'a=b', ports: [8443], why: 'the door' }] };
    expect(missing({ portForward: [{ namespace: 'n', selector: 'a=b', ports: [8443] }] }, pf)).toEqual([]);
    expect(missing({}, pf)).toEqual(['forward a port (8443) to the pods a=b in n: the door']);
  });

  it('say permissions in words', () => {
    expect(kubeWords({ group: '', resources: ['pods', 'pods/log'], verbs: ['get'] })).toBe('get pods, pods’s log');
    expect(kubeWords({ group: '*', resources: ['*'], verbs: ['*'] })).toBe('read and create, replace, change, delete, delete all everything of any group');
    expect(words({ serviceAccountTokens: [{ audiences: ['x'] }] })).toEqual(['get tokens of service accounts for x']);
  });
});
