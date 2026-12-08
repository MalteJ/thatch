// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The window and a plugin's frame, talking: the real @thatch/plugin-api
// (crates/thatch-plugins/frame/plugin-api.js) in a fake frame, wired to
// the window's Conn (frames.js), whose requests go through relay.js to a
// fake transport.

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const sent = []; // what reached the transport
vi.mock('../transport.js', () => ({
  request: async (req) => {
    sent.push(req);
    if (req.path === '/api/v1/namespaces/e2e6') return { status: 200, contentType: 'application/json', text: JSON.stringify({ metadata: { name: 'e2e6' } }) };
    return { status: 404, contentType: 'application/json', text: '{"message":"not found"}' };
  },
  stream: async () => ({ status: 200 }),
  url: (p) => p,
}));

const { Conn } = await import('./frames.js');

// A window that dispatches messages to its listeners, as a browser's does,
// with the sender as event.source and the data cloned.
function fakeWindow(name) {
  const ls = [];
  return {
    name,
    addEventListener: (t, fn) => { if (t === 'message') ls.push(fn); },
    deliver: (data, source) => { const d = structuredClone(data); setTimeout(() => ls.forEach((fn) => fn({ data: d, source })), 0); },
  };
}

const host = fakeWindow('host');
const frame = fakeWindow('frame');
const stranger = fakeWindow('stranger');
host.postMessage = (m) => host.deliver(m, frame); // the frame's parent.postMessage
frame.postMessage = (m) => frame.deliver(m, host); // Conn's post
frame.parent = host;
frame.top = host;

const root = { textContent: '', getBoundingClientRect: () => ({ height: 42 }) };
const saved = {};

const plugin = {
  id: 't.p', name: 'Test', enabled: true, problems: [], pending: [],
  permissions: { kube: [{ group: '', resources: ['namespaces'], verbs: ['get'] }] },
  granted: { kube: [{ group: '', resources: ['namespaces'], verbs: ['get'] }] },
};
let conn;
const resized = [];

beforeAll(async () => {
  for (const k of ['window', 'document']) saved[k] = globalThis[k];
  globalThis.window = frame;
  frame.addEventListener('message', () => {});
  globalThis.document = {
    readyState: 'complete',
    getElementById: (id) => (id === 'thatch-root' ? root : null),
    querySelector: (q) => (q === 'meta[name="thatch-main"]' ? { getAttribute: () => '/src/test-fixtures/plugin-main.js' } : null),
    documentElement: { style: { setProperty: (k, v) => { saved.vars = { ...(saved.vars || {}), [k]: v }; } }, dataset: {} },
    body: { scrollHeight: 40 },
  };
  conn = new Conn(frame, { plugin, onResize: (h) => resized.push(h), navigate: async (to) => `went ${to}` }, host);
  await import('../../crates/thatch-plugins/frame/plugin-api.js');
  await conn.readyP;
});

afterAll(() => {
  conn.close();
  for (const [k, v] of Object.entries(saved)) if (k !== 'vars') globalThis[k] = v;
});

describe('a plugin frame and the window', () => {
  it('says hello, and gets values of its code', async () => {
    expect(conn.ready).toBe(true);
    const v = await conn.call('value', { name: 'upper', objects: [{ metadata: { name: 'a' } }, { metadata: { name: 'b' } }] });
    expect(v).toEqual(['A', 'B']);
    const at = '2026-01-01T00:00:00Z';
    expect(await conn.call('value', { name: 'late', objects: [{ at }] })).toEqual([{ text: 'stops {at}', at, late: 'stopping…' }]);
    expect(await conn.call('value', { name: 'broken', objects: [{}] })).toEqual([{ text: '', error: 'no' }]);
    await expect(conn.call('value', { name: 'none', objects: [] })).rejects.toThrow(/has no value none/);
  });

  it('relays the requests its permissions allow, with its id', async () => {
    const s = await conn.call('step', { name: 'form', ctx: { ns: 'e2e6' } });
    expect(s.properties.name.default).toBe('e2e6');
    expect(sent.at(-1)).toMatchObject({ method: 'GET', path: '/api/v1/namespaces/e2e6', plugin: 't.p' });
  });

  it('refuses the others in the window: they never reach the transport', async () => {
    const n = sent.length;
    await expect(conn.call('step', { name: 'forbidden', ctx: {} })).rejects.toThrow(/may not do this: .*secrets/);
    await expect(conn.call('step', { name: 'write', ctx: {} })).rejects.toThrow(/may not do this/);
    expect(sent.length).toBe(n);
  });

  it('refuses everything of a plugin not granted', async () => {
    plugin.pending = ['read namespaces'];
    const n = sent.length;
    await expect(conn.call('step', { name: 'form', ctx: { ns: 'e2e6' } })).rejects.toThrow(/not granted/);
    expect(sent.length).toBe(n);
    plugin.pending = [];
  });

  it('draws a view, updates it, and says its height', async () => {
    await conn.call('view', { name: 'hello', props: { who: 'you' } });
    expect(root.textContent).toBe('hello you');
    await conn.call('props', { props: { who: 'me' } });
    expect(root.textContent).toBe('hello again me');
    await new Promise((r) => setTimeout(r, 5));
    expect(resized).toContain(42);
  });

  it('gives the frame the theme', async () => {
    conn.setTheme({ mode: 'dark', vars: { '--accent': '#fff', 'color: red; --x': 'bad' } });
    await new Promise((r) => setTimeout(r, 5));
    expect(globalThis.document.documentElement.dataset.theme).toBe('dark');
    expect(saved.vars).toEqual({ '--accent': '#fff' });
  });

  it('takes messages only from its own frame', async () => {
    const before = resized.length;
    host.deliver({ thatch: 1, t: 'resize', height: 999 }, stranger);
    await new Promise((r) => setTimeout(r, 5));
    expect(resized.length).toBe(before);
  });
});
