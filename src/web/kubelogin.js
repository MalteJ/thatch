// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// kubelogin's `get-token`, recognized as the desktop recognizes it
// (ADR 0003, thatch-kube/src/oidc.rs): `kubectl oidc-login get-token`,
// `kubectl-oidc_login get-token`, or `kubelogin get-token` with
// `--oidc-issuer-url` (Azure's kubelogin has a get-token without it). Its
// flags are read as kubelogin reads them. The browser signs in itself
// (docs/web.md, OIDC); what it cannot do is said, and the context opens
// in the desktop app.

// execName is an exec plugin's command without its directory and a
// Windows extension: `gardenlogin` for `C:\bin\gardenlogin.exe`.
export function execName(command) {
  const base = String(command || '').split(/[/\\]/).pop();
  if (!base) return null;
  const m = /^(.*)\.(exe|cmd|bat|com)$/i.exec(base);
  return m ? m[1] : base;
}

// kubelogin's flags (pkg/cmd), by how they take a value.
const STRING_FLAGS = new Set([
  'oidc-issuer-url', 'oidc-client-id', 'oidc-client-secret', 'oidc-redirect-url', 'oidc-redirect-url-hostname',
  'oidc-redirect-url-authcode-keyboard', 'oidc-pkce-method', 'grant-type', 'authentication-timeout-sec', 'browser-command',
  'open-url-after-authentication', 'local-server-cert', 'local-server-key', 'username', 'password', 'token-cache-dir',
  'token-cache-storage', 'kubeconfig', 'context', 'user', 'v',
]);
// Comma-separated lists, repeatable.
const LIST_FLAGS = new Set(['oidc-extra-scope', 'listen-address', 'oidc-auth-request-extra-params', 'oidc-request-header']);
// Repeatable, not split.
const ARRAY_FLAGS = new Set(['certificate-authority', 'certificate-authority-data']);
const BOOL_FLAGS = new Set([
  'oidc-use-pkce', 'oidc-use-access-token', 'insecure-skip-tls-verify', 'skip-open-browser', 'force-refresh',
  'tls-renegotiation-once', 'tls-renegotiation-freely',
]);

const pflagBool = (v) => (['1', 't', 'T', 'true', 'TRUE', 'True'].includes(v) ? true
  : ['0', 'f', 'F', 'false', 'FALSE', 'False'].includes(v) ? false : null);

