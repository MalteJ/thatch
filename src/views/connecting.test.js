// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A context's window in the browser that cannot connect, rendered: a busy
// Thatch server says so, and not that the cluster cannot be reached.

import { beforeAll, describe, expect, it, vi } from 'vitest';
import { browser, text } from '../test-render.js';

vi.mock('../bridge.js', async (orig) => {
  const m = await orig();
  return { ...m, thatch: { ...m.thatch, web: true } };
});

let html;
let Connecting;
beforeAll(async () => {
  ({ html } = await browser({ url: 'http://localhost:5173/?context=garden' }));
  ({ Connecting } = await import('./ContextApp.jsx'));
});

const NETWORK = 'it reaches public API servers only';

describe('connecting in the browser', () => {
  it('says the Thatch server is busy, without the network hint', () => {
    const conn = { ok: false, kind: 'busy', error: 'At most 32 requests (watches and logs included) run at once. Close some views and try again.' };
    const t = text(html(Connecting, { context: 'garden', info: null, conn, lines: [], retry: () => {} }));
    expect(t).toContain('The Thatch server is busy for your account');
    expect(t).toContain('At most 32 requests');
    expect(t).toContain('All your Thatch tabs count together');
    expect(t).toContain('Try again');
    expect(t).not.toContain('cannot be reached');
    expect(t).not.toContain(NETWORK);
  });

  it('tells a server that asks to wait from one that is busy, without telling to close tabs', () => {
    const conn = { ok: false, kind: 'limited', error: 'Too many requests, please try again later.' };
    const t = text(html(Connecting, { context: 'garden', info: null, conn, lines: [], retry: () => {} }));
    expect(t).toContain('Too many requests for now');
    expect(t).toContain('Too many requests, please try again later.');
    expect(t).not.toContain('Close some views');
    expect(t).not.toContain('cannot be reached');
    expect(t).not.toContain(NETWORK);
  });

  it('says it asks again while the server asks to wait', () => {
    const t = text(html(Connecting, { context: 'garden', info: { oidcIssuer: 'https://idp' }, conn: null, lines: [], asking: 2, retry: () => {} }));
    expect(t).toContain('The server asks to wait. Connecting, attempt 2');
  });

  it('still gives the network hint when the cluster cannot be reached', () => {
    const conn = { ok: false, kind: 'unreachable', error: 'dial tcp 10.0.0.1:443: i/o timeout' };
    const t = text(html(Connecting, { context: 'garden', info: null, conn, lines: [], retry: () => {} }));
    expect(t).toContain('The cluster cannot be reached');
    expect(t).toContain(NETWORK);
  });
});
