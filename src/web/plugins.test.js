// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { createPlugins, memoryStore } from './plugins.js';
import { baseFor, frameUrl } from '../plugin-host/frames.js';

const SHA = 'a'.repeat(64);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';

const manifest = (version, perms = { kube: [{ group: '', resources: ['pods'], verbs: ['get', 'list'] }] }) => ({
  id: 'acme.demo', name: 'Demo', version, publisher: 'acme', engines: { thatch: '>=0.4.0' },
  activation: { apiGroups: ['demo.acme.io'] }, main: 'src/main.js', icon: 'icon.svg', permissions: perms,
});

const index = (versions) => ({
  schema: 1, generated: 'g', signed: false,
  plugins: [{ id: 'acme.demo', name: 'Demo', publisher: { id: 'acme' }, activation: { apiGroups: ['demo.acme.io'] },
    versions: versions.map((v) => ({ version: v.version, url: `https://github.com/acme/p/releases/download/v${v.version}/p.thatch`, sha256: SHA, permissions: v.permissions })) }],
});

// server is a fake of the server's API: its index and its packages'
// manifests, by version; it records the calls.
function server({ manifests, idx }) {
  const calls = [];
  const call = async (method, path) => {
    calls.push(`${method} ${path}`);
    if (path.startsWith('/v1/plugins/index')) return { index: idx(), fetchedAt: '2026-12-09T00:00:00Z', error: null };
    const m = /^\/v1\/plugins\/([^/]+)\/([^/]+)$/.exec(path);
    const man = m && manifests[decodeURIComponent(m[2])];
    if (!man) throw Object.assign(new Error('Not found.'), { status: 404 });
    return { id: decodeURIComponent(m[1]), version: decodeURIComponent(m[2]), sha256: SHA, manifest: man };
  };
  const files = [];
  const getText = async (url) => { files.push(url); if (url.endsWith('/icon.svg')) return SVG; throw new Error('404'); };
  return { call, calls, getText, files };
}

const plugins = (s) => createPlugins({ store: memoryStore(), call: s.call, getText: s.getText, thatchVersion: async () => '0.4.3', channel: null });

describe('the browser\'s plugins', () => {
  it('installs from the marketplace, grants, turns off and removes', async () => {
    const s = server({ manifests: { '1.0.0': manifest('1.0.0') }, idx: () => index([{ version: '1.0.0' }]) });
    const p = plugins(s);
    const heard = [];
    p.onPlugins((l) => heard.push(l));
    expect(await p.list()).toEqual([]);

    const r = await p.inspect('acme.demo', '1.0.0');
    expect(r).toMatchObject({ id: 'acme.demo', version: '1.0.0', problems: [], installed: null, granted: null, sha256: SHA });
    await expect(p.inspect('acme.demo', '9.9.9')).rejects.toThrow('Not found');

    let l = await p.install('acme.demo', '1.0.0');
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ id: 'acme.demo', version: '1.0.0', enabled: true, granted: null, problems: [], icons: { 'icon.svg': SVG } });
    expect(l[0].pending.length).toBe(1);
    expect(s.files).toEqual(['/plugin-frame/acme.demo/1.0.0/icon.svg']);
    expect(heard).toHaveLength(1);

    l = await p.grant('acme.demo');
    expect(l[0].granted).toEqual(manifest('1.0.0').permissions);
    expect(l[0].pending).toEqual([]);
    await p.mayAddKubeconfigs('acme.demo').then(() => { throw new Error('may not'); }, (e) => expect(e.message).toMatch(/may not add kubeconfigs/));

    l = await p.setEnabled('acme.demo', false);
    expect(l[0].enabled).toBe(false);
    await expect(p.mayLinkPath('acme.demo', '/api/v1/namespaces/a/pods/b/x')).rejects.toThrow('turned off');
    l = await p.remove('acme.demo');
    expect(l).toEqual([]);
    expect(heard).toHaveLength(4);
  });

  it('installs with the grant, and an update keeps it', async () => {
    const more = { kube: [{ group: '', resources: ['pods'], verbs: ['get', 'list', 'delete'] }] };
    const s = server({ manifests: { '1.0.0': manifest('1.0.0'), '1.1.0': manifest('1.1.0'), '2.0.0': manifest('2.0.0', more) },
      idx: () => index([{ version: '1.0.0' }]) });
    const p = plugins(s);
    let l = await p.install('acme.demo', '1.0.0', { grant: true });
    expect(l[0].granted).toEqual(manifest('1.0.0').permissions);
    await p.setEnabled('acme.demo', false);
    l = await p.install('acme.demo', '2.0.0');
    expect(l[0]).toMatchObject({ version: '2.0.0', enabled: false, granted: manifest('1.0.0').permissions });
    // 2.0.0 asks for more than was granted: that waits for the person
    expect(l[0].pending.length).toBe(1);
  });

  it('updates by itself what asks for no more than was granted', async () => {
    const more = { kube: [{ group: '', resources: ['pods'], verbs: ['get', 'list', 'delete'] }] };
    let versions = [{ version: '1.0.0' }];
    const s = server({ manifests: { '1.0.0': manifest('1.0.0'), '1.1.0': manifest('1.1.0'), '2.0.0': manifest('2.0.0', more) }, idx: () => index(versions) });
    const p = plugins(s);
    await p.install('acme.demo', '1.0.0', { grant: true });
    versions = [{ version: '1.0.0' }, { version: '1.1.0', permissions: manifest('1.1.0').permissions }];
    expect(await p.autoUpdate(index(versions))).toBe(1);
    expect((await p.list())[0].version).toBe('1.1.0');
    versions = [...versions, { version: '2.0.0', permissions: more }];
    expect(await p.autoUpdate(index(versions))).toBe(0);
    expect((await p.list())[0].version).toBe('1.1.0');
  });

  it('reads the index through the server, and says why it cannot', async () => {
    const s = server({ manifests: {}, idx: () => index([]) });
    const p = plugins(s);
    const a = await p.index({ refresh: true });
    expect(a).toMatchObject({ fetchedAt: '2026-12-09T00:00:00Z', error: null });
    expect(s.calls).toContain('GET /v1/plugins/index?refresh=1');
    const q = createPlugins({ store: memoryStore(), call: async () => { throw new Error('You are not signed in.'); }, channel: null });
    expect(await q.index()).toEqual({ index: null, fetchedAt: null, error: 'You are not signed in.' });
  });
});

describe('frame URLs', () => {
  it('are per version in the browser', () => {
    const base = baseFor({ web: true, origin: 'https://cloud.example' });
    expect(frameUrl(base, 'acme.demo', '1.0.0')).toBe('https://cloud.example/plugin-frame/acme.demo/1.0.0/.thatch-frame.html');
    expect(frameUrl(baseFor({ platform: 'macos' }), 'acme.demo')).toBe('thatch-plugin://localhost/acme.demo/.thatch-frame.html');
  });
});
