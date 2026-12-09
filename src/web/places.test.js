// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { forgetPlaces, leaving } from './places.js';

function storage(init) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
    keys: () => [...m.keys()],
  };
}

describe('the contexts\' places in this browser', () => {
  it('go when the account does', () => {
    const s = storage({
      'thatch:prod-payments:route': '"#/secrets/billing/db-credentials"',
      'thatch:prod-payments:typed-namespaces': '["billing"]',
      'thatch:dev:flows': '[]',
      'thatch-theme': 'dark',
      'thatch-account-email': 'a@example.org',
    });
    forgetPlaces(s);
    expect(s.keys()).toEqual(['thatch-theme', 'thatch-account-email']);
  });

  it('go at a sign-out, and when another account signs in; not while offline or locked', () => {
    const a = { state: 'ready', email: 'a@example.org' };
    expect(leaving(a, { state: 'signedOut', email: null })).toBe(true);
    expect(leaving(null, { state: 'signedOut', email: null })).toBe(true);
    expect(leaving(a, { state: 'ready', email: 'b@example.org' })).toBe(true);
    expect(leaving(a, { state: 'locked', email: 'b@example.org' })).toBe(true);
    expect(leaving(a, { ...a, syncing: true })).toBe(false);
    expect(leaving(a, { state: 'locked', email: 'a@example.org' })).toBe(false);
    expect(leaving(null, { state: 'offline', email: 'a@example.org' })).toBe(false);
  });
});
