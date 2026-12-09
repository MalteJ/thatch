// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Kubeconfigs in the browser (docs/web.md): read in the vault worker
// only, never in the page. It parses an account item's kubeconfig, says
// which of its contexts the browser can open (thatch-backend
// docs/spec.md §11), makes the ContextsState the window shows (sources of
// the kind 'account', docs/bridge.md) and the body of POST /v1/contexts
// (spec §5) for one context.

import YAML from 'yaml';
import { execName, hostOf, recognize } from './kubelogin.js';

const DESKTOP = 'It opens in the desktop app.';

// parseKubeconfig reads a kubeconfig's text; it throws with a message for
// the person when it is not one.
export function parseKubeconfig(text) {
  let doc;
  try {
    doc = YAML.parse(String(text ?? ''), { prettyErrors: false, maxAliasCount: 100 });
  } catch (e) {
    throw new Error(`This is not a kubeconfig: it is not YAML (${String(e.message || e).split('\n')[0]}).`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('This is not a kubeconfig: it is not a map of clusters, users and contexts.');
  if (doc.kind && doc.kind !== 'Config') throw new Error(`This is not a kubeconfig: its kind is ${doc.kind}.`);
  const list = (k) => (Array.isArray(doc[k]) ? doc[k].filter((x) => x && typeof x === 'object' && typeof x.name === 'string' && x.name) : []);
  const contexts = list('contexts');
  const clusters = list('clusters');
  if (!contexts.length || !clusters.length) throw new Error('This is not a kubeconfig: it has no clusters and contexts.');
  return { contexts, clusters, users: list('users'), current: typeof doc['current-context'] === 'string' ? doc['current-context'] : null };
}

const first = (arr, name) => arr.find((x) => x.name === name);
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// resolve is a context with its cluster and user entries (a kubeconfig of
// its own: contexts find their cluster and user in it only, as the
// desktop does for pasted ones).
export function resolve(kc, name) {
  const c = first(kc.contexts, name);
  if (!c) return null;
  const ctx = c.context && typeof c.context === 'object' ? c.context : {};
  const clusterName = str(ctx.cluster) || '';
  const userName = str(ctx.user) || '';
  const cl = first(kc.clusters, clusterName);
  const us = first(kc.users, userName);
  return {
    name,
    clusterName,
    userName,
    namespace: str(ctx.namespace),
    cluster: cl && cl.cluster && typeof cl.cluster === 'object' ? cl.cluster : null,
    user: us && us.user && typeof us.user === 'object' ? us.user : (us ? {} : null),
  };
}

// classify says how the browser opens a context: 'direct' (a token, a
// client certificate, a password, or none), 'oidc' (kubelogin's
// get-token, signed in here), 'desktop' (what the browser does not do,
// spec §11) or 'broken' (the kubeconfig lacks what it needs). reason and
// hint are for the person.
export function classify(r) {
  if (!r) return { how: 'broken', reason: 'The context is not in the kubeconfig.' };
  if (!r.cluster) return { how: 'broken', reason: `Its cluster ${r.clusterName || '(none)'} is not in the kubeconfig.` };
  const server = str(r.cluster.server);
  if (!server) return { how: 'broken', reason: `Its cluster ${r.clusterName} has no server.` };
  const u = r.user || {};
  const desktop = (reason) => ({ how: 'desktop', reason, hint: DESKTOP });
  if (str(r.cluster['proxy-url'])) return desktop('It reaches its cluster through a proxy (proxy-url), which the server does not use.');
  if (!/^https:\/\//i.test(server)) return desktop(`Its server is not https (${server}), and the server reaches API servers over TLS only.`);
  if (str(r.cluster['certificate-authority']) && !str(r.cluster['certificate-authority-data'])) {
    return desktop('It reads its cluster\'s CA from a file (certificate-authority), and the browser reads no files.');
  }
  const files = (f) => desktop(`It reads its credentials from a file (${f}), and the browser reads no files.`);
  if (str(u.tokenFile)) return files('tokenFile');
  for (const f of ['client-certificate', 'client-key']) if (str(u[f]) && !str(u[`${f}-data`])) return files(f);
  if (u['auth-provider']) {
    const n = (u['auth-provider'] && u['auth-provider'].name) || 'an auth-provider';
    return desktop(`Its user signs in with the auth-provider ${n}, which the browser does not run.`);
  }
  if (u.exec) {
    const k = recognize(u.exec);
    if (k && k.ok) return { how: 'oidc', oidc: k.params, issuer: k.params.issuer };
    if (k) return desktop(`It signs in with kubelogin and ${k.reason}, which the browser does not do.`);
    const cmd = execName(u.exec.command) || 'a command';
    return desktop(`Its user runs ${cmd} to sign in, and the browser runs no command.`);
  }
  if (str(u['client-certificate-data']) && !str(u['client-key-data'])) return { how: 'broken', reason: 'Its user has a client certificate without its key.' };
  return { how: 'direct' };
}

// publicContext is what the window may see of a context: no token, key or
// certificate (docs/bridge.md, ContextsState). Beside the desktop's
// fields: oidcIssuer (kubelogin's provider) and unavailable (why the
// browser does not open it, and that the desktop does).
export function publicContext(r, source, prefs) {
  const cl = classify(r);
  const exec = r.user && r.user.exec;
  const p = prefs || {};
  return {
    name: r.name,
    cluster: r.clusterName,
    server: (r.cluster && str(r.cluster.server)) || '',
    user: r.userName,
    namespace: r.namespace,
    exec: !!exec,
    execCommand: exec ? (cl.how === 'oidc' ? 'kubelogin' : execName(exec.command)) : null,
    source,
    linked: null,
    readOnly: !!p.readOnly,
    color: typeof p.color === 'string' && p.color ? p.color : null,
    oidcIssuer: cl.how === 'oidc' ? cl.issuer : null,
    unavailable: cl.how === 'desktop' ? cl.reason : null,
  };
}

// contextsState makes the window's ContextsState of the account's items:
// [{ id, label, kubeconfig, prefs, error }], in their order. A context's
// name is unique: a later item's of the same name is left out. An item
// that is not the account's names its source, { id, kind, … }: a
// kubeconfig a plugin added for the session (docs/web.md).
export function contextsState(items) {
  const seen = new Set();
  const contexts = [];
  const sources = [];
  let current = null;
  for (const it of items) {
    const src = it.source || { id: `account:${it.id}`, kind: 'account' };
    const id = src.id;
    let n = 0;
    let error = it.error || null;
    if (!error) {
      try {
        const kc = parseKubeconfig(it.kubeconfig);
        if (!current && kc.current) current = kc.current;
        for (const c of kc.contexts) {
          if (seen.has(c.name)) continue;
          seen.add(c.name);
          n++;
          contexts.push(publicContext(resolve(kc, c.name), id, (it.prefs || {})[c.name]));
        }
      } catch (e) {
        error = e.message;
      }
    }
    sources.push({ ...src, path: null, label: it.label || 'kubeconfig', error, contexts: n });
  }
  return { contexts, current: current && seen.has(current) ? current : null, sources, encryption: true };
}

// contextRequest is the body of POST /v1/contexts for a context: what the
// kubeconfig holds for it, *-data as base64 as in the file (spec §5).
// token, for an OIDC context, is the bearer token of its sign-in.
export function contextRequest(r, { token = null } = {}) {
  const cl = classify(r);
  if (cl.how === 'broken' || cl.how === 'desktop') throw Object.assign(new Error(cl.how === 'desktop' ? `${cl.reason} ${cl.hint}` : cl.reason), { kind: cl.how === 'desktop' ? 'exec' : 'config' });
  if (cl.how === 'oidc' && !token) throw Object.assign(new Error('The sign-in has no token yet.'), { kind: 'exec' });
  const c = r.cluster;
  const u = r.user || {};
  const cluster = { server: str(c.server) };
  const ca = str(c['certificate-authority-data']);
  if (ca) cluster.caData = ca.replace(/\s+/g, '');
  if (c['insecure-skip-tls-verify'] === true) cluster.insecure = true;
  if (str(c['tls-server-name'])) cluster.tlsServerName = str(c['tls-server-name']);
  const user = {};
  if (token) user.token = token;
  else if (str(u.token)) user.token = str(u.token);
  if (str(u['client-certificate-data'])) {
    user.clientCertData = str(u['client-certificate-data']).replace(/\s+/g, '');
    user.clientKeyData = str(u['client-key-data']).replace(/\s+/g, '');
  }
  if (!user.token && str(u.username)) {
    user.username = str(u.username);
    user.password = typeof u.password === 'string' ? u.password : '';
  }
  const body = { name: r.name, cluster, user };
  if (r.namespace) body.namespace = r.namespace;
  return body;
}

// describe is a context's public facts for messages: its server's host.
export const serverHost = (r) => hostOf(r && r.cluster && r.cluster.server);
