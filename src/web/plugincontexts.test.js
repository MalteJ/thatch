// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { at, describe as describeKc, jwtExp, kubeconfigOf, linkedRecipe, renamed } from './plugincontexts.js';

const jwt = (claims) => `x.${btoa(JSON.stringify(claims)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')}.y`;

const kc = ({ name = 'shoot', user = { token: jwt({ exp: 2000000000 }) }, server = 'https://api.shoot.example' } = {}) => YAML.stringify({
  apiVersion: 'v1', kind: 'Config', 'current-context': name,
  clusters: [{ name: 'c', cluster: { server, 'certificate-authority-data': 'Q0E=' } }],
  users: [{ name: 'u', user }],
  contexts: [{ name, context: { cluster: 'c', user: 'u', namespace: 'garden' } }],
});

describe('a plugin\'s kubeconfig', () => {
  it('is described, renamed where its name is taken', () => {
    const d = describeKc(kc(), ['shoot', 'shoot (2)']);
    expect(d.problem).toBe(null);
    expect(d.tokenExpiresAt).toBe(2000000000);
    expect(d.contexts).toEqual([{ name: 'shoot (3)', renamedFrom: 'shoot', cluster: 'c', server: 'https://api.shoot.example', user: 'u', namespace: 'garden', insecure: false }]);
    const t = YAML.parse(renamed(kc(), d));
    expect(t.contexts[0].name).toBe('shoot (3)');
    expect(t['current-context']).toBe('shoot (3)');
    expect(renamed('x', describeKc(kc(), []))).toBe('x');
  });

  it('carries its credentials, or is refused', () => {
    expect(describeKc(kc({ user: { exec: { command: 'gardenlogin' } } })).problem).toMatch(/runs a command/);
    expect(describeKc(kc({ user: { tokenFile: '/t' } })).problem).toMatch(/from a file/);
    expect(describeKc(kc({ server: 'http://plain' })).problem).toMatch(/browser could not open it/);
    expect(describeKc('not: [a kubeconfig').problem).toMatch(/not/);
  });
});

describe('a linked context', () => {
  const a = { name: 'shoot', badge: 'viewer', path: '/apis/core.gardener.cloud/v1beta1/namespaces/garden-x/shoots/s/viewerkubeconfig',
    body: { spec: { expirationSeconds: 3600 } }, kubeconfigPath: '.status.kubeconfig', expiresPath: '.status.expirationTimestamp' };

  it('keeps a recipe of an object\'s subresource', () => {
    const r = linkedRecipe('garden', a);
    expect(r.fullName).toBe('garden › shoot (viewer)');
    expect(r).toMatchObject({ source: 'garden', path: a.path, kubeconfigPath: '.status.kubeconfig', badge: 'viewer' });
    for (const path of ['/apis/core.gardener.cloud/v1beta1/namespaces/garden-x/shoots', '/apis/x/v1/namespaces/n/s/o/sub?x=1', '/api/v1/namespaces/n/pods/../x/y', '/healthz', 'apis/a/v1/x/y/z']) {
      expect(() => linkedRecipe('garden', { ...a, path }), path).toThrow();
    }
    expect(() => linkedRecipe('garden', { ...a, kubeconfigPath: 'status' })).toThrow();
    expect(() => linkedRecipe('garden', { ...a, name: '' })).toThrow();
    expect(linkedRecipe('g', { ...a, badge: undefined }).fullName).toBe('g › shoot');
  });

  it('reads the kubeconfig of the answer, base64 or plain, and when it ends', () => {
    const recipe = linkedRecipe('garden', a);
    const answer = { status: { kubeconfig: btoa(kc()), expirationTimestamp: '2030-01-01T00:00:00Z' } };
    const m = kubeconfigOf(answer, recipe);
    expect(m.r.cluster.server).toBe('https://api.shoot.example');
    expect(m.until).toBe(Date.parse('2030-01-01T00:00:00Z'));
    const plain = kubeconfigOf({ status: { kubeconfig: kc() } }, recipe);
    expect(plain.until).toBe(2000000000 * 1000);
    const none = kubeconfigOf({ status: { kubeconfig: kc({ user: { token: 'opaque' } }) } }, recipe, 1000);
    expect(none.until).toBe(1000 + 600e3);
    expect(() => kubeconfigOf({ status: {} }, recipe)).toThrow(/no kubeconfig/);
    expect(() => kubeconfigOf({ status: { kubeconfig: kc({ user: { exec: { command: 'x' } } }) } }, recipe)).toThrow(/cannot be opened/);
    expect(at({ a: { b: 1 } }, '.a.b')).toBe(1);
    expect(jwtExp('no')).toBe(null);
  });
});
