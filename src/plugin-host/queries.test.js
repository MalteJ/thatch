// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A perspective's queries: kept a little after their last reader, then
// ended; a list still read then is aborted, and that is no error.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const lists = []; // { path, signal, resolve, reject }
vi.mock('../kube.js', () => ({
  aborted: (e) => !!e && e.name === 'AbortError',
  pathOf: () => '',
  kube: {
    list: (path, opts) => new Promise((resolve, reject) => {
      lists.push({ path, signal: opts.signal, resolve, reject });
      opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }),
    watch: () => () => {},
  },
}));

const { LINGER, subscribe } = await import('./ui/queries.js');

describe('a perspective query', () => {
  beforeEach(() => { lists.length = 0; vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('aborts its list when no one reads it any more, and shows no error', async () => {
    const seen = [];
    const off = subscribe('/api/v1/pods?a', '/api/v1/pods', {}, (s) => seen.push(s));
    expect(lists).toHaveLength(1);
    off();
    expect(lists[0].signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(LINGER);
    expect(lists[0].signal.aborted).toBe(true);
    await vi.runAllTimersAsync();
    expect(seen.every((s) => s.err === null)).toBe(true);
  });

  it('shows no error for a list aborted while it is still read', async () => {
    const seen = [];
    const off = subscribe('/api/v1/pods?c', '/api/v1/pods', {}, (s) => seen.push(s));
    lists[0].reject(new DOMException('aborted', 'AbortError'));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.every((s) => s.err === null)).toBe(true);
    // Any other failure is shown.
    off();
    await vi.advanceTimersByTimeAsync(LINGER);
    const seen2 = [];
    subscribe('/api/v1/pods?d', '/api/v1/pods', {}, (s) => seen2.push(s));
    lists[1].reject(Object.assign(new Error('forbidden'), { status: 403 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(seen2.at(-1).err).toMatchObject({ status: 403 });
  });

  it('is read once by a page that comes back within the linger', async () => {
    const off = subscribe('/api/v1/pods?b', '/api/v1/pods', {}, () => {});
    off();
    await vi.advanceTimersByTimeAsync(LINGER - 500);
    const seen = [];
    const off2 = subscribe('/api/v1/pods?b', '/api/v1/pods', {}, (s) => seen.push(s));
    expect(lists).toHaveLength(1);
    lists[0].resolve(Object.assign([{ metadata: { uid: 'u1', name: 'p' } }], { resourceVersion: '7' }));
    await vi.advanceTimersByTimeAsync(LINGER);
    expect(lists[0].signal.aborted).toBe(false);
    expect(seen.at(-1).items).toHaveLength(1);
    off2();
  });

  it('lingers 3 s', () => {
    expect(LINGER).toBe(3000);
  });
});
