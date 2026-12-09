// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Contexts a plugin hands the window (ADR 0011, Thatch 0.4; docs/web.md,
// "Plugins"), in the vault worker: what the desktop's backend checks in
// plugin_host.rs and thatch-kube's hub.rs. Pure functions; the worker
// keeps and opens them.
//
// - addKubeconfig: a kubeconfig that carries its credentials (no exec,
//   no auth-provider, no file), described for the person's dialog, its
//   contexts renamed `name (2)` where a name is taken.
// - addLinkedContext: a recipe, a POST to an object's subresource
//   through the window's context, whose answer holds a kubeconfig at a
//   path (base64 or plain), kept in this browser; the credentials it
//   gives stay in the worker's memory.

import YAML from 'yaml';
import { classify, parseKubeconfig, resolve } from './kubeconfig.js';

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// jwtExp is a bearer token's exp (seconds), when it is a JWT.
export function jwtExp(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const c = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(parts[1].length / 4) * 4, '=')));
    return Number.isFinite(c.exp) ? c.exp : null;
  } catch {
    return null;
  }
}

const RUNS = 'A user runs a command to get its credentials; a plugin\'s kubeconfig must carry them.';
const FILES = 'It reads its credentials from a file; a plugin\'s kubeconfig must carry them.';

// describe tells the window what a kubeconfig a plugin hands it holds, as
// plugin_describe_kubeconfig does: its contexts as they would be named
// (taken: the names there are), their servers and users, when its token
// ends, or why it is not added. No secret comes back. The browser also
// refuses a context it could not open (an http server, a proxy).
export function describe(text, taken = []) {
  let kc;
  try {
    kc = parseKubeconfig(text);
  } catch (e) {
    return { contexts: [], tokenExpiresAt: null, problem: e.message };
  }
  const names = new Set(taken);
  const contexts = [];
  let exp = null;
  let problem = null;
  for (const c of kc.contexts) {
    const r = resolve(kc, c.name);
    const u = (r && r.user) || {};
    const cl = (r && r.cluster) || {};
    if (u.exec || u['auth-provider']) problem = problem || RUNS;
    else if (str(u.tokenFile) || (str(u['client-certificate']) && !str(u['client-certificate-data']))
      || (str(u['client-key']) && !str(u['client-key-data'])) || (str(cl['certificate-authority']) && !str(cl['certificate-authority-data']))) problem = problem || FILES;
    else {
      const how = classify(r);
      if (how.how === 'broken') problem = problem || how.reason;
      else if (how.how === 'desktop') problem = problem || `${how.reason} The browser could not open it.`;
    }
    let name = c.name;
    for (let i = 2; names.has(name); i++) name = `${c.name} (${i})`;
    names.add(name);
    contexts.push({
      name, renamedFrom: name === c.name ? null : c.name, cluster: (r && r.clusterName) || '', server: str(cl.server) || '',
      user: (r && r.userName) || '', namespace: (r && r.namespace) || null, insecure: cl['insecure-skip-tls-verify'] === true,
    });
    const e = jwtExp(str(u.token));
    if (e) exp = exp ? Math.min(exp, e) : e;
  }
  return { contexts, tokenExpiresAt: exp, problem };
}

// renamed is a kubeconfig's text with its contexts renamed as describe
// named them; the text itself when none is.
export function renamed(text, described) {
  const map = new Map(described.contexts.filter((c) => c.renamedFrom).map((c) => [c.renamedFrom, c.name]));
  if (!map.size) return text;
  const doc = YAML.parse(String(text), { maxAliasCount: 100 });
  for (const c of doc.contexts || []) if (c && map.has(c.name)) c.name = map.get(c.name);
  if (map.has(doc['current-context'])) doc['current-context'] = map.get(doc['current-context']);
  return YAML.stringify(doc);
}

const SIMPLE = /^(\.[A-Za-z0-9_-]+)+$/;

// linkedRecipe checks addLinkedContext's arguments again, as the
// backend does (plugin_host.rs, hub.rs): a POST to an object's
// subresource, a path into its answer. It throws with why.
export function linkedRecipe(source, a) {
  if (!isObj(a)) throw new Error('A linked context takes { name, path, kubeconfigPath }.');
  const path = String(a.path || '');
  const seg = path.split('/');
  const rest = seg[1] === 'api' ? seg.slice(3) : seg[1] === 'apis' ? seg.slice(4) : null;
  const obj = rest && rest[0] === 'namespaces' && rest.length === 5 ? rest.slice(2) : rest;
  if (!path.startsWith('/') || /[?#%\\\s]/.test(path) || seg.slice(1).some((s) => !s || s === '.' || s === '..') || !obj || obj.length !== 3 || obj[0] === 'namespaces') {
    throw new Error(`${path || 'The request'} is not the path of an object's subresource.`);
  }
  if (!SIMPLE.test(a.kubeconfigPath || '')) throw new Error('kubeconfigPath is not a path into the answer, like .status.kubeconfig.');
  if (a.expiresPath !== undefined && a.expiresPath !== null && !SIMPLE.test(a.expiresPath)) throw new Error('expiresPath is not a path into the answer.');
  if (a.body !== undefined && !isObj(a.body)) throw new Error('The request\'s body is not an object.');
  const name = String(a.name || '').trim().slice(0, 120);
  if (!name) throw new Error('A linked context needs a name.');
  const badge = typeof a.badge === 'string' ? a.badge.trim().slice(0, 24) : '';
  return {
    source, name, badge: badge || null, path, body: a.body || {}, kubeconfigPath: a.kubeconfigPath, expiresPath: a.expiresPath || null,
    // as the desktop names it (hub.rs, add_linked)
    fullName: badge ? `${source} › ${name} (${badge})` : `${source} › ${name}`,
  };
}

// at is the value at a simple path (.status.kubeconfig) of a value.
export function at(v, path) {
  let x = v;
  for (const k of String(path).split('.').slice(1)) {
    if (!isObj(x)) return undefined;
    x = x[k];
  }
  return x;
}

// kubeconfigOf reads the kubeconfig a linked context's request answered,
// at its kubeconfigPath, base64 or plain, and when its credentials end
// (ms): the answer's expiresPath, else its token's exp, else in 10
// minutes. The context it opens is the kubeconfig's current one, else
// its first; it must carry its credentials.
export function kubeconfigOf(answer, recipe, now = Date.now()) {
  const v = at(answer, recipe.kubeconfigPath);
  if (typeof v !== 'string' || !v.trim()) throw new Error(`The answer has no kubeconfig at ${recipe.kubeconfigPath}.`);
  let text = v;
  if (!/[:\n]/.test(v.trim())) {
    try {
      const bin = atob(v.trim());
      text = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    } catch { /* plain */ }
  }
  const kc = parseKubeconfig(text);
  const name = kc.current && kc.contexts.some((c) => c.name === kc.current) ? kc.current : kc.contexts[0].name;
  const r = resolve(kc, name);
  const how = classify(r);
  if (how.how !== 'direct') throw new Error(`The kubeconfig it answered cannot be opened here: ${how.reason || 'it runs a command to sign in'}`);
  let until = null;
  if (recipe.expiresPath) {
    const e = at(answer, recipe.expiresPath);
    const t = typeof e === 'number' ? e * 1000 : Date.parse(e);
    if (Number.isFinite(t)) until = t;
  }
  if (!until) {
    const e = jwtExp(r.user && r.user.token);
    if (e) until = e * 1000;
  }
  return { r, until: until || now + 10 * 60e3 };
}
