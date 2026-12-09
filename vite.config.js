// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { declared as skillsOf, frontmatter, problems as skillProblems } from './src/plugin-host/skills.js';
import { isSvg, isSvgPath } from './src/svgicon.js';

const FRAME = path.resolve('crates/thatch-plugins/frame');
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };

// frameCsp is a plugin frame's content security policy, as the backend's
// (crates/thatch-plugins, protocol.rs), for the dev server's origin.
const frameCsp = (o, id) => {
  const own = id ? ` ${o}/${id}/` : '';
  return `default-src 'none'; script-src ${o}/_host/${own}; style-src ${o}/_host/${own} 'unsafe-inline'; img-src${own || " 'none'"} data: blob:; `
    + `font-src ${o}/_host/${own} data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts`;
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// skillFiles are the files of a dev plugin's skills, as the backend sees
// a package's at install (skills.js checks them the same way).
function skillFiles(dir, manifest) {
  const out = [];
  const walk = (abs, rel) => {
    let es = [];
    try { es = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(abs, e.name), r);
      else if (e.isFile()) {
        const p = path.join(abs, e.name);
        out.push({ path: r, mode: fs.statSync(p).mode & 0o777, bytes: [...fs.readFileSync(p)] });
      }
    }
  };
  for (const s of skillsOf(manifest)) walk(path.resolve(dir, s.path), s.path);
  return out;
}

// iconFiles are the SVGs a dev plugin's manifest names as icons, by path,
// as the backend reads them (crates/thatch-plugins/src/icons.rs).
function iconFiles(dir, manifest) {
  const persp = (manifest.contributions && manifest.contributions.perspectives) || [];
  const out = {};
  for (const p of [manifest.icon, ...persp.map((s) => s && s.icon)]) {
    if (!isSvgPath(p) || out[p]) continue;
    try {
      const t = fs.readFileSync(path.resolve(dir, p), 'utf8');
      if (isSvg(t)) out[p] = t;
    } catch { /* left out, as the backend does */ }
  }
  return out;
}

// devPlugins serves, in dev only, GET /__dev/plugins: the Thatch plugins in
// the directories that THATCH_DEV_PLUGINS names (a path list), as
// [{ id, version, enabled, manifest }], each its thatch-plugin.json.
// src/devbridge.js reads it for thatch.plugins(); Thatch bundles none.
// It serves their files as the backend's thatch-plugin: protocol does,
// at the dev server's origin: /_host/… (the frame's API and styles),
// /<id>/.thatch-frame.html (a frame's page) and /<id>/… (its files).
function devPlugins() {
  const read = () => (process.env.THATCH_DEV_PLUGINS || '').split(path.delimiter).filter(Boolean).flatMap((dir) => {
    const file = path.resolve(dir, 'thatch-plugin.json');
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      return [{ id: manifest.id, version: manifest.version, enabled: true, manifest, dir: path.resolve(dir), skillProblems: skillProblems(manifest, skillFiles(dir, manifest)),
        icons: iconFiles(dir, manifest) }];
    } catch (e) {
      console.warn(`THATCH_DEV_PLUGINS: ${file}: ${e.message}`);
      return [];
    }
  });
  const send = (res, status, type, body, origin, id) => {
    res.statusCode = status;
    res.setHeader('Content-Type', type);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', frameCsp(origin, id));
    res.end(body);
  };
  return {
    name: 'thatch-dev-plugins',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__dev/skills', (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(read().filter((p) => !p.skillProblems.length).flatMap((p) => skillsOf(p.manifest).map((s) => {
          const files = skillFiles(p.dir, { contributions: { skills: [s] } })
            .map((f) => ({ path: f.path.slice(s.path.length + 1), text: Buffer.from(f.bytes).toString('utf8') }))
            .sort((a, b) => (a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path < b.path ? -1 : 1));
          const fm = files[0] && files[0].path === 'SKILL.md' ? frontmatter(files[0].text) : null;
          return { plugin: p.id, id: s.id, name: fm ? fm.name : s.id, description: fm ? fm.description : '', dir: path.resolve(p.dir, s.path), files };
        }))));
      });
      server.middlewares.use('/__dev/plugins', (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(read().map(({ dir, ...p }) => p)));
      });
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url, 'http://x');
        const origin = `http://${req.headers.host}`;
        const segs = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
        if (segs[0] === '_host' && segs.length === 2) {
          const f = { 'plugin-api.js': 'plugin-api.js', 'frame.css': 'frame.css' }[segs[1]];
          if (!f) return send(res, 404, 'text/plain', 'not found', origin);
          return send(res, 200, TYPES[path.extname(f)], fs.readFileSync(path.join(FRAME, f)), origin);
        }
        const p = segs.length >= 2 && read().find((x) => x.id === segs[0]);
        if (!p) return next();
        if (segs[1] === '.thatch-frame.html') {
          if (!p.manifest.main) return send(res, 404, 'text/plain', 'the plugin has no code', origin, p.id);
          return send(res, 200, 'text/html; charset=utf-8', '<!doctype html><html><head><meta charset="utf-8">'
            + `<meta name="thatch-main" content="/${esc(p.id)}/${esc(p.manifest.main)}"><link rel="stylesheet" href="/_host/frame.css"></head>`
            + '<body><div id="thatch-root"></div><script type="module" src="/_host/plugin-api.js"></script></body></html>', origin, p.id);
        }
        const rel = segs.slice(1).join('/');
        const file = path.resolve(p.dir, rel);
        if (segs.some((s) => s === '..' || s.startsWith('.')) || !file.startsWith(p.dir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
          return send(res, 404, 'text/plain', 'not found', origin, p.id);
        }
        return send(res, 200, TYPES[path.extname(file)] || 'application/octet-stream', fs.readFileSync(file), origin, p.id);
      });
    },
  };
}

