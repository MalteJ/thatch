// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { classify, contextRequest, contextsState, parseKubeconfig, resolve } from './kubeconfig.js';

const KC = `apiVersion: v1
kind: Config
current-context: prod
clusters:
- name: prod
  cluster:
    server: https://prod.example.org:6443
    certificate-authority-data: |
      TFMwdExTMUNSVWRKVGlCRF
      FWSlVTVVpKUTBGVVJTMHRM
- name: dev
  cluster:
    server: https://dev.example.org
    insecure-skip-tls-verify: true
    tls-server-name: api.dev
users:
- name: admin
  user:
    token: s3cret-token
- name: cert
  user:
    client-certificate-data: Q0VSVA==
    client-key-data: S0VZ
- name: basic
  user:
    username: alice
    password: wonderland
contexts:
- name: prod
  context: { cluster: prod, user: admin, namespace: team-a }
- name: dev
  context: { cluster: dev, user: cert }
- name: dev-basic
  context: { cluster: dev, user: basic }
`;

const user = (u) => `apiVersion: v1
clusters:
- name: c
  cluster: { server: 'https://c.example.org' }
users:
- name: u
  user: ${JSON.stringify(u)}
contexts:
- name: x
  context: { cluster: c, user: u }
`;
const one = (u) => classify(resolve(parseKubeconfig(user(u)), 'x'));

describe('parseKubeconfig', () => {
  it('reads clusters, users, contexts and the current context', () => {
    const kc = parseKubeconfig(KC);
    expect(kc.contexts.map((c) => c.name)).toEqual(['prod', 'dev', 'dev-basic']);
    expect(kc.current).toBe('prod');
  });
  it('refuses what is not a kubeconfig, with a message for the person', () => {
    expect(() => parseKubeconfig('')).toThrow(/not a kubeconfig/);
    expect(() => parseKubeconfig('a: [')).toThrow(/not YAML/);
    expect(() => parseKubeconfig('- 1\n- 2')).toThrow(/not a map/);
    expect(() => parseKubeconfig('kind: Pod\nmetadata: {}')).toThrow(/kind is Pod/);
    expect(() => parseKubeconfig('clusters: []\ncontexts: []')).toThrow(/no clusters and contexts/);
  });
});

describe('contextsState', () => {
  it('makes sources of the kind account and contexts with their preferences', () => {
    const s = contextsState([{ id: '6f1c6c35-6b8a-4e0e-9c55-0b1c3f2c8a11', label: 'work', kubeconfig: KC, prefs: { prod: { readOnly: true, color: '#e5484d' } } }]);
    expect(s.sources).toEqual([{ id: 'account:6f1c6c35-6b8a-4e0e-9c55-0b1c3f2c8a11', kind: 'account', path: null, label: 'work', error: null, contexts: 3 }]);
    expect(s.current).toBe('prod');
    expect(s.encryption).toBe(true);
    expect(s.contexts[0]).toEqual({
      name: 'prod', cluster: 'prod', server: 'https://prod.example.org:6443', user: 'admin', namespace: 'team-a', exec: false, execCommand: null,
      source: 'account:6f1c6c35-6b8a-4e0e-9c55-0b1c3f2c8a11', linked: null, readOnly: true, color: '#e5484d', oidcIssuer: null, unavailable: null,
    });
    expect(s.contexts[1]).toMatchObject({ name: 'dev', readOnly: false, color: null, namespace: null });
  });
  it('never puts a credential into the state', () => {
    const text = JSON.stringify(contextsState([{ id: 'a', label: 'l', kubeconfig: KC }]));
    for (const secret of ['s3cret-token', 'Q0VSVA==', 'S0VZ', 'wonderland', 'TFMwdExTMUNSVWRKVGlCRF']) expect(text).not.toContain(secret);
  });
  it('leaves out a later item\'s context of the same name, and says why an item cannot be read', () => {
    const s = contextsState([
      { id: 'a', label: 'first', kubeconfig: KC },
      { id: 'b', label: 'second', kubeconfig: KC.replace('name: dev-basic', 'name: other') },
      { id: 'c', label: 'broken', kubeconfig: 'nope: true' },
      { id: 'd', label: 'sealed', kubeconfig: '', error: 'It cannot be opened with this account\'s key.' },
    ]);
    expect(s.contexts.map((c) => `${c.source}/${c.name}`)).toEqual(['account:a/prod', 'account:a/dev', 'account:a/dev-basic', 'account:b/other']);
    expect(s.sources.map((x) => x.contexts)).toEqual([3, 1, 0, 0]);
    expect(s.sources[2].error).toMatch(/not a kubeconfig/);
    expect(s.sources[3].error).toMatch(/cannot be opened/);
  });
});

