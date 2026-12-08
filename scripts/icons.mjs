// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Renders Thatch's mark, build/icon.svg, into the app's icons:
// - build/icon-1024.png, the mark at 1024 px, from which
// - `tauri icon` makes src-tauri/icons/: the PNGs for Linux and the
//   window, icon.ico for Windows (16 to 256) and icon.icns;
// - src-tauri/icons/icon.icns is then made again here, with the margin
//   that macOS's icons have around their tile, which `tauri icon` does
//   not add;
// - docs/site/icon.svg, the site's copy of the mark.
// The Windows Store logos and the mobile icons that `tauri icon` also
// makes are removed: Thatch has no MSIX, Android or iOS build.
// The files it writes are checked in; run it again when the mark changes:
//
//   npm run icons

import { spawnSync } from 'node:child_process';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const root = fileURLToPath(new URL('../', import.meta.url));
const build = root + 'build/';
const icons = root + 'src-tauri/icons/';
const site = root + 'docs/site/';
const svg = await readFile(build + 'icon.svg', 'utf8');

// macOS draws an app icon's tile at 824 of 1024 px, centred: the mark's
// tile (2..62 of its 64 units) is widened to that by a larger viewBox.
const view = 60 * (1024 / 824);
const macSvg = svg.replace(/viewBox="[^"]*"/, `viewBox="${32 - view / 2} ${32 - view / 2} ${view} ${view}"`);

const png = (size, source = svg) =>
  new Resvg(source, { fitTo: { mode: 'width', value: size }, background: 'rgba(0,0,0,0)' })
    .render()
    .asPng();

// An ICNS file: 'icns' and the file's length, then per image its type, its
// length with this 8-byte head, and a PNG (big-endian throughout).
function icns(images) {
  const chunks = images.map(({ type, data }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32BE(8 + data.length, 4);
    return Buffer.concat([head, data]);
  });
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'ascii');
  head.writeUInt32BE(8 + chunks.reduce((n, c) => n + c.length, 0), 4);
  return Buffer.concat([head, ...chunks]);
}

const macTypes = [
  ['icp4', 16], ['icp5', 32], ['ic11', 32], ['ic12', 64],
  ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512],
  ['ic09', 512], ['ic10', 1024],
];

await writeFile(build + 'icon-1024.png', png(1024));

const tauri = spawnSync('npx', ['tauri', 'icon', build + 'icon-1024.png', '-o', icons], {
  cwd: root,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (tauri.status !== 0) {
  console.error('`tauri icon` failed');
  process.exit(tauri.status ?? 1);
}

for (const name of await readdir(icons)) {
  if (/^(Square\d+x\d+Logo|StoreLogo)\.png$/.test(name) || name === 'android' || name === 'ios') {
    await rm(icons + name, { recursive: true, force: true });
  }
}

await writeFile(icons + 'icon.icns', icns(macTypes.map(([type, size]) => ({ type, data: png(size, macSvg) }))));
await writeFile(site + 'icon.svg', svg);

console.log(`build/icon-1024.png, docs/site/icon.svg, src-tauri/icons/: ${(await readdir(icons)).join(', ')}`);
