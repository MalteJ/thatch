// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Requests made for a plugin (ADR 0008): by its frame, and by its
// declared actions. The window checks each against what the plugin
// declares and what the person granted it; the backend checks it again
// (transport.js passes the plugin's id); the API server checks the
// person's RBAC.

import * as transport from '../transport.js';
import { errorOf } from '../kube.js';
import { isGranted } from '../plugins.js';
import { check } from './permissions.js';

const refusal = (plugin, why) => ({
  status: 403, contentType: 'application/json',
  text: JSON.stringify({ kind: 'Status', apiVersion: 'v1', status: 'Failure', reason: 'Forbidden', code: 403,
    message: `The plugin ${plugin.name || plugin.id} may not do this: ${why}.` }),
});

const acceptOf = (headers) => {
  for (const [k, v] of Object.entries(headers || {})) if (/^accept$/i.test(k)) return String(v);
  return '';
};

// refusedWhy says why a plugin may not make a request, or ''.
export function refusedWhy(plugin, req) {
  if (!plugin) return 'there is no such plugin';
  if (!plugin.enabled || plugin.problems.length) return 'it is turned off or its manifest is wrong';
  if (!isGranted(plugin)) return 'the person has not granted what it asks for';
  const r = { method: req.method || 'GET', path: req.path, query: req.query, accept: acceptOf(req.headers) };
  return check(plugin.permissions, r) || check(plugin.granted, r);
}

// request makes a request for a plugin, or answers 403 itself.
export async function request(plugin, req) {
  const why = refusedWhy(plugin, req);
  if (why) return refusal(plugin || { id: '?' }, why);
  return transport.request({ ...req, plugin: plugin.id });
}

// stream makes a streaming request for a plugin, or answers 403 itself.
export async function stream(plugin, req, onChunk, onStart) {
  const why = refusedWhy(plugin, req);
  if (why) {
    const r = refusal(plugin || { id: '?' }, why);
    if (onStart) onStart({ status: r.status, contentType: r.contentType });
    onChunk(r.text);
    return { status: r.status, contentType: r.contentType };
  }
  return transport.stream({ ...req, plugin: plugin.id }, onChunk, onStart);
}

const ok = (s) => s >= 200 && s < 300;

// call makes a JSON request for a plugin and returns its body, parsed, or
// throws an ApiError, as kube.js's calls do.
export async function call(plugin, path, { method = 'GET', body, contentType, query, accept = 'application/json', signal } = {}) {
  const headers = { Accept: accept };
  if (body !== undefined) headers['Content-Type'] = contentType || 'application/json';
  const res = await request(plugin, {
    method, path, query, headers, signal,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  if (!ok(res.status)) throw errorOf(res.status, res.text);
  if (!res.text) return null;
  try { return JSON.parse(res.text); } catch { return res.text; }
}
