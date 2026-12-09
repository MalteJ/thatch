// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { makeDevAccount } from './devaccount.js';

// The dev account keeps its "server" in localStorage.
function storage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

describe('the dev bridge\'s account', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    globalThis.localStorage = storage();
  });

  const make = (q = '', sources = {}) => {
    const emitted = [];
    const acc = makeDevAccount(new URLSearchParams(q), {
      emitContexts: () => emitted.push(1),
      takeSource: (id) => sources[id] || null,
    });
    return { acc, emitted };
  };
  const settle = async (p) => { const r = p; await vi.runAllTimersAsync(); return r; };

  it('signs up, in, syncs, uploads, deletes and signs out', async () => {
    const { acc, emitted } = make('', { 'pasted:1': { label: 'prod', contexts: [{ name: 'prod-eu', server: 'https://p.example', user: 'u' }] } });
    const seen = [];
    acc.api.onStatus((s) => seen.push(s.state));
    expect((await acc.api.status()).state).toBe('signedOut');
    await settle(acc.api.signUp('Ada@Example.org', 'pw'));
    const refused = expect(acc.api.signIn('ada@example.org', 'nope')).rejects.toThrow('The address or the password is wrong.');
    await vi.runAllTimersAsync();
    await refused;
    const st = await settle(acc.api.signIn('ada@example.org', 'pw'));
    expect(st).toMatchObject({ state: 'ready', email: 'ada@example.org', items: 0, canChangeServer: false, error: null });
    expect(st.lastSync).toMatch(/Z$/);
    expect(seen).toContain('ready');

    const up = await settle(acc.api.upload('pasted:1'));
    expect(up.items).toBe(1);
    expect(acc.sources()).toMatchObject([{ kind: 'account', label: 'prod', contexts: 1 }]);
    expect(acc.contexts({ 'prod-eu': { readOnly: true } })).toMatchObject([{ name: 'prod-eu', readOnly: true }]);
    expect(emitted.length).toBeGreaterThan(0);

    expect((await settle(acc.api.sessions())).filter((s) => s.current)).toHaveLength(1);
    acc.remove(acc.sources()[0].id);
    expect(acc.sources()).toEqual([]);

    await acc.api.signOut();
    expect((await acc.api.status()).state).toBe('signedOut');
    expect(acc.contexts({})).toEqual([]);
  });

  it('starts locked when asked, and checks the server', async () => {
    const first = make();
    await settle(first.acc.api.signIn('dev@example.org', 'dev'));
    const { acc } = make('account=locked');
    expect((await acc.api.status()).state).toBe('locked');
    await expect(acc.api.sessions()).rejects.toThrow('locked');
    expect((await settle(acc.api.unlock('dev'))).state).toBe('ready');
    await expect(acc.api.setServer('https://own.example')).rejects.toThrow('Sign out first');
    await acc.api.signOut();
    await expect(acc.api.setServer('http://own.example')).rejects.toThrow('https');
    expect((await acc.api.setServer('https://own.example/')).server).toBe('https://own.example');
  });
});
