// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// devPlugins serves, in dev only, GET /__dev/plugins: the Thatch plugins in
// the directories that THATCH_DEV_PLUGINS names (a path list), as
// [{ id, version, enabled, manifest }], each its thatch-plugin.json.
// src/devbridge.js reads it for thatch.plugins(); Thatch bundles none.
function devPlugins() {
  const read = () => (process.env.THATCH_DEV_PLUGINS || '').split(path.delimiter).filter(Boolean).flatMap((dir) => {
    const file = path.resolve(dir, 'thatch-plugin.json');
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      return [{ id: manifest.id, version: manifest.version, enabled: true, manifest }];
    } catch (e) {
      console.warn(`THATCH_DEV_PLUGINS: ${file}: ${e.message}`);
      return [];
    }
  });
  return {
    name: 'thatch-dev-plugins',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__dev/plugins', (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(read()));
      });
    },
  };
}

// The window's code. `npm run build` puts it into dist/, which Tauri
// bundles (src-tauri/tauri.conf.json, frontendDist). `npm run dev` serves it
// on :5173, for `tauri dev` and for a plain browser: outside Tauri it reads
// the cluster through /kube, which goes to a `kubectl proxy` on :8001
// (src/transport.js, src/devbridge.js).
export default defineConfig({
  plugins: [react(), devPlugins()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/kube': { target: 'http://127.0.0.1:8001', rewrite: (p) => p.replace(/^\/kube/, ''), ws: true } },
  },
  build: { outDir: 'dist', emptyOutDir: true, target: ['es2022', 'chrome120', 'safari16'] },
  test: { environment: 'node', include: ['src/**/*.test.js'] },
});
