// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The marketplace (ADR 0010), as the window reads it: the index the
// backend fetched and checked (thatch.marketplaceIndex), its plugins and
// versions, what is installable on this Thatch, which installed plugin
// has an update and whether it asks for more than was granted, and which
// plugins a cluster's API groups recommend. The backend downloads a
// package, checks its SHA-256 against the index and installs it; nothing
// here decides that.

import { isSvg } from './svgicon.js';
import { compareVersions, incompatible, parseVersion } from './semver.js';
import { missing } from './plugin-host/permissions.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.length > 0;
const ID = /^[a-z0-9-]+\.[a-z0-9-]+$/;
const SHA256 = /^[0-9a-f]{64}$/;

// parseIndex reads an index: { generated, signed, plugins }, each plugin
// with its versions newest first, each version { version, url, sha256,
// engines, permissions, released }. An entry that is not one is left out
// (problems says which); an index that is not one throws.
export function parseIndex(raw) {
  if (!isObj(raw) || raw.schema !== 1 || !Array.isArray(raw.plugins)) throw new Error('the marketplace\'s index is not one Thatch reads (schema 1)');
  const problems = [];
  const plugins = [];
  for (const [i, e] of raw.plugins.entries()) {
    if (!isObj(e) || !ID.test(e.id || '') || !isStr(e.name) || !Array.isArray(e.versions)) { problems.push(`plugins[${i}] is not a plugin's entry`); continue; }
    const versions = [];
    for (const v of e.versions) {
      if (!isObj(v) || !parseVersion(v.version)) { problems.push(`${e.id}: a version that is not one`); continue; }
      const released = isStr(v.url) && /^https:\/\//.test(v.url) && SHA256.test(v.sha256 || '');
      versions.push({
        version: v.version, url: released ? v.url : null, sha256: released ? v.sha256 : null, released,
        engines: isObj(v.engines) && isStr(v.engines.thatch) ? v.engines.thatch : null,
        permissions: isObj(v.permissions) ? v.permissions : null,
      });
    }
    versions.sort((a, b) => compareVersions(b.version, a.version));
    const pub = isObj(e.publisher) ? e.publisher : { id: String(e.publisher || e.id.split('.')[0]) };
    plugins.push({
      id: e.id, name: e.name, description: isStr(e.description) ? e.description : '',
      publisher: { id: pub.id || e.id.split('.')[0], name: pub.name || pub.id || '', github: pub.github || null },
      repository: isStr(e.repository) && /^https:\/\//.test(e.repository) ? e.repository : null,
      license: isStr(e.license) ? e.license : '', homepage: isStr(e.homepage) ? e.homepage : null,
      groups: isObj(e.activation) && Array.isArray(e.activation.apiGroups) ? e.activation.apiGroups.filter(isStr) : [],
      suggestion: isStr(e.suggestion) ? e.suggestion : null,
      icon: isSvg(e.icon) ? e.icon : null, // an SVG's text (svgicon.js)
      versions,
    });
  }
  return { generated: isStr(raw.generated) ? raw.generated : null, signed: raw.signed === true, plugins, problems };
}

// installable is a plugin's newest version that has a package and whose
// engines.thatch takes this Thatch, or null.
export function installable(entry, thatch) {
  return (entry && entry.versions.find((v) => v.released && !(v.engines && incompatible(v.engines, thatch)))) || null;
}

// why is why none of a plugin's versions installs here, in words; '' when
// one does.
export function whyNot(entry, thatch) {
  if (!entry || installable(entry, thatch)) return '';
  const released = entry.versions.filter((v) => v.released);
  if (!released.length) return 'not released yet';
  return `it ${incompatible(released[0].engines, thatch)}`;
}

// updateOf is the update the index has for an installed plugin: { from,
// to (a version), more (the permissions it asks for beyond the grant, in
// words) }, or null.
export function updateOf(plugin, entry, thatch) {
  const to = installable(entry, thatch);
  if (!plugin || !to || compareVersions(to.version, plugin.version) <= 0) return null;
  return { from: plugin.version, to, more: to.permissions ? missing(plugin.granted, to.permissions) : [] };
}

