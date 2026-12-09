// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { boxOf, FITS, fitOf, sideBySide } from './topbar.js';

const box = (left, right) => ({ left, right, width: right - left });

describe('sideBySide', () => {
  const bar = box(0, 400);

  it('takes parts side by side inside the bar', () => {
    expect(sideBySide(bar, [box(12, 190), box(202, 300), box(312, 388)])).toBe(true);
    expect(sideBySide(bar, [box(0, 200), box(200, 400)])).toBe(true);
  });

  it('refuses a part that lies over the one before it', () => {
    // The report: the context's button over search, search over the tenant.
    expect(sideBySide(bar, [box(12, 210), box(150, 300), box(312, 388)])).toBe(false);
    expect(sideBySide(bar, [box(12, 190), box(202, 330), box(312, 388)])).toBe(false);
  });

  it('refuses a part that leaves the bar', () => {
    expect(sideBySide(bar, [box(12, 190), box(202, 300), box(312, 420)])).toBe(false);
    expect(sideBySide(bar, [box(-8, 190)])).toBe(false);
  });

  it('refuses a part whose content spills out of its box', () => {
    // The namespace's button squeezed: its icons still as wide as they are.
    expect(sideBySide(bar, [{ ...box(12, 40), spills: true }, box(48, 80), box(88, 388)])).toBe(false);
  });

  it('leaves out a part that is not shown', () => {
    expect(sideBySide(bar, [null, box(0, 0), box(12, 190)])).toBe(true);
  });
});

describe('boxOf', () => {
  const el = (left, right, scrollWidth, clientWidth) => ({ getBoundingClientRect: () => box(left, right), scrollWidth, clientWidth });

  it('is the box, and whether its content spills out', () => {
    expect(boxOf(el(10, 60, 50, 50))).toEqual({ left: 10, right: 60, width: 50, spills: false });
    expect(boxOf(el(10, 40, 63, 30)).spills).toBe(true);
  });

  it('lets a pixel of rounding pass', () => {
    expect(boxOf(el(10, 60, 51, 50)).spills).toBe(false);
  });

  it('is nothing for no element', () => {
    expect(boxOf(null)).toBe(null);
  });
});

describe('fitOf', () => {
  it('keeps the fullest fit that fits', () => {
    expect(fitOf(() => true)).toBe('');
    expect(fitOf((f) => f !== '')).toBe('narrow');
    expect(fitOf((f) => f.startsWith('tight'))).toBe('tight');
  });

  it('tries them in order, the fullest first', () => {
    const tried = [];
    fitOf((f) => { tried.push(f); return false; });
    expect(tried).toEqual(FITS);
  });

  it('ends with the tiniest when none fits', () => {
    expect(fitOf(() => false)).toBe('tight tiny');
  });
});
