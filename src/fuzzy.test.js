// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { fuzzy, rank } from './fuzzy.js';

describe('fuzzy matching', () => {
  it('matches a query\'s characters in order', () => {
    expect(fuzzy('dpl', 'Deployments')).not.toBeNull();
    expect(fuzzy('xyz', 'Deployments')).toBeNull();
    expect(fuzzy('ld', 'Deployments')).toBeNull(); // out of order
    expect(fuzzy('', 'anything')).toEqual({ score: 0, hits: [] });
  });

  it('marks what it matched', () => {
    expect(fuzzy('dep', 'Deployments').hits).toEqual([0, 1, 2]);
    expect(fuzzy('rs', 'ReplicaSets').hits).toEqual([0, 7]);
    expect(fuzzy('set', 'ReplicaSets').hits).toEqual([7, 8, 9]);
  });

  it('prefers substrings, then word starts, then the start of the text', () => {
    const score = (q, t) => fuzzy(q, t).score;
    expect(score('pod', 'Pods')).toBeGreaterThan(score('pod', 'PodDisruptionBudgets'));
    expect(score('rs', 'ReplicaSets')).toBeGreaterThan(score('rs', 'Workers'));
    expect(score('sec', 'Secrets')).toBeGreaterThan(score('sec', 'PodSecurityPolicies'));
    expect(score('ns', 'Namespaces')).toBeGreaterThan(score('ns', 'Endpoints'));
  });

  it('ranks items by their best key', () => {
    const items = [
      { label: 'Pods', hint: 'core/v1' },
      { label: 'Deployments', hint: 'apps/v1' },
      { label: 'PodDisruptionBudgets', hint: 'policy/v1' },
      { label: 'Nodes', hint: 'core/v1' },
    ];
    expect(rank('pod', items, (x) => [x.label, x.hint]).map((r) => r.item.label)).toEqual(['Pods', 'PodDisruptionBudgets']);
    expect(rank('apps', items, (x) => [x.label, x.hint]).map((r) => [r.item.label, r.key])).toEqual([['Deployments', 1]]);
    expect(rank('zzz', items)).toEqual([]);
  });
});
