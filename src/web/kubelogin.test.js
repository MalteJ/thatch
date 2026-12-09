// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { execName, loopbackRedirect, parseArgs, recognize, tokenKey } from './kubelogin.js';

const exec = (command, args) => ({ command, args });

describe('recognize: kubelogin\'s get-token, as ADR 0003', () => {
  it('reads the Gardener dashboard\'s kubeconfig', () => {
    const r = recognize(exec('kubectl', ['oidc-login', 'get-token', '--oidc-issuer-url=https://id.example.com', '--oidc-client-id=kube',
      '--oidc-extra-scope=email', '--oidc-extra-scope=offline_access', '--oidc-pkce-method=S256']));
    expect(r.ok).toBe(true);
    expect(r.params).toMatchObject({ issuer: 'https://id.example.com', clientId: 'kube', extraScopes: ['email', 'offline_access'], pkce: 'S256', useAccessToken: false });
  });
  it('knows kubelogin\'s other names and forms', () => {
    const r = recognize(exec('kubectl-oidc_login', ['get-token', '--oidc-issuer-url', 'https://id.example.com/', '--oidc-client-id', 'k', '--oidc-client-secret=s',
      '--oidc-extra-scope=a,b', '--listen-address=127.0.0.1:0', '--skip-open-browser', '-v1', '--token-cache-dir=/x', '-v', '2', '--oidc-use-access-token=true']));
    expect(r.ok).toBe(true);
    expect(r.params).toMatchObject({ clientSecret: 's', extraScopes: ['a', 'b'], listen: ['127.0.0.1:0'], useAccessToken: true });
    expect(recognize(exec('C:\\bin\\kubelogin.exe', ['get-token', '--oidc-issuer-url=https://x', '--oidc-client-id=k'])).ok).toBe(true);
  });
  it('is not Azure\'s kubelogin, nor anything else', () => {
    expect(recognize(exec('kubelogin', ['get-token', '--login', 'azurecli', '--server-id', 'x']))).toBeNull();
    expect(recognize(exec('kubectl', ['oidc-login', 'setup']))).toBeNull();
    expect(recognize(exec('gardenlogin', ['get-client-certificate']))).toBeNull();
    expect(recognize(null)).toBeNull();
    expect(recognize({ args: ['get-token'] })).toBeNull();
  });
  it('says what the browser does not do', () => {
    const not = (...extra) => recognize(exec('kubectl', ['oidc-login', 'get-token', '--oidc-issuer-url=https://x', '--oidc-client-id=k', ...extra]));
    expect(not('--grant-type=password').reason).toBe('the grant type password');
    expect(not('--username=me').reason).toBe('the password grant (--username)');
    expect(not('--local-server-cert=/c').reason).toMatch(/TLS loopback server/);
    expect(not('--certificate-authority-data=Y2E=').reason).toMatch(/CA of the provider/);
    expect(not('--insecure-skip-tls-verify').reason).toMatch(/without TLS checks/);
    expect(not('--oidc-request-header=X-A=b').reason).toMatch(/request headers/);
    expect(not('--made-up-flag=1').reason).toBe('the flag --made-up-flag');
    expect(not('stray').reason).toBe('the argument stray');
    expect(not('--oidc-pkce-method=plain').reason).toBe('the PKCE method plain');
    expect(not('--oidc-use-pkce=maybe').reason).toBe('--oidc-use-pkce=maybe');
    expect(not('--oidc-client-secret').reason).toBe('--oidc-client-secret without a value');
    expect(recognize(exec('kubectl', ['oidc-login', 'get-token', '--oidc-client-id=k'])).reason).toBe('no --oidc-issuer-url');
  });
  it('reads auth request parameters and kubelogin\'s PKCE flags', () => {
    const p = parseArgs(['--oidc-issuer-url=https://x', '--oidc-client-id=k', '--oidc-auth-request-extra-params=prompt=consent,audience=a=b', '--oidc-use-pkce']);
    expect(p.authParams).toEqual([['prompt', 'consent'], ['audience', 'a=b']]);
    expect(p.pkce).toBe('S256');
    expect(parseArgs(['--oidc-issuer-url=https://x', '--oidc-client-id=k']).pkce).toBe('auto');
    expect(() => parseArgs(['--oidc-issuer-url=https://x', '--oidc-client-id=k', '--oidc-pkce-method=no'])).toThrow(/without PKCE/);
  });
});

describe('the helpers', () => {
  it('names a command without its directory and extension', () => {
    expect(execName('/usr/local/bin/gardenlogin')).toBe('gardenlogin');
    expect(execName('C:\\bin\\kubelogin.EXE')).toBe('kubelogin');
    expect(execName('aws')).toBe('aws');
    expect(execName('')).toBeNull();
  });
  it('makes kubelogin\'s loopback redirect', () => {
    const p = (...a) => parseArgs(['--oidc-issuer-url=https://x', '--oidc-client-id=k', ...a]);
    expect(loopbackRedirect(p())).toBe('http://localhost:8000');
    expect(loopbackRedirect(p('--listen-address=127.0.0.1:18000'))).toBe('http://localhost:18000');
    expect(loopbackRedirect(p('--listen-address=127.0.0.1:0'))).toBe('http://localhost:8000');
    expect(loopbackRedirect(p('--oidc-redirect-url-hostname=127.0.0.1'))).toBe('http://127.0.0.1:8000');
    expect(loopbackRedirect(p('--oidc-redirect-url=http://localhost:8000/callback'))).toBe('http://localhost:8000/callback');
  });
  it('keys tokens by provider, client and scopes, not by their order', async () => {
    const p = (...a) => parseArgs(['--oidc-issuer-url=https://x', ...a]);
    const a = await tokenKey(p('--oidc-client-id=k', '--oidc-extra-scope=email,groups'));
    const b = await tokenKey(p('--oidc-client-id=k', '--oidc-extra-scope=groups', '--oidc-extra-scope=email', '--skip-open-browser'));
    const c = await tokenKey(p('--oidc-client-id=other'));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
  });
});
