// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The window's routes, in the hash (docs/bridge.md):
//
//   #/                                                  the first kind (pods)
//   #/kinds/<group>/<version>/<plural>                  a list, in the namespace chosen
//   #/kinds/<group>/<version>/<plural>/<ns>/<name>[/<tab>]
//                                                       an object; ns is _ when it has none
//
// The core group is written as "core".

const g = (group) => group || 'core';

export function parseHash(hash) {
  const [p, q = ''] = (hash || '').replace(/^#/, '').split('?');
  const segs = p.split('/').filter(Boolean).map(decodeURIComponent);
  const r = { view: 'home', group: '', version: '', resource: '', ns: '', name: '', tab: '', search: new URLSearchParams(q) };
  if (segs[0] !== 'kinds' || segs.length < 4) return r;
  const group = segs[1] === 'core' ? '' : segs[1];
  const base = { ...r, group, version: segs[2], resource: segs[3] };
  if (segs.length >= 6) return { ...base, view: 'object', ns: segs[4] === '_' ? '' : segs[4], name: segs[5], tab: segs[6] || '' };
  return { ...base, view: 'list' };
}

const enc = encodeURIComponent;

export function listPath(k) {
  return `#/kinds/${enc(g(k.group))}/${enc(k.version)}/${enc(k.resource)}`;
}

export function objectPath(k, ns, name, tab = '') {
  return `${listPath(k)}/${enc(ns || '_')}/${enc(name)}${tab ? '/' + tab : ''}`;
}