// updates are the updates of the installed plugins: Map id → update.
export function updates(plugins, index, thatch) {
  const out = new Map();
  if (!index) return out;
  for (const p of plugins || []) {
    const u = updateOf(p, index.plugins.find((e) => e.id === p.id), thatch);
    if (u) out.set(p.id, u);
  }
  return out;
}

// recommended are the plugins a cluster's API groups (its discovery)
// recommend: one activates on a group it serves, and is not installed.
// Worked out here; nothing of the cluster leaves the machine.
export function recommended(index, groups, installed) {
  if (!index || !groups) return [];
  const has = groups instanceof Set ? groups : new Set(groups);
  const mine = new Set((installed || []).map((p) => p.id));
  return index.plugins.filter((e) => !mine.has(e.id) && e.groups.some((g) => has.has(g)));
}

// search finds plugins by name, id, description, publisher and
// activation group; every word must be somewhere.
export function search(index, q) {
  const list = (index && index.plugins) || [];
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  return list.filter((e) => {
    const hay = [e.name, e.id, e.description, e.publisher.name, e.publisher.id, ...e.groups].join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// suggestionOf is what the hint in a cluster's window says for a plugin it
// recommends: the entry's own suggestion, else a plain one.
export function suggestionOf(entry, groups) {
  if (entry.suggestion) return entry.suggestion;
  const has = new Set(groups);
  const g = entry.groups.filter((x) => has.has(x));
  return `This cluster serves ${g.join(', ')}. The plugin ${entry.name} knows ${g.length === 1 ? 'it' : 'them'} — install it?`;
}

// pageActions are what a marketplace plugin's page offers, in the
// dialog's foot (Thatch 0.4.2): { installed } when its newest version is
// installed; else { main } (Install or Update to the newest released
// version, disabled with why when it needs another Thatch), { thatch }
// (how to get a Thatch it fits: restart into the update that is ready,
// download it, or check for one) and { older } (the newest version that
// fits this Thatch, when that is not the newest). had is the installed
// plugin, update the updater's state (ADR 0009).
export function pageActions(entry, { had = null, version, update = null } = {}) {
  const out = { installed: null, main: null, thatch: null, older: null, why: '' };
  const released = ((entry && entry.versions) || []).filter((v) => v.released);
  if (!released.length) { out.why = 'not released yet'; return out; }
  const newest = released[0];
  if (had && compareVersions(newest.version, had.version) <= 0) { out.installed = had.version; return out; }
  const verb = had ? 'Update to' : 'Install';
  const needs = version === null || version === undefined ? '' : incompatible(newest.engines, version);
  out.main = { version: newest, label: `${verb} ${newest.version}`, disabled: !!needs, why: needs ? `It ${needs}.` : '' };
  if (!needs) return out;
  // a Thatch that fits: the updater's, when it has one
  const st = update || {};
  const fits = st.version && !incompatible(newest.engines, st.version);
  if (fits && st.status === 'ready') out.thatch = { do: 'restart', label: `Update Thatch to ${st.version}` };
  else if (fits && st.status === 'downloading') out.thatch = { do: 'wait', label: `Thatch ${st.version} is downloading…`, disabled: true };
  else if (fits && st.url) out.thatch = { do: 'open', label: `Get Thatch ${st.version}`, url: st.url };
  else if (st.status === 'checking') out.thatch = { do: 'wait', label: 'Checking for updates…', disabled: true };
  else if (st.status !== undefined || update) out.thatch = { do: 'check', label: 'Check for updates', note: st.status === 'none' ? 'No newer Thatch yet.' : '' };
  // an older version that fits this Thatch
  const to = installable(entry, version);
  if (to && (!had || compareVersions(to.version, had.version) > 0)) out.older = { version: to, label: `${verb} ${to.version} (for this Thatch)` };
  return out;
}
