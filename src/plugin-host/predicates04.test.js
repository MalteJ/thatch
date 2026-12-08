// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Thatch 0.4's predicates and template filters.

import { describe, expect, it } from 'vitest';
import { holds, problems } from './predicate.js';
import { renderObject, renderText } from './template.js';
import { afterChange, changeOf, followTimeout, seenAfter } from './changes.js';

const SHOOT = {
  metadata: { generation: 7 },
  spec: { purpose: 'evaluation' },
  status: {
    observedGeneration: 6,
    lastOperation: { type: 'Reconcile', state: 'Succeeded', lastUpdateTime: '2026-12-08T20:00:00Z' },
    conditions: [{ type: 'APIServerAvailable', status: 'True' }],
    constraints: [{ type: 'HibernationPossible', status: 'False', reason: 'NoHibernationWindow' }, { type: 'MaintenancePreconditionsSatisfied', status: 'True' }],
  },
};

describe('predicates', () => {
  it('compare with notEquals, atLeast, atMost, after and before', () => {
    expect(holds({ path: '.spec.purpose', notEquals: 'production' }, SHOOT)).toBe(true);
    expect(holds({ path: '.spec.purpose', notEquals: 'evaluation' }, SHOOT)).toBe(false);
    expect(holds({ path: '.status.observedGeneration', atLeast: 6 }, SHOOT)).toBe(true);
    expect(holds({ path: '.status.observedGeneration', atLeast: 7 }, SHOOT)).toBe(false);
    expect(holds({ path: '.status.observedGeneration', atMost: '6' }, SHOOT)).toBe(true);
    expect(holds({ path: '.status.lastOperation.lastUpdateTime', after: '2026-12-08T19:59:59Z' }, SHOOT)).toBe(true);
    expect(holds({ path: '.status.lastOperation.lastUpdateTime', before: '2026-12-08T19:59:59Z' }, SHOOT)).toBe(false);
    expect(holds({ path: '.status.missing', atLeast: 1 }, SHOOT)).toBe(false);
  });

  it('read a condition in any list', () => {
    expect(holds({ condition: 'HibernationPossible', conditions: '.status.constraints', status: 'False' }, SHOOT)).toBe(true);
    expect(holds({ condition: 'HibernationPossible', status: 'False' }, SHOOT)).toBe(false);
    expect(holds({ condition: 'APIServerAvailable' }, SHOOT)).toBe(true);
    expect(problems({ condition: 'X', conditions: 'status' }, 'p')).toEqual(['p.conditions is not a JSONPath']);
    expect(problems({ path: '.a', atLeast: {} }, 'p')).toEqual(['p.atLeast is not a number, a time or a template']);
  });

  it('hold after this change: its generation seen, its time passed', () => {
    const result = { metadata: { generation: 7, resourceVersion: '9', managedFields: [
      { manager: 'gardener', time: '2026-12-08T20:05:00Z' }, { manager: 'thatch', time: '2026-12-08T20:01:00Z' }, { manager: 'thatch', time: '2026-12-08T19:00:00Z' }] } };
    const change = changeOf(result);
    expect(change).toEqual({ generation: 7, at: '2026-12-08T20:01:00Z', resourceVersion: '9' });
    const env = { change };
    expect(holds(afterChange('generation'), SHOOT, env)).toBe(false);
    expect(holds(afterChange('generation'), { ...SHOOT, status: { ...SHOOT.status, observedGeneration: 7 } }, env)).toBe(true);
    expect(holds(afterChange('.status.lastOperation.lastUpdateTime'), SHOOT, env)).toBe(false);
    const later = { ...SHOOT, status: { ...SHOOT.status, lastOperation: { ...SHOOT.status.lastOperation, lastUpdateTime: '2026-12-08T20:02:00Z' } } };
    expect(holds({ all: [afterChange('.status.lastOperation.lastUpdateTime'), { path: '.status.lastOperation.state', equals: 'Succeeded' }] }, later, env)).toBe(true);
    // a template without what it reads holds of nothing
    expect(holds(afterChange('generation'), SHOOT)).toBe(false);
    expect(changeOf({ metadata: { generation: 2 } }, new Date('2026-01-01T00:00:00Z')).at).toBe('2026-01-01T00:00:00.000Z');
  });

  it('a kind without generation: another resourceVersion and a condition moved since', () => {
    const change = changeOf({ metadata: { resourceVersion: '40', managedFields: [{ manager: 'thatch', time: '2026-12-08T20:01:00Z' }] } });
    expect(change.generation).toBeUndefined();
    const env = { change };
    const vm = (rv, t) => ({ metadata: { resourceVersion: rv }, status: { state: 'Running', conditions: [{ type: 'Ready', status: 'True', lastTransitionTime: t }] } });
    expect(seenAfter('generation', vm('40', '2026-12-08T20:02:00Z'), env)).toBe(false); // ours, not seen yet
    expect(seenAfter('generation', vm('41', '2026-12-08T19:00:00Z'), env)).toBe(false); // changed, no condition moved
    expect(seenAfter('generation', vm('41', '2026-12-08T20:01:00Z'), env)).toBe(true);
    expect(seenAfter('generation', { metadata: { resourceVersion: '41' }, status: {} }, env)).toBe(false);
    // with a generation, as before; without afterChange, nothing to wait for
    const g = { change: { generation: 3, at: '2026-12-08T20:01:00Z' } };
    expect(seenAfter('generation', { metadata: {}, status: { observedGeneration: 3 } }, g)).toBe(true);
    expect(seenAfter('generation', { metadata: {}, status: { observedGeneration: 2 } }, g)).toBe(false);
    expect(seenAfter(undefined, {}, {})).toBe(true);
  });
});

describe('template filters', () => {
  it('eq, ne and not say true or false', () => {
    const ctx = { answers: { purpose: 'production', confine: false, n: 3 } };
    expect(renderText('{{ answers.purpose | eq:\'production\' }}', ctx)).toBe('true');
    expect(renderText('{{ answers.purpose | ne:\'production\' }}', ctx)).toBe('false');
    expect(renderText('{{ answers.confine | not }}', ctx)).toBe('true');
    expect(renderText('{{ answers.n | eq:3 }}', ctx)).toBe('true');
  });

  it('omitIf keeps a field that is not set out of the object, and so out of the diff', () => {
    const tpl = { spec: { maintenance: { confineSpecUpdateRollout: '{{ answers.confine | bool | omitIf:false }}', autoUpdate: { kubernetesVersion: '{{ answers.auto | bool }}' } } } };
    expect(renderObject(tpl, { answers: { confine: false, auto: true } })).toEqual({ spec: { maintenance: { autoUpdate: { kubernetesVersion: true } } } });
    expect(renderObject(tpl, { answers: { confine: true, auto: false } })).toEqual({ spec: { maintenance: { confineSpecUpdateRollout: true, autoUpdate: { kubernetesVersion: false } } } });
    expect(renderObject(tpl, { answers: {} })).toEqual({});
  });

  it('a follow step\'s timeout may be a template', () => {
    expect(followTimeout('5m', {})).toBe('5m');
    expect(followTimeout('{{ answers.wait }}', { answers: { wait: '30m' } })).toBe('30m');
    expect(followTimeout('{{ answers.wait }}', { answers: {} })).toBeUndefined();
    expect(followTimeout('{{ answers.wait }}', { answers: { wait: 'soon' } })).toBeUndefined();
    expect(followTimeout(undefined, {})).toBeUndefined();
  });
});
