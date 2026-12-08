// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrast, failures, luminance, mix, rgb, tokens } from './palette.js';

const CSS = fs.readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

describe('the palette\'s arithmetic', () => {
  it('reads colours', () => {
    expect(rgb('#ff8000')).toEqual([255, 128, 0]);
    expect(rgb('#fff')).toEqual([255, 255, 255]);
    expect(() => rgb('rgb(0 0 0)')).toThrow(/not a colour/);
  });

  it('measures contrast as WCAG 2 does', () => {
    expect(luminance('#000000')).toBe(0);
    expect(luminance('#ffffff')).toBeCloseTo(1);
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
    expect(contrast('#ffffff', '#777777')).toBe(contrast('#777777', '#ffffff'));
  });

  it('mixes as color-mix in srgb does', () => {
    expect(mix('#ffffff', '#000000', 0.5)).toBe('#808080');
    expect(mix('#ff0000', '#0000ff', 1)).toBe('#ff0000');
    expect(mix('#ff0000', '#0000ff', 0)).toBe('#0000ff');
  });

  it('reads a theme\'s tokens, the light one over the dark, with var() resolved', () => {
    const css = ':root { --a: #111111; --b: var(--a); --c: #333333; } :root[data-theme="light"] { --a: #eeeeee; }';
    expect(tokens(css, 'dark')).toEqual({ a: '#111111', b: '#111111', c: '#333333' });
    expect(tokens(css, 'light')).toEqual({ a: '#eeeeee', b: '#eeeeee', c: '#333333' });
  });

  it('finds the pairs below a contrast', () => {
    const t = { text: '#000000', muted: '#000000', faint: '#cccccc', accent: '#000000', ok: '#000000', warn: '#000000', danger: '#000000',
      sleep: '#000000', os: '#000000', net: '#000000', sky: '#000000', 'y-lit': '#000000', 'accent-ink': '#ffffff',
      chrome: '#ffffff', bg0: '#ffffff', panel: '#ffffff', panel2: '#ffffff' };
    expect(failures(t)).toEqual(['faint on chrome: 1.61', 'faint on bg0: 1.61', 'faint on panel: 1.61', 'faint on panel2: 1.61']);
  });
});

describe('Thatch\'s palette', () => {
  for (const theme of ['dark', 'light']) {
    it(`reads at 4.5:1 or more in the ${theme} theme`, () => {
      const t = tokens(CSS, theme);
      expect(failures(t)).toEqual([]);
    });
  }
});
