// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { iconsOf, isSvg, isSvgPath, MAX_ICON, svgOf, svgUrl } from './svgicon.js';
import { load } from './plugins.js';
import { perspectivesOf, switcherItems } from './plugin-host/perspectives.js';
import { parseIndex } from './marketplace.js';
import { browser } from './test-render.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';

const persp = (id, icon) => ({ id, title: id, icon, home: { widgets: [{ widget: 'text', text: 'Hi' }] }, sidebar: [{ items: [{ id: 'home', label: 'Overview', home: true }] }] });
const manifest = (more = {}) => ({
  id: 'acme.garden', name: 'Garden', version: '1.0.0', publisher: 'acme', engines: { thatch: '>=0.4.3' },
  activation: { apiGroups: ['core.gardener.cloud'] },
  contributions: { perspectives: [persp('garden', 'globe')] },
  ...more,
});

describe('plugin icons', () => {
  it('names a file of the package only by a safe path to an .svg', () => {
    expect(isSvgPath('icon.svg')).toBe(true);
    expect(isSvgPath('icons/garden.svg')).toBe(true);
    for (const bad of ['globe', '../icon.svg', '/icon.svg', 'a//b.svg', 'a b.svg', 'icon.png', 7]) expect(isSvgPath(bad)).toBe(false);
  });

  it('takes an SVG of at most 64 KB', () => {
    expect(isSvg(SVG)).toBe(true);
    expect(isSvg('<?xml version="1.0"?>\n' + SVG)).toBe(true);
    expect(isSvg('<html></html>')).toBe(false);
    expect(isSvg('<svg>' + ' '.repeat(MAX_ICON) + '</svg>')).toBe(false);
    expect(svgUrl(SVG)).toMatch(/^data:image\/svg\+xml;charset=utf-8,%3Csvg/);
  });

  it('keeps the sound SVGs the backend lists', () => {
    expect(iconsOf({ 'icon.svg': SVG, '../x.svg': SVG, 'bad.svg': '<p>' })).toEqual({ 'icon.svg': SVG });
    expect(iconsOf(null)).toEqual({});
    expect(svgOf('icon.svg', { 'icon.svg': SVG })).toBe(SVG);
    expect(svgOf('globe', { 'icon.svg': SVG })).toBe(null);
  });

  it("gives a plugin's icon to its perspectives, unless one has its own", () => {
    const own = '<svg id="own"></svg>';
    const m = manifest({ icon: 'icon.svg' });
    m.contributions.perspectives.push(persp('b', 'b.svg'));
    const [p] = load([{ id: m.id, version: '1.0.0', enabled: true, manifest: m, granted: {}, icons: { 'icon.svg': SVG, 'b.svg': own } }], () => {}, '0.4.3');
    expect(p.problems).toEqual([]);
    expect(p.icon).toBe(SVG);
    const items = switcherItems(perspectivesOf([p]));
    expect(items.map((i) => i.svg)).toEqual([undefined, SVG, own]);
    expect(items[1].icon).toBe('globe'); // the named one stays, for a Thatch before 0.4.3
  });

  it('refuses an icon that is not an SVG of the package', () => {
    const [p] = load([{ id: 'acme.garden', version: '1.0.0', enabled: true, manifest: manifest({ icon: 'https://example.com/x.svg' }) }], () => {}, '0.4.3');
    expect(p.problems).toContain('icon is not the path of an .svg file of the package');
  });

  it("reads a marketplace entry's icon", () => {
    const idx = parseIndex({ schema: 1, plugins: [
      { id: 'acme.a', name: 'A', icon: SVG, versions: [] },
      { id: 'acme.b', name: 'B', icon: '<script>alert(1)</script>', versions: [] },
    ] });
    expect(idx.plugins.map((e) => e.icon)).toEqual([SVG, null]);
  });

  it('shows an SVG as an image, never inline', async () => {
    const { html } = await browser();
    const { Glyph } = await import('./Icon.jsx');
    const out = html(Glyph, { svg: '<svg onload="x()"></svg>', size: 20 });
    expect(out).toMatch(/^<img class="glyph " src="data:image\/svg\+xml;charset=utf-8,%3Csvg%20onload/);
    expect(out).not.toContain('<svg onload');
    expect(html(Glyph, { name: 'globe' })).toContain('<svg');
  });
});
