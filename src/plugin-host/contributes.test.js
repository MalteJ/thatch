// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test } from 'vitest';
import { perspectiveLine } from './contributes.js';

describe('perspectiveLine', () => {
  test('names the items of every sidebar section', () => {
    const p = { id: 'g', title: 'Gardener', sidebar: [{ items: [{ id: 'home', label: 'Overview' }, { id: 's', label: 'Shoots' }] }, { title: 'Do', items: [{ id: 'c', label: 'Create a cluster' }] }] };
    expect(perspectiveLine(p)).toBe('Gardener: Overview · Shoots · Create a cluster');
  });
  test('does not throw on a perspective without a sidebar, or of an older shape', () => {
    expect(perspectiveLine({ id: 'x', title: 'X', entries: [{ label: 'old' }] })).toBe('X');
    expect(perspectiveLine({ id: 'x' })).toBe('x');
    expect(perspectiveLine(null)).toBe('A perspective');
    expect(perspectiveLine({ title: 'Y', sidebar: [null, { items: 'no' }, { items: [{}] }] })).toBe('Y');
  });
});
