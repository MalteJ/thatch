// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Render tests in Node, without a browser: browser() puts what the
// window's modules read when they load (location, navigator, localStorage,
// window, document) on globalThis, then a test imports its components and
// html() renders them to markup with react-dom/server. That runs each
// component's render, where a manifest of an unexpected shape throws;
// effects do not run.
//
//   const { html } = await browser();
//   const { GrantDialog } = await import('./plugin-host/ui/PluginSettings.jsx');
//   expect(html(GrantDialog, { manifest, onGrant, onCancel })).toContain('Install');

import React from 'react';

function storage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}

const define = (k, v) => { if (globalThis[k] === undefined) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); };

// browser installs the stubs (once; what Node has already is kept) and
// gives html(Component | element, props) → markup.
export async function browser({ url = 'http://localhost:5173/?start' } = {}) {
  const listeners = { addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; } };
  define('location', Object.assign(new URL(url), { assign() {}, reload() {}, replace() {} }));
  define('navigator', { userAgent: 'Node (render test)', language: 'en', clipboard: { writeText: async () => {} } });
  define('localStorage', storage());
  define('sessionStorage', storage());
  define('window', globalThis);
  for (const [k, f] of Object.entries(listeners)) if (typeof globalThis[k] !== 'function') globalThis[k] = f;
  define('open', () => null);
  define('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  define('document', { ...listeners, documentElement: { dataset: {}, style: {}, classList: { add() {}, remove() {}, toggle() {} } }, querySelector: () => null, body: {} });
  const { renderToStaticMarkup } = await import('react-dom/server');
  const html = (c, props = {}) => renderToStaticMarkup(React.isValidElement(c) ? c : React.createElement(c, props));
  return { html };
}

// text is markup without its tags, its entities read, for toContain.
export const text = (markup) => markup.replace(/<[^>]+>/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();
