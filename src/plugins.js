// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Plugins (ADR 0008): a plugin is its manifest, thatch-plugin.json
// (docs/plugin-manifest.schema.json), and optionally its code, which runs
// in a frame of its own (src/plugin-host/). The backend keeps the
// installed ones (thatch.plugins()) and what the person granted each;
// Thatch bundles none. A plugin is active in a window whose cluster serves
// one of its activation groups. Its contributions (perspectives, kinds,
// actions, glossary) are read here; the host draws them
// (src/plugin-host/).

import { incompatible, parseRange, takesBefore } from './semver.js';
import { contributionProblems, handsContexts, isLegacySection, MAIN, permissionProblems, TONES, usesPerspectives } from './plugin-host/validate.js';
import { missing } from './plugin-host/permissions.js';
import { iconsOf, isSvgPath, svgOf } from './svgicon.js';

const isStr = (v) => typeof v === 'string';
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const strs = (v) => Array.isArray(v) && v.every(isStr);
const strMap = (v) => isObj(v) && Object.values(v).every(isStr);

function regex(src) {
  try { new RegExp(src); return true; } catch { return false; }
}

// timelineProblems are what is wrong with a timeline profile: its shape,
// as lifeOf (timeline.js) reads it.
export function timelineProblems(t, at = 'timeline') {
  const p = [];
  if (!isObj(t)) return [`${at} is not an object`];
  if (t.phases !== undefined && !strs(t.phases) && !strMap(t.phases)) p.push(`${at}.phases is neither a list nor a map of names`);
  if (t.quiet !== undefined && !strs(t.quiet)) p.push(`${at}.quiet is not a list of names`);
  if (t.operations !== undefined) {
    if (!isObj(t.operations)) p.push(`${at}.operations is not an object`);
    else for (const [k, o] of Object.entries(t.operations)) {
      if (isStr(o)) continue;
      if (!isObj(o)
        || (o.ends !== undefined && !strs(o.ends))
        || (o.fails !== undefined && !strs(o.fails))
        || (o.leaves !== undefined && typeof o.leaves !== 'boolean')) p.push(`${at}.operations.${k} is neither a phase nor { ends, fails, leaves }`);
    }
  }
  if (t.calls !== undefined) {
    for (const [i, c] of (Array.isArray(t.calls) ? t.calls : [t.calls]).entries()) {
      const ca = `${at}.calls` + (Array.isArray(t.calls) ? `[${i}]` : '');
      if (!isObj(c) || !isStr(c.reason)) { p.push(`${ca} has no reason`); continue; }
      if (c.label !== undefined && !isStr(c.label)) p.push(`${ca}.label is not a string`);
      for (const k of ['name', 'took', 'exit', 'failed']) {
        if (c[k] !== undefined && !(isStr(c[k]) && regex(c[k]))) p.push(`${ca}.${k} is not a regular expression`);
      }
    }
  }
  if (t.phaseField !== undefined && !isStr(t.phaseField)) p.push(`${at}.phaseField is not a string`);
  if (t.tones !== undefined && !(isObj(t.tones) && Object.values(t.tones).every((v) => TONES.includes(v)))) {
    p.push(`${at}.tones has a tone other than ${TONES.join(', ')}`);
  }
  if (t.icons !== undefined && !strMap(t.icons)) p.push(`${at}.icons is not a map of icon names`);
  if (t.children !== undefined && !(Array.isArray(t.children) && t.children.every((c) => isObj(c) && isStr(c.group) && isStr(c.kind)))) {
    p.push(`${at}.children is not a list of { group, kind }`);
  }
  return p;
}

// problems are what is wrong with a manifest; none when it is fine.
export function problems(m) {
  if (!isObj(m)) return ['the manifest is not an object'];
  const p = [];
  for (const k of ['id', 'name', 'version', 'publisher']) if (!isStr(m[k]) || !m[k]) p.push(`${k} is missing`);
  if (isStr(m.id) && isStr(m.publisher) && (!m.id.startsWith(m.publisher + '.') || !/^[a-z0-9-]+\.[a-z0-9-]+$/.test(m.id))) p.push('id is not publisher.name');
  if (!isObj(m.engines) || !isStr(m.engines.thatch)) p.push('engines.thatch is missing');
  else if (!parseRange(m.engines.thatch)) p.push('engines.thatch is not a version range');
  else if (usesPerspectives(m.contributions) && takesBefore(m.engines.thatch, '0.3.0')) {
    p.push('engines.thatch takes a Thatch before 0.3.0, which has no perspectives, flows or sidebarSections');
  } else if (handsContexts(m.permissions) && takesBefore(m.engines.thatch, '0.4.0')) {
    p.push('engines.thatch takes a Thatch before 0.4.0, which cannot add kubeconfigs or linked contexts');
  }
  if (!isObj(m.activation) || !strs(m.activation.apiGroups) || !m.activation.apiGroups.length) p.push('activation.apiGroups is missing');
  if (m.main !== undefined && !(isStr(m.main) && MAIN.test(m.main))) p.push('main is not a .js file of the package');
  if (m.icon !== undefined && !(isStr(m.icon) && isSvgPath(m.icon))) p.push('icon is not the path of an .svg file of the package');
  p.push(...permissionProblems(m.permissions));
  const kinds = isObj(m.contributions) ? m.contributions.kinds : undefined;
  if (m.contributions !== undefined && !isObj(m.contributions)) p.push('contributions is not an object');
  if (kinds !== undefined) {
    if (!Array.isArray(kinds)) p.push('contributions.kinds is not a list');
    else kinds.forEach((k, i) => {
      const at = `contributions.kinds[${i}]`;
      if (!isObj(k) || !isStr(k.group) || !isStr(k.kind) || !k.kind) { p.push(`${at} has no group and kind`); return; }
      if (k.timeline !== undefined) p.push(...timelineProblems(k.timeline, `${at}.timeline`));
    });
  }
  if (isObj(m.contributions)) p.push(...contributionProblems(m.contributions, m.main !== undefined));
  return p;
}

