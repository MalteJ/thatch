// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The browser's account pages, rendered: what the person sees when the
// server cannot be reached, and why they were signed out.

import { beforeAll, describe, expect, it } from 'vitest';
import { browser, text } from '../test-render.js';

let html;
let A;
beforeAll(async () => {
  ({ html } = await browser());
  A = await import('./Account.jsx');
});

describe('the account in the browser', () => {
  it('says the server cannot be reached, and asks no password, while offline', () => {
    const m = html(A.Offline, { st: { state: 'offline', email: 'a@example.org', server: 'https://cloud.example.org', error: 'The server cannot be reached.' } });
    expect(text(m)).toContain('You are still signed in as a@example.org');
    expect(text(m)).toContain('cloud.example.org');
    expect(text(m)).toContain('Try again');
    expect(m).not.toContain('type="password"');
    // the error is the title's, not said twice
    expect(m).not.toContain('role="alert"');
  });

  it('says what the server answered when it failed', () => {
    const m = html(A.Offline, { st: { state: 'offline', email: null, server: 'https://cloud.example.org', error: 'Something went wrong on the server.' } });
    expect(text(m)).toContain('Something went wrong on the server.');
    expect(text(m)).not.toContain('still signed in');
  });

  it('says why the person was signed out', () => {
    const ended = html(A.SignedOut, { st: { state: 'signedOut', reason: 'ended', notice: 'Your session ended: the password was changed, the account was reset or deleted, or the session was ended on another device. Sign in again.' } });
    expect(text(ended)).toContain('Your session ended');
    expect(ended).toContain('role="status"');
    const deleted = html(A.SignedOut, { st: { state: 'signedOut', reason: 'deleted', notice: 'The account was deleted.' } });
    expect(text(deleted)).toContain('The account was deleted.');
    const plain = html(A.SignedOut, { st: { state: 'signedOut', reason: null, notice: null } });
    expect(plain).not.toContain('role="status"');
  });
});
