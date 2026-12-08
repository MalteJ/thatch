// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { readChoice, resolve } from './theme.js';

const store = (v) => ({ getItem: () => v });

describe('the theme', () => {
  it('is System unless chosen, and keeps a choice from before', () => {
    expect(readChoice(store(null))).toBe('system');
    expect(readChoice(store('dark'))).toBe('dark');
    expect(readChoice(store('light'))).toBe('light');
    expect(readChoice(store('purple'))).toBe('system');
    expect(readChoice({ getItem: () => { throw new Error('no storage'); } })).toBe('system');
  });

  it('follows the system for System', () => {
    expect(resolve('system', true)).toBe('dark');
    expect(resolve('system', false)).toBe('light');
    expect(resolve('light', true)).toBe('light');
    expect(resolve('dark', false)).toBe('dark');
  });
});