// The window's code. `npm run build` puts it into dist/, which Tauri
// bundles (src-tauri/tauri.conf.json, frontendDist). `npm run dev` serves it
// on :5173, for `tauri dev` and for a plain browser: outside Tauri it reads
// the cluster through /kube, which goes to a `kubectl proxy` on :8001
// (src/transport.js, src/devbridge.js).
// devMarketplace serves, in dev only, the marketplace's index and its
// packages, as the backend fetches them (src-tauri, marketplace.rs):
// GET /__dev/marketplace/index.json is the catalogue's built index
// (../thatch-plugins/site/index.json, from node scripts/build-index.mjs
// there), else src/test-fixtures/marketplace-index.json; GET
// /__dev/marketplace/packages/<file>.thatch is a package built in a
// plugin's directory (../thatch-plugin-*/dist, or THATCH_DEV_PACKAGES).
function devMarketplace() {
  const root = path.dirname(fileURLToPath(import.meta.url));
  const indexes = [path.resolve(root, '../thatch-plugins/site/index.json'), path.resolve(root, 'src/test-fixtures/marketplace-index.json')];
  const dists = () => (process.env.THATCH_DEV_PACKAGES || '').split(path.delimiter).filter(Boolean)
    .concat(fs.readdirSync(path.resolve(root, '..')).filter((d) => d.startsWith('thatch-plugin-')).map((d) => path.resolve(root, '..', d, 'dist')));
  return {
    name: 'thatch-dev-marketplace',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/__dev/marketplace/', (req, res) => {
        const name = decodeURIComponent(new URL(req.url, 'http://x').pathname.replace(/^\//, ''));
        res.setHeader('Cache-Control', 'no-store');
        if (name === 'index.json') {
          const f = indexes.find((x) => fs.existsSync(x));
          res.setHeader('Content-Type', 'application/json');
          return res.end(fs.readFileSync(f));
        }
        const m = /^packages\/([a-z0-9-]+\.[a-z0-9-]+-[0-9A-Za-z.+-]+\.thatch)$/.exec(name);
        const f = m && dists().map((d) => path.join(d, m[1])).find((x) => fs.existsSync(x));
        if (!f) { res.statusCode = 404; return res.end('no such package'); }
        res.setHeader('Content-Type', 'application/octet-stream');
        return res.end(fs.readFileSync(f));
      });
    },
  };
}

const desktop = {
  plugins: [react(), devPlugins(), devMarketplace()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: { '/kube': { target: process.env.THATCH_KUBE_PROXY || 'http://127.0.0.1:8001', rewrite: (p) => p.replace(/^\/kube/, ''), ws: true } },
  },
  build: { outDir: 'dist', emptyOutDir: true, target: ['es2022', 'chrome120', 'safari16'] },
  test: { environment: 'node', include: ['src/**/*.test.js'] },
};

