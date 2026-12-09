// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The browser's half of kubelogin's sign-in (thatch-backend docs/spec.md
// §9, docs/web.md): the authorization code flow with PKCE, in a popup.
// These are the pure parts; the vault worker runs them, and the server
// fetches the provider's discovery document and makes the token requests
// (POST /v1/oidc/discover, /v1/oidc/token), since providers often send no
// CORS headers. Like the desktop (oidc.rs), the ID token's issuer,
// audience and nonce are checked, not its signature: it comes straight
// from the token endpoint over TLS, and the API server checks it.

const b64url = (bytes) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// random is 32 random bytes, base64url: a state, a nonce or a PKCE
// verifier (43 characters).
export function random() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

// challenge is a PKCE verifier's S256 challenge.
export async function challenge(verifier) {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

// usePkce says whether the request can carry a PKCE challenge (S256). The
// browser signs in with PKCE only, as the server's token exchange wants a
// verifier: kubelogin's auto is S256 unless the provider lists its methods
// without it (a provider that lists none mostly takes it all the same).
export const usePkce = (params, meta) => {
  if (params.pkce === 'S256') return true;
  if (params.pkce !== 'auto') return false;
  const m = meta && meta.code_challenge_methods_supported;
  return !Array.isArray(m) || m.includes('S256');
};

// sameIssuer compares issuers as the desktop does, ignoring a trailing
// slash.
export const sameIssuer = (a, b) => String(a || '').replace(/\/+$/, '') === String(b || '').replace(/\/+$/, '');

// checkDiscovery checks a provider's discovery document: its issuer is
// the one asked for, and its endpoints are https.
export function checkDiscovery(meta, issuer) {
  if (!meta || typeof meta !== 'object') throw new Error('The provider\'s discovery document is not JSON.');
  if (!sameIssuer(meta.issuer, issuer)) throw new Error(`The discovery document is the issuer ${meta.issuer}'s, not ${issuer}'s.`);
  for (const k of ['authorization_endpoint', 'token_endpoint']) {
    if (typeof meta[k] !== 'string' || !/^https:\/\//i.test(meta[k])) throw new Error(`The provider names no https ${k.replace('_', ' ')}.`);
  }
  return meta;
}

// authUrl is the authorization request's URL, as kubelogin makes it.
export function authUrl(meta, params, { redirectUri, state, nonce, codeChallenge }) {
  const u = new URL(meta.authorization_endpoint);
  const scopes = [...(params.extraScopes || [])];
  if (!scopes.includes('openid')) scopes.push('openid');
  const q = u.searchParams;
  q.set('client_id', params.clientId);
  q.set('redirect_uri', redirectUri);
  q.set('response_type', 'code');
  q.set('scope', scopes.join(' '));
  q.set('state', state);
  q.set('access_type', 'offline');
  q.set('nonce', nonce);
  if (codeChallenge) {
    q.set('code_challenge', codeChallenge);
    q.set('code_challenge_method', 'S256');
  }
  for (const [k, v] of params.authParams || []) q.set(k, v);
  return u.toString();
}

// parseCallback reads the address a sign-in ended on (the callback page's,
// or the one pasted from a loopback redirect): its code, when its state
// is ours. It throws with the provider's error otherwise.
export function parseCallback(address, state) {
  let u;
  try {
    u = new URL(String(address || '').trim());
  } catch {
    throw new Error('That is not an address: paste the whole address from the window\'s address bar.');
  }
  const q = new URLSearchParams(u.search);
  // Some providers answer in the fragment.
  if (!q.has('code') && !q.has('error') && u.hash.length > 1) for (const [k, v] of new URLSearchParams(u.hash.slice(1))) q.set(k, v);
  if (q.get('state') !== state) throw new Error('The address is not of this sign-in (its state differs). Start the sign-in again.');
  if (q.has('error')) throw new Error(`The provider did not sign you in: ${q.get('error_description') || q.get('error')}`);
  const code = q.get('code');
  if (!code) throw new Error('The address holds no code.');
  return code;
}

// claims are a JWT's claims, unchecked; null when it is not a JWT.
export function claims(jwt) {
  const part = String(jwt || '').split('.')[1];
  if (!part) return null;
  try {
    const s = atob(part.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(part.length / 4) * 4, '='));
    const bytes = Uint8Array.from(s, (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

// tokensFrom checks a token answer, as the desktop's tokens_from: its ID
// token's issuer, audience and nonce (after a sign-in; a refresh's has
// none to check). It keeps the refresh token it had when the answer
// brings none.
export function tokensFrom(res, params, { nonce = null, had = null, now = Date.now() } = {}) {
  if (!res || typeof res !== 'object') throw new Error('The provider\'s token answer is not JSON.');
  if (res.error) throw new Error(`The provider refused the token: ${res.error_description || res.error}`);
  const host = (() => { try { return new URL(params.issuer).host; } catch { return params.issuer; } })();
  if (res.id_token) {
    const c = claims(res.id_token);
    if (!c) throw new Error(`The ID token of ${host} is not a JWT.`);
    if (!sameIssuer(c.iss, params.issuer)) throw new Error(`The ID token is the issuer ${c.iss}'s, not ${params.issuer}'s.`);
    const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!aud.includes(params.clientId)) throw new Error(`The ID token of ${host} is not for the client ${params.clientId}.`);
    if (nonce && c.nonce !== nonce) throw new Error(`The ID token of ${host} is not the one this sign-in asked for (its nonce differs).`);
  } else if (!params.useAccessToken) {
    throw new Error(`${host} sent no ID token.`);
  }
  const expiresIn = Number(res.expires_in);
  return {
    idToken: res.id_token || null,
    accessToken: res.access_token || null,
    accessExpiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(now / 1000) + expiresIn : null,
    refreshToken: res.refresh_token || (had && had.refreshToken) || null,
  };
}

// bearer is the token for the API server and when it ends (seconds), or
// null: the ID token, or the access token with --oidc-use-access-token.
export function bearer(tokens, params) {
  if (!tokens) return null;
  const t = params.useAccessToken ? tokens.accessToken : tokens.idToken;
  if (!t) return null;
  const c = claims(t);
  const exp = c && Number.isFinite(c.exp) ? c.exp : (params.useAccessToken ? tokens.accessExpiresAt : null);
  return { token: t, exp };
}

// fresh says whether a bearer token holds for another minute.
export const fresh = (b, now = Date.now()) => !!b && (b.exp == null || b.exp - 60 > now / 1000);
