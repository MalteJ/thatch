// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { asStatus, headersOf, kubeUrl, onReopen, request, serverError, setContext, stream, versionFailed } from './webtransport.js';

describe('kubeUrl', () => {
  it('puts the context\'s id before the API server\'s path', () => {
    expect(kubeUrl('ab12', '/api/v1/pods')).toBe('/kube/ab12/api/v1/pods');
    expect(kubeUrl('ab12', '/version')).toBe('/kube/ab12/version');
    expect(kubeUrl('a/b', '/openapi/v3')).toBe('/kube/a%2Fb/openapi/v3');
  });
  it('adds the query that is set', () => {
    expect(kubeUrl('x', '/api/v1/namespaces/a/pods/p/log', { follow: true, tailLines: 100, container: '', previous: false, since: null }))
      .toBe('/kube/x/api/v1/namespaces/a/pods/p/log?follow=true&tailLines=100');
    expect(kubeUrl('x', '/apis/apps/v1/deployments?watch=1', { resourceVersion: '7' })).toBe('/kube/x/apis/apps/v1/deployments?watch=1&resourceVersion=7');
    expect(kubeUrl('x', '/api/v1/pods', new URLSearchParams('labelSelector=app%3Dweb'))).toBe('/kube/x/api/v1/pods?labelSelector=app%3Dweb');
  });
  it('refuses paths outside the allowlist, and no context', () => {
    expect(() => kubeUrl('x', '/v1/me')).toThrow(/not the API server/);
    expect(() => kubeUrl('x', '/../v1/account')).toThrow();
    expect(() => kubeUrl('x', '/apiserver')).toThrow();
    expect(() => kubeUrl('x', '/api/../../v1/me')).toThrow();
    expect(() => kubeUrl('x', '/api/%2e%2e/v1')).toThrow();
    expect(() => kubeUrl(null, '/api')).toThrow(/No context/);
  });
});

describe('what goes and comes back', () => {
  it('passes on Accept and Content-Type, and adds X-Thatch', () => {
    expect(headersOf({ Accept: 'application/json', 'content-type': 'application/merge-patch+json', Authorization: 'Bearer x', Cookie: 'c' }))
      .toEqual({ 'X-Thatch': '1', Accept: 'application/json', 'content-type': 'application/merge-patch+json' });
  });
  it('tells the server\'s errors from the API server\'s', () => {
    expect(serverError('application/json', '{"error":"not_found","message":"Not found."}')).toEqual({ error: 'not_found', message: 'Not found.' });
    expect(serverError('application/json', '{"kind":"Status","error":"x"}')).toBeNull();
    expect(serverError('text/plain', '{"error":"x"}')).toBeNull();
    const s = JSON.parse(asStatus(502, { error: 'upstream', message: 'The API server cannot be reached.' }).text);
    expect(s).toMatchObject({ kind: 'Status', status: 'Failure', reason: 'ThatchConnect', code: 502, message: 'The API server cannot be reached.' });
  });
});

const res = (status, body, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': type } });

describe('request and stream', () => {
  afterEach(() => { vi.unstubAllGlobals(); onReopen(null); });

  it('opens a context again when the server lost it, once', async () => {
    setContext('old');
    const seen = [];
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      seen.push([url, init.headers['X-Thatch'], init.credentials]);
      return url.startsWith('/kube/old/') ? res(404, { error: 'not_found', message: 'Not found.' }) : res(200, { kind: 'PodList', items: [] });
    }));
    onReopen(async (why) => { expect(why).toBe('gone'); setContext('new'); return 'new'; });
    const r = await request({ path: '/api/v1/pods' });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.text).kind).toBe('PodList');
    expect(seen).toEqual([['/kube/old/api/v1/pods', '1', 'same-origin'], ['/kube/new/api/v1/pods', '1', 'same-origin']]);
  });

  it('gives an API server\'s 404 as it is', async () => {
    setContext('c');
    vi.stubGlobal('fetch', vi.fn(async () => res(404, { kind: 'Status', reason: 'NotFound', code: 404, message: 'pods "x" not found' })));
    const reopen = vi.fn();
    onReopen(reopen);
    const r = await request({ path: '/api/v1/namespaces/a/pods/x' });
    expect(r.status).toBe(404);
    expect(JSON.parse(r.text).reason).toBe('NotFound');
    expect(reopen).not.toHaveBeenCalled();
  });

  it('makes a Status of an unreachable server', async () => {
    setContext('c');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const r = await request({ path: '/version' });
    expect(r.status).toBe(502);
    expect(JSON.parse(r.text).reason).toBe('ThatchConnect');
  });

  it('gives a busy server\'s Retry-After, and rejects an aborted request', async () => {
    setContext('c');
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      if (init.signal && init.signal.aborted) throw new DOMException('aborted', 'AbortError');
      return new Response(JSON.stringify({ kind: 'Status', reason: 'TooManyRequests', code: 429, message: 'At most 32 requests' }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } });
    }));
    const r = await request({ path: '/version' });
    expect(r).toMatchObject({ status: 429, retryAfter: '1' });
    const ctl = new AbortController();
    ctl.abort();
    await expect(request({ path: '/api/v1/pods', signal: ctl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('streams the body in chunks, after its start', async () => {
    setContext('c');
    const enc = new TextEncoder();
    const body = new ReadableStream({ start(c) { c.enqueue(enc.encode('{"type":"ADDED"}\n{"ty')); c.enqueue(enc.encode('pe":"DELETED"}\n')); c.close(); } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } })));
    const chunks = [];
    const starts = [];
    const head = await stream({ path: '/api/v1/pods', query: { watch: true } }, (t) => chunks.push(t), (h) => starts.push(h));
    expect(head).toEqual({ status: 200, contentType: 'application/json' });
    expect(starts).toEqual([head]);
    expect(chunks.join('')).toBe('{"type":"ADDED"}\n{"type":"DELETED"}\n');
  });

  it('gives a stream\'s error body to onChunk', async () => {
    setContext('c');
    vi.stubGlobal('fetch', vi.fn(async () => res(403, { kind: 'Status', reason: 'Forbidden', code: 403, message: 'no' })));
    const chunks = [];
    const head = await stream({ path: '/api/v1/pods' }, (t) => chunks.push(t));
    expect(head.status).toBe(403);
    expect(JSON.parse(chunks.join('')).reason).toBe('Forbidden');
  });
});

describe('versionFailed', () => {
  const json = 'application/json';
  it('says that an address answering 404 for /version is no Kubernetes API server', () => {
    expect(versionFailed({ status: 404, contentType: 'text/html', text: '<h1>Not Found</h1>' })).toMatch(/like no Kubernetes API server: HTTP 404 for \/version/);
    expect(versionFailed({ status: 404, contentType: json, text: '{"kind":"Status","message":"the server could not find the requested resource"}' }))
      .toMatch(/like no Kubernetes API server/);
  });
  it('passes on the server\'s own message, and the API server\'s', () => {
    expect(versionFailed({ status: 502, contentType: json, text: '{"error":"bad_gateway","message":"Cannot reach k.example.org."}' })).toBe('Cannot reach k.example.org.');
    expect(versionFailed({ status: 404, contentType: json, text: '{"error":"not_found","message":"This context is not open."}' })).toBe('This context is not open.');
    expect(versionFailed({ status: 500, contentType: json, text: '{"kind":"Status","message":"etcd is down"}' })).toBe('etcd is down');
    expect(versionFailed({ status: 503, contentType: 'text/plain', text: 'busy' })).toBe('HTTP 503');
  });
});
