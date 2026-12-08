// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';
import { addKubeconfig, addLinkedContext, kubeconfigArgs, linkedArgs, setAsker, validUntil } from './kubeconfigs.js';
import { mayCopy } from './clipboard.js';
import { missing, mayLink, words } from './permissions.js';

const PATH = '/apis/core.gardener.cloud/v1beta1/namespaces/garden-dev/shoots/a/viewerkubeconfig';
const LINK = { link: ['/apis/core.gardener.cloud/v1beta1/namespaces/*/shoots/*/viewerkubeconfig'] };
const plugin = (perms) => ({ id: 'maltej.gardener', name: 'Gardener', enabled: true, problems: [], permissions: perms, granted: perms, pending: [] });
const described = { contexts: [{ name: 'shoot--dev--a', cluster: 'shoot--dev--a', server: 'https://api.a', user: 'viewer', namespace: null }], tokenExpiresAt: null, problem: null };

describe('a context a plugin hands the window', () => {
  it('checks addKubeconfig\'s arguments and says when it ends', () => {
    expect(kubeconfigArgs('x', { name: ' a ', ttl: 600 })).toEqual({ text: 'x', name: 'a', ttl: 600 });
    expect(() => kubeconfigArgs('', {})).toThrow(/kubeconfig/);
    expect(() => kubeconfigArgs('x', { ttl: -1 })).toThrow(/ttl/);
    expect(validUntil(600, null, 1000)).toBe(601000);
    expect(validUntil(600, 100, 1000)).toBe(100000);
    expect(validUntil(undefined, null)).toBeNull();
  });

  it('adds a kubeconfig only with kubeconfigs: add, after the person chose', async () => {
    const bridge = { describePluginKubeconfig: vi.fn(async () => described), pluginAddKubeconfig: vi.fn(async () => ({ contexts: ['shoot--dev--a'] })) };
    await expect(addKubeconfig(plugin({}), ['x', {}], { bridge })).rejects.toThrow(/may not add kubeconfigs/);
    const seen = [];
    const off = setAsker(async (r) => {
      seen.push(r);
      const res = await r.add(true);
      return { added: true, contexts: res.contexts, kept: 'session' };
    });
    const got = await addKubeconfig(plugin({ kubeconfigs: { add: true } }), ['x', { name: 'dev/a', ttl: 600 }], { bridge });
    expect(got).toEqual({ added: true, contexts: ['shoot--dev--a'], kept: 'session' });
    expect(seen[0]).toMatchObject({ type: 'kubeconfig', name: 'dev/a', plugin: { name: 'Gardener' } });
    expect(seen[0].validUntil).toBeGreaterThan(Date.now());
    expect(bridge.pluginAddKubeconfig).toHaveBeenCalledWith('maltej.gardener', 'x', expect.objectContaining({ name: 'dev/a', session: true }));
    // one that runs a command is refused before the person is asked
    bridge.describePluginKubeconfig = async () => ({ contexts: [], problem: 'The user u runs a command' });
    await expect(addKubeconfig(plugin({ kubeconfigs: { add: true } }), ['x', {}], { bridge })).rejects.toThrow(/runs a command/);
    expect(seen).toHaveLength(1);
    off();
    bridge.describePluginKubeconfig = async () => described;
    await expect(addKubeconfig(plugin({ kubeconfigs: { add: true } }), ['x', {}], { bridge })).rejects.toThrow(/cannot ask/);
  });

  it('checks a linked context\'s recipe as the backend does', () => {
    const ok = { name: 'a', badge: 'viewer', request: { method: 'POST', path: PATH, body: { spec: { expirationSeconds: 600 } } }, kubeconfigPath: '.status.kubeconfig' };
    expect(linkedArgs(ok)).toMatchObject({ name: 'a', badge: 'viewer', path: PATH, kubeconfigPath: '.status.kubeconfig' });
    expect(() => linkedArgs({ ...ok, request: { method: 'GET', path: PATH } })).toThrow(/POST/);
    expect(() => linkedArgs({ ...ok, request: { path: PATH.replace('/viewerkubeconfig', '') } })).toThrow(/subresource/);
    expect(() => linkedArgs({ ...ok, request: { path: PATH + '?x=1' } })).toThrow(/subresource/);
    expect(() => linkedArgs({ ...ok, request: { path: PATH.replace('/a/', '/../') } })).toThrow(/subresource/);
    expect(() => linkedArgs({ ...ok, kubeconfigPath: 'status' })).toThrow(/kubeconfigPath/);
    expect(mayLink({ contexts: LINK }, PATH)).toBe(true);
    expect(mayLink({ contexts: LINK }, PATH.replace('viewer', 'admin'))).toBe(false);
  });

  it('adds a linked context through the window\'s context, once; one there already is offered to open', async () => {
    const arg = { name: 'a', badge: 'viewer', request: { method: 'POST', path: PATH, body: {} }, kubeconfigPath: '.status.kubeconfig' };
    let have = [];
    const bridge = {
      contexts: async () => ({ contexts: have }),
      pluginAddLinkedContext: vi.fn(async (id, a) => ({ name: `garden › ${a.name} (${a.badge})`, existed: false })),
    };
    await expect(addLinkedContext(plugin({}), arg, { bridge, context: 'garden' })).rejects.toThrow(/may not make a linked context/);
    await expect(addLinkedContext(plugin({ contexts: LINK }), { ...arg, from: 'other' }, { bridge, context: 'garden' })).rejects.toThrow(/this window's context/);
    const seen = [];
    const off = setAsker(async (r) => { seen.push(r); if (r.existing) return { added: false, existed: true, name: r.existing }; const x = await r.add(); return { added: true, name: x.name }; });
    expect(await addLinkedContext(plugin({ contexts: LINK }), arg, { bridge, context: 'garden' })).toEqual({ added: true, name: 'garden › a (viewer)' });
    expect(seen[0]).toMatchObject({ type: 'linked', source: 'garden', badge: 'viewer', path: PATH, existing: null });
    have = [{ name: 'garden › a (viewer)', linked: { from: 'garden', plugin: 'maltej.gardener', badge: 'viewer' } }];
    expect(await addLinkedContext(plugin({ contexts: LINK }), arg, { bridge, context: 'garden' })).toMatchObject({ existed: true, name: 'garden › a (viewer)' });
    expect(seen[1].existing).toBe('garden › a (viewer)');
    expect(bridge.pluginAddLinkedContext).toHaveBeenCalledTimes(1);
    off();
  });

  it('says the new permissions in words, and what a grant lacks', () => {
    const perms = { kubeconfigs: { add: true, why: 'open a shoot' }, contexts: { ...LINK, why: 'open a shoot' } };
    const w = words(perms);
    expect(w[0]).toBe('add kubeconfigs as contexts, each one after you confirm it: open a shoot');
    expect(w[1]).toMatch(/^add contexts that get their credentials through this window's context.*viewerkubeconfig: open a shoot$/);
    expect(missing({}, perms)).toHaveLength(2);
    expect(missing(perms, perms)).toEqual([]);
  });
});

describe('a frame\'s clipboard', () => {
  const el = (hidden = false) => ({ getAttribute: (a) => (a === 'aria-hidden' && hidden ? 'true' : null) });
  it('copies only on a click in a view', () => {
    const f = el();
    expect(mayCopy({ frameEl: f, doc: { activeElement: f }, activation: { isActive: true } })).toBe('');
    expect(mayCopy({ frameEl: f, doc: { activeElement: f } })).toBe('');
    expect(mayCopy({ frameEl: f, doc: { activeElement: f }, activation: { isActive: false } })).toMatch(/click/);
    expect(mayCopy({ frameEl: f, doc: { activeElement: null }, activation: { isActive: true } })).toMatch(/click/);
    const h = el(true);
    expect(mayCopy({ frameEl: h, doc: { activeElement: h }, activation: { isActive: true } })).toMatch(/view/);
    expect(mayCopy({ frameEl: null, doc: {} })).toMatch(/view/);
  });
});

describe('a page\'s actions', async () => {
  const { splitActions } = await import('./declared.js');
  const a = (id, more = {}) => ({ key: id, id, title: id, ...more });
  it('shows the primary ones as buttons, the rest in ⋯, the destructive ones apart', () => {
    const r = splitActions([a('reconcile'), a('hibernate', { primary: true }), a('delete', { danger: true }), a('retry'), a('wake', { primary: true, order: 1 }),
      a('maintain', { order: 2 }), a('rotate')]);
    expect(r.buttons.map((x) => x.id)).toEqual(['wake', 'hibernate']);
    expect(r.menu.map((x) => x.id)).toEqual(['maintain', 'reconcile', 'retry', 'rotate']);
    expect(r.danger.map((x) => x.id)).toEqual(['delete']);
  });
  it('without a primary one, the first two by order; all of a few', () => {
    expect(splitActions([a('x'), a('y', { order: 1 }), a('z'), a('w')]).buttons.map((x) => x.id)).toEqual(['y', 'x']);
    expect(splitActions([a('x'), a('y'), a('d', { danger: true })]).buttons.map((x) => x.id)).toEqual(['x', 'y']);
    expect(splitActions([a('p1', { primary: true }), a('p2', { primary: true }), a('p3', { primary: true }), a('p4', { primary: true })]).buttons).toHaveLength(3);
  });
});
