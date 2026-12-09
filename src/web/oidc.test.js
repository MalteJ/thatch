// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { authUrl, bearer, challenge, checkDiscovery, claims, fresh, parseCallback, random, sameIssuer, tokensFrom, usePkce } from './oidc.js';

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (c) => `${b64url({ alg: 'RS256' })}.${b64url(c)}.sig`;
const params = { issuer: 'https://id.example.com', clientId: 'kube', extraScopes: ['email', 'offline_access'], pkce: 'auto', authParams: [['prompt', 'consent']], useAccessToken: false };
const meta = { issuer: 'https://id.example.com/', authorization_endpoint: 'https://id.example.com/auth', token_endpoint: 'https://id.example.com/token', code_challenge_methods_supported: ['S256'] };

describe('the authorization request', () => {
  it('makes PKCE as RFC 7636 says', async () => {
    // RFC 7636, Appendix B
    expect(await challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(random()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(random()).not.toBe(random());
  });
  it('asks as kubelogin asks', () => {
    const u = new URL(authUrl(meta, params, { redirectUri: 'https://cloud.example/oidc/callback', state: 'st', nonce: 'no', codeChallenge: 'ch' }));
    expect(u.origin + u.pathname).toBe('https://id.example.com/auth');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: 'kube', redirect_uri: 'https://cloud.example/oidc/callback', response_type: 'code', scope: 'email offline_access openid',
      state: 'st', access_type: 'offline', nonce: 'no', code_challenge: 'ch', code_challenge_method: 'S256', prompt: 'consent',
    });
    const v = new URL(authUrl(meta, { ...params, extraScopes: ['openid'] }, { redirectUri: 'r', state: 's', nonce: 'n', codeChallenge: null }));
    expect(v.searchParams.get('scope')).toBe('openid');
    expect(v.searchParams.has('code_challenge')).toBe(false);
  });
  it('uses PKCE as the provider and the flags say', () => {
    expect(usePkce(params, meta)).toBe(true);
    expect(usePkce(params, { ...meta, code_challenge_methods_supported: ['plain'] })).toBe(false);
    expect(usePkce(params, { issuer: 'https://id.example.com' })).toBe(true);
    expect(usePkce({ ...params, pkce: 'S256' }, {})).toBe(true);
    expect(usePkce({ ...params, pkce: 'no' }, meta)).toBe(false);
  });
  it('checks the discovery document', () => {
    expect(checkDiscovery(meta, 'https://id.example.com')).toBe(meta);
    expect(() => checkDiscovery({ ...meta, issuer: 'https://evil.example' }, 'https://id.example.com')).toThrow(/evil/);
    expect(() => checkDiscovery({ ...meta, token_endpoint: 'http://id.example.com/token' }, 'https://id.example.com')).toThrow(/https token endpoint/);
    expect(sameIssuer('https://a/', 'https://a')).toBe(true);
  });
});

describe('the callback', () => {
  it('reads the code of this sign-in only', () => {
    expect(parseCallback('https://cloud.example/oidc/callback?code=abc&state=st', 'st')).toBe('abc');
    expect(parseCallback('  http://localhost:8000/?state=st&code=xyz  ', 'st')).toBe('xyz');
    expect(parseCallback('http://localhost:8000/#code=frag&state=st', 'st')).toBe('frag');
    expect(() => parseCallback('http://localhost:8000/?code=abc&state=other', 'st')).toThrow(/state differs/);
    expect(() => parseCallback('http://localhost:8000/?error=access_denied&error_description=No%20way&state=st', 'st')).toThrow(/No way/);
    expect(() => parseCallback('localhost:8000 code', 'st')).toThrow();
    expect(() => parseCallback('http://localhost:8000/?state=st', 'st')).toThrow(/no code/);
  });
});

describe('the tokens', () => {
  const now = 1_700_000_000_000;
  const id = jwt({ iss: 'https://id.example.com/', aud: ['kube', 'other'], nonce: 'n1', exp: now / 1000 + 3600 });
  it('checks the ID token\'s issuer, audience and nonce', () => {
    const t = tokensFrom({ id_token: id, access_token: 'at', refresh_token: 'rt', expires_in: 300 }, params, { nonce: 'n1', now });
    expect(t).toEqual({ idToken: id, accessToken: 'at', accessExpiresAt: now / 1000 + 300, refreshToken: 'rt' });
    expect(() => tokensFrom({ id_token: id }, params, { nonce: 'n2' })).toThrow(/nonce differs/);
    expect(() => tokensFrom({ id_token: jwt({ iss: 'https://other', aud: 'kube' }) }, params)).toThrow(/issuer https:\/\/other/);
    expect(() => tokensFrom({ id_token: jwt({ iss: 'https://id.example.com', aud: 'nope' }) }, params)).toThrow(/not for the client kube/);
    expect(() => tokensFrom({ id_token: 'opaque' }, params)).toThrow(/not a JWT/);
    expect(() => tokensFrom({ access_token: 'at' }, params)).toThrow(/sent no ID token/);
    expect(() => tokensFrom({ error: 'invalid_grant', error_description: 'Code expired' }, params)).toThrow(/Code expired/);
  });
  it('keeps the refresh token a refresh does not renew', () => {
    const t = tokensFrom({ id_token: id }, params, { had: { refreshToken: 'old' } });
    expect(t.refreshToken).toBe('old');
  });
  it('gives the ID token, or the access token with --oidc-use-access-token', () => {
    const t = { idToken: id, accessToken: 'opaque', accessExpiresAt: 123, refreshToken: null };
    expect(bearer(t, params)).toEqual({ token: id, exp: now / 1000 + 3600 });
    expect(bearer(t, { ...params, useAccessToken: true })).toEqual({ token: 'opaque', exp: 123 });
    expect(bearer(null, params)).toBeNull();
    expect(fresh({ token: 'x', exp: now / 1000 + 120 }, now)).toBe(true);
    expect(fresh({ token: 'x', exp: now / 1000 + 30 }, now)).toBe(false);
    expect(fresh({ token: 'x', exp: null }, now)).toBe(true);
    expect(claims('a.b')).toBeNull();
  });
});
