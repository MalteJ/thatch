// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A view that goes away aborts the lists and Tables it still waits for,
// and an aborted request is no error: each hook's effect is run, then its
// cleanup, as React would on unmount. React's hooks are stood in for here
// (the tests run without a DOM); kube's requests wait until aborted.

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { browser } from '../test-render.js';

const hooks = { effects: [], sets: [], context: null, preset: [] };
vi.mock('react', async (orig) => {
  const R = await orig();
  const fake = {
    // preset gives the first states, in the order the hook asks for them.
    useState: (init) => [hooks.preset.length ? hooks.preset.shift() : typeof init === 'function' ? init() : init, (v) => hooks.sets.push(v)],
    useEffect: (fn) => { hooks.effects.push(fn); },
    useMemo: (f) => f(),
    useCallback: (f) => f,
    useRef: (v) => ({ current: v }),
    useContext: () => hooks.context,
  };
  return { ...R, ...fake, default: { ...R, ...fake } };
});

const asked = []; // { what, path, signal }
const waiting = (what) => (path, opts = {}) => new Promise((resolve, reject) => {
  asked.push({ what, path, signal: opts.signal });
  if (opts.signal) opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
});
vi.mock('../kube.js', async (orig) => {
  const m = await orig();
  return { ...m, kube: { ...m.kube, list: waiting('list'), table: waiting('table'), get: waiting('get'), watch: () => () => {} } };
});

const POD = { group: '', version: 'v1', kind: 'Pod', resource: 'pods', namespaced: true };
const EVENT = { group: '', version: 'v1', kind: 'Event', resource: 'events', namespaced: true };
const pod = { metadata: { uid: 'u1', name: 'p', namespace: 'feos', resourceVersion: '7' } };

let mods;
beforeAll(async () => {
  await browser({ url: 'http://localhost:5173/?context=garden' });
  mods = {
    list: await import('./ListView.jsx'),
    events: await import('./Events.jsx'),
    object: await import('./ObjectPage.jsx'),
    objects: await import('../plugin-host/ui/objects.js'),
    page: await import('../plugin-host/ui/page.jsx'),
  };
});

beforeEach(() => {
  hooks.effects.length = 0;
  hooks.sets.length = 0;
  hooks.context = { kinds: [POD, EVENT], plugins: [], ns: 'feos' };
  hooks.preset = [];
  asked.length = 0;
});

// mounted runs a hook and its effects; unmount runs their cleanups and
// lets the aborted requests settle.
async function mounted(hook) {
  hook();
  const cleanups = hooks.effects.map((f) => f()).filter((c) => typeof c === 'function');
  await Promise.resolve();
  return async () => {
    for (const c of cleanups) c();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
}

// errorSet says whether a state that was set carries an error, as each
// hook keeps it: a state's err, or a message (useObjectEvents' setErr).
const errorSet = () => hooks.sets.some((v) => {
  const s = typeof v === 'function' ? v({}) : v;
  return (s && typeof s === 'object' && 'err' in s && s.err) || typeof s === 'string' || s instanceof Error;
});

const cases = [
  ['ListView useTable', () => mods.list.useTable(POD, 'feos', ''), 'table'],
  ['Events useObjectEvents', () => mods.events.useObjectEvents(POD, pod), 'list'],
  ['ObjectPage useObject', () => mods.object.useObject(POD, 'feos', 'p'), 'get'],
  ['objects useObjects', () => mods.objects.useObjects({ group: '', kind: 'Pod' }, 'feos'), 'list'],
  ['objects useTableRows', () => mods.objects.useTableRows({ group: '', kind: 'Pod' }, 'feos'), 'table'],
  ['page useRelations', () => mods.page.useRelations({ relations: [{ target: { group: '', kind: 'Pod' }, selector: 'app=x' }] }, pod), 'list'],
];

describe('a view that goes away', () => {
  it.each(cases)('%s aborts its request and sets no error', async (_, hook, what) => {
    const unmount = await mounted(hook);
    const mine = asked.filter((a) => a.what === what);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((a) => a.signal && !a.signal.aborted)).toBe(true);
    const before = hooks.sets.length;
    await unmount();
    expect(mine.every((a) => a.signal.aborted)).toBe(true);
    hooks.sets.splice(0, before);
    expect(errorSet()).toBe(false);
  });

  it('ObjectPage aborts the Table row it reads for an object\'s version', async () => {
    // The object is there already (its first state), as after its get.
    hooks.preset = [pod];
    const unmount = await mounted(() => mods.object.useObject(POD, 'feos', 'p'));
    const row = asked.find((a) => a.what === 'table');
    expect(row && row.signal.aborted).toBe(false);
    await unmount();
    expect(row.signal.aborted).toBe(true);
    expect(errorSet()).toBe(false);
  });
});
