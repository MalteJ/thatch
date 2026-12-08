// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A plugin's frame may hand the window a context to add (ADR 0011, Thatch
// 0.4), each one only after the person confirms it:
//
//   addKubeconfig(text, { name, ttl })        a kubeconfig, as it is: kept
//       for the session (and gone at the end of ttl) or encrypted. Its
//       manifest must ask for kubeconfigs: { add: true }.
//   addLinkedContext({ name, badge, request: { method: 'POST', path,
//       body }, kubeconfigPath, expiresPath })  a linked context: Thatch
//       keeps the recipe, and gets the credentials with that request,
//       through the window's context, when it needs them. Its manifest's
//       contexts.link must have a pattern for the path.
//
// The window checks them here and shows the person what would be added
// (ui/AddContextDialog.jsx); the backend checks them again
// (plugin_host.rs) and the kubeconfig's content (no exec, no file).

import { isGranted } from '../plugins.js';
import { addsKubeconfigs, mayLink } from './permissions.js';

const MAX_TEXT = 256 * 1024;
const theBridge = async (b) => b || (await import('../bridge.js')).thatch;
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const nameOf = (plugin) => plugin.name || plugin.id;

let asker = null; // the window's dialog: (request) => Promise<answer>
let waiting = false;

// setAsker registers the window's dialog, which shows a request and
// resolves with what the plugin gets back. It returns its unregister.
export function setAsker(fn) {
  asker = fn;
  return () => { if (asker === fn) asker = null; };
}

function usable(plugin) {
  if (!plugin) throw new Error('there is no such plugin');
  if (!plugin.enabled || (plugin.problems || []).length || !isGranted(plugin)) throw new Error(`${nameOf(plugin)} is turned off or not granted`);
}

async function ask(request) {
  if (!asker) throw new Error('this window cannot ask the person now');
  if (waiting) throw new Error('another context waits for the person to confirm it');
  waiting = true;
  try {
    return await asker(request);
  } finally {
    waiting = false;
  }
}

// kubeconfigArgs checks addKubeconfig's arguments: { text, name, ttl }.
export function kubeconfigArgs(text, opts) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('addKubeconfig takes a kubeconfig\'s text');
  if (text.length > MAX_TEXT) throw new Error('the kubeconfig is too long');
  const o = isObj(opts) ? opts : {};
  if (o.name !== undefined && typeof o.name !== 'string') throw new Error('name is not a text');
  if (o.ttl !== undefined && !(Number.isInteger(o.ttl) && o.ttl > 0)) throw new Error('ttl is not a number of seconds');
  return { text, name: (o.name || '').trim().slice(0, 200), ttl: o.ttl };
}

// validUntil is when a kubeconfig's credentials end: the earlier of its
// ttl and its token's own end, in ms; null when neither is known.
export function validUntil(ttl, tokenExpiresAt, now = Date.now()) {
  const t = [ttl ? now + ttl * 1000 : null, tokenExpiresAt ? tokenExpiresAt * 1000 : null].filter((x) => x != null);
  return t.length ? Math.min(...t) : null;
}

// addKubeconfig asks the person, then adds: { added, contexts, kept }, or
// { added: false } when the person cancels.
export async function addKubeconfig(plugin, args, { bridge: b, now = Date.now() } = {}) {
  usable(plugin);
  const bridge = await theBridge(b);
  if (!addsKubeconfigs(plugin.permissions) || !addsKubeconfigs(plugin.granted)) {
    throw new Error(`${nameOf(plugin)} may not add kubeconfigs: its manifest does not ask for kubeconfigs: { add: true }`);
  }
  const { text, name, ttl } = kubeconfigArgs(...(Array.isArray(args) ? args : [args && args.text, args]));
  const described = await bridge.describePluginKubeconfig(text);
  if (described.problem) throw new Error(described.problem);
  if (!described.contexts.length) throw new Error('the kubeconfig has no context');
  const until = validUntil(ttl, described.tokenExpiresAt, now);
  const secs = until ? Math.max(1, Math.round((until - Date.now()) / 1000)) : undefined;
  const answer = await ask({
    type: 'kubeconfig', plugin, name: name || described.contexts[0].cluster || described.contexts[0].name, described, validUntil: until,
    add: (session) => bridge.pluginAddKubeconfig(plugin.id, text, { name, session, ttl: secs }),
  });
  return answer || { added: false };
}

// linkedArgs checks addLinkedContext's argument, as the backend does
// again: a POST to an object's subresource, a path into its answer.
export function linkedArgs(a) {
  if (!isObj(a)) throw new Error('addLinkedContext takes { name, request, kubeconfigPath }');
  const r = isObj(a.request) ? a.request : {};
  if ((r.method || 'POST').toUpperCase() !== 'POST') throw new Error('a linked context\'s request is a POST');
  const path = String(r.path || '');
  const seg = path.split('/');
  const rest = seg[1] === 'api' ? seg.slice(3) : seg[1] === 'apis' ? seg.slice(4) : null;
  const obj = rest && rest[0] === 'namespaces' && rest.length === 5 ? rest.slice(2) : rest;
  if (!path.startsWith('/') || /[?#%\\\s]/.test(path) || seg.slice(1).some((s) => !s || s === '.' || s === '..') || !obj || obj.length !== 3 || obj[0] === 'namespaces') {
    throw new Error(`${path || 'the request'} is not the path of an object's subresource`);
  }
  const simple = (p) => typeof p === 'string' && /^(\.[A-Za-z0-9_-]+)+$/.test(p);
  if (!simple(a.kubeconfigPath)) throw new Error('kubeconfigPath is not a path into the answer, like .status.kubeconfig');
  if (a.expiresPath !== undefined && !simple(a.expiresPath)) throw new Error('expiresPath is not a path into the answer');
  if (r.body !== undefined && !isObj(r.body)) throw new Error('the request\'s body is not an object');
  if (a.badge !== undefined && typeof a.badge !== 'string') throw new Error('badge is not a text');
  return {
    name: String(a.name || '').trim().slice(0, 120), badge: (a.badge || '').trim().slice(0, 24) || undefined, path,
    body: r.body || {}, kubeconfigPath: a.kubeconfigPath, expiresPath: a.expiresPath,
  };
}

// addLinkedContext asks the person, then keeps the recipe: { added, name,
// existed }, or { added: false }. A recipe there already is not asked
// for again; the dialog offers to open it.
export async function addLinkedContext(plugin, arg, { bridge: b, context } = {}) {
  usable(plugin);
  const bridge = await theBridge(b);
  const a = linkedArgs(arg);
  if (!mayLink(plugin.permissions, a.path) || !mayLink(plugin.granted, a.path)) {
    throw new Error(`${nameOf(plugin)} may not make a linked context of ${a.path}: no pattern of its contexts.link allows it`);
  }
  if (arg.from !== undefined && arg.from !== context) throw new Error(`a linked context's source is this window's context, ${context}`);
  // as the backend names it (hub.rs, add_linked)
  const expected = a.badge ? `${context} › ${a.name} (${a.badge})` : `${context} › ${a.name}`;
  const known = ((await bridge.contexts()).contexts || []).find((c) => c.linked && c.linked.from === context && c.name === expected);
  const answer = await ask({
    type: 'linked', plugin, source: context, ...a, existing: known ? known.name : null,
    add: () => bridge.pluginAddLinkedContext(plugin.id, a),
  });
  return answer || { added: false };
}