describe('classify: what the browser opens (spec §11)', () => {
  it('opens tokens, client certificates, passwords and anonymous users directly', () => {
    expect(one({ token: 't' }).how).toBe('direct');
    expect(one({ 'client-certificate-data': 'Yw==', 'client-key-data': 'aw==' }).how).toBe('direct');
    expect(one({ username: 'a', password: 'b' }).how).toBe('direct');
    expect(one({}).how).toBe('direct');
  });
  it('signs in with kubelogin itself', () => {
    const c = one({ exec: { command: 'kubectl', args: ['oidc-login', 'get-token', '--oidc-issuer-url=https://id.example.com', '--oidc-client-id=kube'] } });
    expect(c.how).toBe('oidc');
    expect(c.issuer).toBe('https://id.example.com');
  });
  it('leaves exec plugins, auth-providers, files and proxies to the desktop', () => {
    expect(one({ exec: { command: '/usr/local/bin/gardenlogin', args: ['get-client-certificate'] } })).toMatchObject({ how: 'desktop', reason: expect.stringMatching(/gardenlogin/) });
    expect(one({ exec: { command: 'aws', args: ['eks', 'get-token'] } }).reason).toMatch(/aws.*runs no command/);
    expect(one({ exec: { command: 'kubelogin', args: ['get-token', '--login', 'azurecli', '--server-id', 'x'] } }).reason).toMatch(/kubelogin/);
    expect(one({ exec: { command: 'kubectl', args: ['oidc-login', 'get-token', '--oidc-issuer-url=https://x', '--oidc-client-id=k', '--grant-type=device-code'] } }).reason)
      .toMatch(/grant type device-code/);
    expect(one({ 'auth-provider': { name: 'gcp' } }).reason).toMatch(/auth-provider gcp/);
    expect(one({ tokenFile: '/var/run/token' }).reason).toMatch(/tokenFile/);
    expect(one({ 'client-certificate': '/c.pem', 'client-key': '/k.pem' }).reason).toMatch(/client-certificate/);
    const kc = parseKubeconfig(user({ token: 't' }).replace("server: 'https://c.example.org'", "server: 'https://c.example.org', proxy-url: 'socks5://p:1080'"));
    expect(classify(resolve(kc, 'x')).reason).toMatch(/proxy-url/);
    const ca = parseKubeconfig(user({ token: 't' }).replace("server: 'https://c.example.org'", "server: 'https://c.example.org', certificate-authority: /ca.pem"));
    expect(classify(resolve(ca, 'x')).reason).toMatch(/CA from a file/);
    const http = parseKubeconfig(user({ token: 't' }).replace('https://c.example.org', 'http://127.0.0.1:8001'));
    expect(classify(resolve(http, 'x')).reason).toMatch(/not https/);
  });
  it('says what a kubeconfig lacks', () => {
    expect(classify(null).how).toBe('broken');
    const kc = parseKubeconfig(user({ token: 't' }).replace('cluster: c,', 'cluster: gone,'));
    expect(classify(resolve(kc, 'x'))).toMatchObject({ how: 'broken', reason: expect.stringMatching(/gone is not in the kubeconfig/) });
  });
  it('marks the window\'s state with the reason and kubelogin\'s provider', () => {
    const s = contextsState([{ id: 'a', label: 'l', kubeconfig: user({ exec: { command: 'gardenlogin', args: [] } }) },
      { id: 'b', label: 'm', kubeconfig: user({ exec: { command: 'kubectl-oidc_login', args: ['get-token', '--oidc-issuer-url', 'https://id.example.com', '--oidc-client-id', 'k'] } }).replace('name: x', 'name: y') }]);
    expect(s.contexts[0]).toMatchObject({ exec: true, execCommand: 'gardenlogin', unavailable: expect.stringMatching(/gardenlogin/), oidcIssuer: null });
    expect(s.contexts[1]).toMatchObject({ exec: true, execCommand: 'kubelogin', unavailable: null, oidcIssuer: 'https://id.example.com' });
  });
});

describe('contextRequest (spec §5)', () => {
  const kc = parseKubeconfig(KC);
  it('carries the context\'s server, CA and token', () => {
    expect(contextRequest(resolve(kc, 'prod'))).toEqual({
      name: 'prod', namespace: 'team-a',
      cluster: { server: 'https://prod.example.org:6443', caData: 'TFMwdExTMUNSVWRKVGlCRFFWSlVTVVpKUTBGVVJTMHRM' },
      user: { token: 's3cret-token' },
    });
  });
  it('carries a client certificate, insecure and the TLS server name', () => {
    expect(contextRequest(resolve(kc, 'dev'))).toEqual({
      name: 'dev', cluster: { server: 'https://dev.example.org', insecure: true, tlsServerName: 'api.dev' },
      user: { clientCertData: 'Q0VSVA==', clientKeyData: 'S0VZ' },
    });
    expect(contextRequest(resolve(kc, 'dev-basic')).user).toEqual({ username: 'alice', password: 'wonderland' });
  });
  it('takes an OIDC context\'s token from its sign-in, and refuses what the desktop opens', () => {
    const r = resolve(parseKubeconfig(user({ exec: { command: 'kubectl', args: ['oidc-login', 'get-token', '--oidc-issuer-url=https://i', '--oidc-client-id=k'] } })), 'x');
    expect(() => contextRequest(r)).toThrow(/no token yet/);
    expect(contextRequest(r, { token: 'id-token' }).user).toEqual({ token: 'id-token' });
    const d = resolve(parseKubeconfig(user({ exec: { command: 'gardenlogin' } })), 'x');
    expect(() => contextRequest(d)).toThrow(/opens in the desktop app/);
    try { contextRequest(d); } catch (e) { expect(e.kind).toBe('exec'); }
  });
});
