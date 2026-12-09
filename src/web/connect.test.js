// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// connect in the browser: a busy Thatch server (429) is asked again, as
// its Retry-After says, and else is told apart from a cluster that cannot
// be reached.

import { describe, expect, it } from 'vitest';
import { BUSY, connectContext, limitOf, patient, waitOf } from './connect.js';

const json = (status, body, more = {}) => ({ status, contentType: 'application/json', text: JSON.stringify(body), ...more });
const BUSY_429 = json(429, { kind: 'Status', status: 'Failure', reason: 'TooManyRequests', code: 429,
  message: 'At most 32 requests (watches and logs included) run at once. Close some views and try again.' }, { retryAfter: '1' });
const VERSION = json(200, { gitVersion: 'v1.31.2' });
const REVIEW = json(201, { status: { userInfo: { username: 'ada', groups: ['dev'] } } });

// The API server's own 429 (priority and fairness), not the Thatch server's.
const APF_429 = json(429, { kind: 'Status', status: 'Failure', reason: 'TooManyRequests', code: 429,
  message: 'Too many requests, please try again later.' }, { retryAfter: '1' });

// A clock that sleep moves on, and a request that answers from a list
// (the last answer again when it runs out), taking hold ms each.
function fake(answers, hold = 0) {
  let t = 0;
  const waits = [];
  const asked = [];
  const queue = { ...answers };
  return {
    waits, asked,
    now: () => t,
    sleep: async (ms) => { waits.push(ms); t += ms; },
    request: async (req) => {
      asked.push(req.path);
      t += hold;
      const q = queue[req.path];
      return q.length > 1 ? q.shift() : q[0];
    },
  };
}

const OPENED = async () => ({ id: 'c1', server: 'https://api.example.org', namespace: 'feos' });
const connect = (f, open = OPENED, onBusy) => connectContext({
  context: 'garden', open, setContext: () => {}, request: f.request, sleep: f.sleep, now: f.now, onBusy,
});

describe('connect when the Thatch server is busy', () => {
  it('asks again after Retry-After, and connects when there is room', async () => {
    const f = fake({ '/version': [BUSY_429, BUSY_429, VERSION], '/apis/authentication.k8s.io/v1/selfsubjectreviews': [REVIEW] });
    const c = await connect(f);
    expect(c).toMatchObject({ ok: true, version: 'v1.31.2', user: { username: 'ada' }, namespace: 'feos' });
    expect(f.waits).toEqual([1000, 1000]);
    expect(f.asked.filter((p) => p === '/version')).toHaveLength(3);
  });

  it('says the server is busy, not that the cluster cannot be reached, when it stays busy', async () => {
    const f = fake({ '/version': [BUSY_429] });
    const c = await connect(f);
    expect(c).toEqual({ ok: false, kind: 'busy', error: expect.stringContaining('At most 32 requests') });
    expect(f.asked).toHaveLength(BUSY.tries);
    expect(f.waits).toHaveLength(BUSY.tries - 1);
  });

  it('is busy when the SelfSubjectReview stays busy too', async () => {
    const f = fake({ '/version': [VERSION], '/apis/authentication.k8s.io/v1/selfsubjectreviews': [BUSY_429] });
    expect((await connect(f)).kind).toBe('busy');
  });

  it('asks a server that holds each request 10 s about three times, and says so', async () => {
    const f = fake({ '/version': [BUSY_429] }, 10e3);
    const told = [];
    const c = await connect(f, OPENED, (n) => told.push(n));
    expect(c.kind).toBe('busy');
    expect(f.asked).toHaveLength(3);
    expect(told).toEqual([2, 3]);
    expect(f.now()).toBeLessThanOrEqual(BUSY.until + 10e3);
  });

  it('asks the API server again too, but does not call its 429 the Thatch server busy', async () => {
    const f = fake({ '/version': [APF_429, VERSION], '/apis/authentication.k8s.io/v1/selfsubjectreviews': [REVIEW] });
    expect((await connect(f)).ok).toBe(true);
    const g = fake({ '/version': [APF_429] });
    expect(await connect(g)).toEqual({ ok: false, kind: 'limited', error: 'Too many requests, please try again later.' });
    expect(g.asked).toHaveLength(BUSY.tries);
  });

  it('tells the limits of opening a context apart, and does not open again', async () => {
    let opened = 0;
    const refused = (message) => async () => { opened++; throw Object.assign(new Error(message), { status: 429, kind: 'limited' }); };
    const f = fake({ '/version': [VERSION] });
    expect((await connect(f, refused('At most 10 contexts can be open at once. Close one first.'))).kind).toBe('busy');
    expect((await connect(f, refused('Too many attempts for api.example.org. Try again in 8 s.'))).kind).toBe('limited');
    expect(opened).toBe(2);
    expect(f.asked).toHaveLength(0);
  });

  it('keeps the other failures as they were', async () => {
    expect((await connect(fake({ '/version': [json(502, { message: 'dial tcp: i/o timeout' })] }))).kind).toBe('unreachable');
    expect((await connect(fake({ '/version': [json(401, { message: 'Unauthorized' })] }))).kind).toBe('unauthorized');
  });
});

describe('patient', () => {
  it('stops asking after BUSY.within', async () => {
    const f = fake({ '/version': [{ ...BUSY_429, retryAfter: '5' }] });
    const r = await patient(f.request, { path: '/version' }, { sleep: f.sleep, now: f.now });
    expect(r.status).toBe(429);
    // three waits of 5 s are 15 s; a fourth would pass it
    expect(f.waits).toEqual([5000, 5000, 5000]);
    expect(f.asked).toHaveLength(4);
  });

  it('counts only its waits against BUSY.within', async () => {
    const f = fake({ '/version': [BUSY_429] }, 3e3);
    await patient(f.request, { path: '/version' }, { sleep: f.sleep, now: f.now });
    // 5 tries of 3 s and 4 waits of 1 s: 19 s, past within but not until
    expect(f.asked).toHaveLength(BUSY.tries);
  });

  it('reads Retry-After in seconds or as a date, and keeps it short', () => {
    expect(waitOf({})).toBe(1000);
    expect(waitOf({ retryAfter: '2' })).toBe(2000);
    expect(waitOf({ retryAfter: '600' })).toBe(BUSY.most);
    expect(waitOf({ retryAfter: new Date(10_000 + 3000).toUTCString() }, 10_000)).toBe(3000);
    expect(waitOf({ retryAfter: 'soon' })).toBe(1000);
  });
});

describe('limitOf', () => {
  it('is busy for the Thatch server\'s limits on what runs at once, and limited else', () => {
    expect(limitOf('At most 64 requests run at once for your account. Try again in a moment.')).toBe('busy');
    expect(limitOf('At most 128 watches and log streams are open at once for your account, in all its tabs together. Close some views or tabs and try again.')).toBe('busy');
    expect(limitOf('Too many requests, please try again later.')).toBe('limited');
    expect(limitOf(undefined)).toBe('limited');
  });
});
