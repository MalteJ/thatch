// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Renders Thatch's mark, build/icon.svg, into the web build's icons
// (src/web/public/icons/, for the manifest and the page):
// - icon-192.png, icon-512.png: the mark as it is (purpose "any");
// - maskable-192.png, maskable-512.png: the hull to the edges and the
//   roof inside the safe zone (the middle 80 %), which Android cuts to its
//   launcher's shape;
// - apple-touch-icon.png (180 px): the same, which iOS rounds itself;
// - icon.svg: the mark, for the tab.
// The files it writes are checked in; run it again when the mark changes:
//
//   npm run icons:web

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const out = root + 'src/web/public/icons/';
const svg = await readFile(root + 'build/icon.svg', 'utf8');

// The roof and the sky: the mark without its tile.
const strokes = svg.slice(svg.indexOf('<g '), svg.lastIndexOf('</g>') + 4);
const hull = /<rect[^>]*fill="(#[0-9a-f]{6})"/i.exec(svg)[1];

// full is the mark on a full-bleed hull, its strokes scaled about their
// middle (32, 31): at 0.8 the farthest end of the roof stays inside the
// safe zone's circle (radius 25.6 of 64).
const full = (scale) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <rect width="64" height="64" fill="${hull}"/>
  <g transform="translate(32 31) scale(${scale}) translate(-32 -31)">${strokes}</g>
</svg>`;

const png = (source, size) => new Resvg(source, { fitTo: { mode: 'width', value: size }, background: 'rgba(0,0,0,0)' }).render().asPng();

await mkdir(out, { recursive: true });
await writeFile(out + 'icon-192.png', png(svg, 192));
await writeFile(out + 'icon-512.png', png(svg, 512));
await writeFile(out + 'maskable-192.png', png(full(0.8), 192));
await writeFile(out + 'maskable-512.png', png(full(0.8), 512));
await writeFile(out + 'apple-touch-icon.png', png(full(0.9), 180));
await writeFile(out + 'icon.svg', svg);
console.log('wrote', out);
