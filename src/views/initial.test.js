// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { initial } from './initial.js';

describe('a context\'s letter', () => {
  it('is the first letter of its last part', () => {
    expect(initial('prod-eu')).toBe('P');
    expect(initial('garden-dev--shoot-a')).toBe('S');
    expect(initial('gke_my-project_europe-west1_staging')).toBe('S');
    expect(initial('arn:aws:eks:eu-west-1:123:cluster/blue')).toBe('B');
    expect(initial('admin@kind-local')).toBe('K');
    expect(initial('')).toBe('?');
  });
});
