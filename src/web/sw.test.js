// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The service worker, run in a VM context with a cache and a network of
// the test's: what it keeps as the app's page, and what an offline start
// shows.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const ORIGIN = 'https://cloud.test';
const SOURCE = fs.readFileSync(path.resolve(__dirname, 'sw.js'), 'utf8')
  .replace('__THATCH_VERSION__', 'test').replace('__THATCH_SHELL__', JSON.stringify(['/', '/index.html']));

const APP = '<!doctype html><title>Thatch</title>';

function load(answers) {
  const kept = new Map();
  const net = { up: true };
  const listeners = {};
  const cache = {
    put: async (key, res) => { kept.set(typeof key === 'string' ? key : new URL(key.url).pathname, await res.text()); },
    addAll: async () => {},
  };
  const caches = {
    open: async () => cache,
    keys: async () => [],
    match: async (key) => {
      const k = typeof key === 'string' ? key : new URL(key.url).pathname;
      return kept.has(k) ? new Response(kept.get(k), { headers: { 'Content-Type': 'text/html' } }) : undefined;
    },
  };
  const fetch = async (req) => {
    if (!net.up) throw new TypeError('Failed to fetch');
    const [status, type, body] = answers[new URL(req.url).pathname] || [404, 'text/plain', 'not found'];
    const res = new Response(body, { status, headers: { 'Content-Type': type } });
    Object.defineProperty(res, 'type', { value: 'basic' });
    return res;
  };
  const self = { location: { origin: ORIGIN }, addEventListener: (t, f) => { listeners[t] = f; }, skipWaiting: () => {}, clients: { claim: () => {} } };
  vm.runInNewContext(SOURCE, { self, caches, fetch, Response, URL, Promise, console });
  const go = async (url, mode = 'navigate') => {
    let answer;
    listeners.fetch({ request: { method: 'GET', url: ORIGIN + url, mode }, respondWith: (p) => { answer = p; } });
    if (!answer) return null; // the network's alone
    const res = await answer;
    await new Promise((r) => setTimeout(r, 0));
    return res;
  };
  return { go, kept, net };
}

describe('the service worker', () => {
  const answers = {
    '/': [200, 'text/html; charset=utf-8', APP],
    '/account/confirm': [200, 'text/html', APP],
    '/healthz': [200, 'text/plain', 'ok'],
    '/sw.js': [200, 'text/javascript', 'self.x = 1'],
    '/manifest.webmanifest': [200, 'application/manifest+json', '{}'],
    '/icons/icon-512.png': [200, 'image/png', 'PNG'],
  };

  it('keeps the app\'s pages, and starts with them offline', async () => {
    const sw = load(answers);
    await sw.go('/?context=prod');
    await sw.go('/account/confirm');
    expect(sw.kept.get('/index.html')).toBe(APP);
    sw.net.up = false;
    expect(await (await sw.go('/')).text()).toBe(APP);
  });

  it('never keeps another address opened as a page as the app', async () => {
    const sw = load(answers);
    await sw.go('/');
    for (const p of ['/healthz', '/sw.js', '/manifest.webmanifest', '/icons/icon-512.png']) {
      expect(await sw.go(p)).toBe(null);
    }
    expect(sw.kept.get('/index.html')).toBe(APP);
    sw.net.up = false;
    expect(await (await sw.go('/')).text()).toBe(APP);
  });

  it('keeps no answer of an app page that is not HTML', async () => {
    const sw = load({ ...answers, '/': [200, 'text/plain', 'maintenance'] });
    await sw.go('/');
    expect(sw.kept.has('/index.html')).toBe(false);
  });

  it('leaves the account, the clusters and the sign-ins alone', async () => {
    const sw = load(answers);
    expect(await sw.go('/v1/me', 'cors')).toBe(null);
    expect(await sw.go('/kube/x/api', 'cors')).toBe(null);
    expect(await sw.go('/oidc/callback')).toBe(null);
  });
});