// recognize says whether a user's exec is kubelogin's get-token: null when
// it is not; { ok: true, params } when the browser can sign in itself;
// { ok: false, reason } when not (reason names what it cannot do).
export function recognize(exec) {
  if (!exec || typeof exec !== 'object' || !exec.command) return null;
  const name = (execName(exec.command) || '').toLowerCase();
  const args = Array.isArray(exec.args) ? exec.args.map(String) : [];
  let rest;
  if (name === 'kubectl') {
    if (args[0] !== 'oidc-login' || args[1] !== 'get-token') return null;
    rest = args.slice(2);
  } else if (name === 'kubectl-oidc_login' || name === 'kubelogin') {
    if (args[0] !== 'get-token') return null;
    rest = args.slice(1);
  } else return null;
  if (name === 'kubelogin' && !rest.some((a) => a.startsWith('--oidc-issuer-url'))) return null;
  try {
    return { ok: true, params: parseArgs(rest) };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

// parseArgs reads get-token's flags; it throws with what the browser does
// not do.
export function parseArgs(args) {
  const strings = new Map();
  const lists = new Map();
  const bools = new Map();
  for (let i = 0; i < args.length;) {
    const a = args[i++];
    // -v1, -v 1: kubelogin's log level.
    if (a.startsWith('-v') && !a.startsWith('--')) {
      if (a === '-v') i++;
      continue;
    }
    if (!a.startsWith('--')) throw new Error(`the argument ${a}`);
    const flag = a.slice(2);
    const eq = flag.indexOf('=');
    const name = eq < 0 ? flag : flag.slice(0, eq);
    const inline = eq < 0 ? null : flag.slice(eq + 1);
    if (BOOL_FLAGS.has(name)) {
      const v = inline === null ? true : pflagBool(inline);
      if (v === null) throw new Error(`--${name}=${inline}`);
      bools.set(name, v);
      continue;
    }
    if (!STRING_FLAGS.has(name) && !LIST_FLAGS.has(name) && !ARRAY_FLAGS.has(name)) throw new Error(`the flag --${name}`);
    let value = inline;
    if (value === null) {
      if (i >= args.length) throw new Error(`--${name} without a value`);
      value = args[i++];
    }
    if (LIST_FLAGS.has(name)) {
      lists.set(name, [...(lists.get(name) || []), ...value.split(',').map((s) => s.trim()).filter(Boolean)]);
    } else if (ARRAY_FLAGS.has(name)) {
      lists.set(name, [...(lists.get(name) || []), value]);
    } else strings.set(name, value);
  }
  const s = (n) => { const v = (strings.get(n) || '').trim(); return v || null; };
  const l = (n) => lists.get(n) || [];
  const b = (n) => bools.get(n) || false;

  for (const f of ['local-server-cert', 'local-server-key']) if (s(f)) throw new Error(`a TLS loopback server (--${f})`);
  const grant = s('grant-type') || 'auto';
  if (grant === 'auto' && s('username')) throw new Error('the password grant (--username)');
  if (grant !== 'auto' && grant !== 'authcode') throw new Error(`the grant type ${grant}`);
  const issuer = s('oidc-issuer-url');
  if (!issuer) throw new Error('no --oidc-issuer-url');
  const clientId = s('oidc-client-id');
  if (!clientId) throw new Error('no --oidc-client-id');
  let pkce;
  if (b('oidc-use-pkce')) pkce = 'S256';
  else {
    const m = s('oidc-pkce-method');
    if (m === null || m === 'auto') pkce = 'auto';
    else if (m === 'S256') pkce = 'S256';
    // The server's token exchange takes a code with its PKCE verifier only.
    else if (m === 'no') throw new Error('sign-in without PKCE (--oidc-pkce-method=no)');
    else throw new Error(`the PKCE method ${m}`);
  }
  const pairs = (n) => l(n).map((kv) => {
    const j = kv.indexOf('=');
    if (j < 0) throw new Error(`--${n}=${kv}`);
    return [kv.slice(0, j), kv.slice(j + 1)];
  });
  // The browser reaches the provider through the server, which trusts
  // the public CAs only: a provider's own CA or skipping TLS checks is
  // the desktop's.
  if (l('certificate-authority').length || l('certificate-authority-data').length) throw new Error('a CA of the provider\'s own (--certificate-authority)');
  if (b('insecure-skip-tls-verify')) throw new Error('a provider without TLS checks (--insecure-skip-tls-verify)');
  if (l('oidc-request-header').length) throw new Error('extra request headers (--oidc-request-header)');
  return {
    issuer,
    clientId,
    clientSecret: s('oidc-client-secret'),
    extraScopes: l('oidc-extra-scope'),
    pkce,
    redirectUrl: s('oidc-redirect-url'),
    redirectHost: s('oidc-redirect-url-hostname') || 'localhost',
    listen: l('listen-address'),
    authParams: pairs('oidc-auth-request-extra-params'),
    useAccessToken: b('oidc-use-access-token'),
  };
}

// loopbackRedirect is kubelogin's own redirect URI: --oidc-redirect-url
// as it is, else http://<hostname>:<port of the first listen address,
// 8000>. A provider's client made for kubelogin allows it.
export function loopbackRedirect(p) {
  if (p.redirectUrl) return p.redirectUrl;
  const first = (p.listen && p.listen[0]) || '127.0.0.1:8000';
  const port = /:(\d+)$/.exec(first);
  return `http://${p.redirectHost || 'localhost'}:${port && port[1] !== '0' ? port[1] : '8000'}`;
}

// tokenKey names a sign-in's tokens in this browser: the same provider,
// client and scopes give the same tokens, whichever context asks (as the
// desktop's Params::key).
export async function tokenKey(p) {
  const scopes = [...new Set(p.extraScopes || [])].sort();
  const id = JSON.stringify(['thatch-oidc-v1', p.issuer, p.clientId, p.clientSecret || null, scopes, !!p.useAccessToken]);
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
  return [...d.slice(0, 16)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// hostOf is a URL's host, for messages.
export const hostOf = (url) => { try { return new URL(url).host; } catch { return String(url || ''); } };
