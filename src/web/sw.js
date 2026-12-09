// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The web build's service worker (thatch-backend docs/spec.md §10,
// docs/web.md): it keeps the app shell, so that Thatch starts and
// installs as an app. It caches the page, its hashed assets, the icons
// and the manifest, nothing else, and never touches /v1, /kube, /oidc or
// /plugin-frame: the account, the clusters, the sign-ins and the plugin
// frames always go to the network.
// vite.config.js (webShell) fills in the shell's files and a version made
// of them at build time.

const VERSION = '__THATCH_VERSION__';
const SHELL = __THATCH_SHELL__;
const CACHE = `thatch-shell-${VERSION}`;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((ks) => Promise.all(ks.filter((k) => k.startsWith('thatch-shell-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// Plugin frames (/plugin-frame) are not the app's pages: a frame's
// navigation is never answered with index.html, nor kept as it.
const NEVER = /^\/(v1|kube|oidc|plugin-frame)(\/|$)/;

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || NEVER.test(url.pathname)) return;

  // The page: the network first, so that a new version shows at once; the
  // kept one when offline. Every page of the app is index.html.
  if (req.mode === 'navigate' || url.pathname === '/index.html') {
    e.respondWith(fetch(req).then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('/index.html', copy)).catch(() => {});
      }
      return res;
    }).catch(() => caches.match('/index.html', { ignoreVary: true }).then((r) => r || Response.error())));
    return;
  }

  // Hashed assets, icons and the manifest: the kept copy first. A module
  // script asks with an Origin the install did not send, so Vary is not
  // matched: the file at a hashed path is the same for every origin.
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/') || url.pathname === '/manifest.webmanifest') {
    e.respondWith(caches.match(req, { ignoreVary: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
      }
      return res;
    })));
  }
});
