// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The routes of plugins' perspectives (ADR 0008), beside routes.js's:
//
//   #/p/<plugin>/<entry>        a sidebar section's entry: a filtered list, or a
//                               page of the plugin's code
//
// A perspective's entry that is a kind's list opens routes.js's list.

const enc = encodeURIComponent;

export function parsePluginRoute(hash) {
  const p = (hash || '').replace(/^#/, '').split('?')[0];
  const segs = p.split('/').filter(Boolean).map(decodeURIComponent);
  // A plugin's id has one dot; a perspective's key (ADR 0011) has two.
  if (segs[0] !== 'p' || segs.length < 3 || segs[1].split('.').length !== 2) return null;
  return { plugin: segs[1], entry: segs[2] };
}

export const entryPath = (pluginId, entryId) => `#/p/${enc(pluginId)}/${enc(entryId)}`;