// load reads the installed plugins, as thatch.plugins() gives them
// ([{ id, version, enabled, manifest }]): each with its manifest, its
// profiles and its problems. A plugin whose manifest is wrong, or whose
// id came before, is skipped with a warning: it has problems and no
// profiles, and is never active. One whose engines.thatch does not take
// this Thatch (its version, thatch) says what it needs, and is never
// active either.
export function load(installed, warn = (msg) => console.warn(msg), thatch = '') {
  const ids = new Set();
  return (installed || []).map((it) => {
    const m = it && it.manifest;
    const p = problems(m);
    // a dev plugin's skills, checked as an install checks them (vite.config.js)
    if (it && Array.isArray(it.skillProblems)) p.push(...it.skillProblems);
    if (!p.length && ids.has(m.id)) p.push(`${m.id} is there twice`);
    if (!p.length && it.id && it.id !== m.id) p.push(`it is installed as ${it.id}, but its manifest says ${m.id}`);
    const id = (isObj(m) && isStr(m.id) && m.id) || (it && it.id) || '?';
    if (p.length) warn(`Thatch skips the plugin ${id}: ${p.join('; ')}.`);
    else ids.add(m.id);
    const ok = !p.length;
    const profiles = ok ? ((m.contributions && m.contributions.kinds) || [])
      .filter((k) => k.timeline)
      .map((k) => Object.freeze({ ...k.timeline, group: k.group, kind: k.kind, plugin: m.id })) : [];
    const c = (ok && m.contributions) || {};
    const granted = (it && it.granted) || null;
    const icons = ok ? iconsOf(it && it.icons) : {};
    return Object.freeze({
      id,
      name: (ok && m.name) || id,
      version: (ok && m.version) || (it && it.version) || '',
      publisher: (ok && m.publisher) || '',
      enabled: !!(it && it.enabled),
      needs: ok ? incompatible(m.engines.thatch, thatch) : '',
      groups: ok ? m.activation.apiGroups : [],
      manifest: m,
      problems: p,
      profiles,
      // What it declares, what the person granted (null: nothing yet), and
      // what of the declared the grant does not cover (ADR 0008).
      permissions: (ok && m.permissions) || {},
      granted,
      pending: ok ? missing(granted, m.permissions || {}) : [],
      main: (ok && m.main) || null,
      // Its icon, an SVG of its package (svgicon.js), and the text of the
      // SVGs its manifest names, by path.
      icon: ok ? svgOf(m.icon, icons) : null,
      icons,
      // ADR 0011: its perspectives; its sections of the Kubernetes
      // perspective's sidebar (Thatch 0.2's perspectives among them); its
      // flows.
      perspectives: (c.perspectives || []).filter((x) => !isLegacySection(x)),
      sections: [...(c.perspectives || []).filter(isLegacySection), ...(c.sidebarSections || [])],
      flows: c.flows || [],
      kinds: c.kinds || [],
      actions: c.actions || [],
      glossary: c.glossary || {},
    });
  });
}

// active are the plugins that a cluster's groups (its discovery) make
// useful: those enabled, without problems, that activate on one of them.
// A plugin whose grant does not cover what it declares is active with its
// declarations, but its code does not run and its actions change nothing
// (src/plugin-host/).
export function active(plugins, groups) {
  const has = groups instanceof Set ? groups : new Set(groups || []);
  return (plugins || []).filter((p) => p.enabled && !p.problems.length && !p.needs && p.groups.some((g) => has.has(g)));
}

// pluginProfile is an active plugin's profile of a group's kind, or null.
export function pluginProfile(plugins, group, kind) {
  for (const p of plugins || []) {
    const f = p.profiles.find((x) => x.group === (group || '') && x.kind === kind);
    if (f) return f;
  }
  return null;
}

// granted says whether the person granted all that a plugin declares: then
// its code runs and its actions may change what they declare.
export const isGranted = (p) => !!p && !!p.granted && !p.pending.length;