// webShell writes, at build time, the service worker of the web build
// (src/web/sw.js) with the app shell's files and a version made of their
// names: the page, its hashed assets, the icons and the manifest.
function webShell() {
  const pub = path.resolve('src/web/public');
  const walk = (dir, rel = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? walk(path.join(dir, e.name), `${rel}/${e.name}`) : [`${rel}/${e.name}`]));
  return {
    name: 'thatch-web-shell',
    apply: 'build',
    generateBundle(_, bundle) {
      const files = ['/', '/index.html', ...Object.keys(bundle).filter((f) => f !== 'index.html' && !f.endsWith('.map') && !f.startsWith('plugin-frame/')).map((f) => '/' + f),
        ...walk(pub).filter((f) => f !== '/sw.js')].sort();
      const version = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 16);
      const sw = fs.readFileSync(path.resolve('src/web/sw.js'), 'utf8')
        .replace('__THATCH_VERSION__', version).replace('__THATCH_SHELL__', JSON.stringify(files));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: sw });
    },
  };
}

// webFrame gives the browser's plugin frames the host's files
// (crates/thatch-plugins/frame), which the server serves at
// /plugin-frame/_host/ (thatch-backend src/plugins.rs): the build writes
// them to dist-web/plugin-frame/_host/, the dev server serves them there
// itself, with a frame's policy; the rest of /plugin-frame goes to the
// server (below).
function webFrame() {
  const files = { 'plugin-api.js': 'text/javascript; charset=utf-8', 'frame.css': 'text/css; charset=utf-8' };
  return {
    name: 'thatch-web-frame',
    generateBundle() {
      for (const f of Object.keys(files)) this.emitFile({ type: 'asset', fileName: `plugin-frame/_host/${f}`, source: fs.readFileSync(path.join(FRAME, f), 'utf8') });
    },
    configureServer(server) {
      server.middlewares.use('/plugin-frame/_host/', (req, res) => {
        const f = new URL(req.url, 'http://x').pathname.replace(/^\//, '');
        const host = `http://${req.headers.host}/plugin-frame/_host/`;
        res.setHeader('Content-Security-Policy', `default-src 'none'; script-src ${host}; style-src ${host} 'unsafe-inline'; `
          + "connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; sandbox allow-scripts");
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-cache');
        if (!files[f]) { res.statusCode = 404; return res.end('not found'); }
        res.setHeader('Content-Type', files[f]);
        return res.end(fs.readFileSync(path.join(FRAME, f)));
      });
    },
  };
}

// The web build (docs/web.md): `npm run build:web` puts the page the
// server serves (THATCH_WEB_DIR) into dist-web/: src/web/index.html, its
// assets, the vault worker, the service worker, the manifest and icons.
// `npm run dev:web` serves it on :5174 against a thatch-backend that runs
// on THATCH_BACKEND_URL (http://127.0.0.1:8080): /v1, /kube (with
// WebSockets), /oidc and /plugin-frame go there, except /oidc/callback,
// which is this page's, and /plugin-frame/_host/ (webFrame). import.meta.env.MODE is 'web': bridge.js and transport.js pick
// the browser's.
const backend = process.env.THATCH_BACKEND_URL || 'http://127.0.0.1:8080';
const web = {
  root: path.resolve('src/web'),
  publicDir: path.resolve('src/web/public'),
  envDir: path.resolve('.'),
  base: '/',
  plugins: [react(), webShell(), webFrame()],
  worker: { format: 'es' },
  server: {
    port: 5174,
    strictPort: true,
    // Patterns, not prefixes: a prefix /kube would take the module
    // /kubeconfig.js too.
    proxy: {
      '^/v1(/|$)': { target: backend, changeOrigin: false },
      '^/plugin-frame/': { target: backend, changeOrigin: false },
      '^/kube/': { target: backend, changeOrigin: false, ws: true },
      '^/oidc(/|$)': { target: backend, changeOrigin: false, bypass: (req) => (req.url.startsWith('/oidc/callback') ? '/index.html' : undefined) },
    },
  },
  preview: { port: 5174, strictPort: true },
  build: { outDir: path.resolve('dist-web'), emptyOutDir: true, target: ['es2022', 'chrome120', 'safari16'] },
};

export default defineConfig(({ mode }) => (mode === 'web' ? web : desktop));
