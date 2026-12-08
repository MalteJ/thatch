// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, discover, stream, table, watch } from './kube.js';

// body makes a streaming body of chunks; it ends when they are read, or
// stays open when hold.
function body(chunks, hold = false, signal = null) {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const x of chunks) c.enqueue(enc.encode(x));
      if (!hold) c.close();
      // as fetch does: aborting errors the body
      if (signal) signal.addEventListener('abort', () => c.error(new DOMException('aborted', 'AbortError')));
    },
  });
}
const headers = { get: () => 'application/json' };
const ok = (chunks, hold, status = 200, signal = null) => ({ ok: status < 300, status, headers, body: body(chunks, hold, signal), text: async () => chunks.join('') });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('the client', () => {
  it('goes to /kube in a browser, and asks for tables', async () => {
    const f = vi.fn(async () => ok(['{"kind":"Table","rows":[]}']));
    vi.stubGlobal('fetch', f);
    await table('/api/v1/pods', { limit: 500, labelSelector: 'app=x' });
    expect(f.mock.calls[0][0]).toBe('/kube/api/v1/pods?labelSelector=app%3Dx&limit=500&includeObject=Metadata');
    expect(f.mock.calls[0][1].headers.Accept).toBe('application/json;as=Table;g=meta.k8s.io;v=v1');
  });

  it('streams a log line by line, and throws an error\'s Status', async () => {
    vi.stubGlobal('fetch', async () => ok(['a\nb', '\nc']));
    const got = [];
    await stream('/api/v1/namespaces/x/pods/p/log', (l) => got.push(l));
    expect(got).toEqual(['a', 'b', 'c']);
    vi.stubGlobal('fetch', async () => ok(['{"kind":"Status","message":"container c is waiting","reason":"BadRequest"}'], false, 400));
    const seen = [];
    await expect(stream('/x', (l) => seen.push(l))).rejects.toMatchObject({ status: 400, message: 'container c is waiting' });
    expect(seen).toEqual([]);
  });

  it('answers 502 with a Status when the cluster cannot be reached', async () => {
    vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
    await expect(table('/api/v1/pods')).rejects.toMatchObject({ status: 502, reason: 'ThatchConnect' });
  });

  it('throws the server\'s Status as an ApiError', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 403, headers, text: async () => '{"kind":"Status","message":"pods is forbidden","reason":"Forbidden"}' }));
    await expect(table('/api/v1/pods')).rejects.toMatchObject({ status: 403, message: 'pods is forbidden', reason: 'Forbidden' });
    expect(new ApiError(1, 'x')).toBeInstanceOf(Error);
  });

  it('falls back to legacy discovery', async () => {
    const answers = {
      '/kube/api': { kind: 'APIVersions', versions: ['v1'] },
      '/kube/apis': { kind: 'APIGroupList', groups: [{ name: 'apps', preferredVersion: { groupVersion: 'apps/v1', version: 'v1' } }] },
      '/kube/api/v1': { resources: [{ name: 'pods', kind: 'Pod', namespaced: true, verbs: ['list'] }] },
      '/kube/apis/apps/v1': { resources: [{ name: 'deployments', kind: 'Deployment', namespaced: true, verbs: ['list'] }] },
    };
    vi.stubGlobal('fetch', async (url) => ok([JSON.stringify(answers[url])]));
    const kinds = await discover();
    expect(kinds.map((x) => `${x.group}/${x.resource}`)).toEqual(['/pods', 'apps/deployments']);
  });

  it('reads every version of a group in legacy discovery', async () => {
    const answers = {
      '/kube/api': { kind: 'APIVersions', versions: ['v1'] },
      '/kube/apis': { kind: 'APIGroupList', groups: [{ name: 'core.gardener.cloud', preferredVersion: { groupVersion: 'core.gardener.cloud/v1', version: 'v1' },
        versions: [{ groupVersion: 'core.gardener.cloud/v1', version: 'v1' }, { groupVersion: 'core.gardener.cloud/v1beta1', version: 'v1beta1' }] }] },
      '/kube/api/v1': { resources: [] },
      '/kube/apis/core.gardener.cloud/v1': { resources: [{ name: 'controllerdeployments', kind: 'ControllerDeployment', namespaced: false, verbs: ['list'] }] },
      '/kube/apis/core.gardener.cloud/v1beta1': { resources: [{ name: 'shoots', kind: 'Shoot', namespaced: true, verbs: ['list'] },
        { name: 'shoots/viewerkubeconfig', kind: 'ViewerKubeconfigRequest', namespaced: true, verbs: ['create'] },
        { name: 'controllerdeployments', kind: 'ControllerDeployment', namespaced: false, verbs: ['list'] }] },
    };
    vi.stubGlobal('fetch', async (url) => ok([JSON.stringify(answers[url])]));
    const kinds = await discover();
    expect(kinds.map((x) => `${x.kind}@${x.version}`)).toEqual(['ControllerDeployment@v1', 'Shoot@v1beta1']);
    expect(kinds[1].subresources).toEqual(['viewerkubeconfig']);
  });
});

describe('a watch', () => {
  it('reads events split across chunks, and goes on from the last version', async () => {
    const urls = [];
    let n = 0;
    vi.stubGlobal('fetch', async (url, init) => {
      urls.push(url);
      n += 1;
      if (n === 1) {
        return ok(['{"type":"ADDED","object":{"metadata":{"resourceVersion":"5"}}}\n{"type":"MODI', 'FIED","object":{"metadata":{"resourceVersion":"6"}}}\n',
          '{"type":"BOOKMARK","object":{"metadata":{"resourceVersion":"9"}}}\n']);
      }
      return ok([], true, 200, init.signal);
    });
    const evs = [];
    const stop = watch('/api/v1/pods', (e) => evs.push(e.type), { resourceVersion: '4' });
    await vi.waitFor(() => expect(urls).toHaveLength(2), { timeout: 3000 });
    stop();
    expect(evs).toEqual(['ADDED', 'MODIFIED']);
    expect(urls[0]).toContain('resourceVersion=4');
    expect(urls[1]).toContain('resourceVersion=9');
  });

  it('lists again when its version expired', async () => {
    const urls = [];
    vi.stubGlobal('fetch', async (url, init) => {
      urls.push(url);
      if (urls.length === 1) return ok(['{"type":"ERROR","object":{"kind":"Status","code":410,"reason":"Expired","message":"too old"}}\n'], true, 200, init.signal);
      return ok([], true, 200, init.signal);
    });
    const relist = vi.fn(async () => '100');
    const stop = watch('/api/v1/pods', () => {}, { resourceVersion: '1', relist, table: true });
    await vi.waitFor(() => expect(urls).toHaveLength(2), { timeout: 3000 });
    stop();
    expect(relist).toHaveBeenCalledOnce();
    expect(urls[1]).toContain('resourceVersion=100');
    expect(urls[1]).toContain('includeObject=Metadata');
  });
});
