// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The sidebar's kinds, from discovery (ADR 0004): the common ones first,
// in sections, then the other groups, custom resources by group.

import { allows } from './kube.js';

// SECTIONS are the common kinds, by group and resource, in order.
export const SECTIONS = [
  { key: 'workloads', label: 'Workloads', icon: 'box', kinds: [
    ['', 'pods'], ['apps', 'deployments'], ['apps', 'replicasets'], ['apps', 'statefulsets'], ['apps', 'daemonsets'],
    ['batch', 'jobs'], ['batch', 'cronjobs'],
  ] },
  { key: 'network', label: 'Network', icon: 'network', kinds: [
    ['', 'services'], ['networking.k8s.io', 'ingresses'], ['networking.k8s.io', 'ingressclasses'],
    ['networking.k8s.io', 'networkpolicies'], ['discovery.k8s.io', 'endpointslices'], ['', 'endpoints'],
  ] },
  { key: 'config', label: 'Config & Storage', icon: 'layers', kinds: [
    ['', 'configmaps'], ['', 'secrets'], ['', 'persistentvolumeclaims'], ['', 'persistentvolumes'],
    ['storage.k8s.io', 'storageclasses'], ['autoscaling', 'horizontalpodautoscalers'], ['policy', 'poddisruptionbudgets'],
    ['', 'resourcequotas'], ['', 'limitranges'],
  ] },
  { key: 'access', label: 'Access', icon: 'key', kinds: [
    ['', 'serviceaccounts'], ['rbac.authorization.k8s.io', 'roles'], ['rbac.authorization.k8s.io', 'rolebindings'],
    ['rbac.authorization.k8s.io', 'clusterroles'], ['rbac.authorization.k8s.io', 'clusterrolebindings'],
  ] },
  { key: 'cluster', label: 'Cluster', icon: 'server', kinds: [
    ['', 'nodes'], ['', 'namespaces'], ['', 'events'], ['apiextensions.k8s.io', 'customresourcedefinitions'],
    ['scheduling.k8s.io', 'priorityclasses'], ['node.k8s.io', 'runtimeclasses'], ['coordination.k8s.io', 'leases'],
    ['admissionregistration.k8s.io', 'mutatingwebhookconfigurations'], ['admissionregistration.k8s.io', 'validatingwebhookconfigurations'],
    ['apiregistration.k8s.io', 'apiservices'],
  ] },
];

// Kinds left out of the sidebar: duplicates of others, and deprecated.
const HIDDEN = new Set(['events.k8s.io/events', '/componentstatuses']);

export const kindKey = (k) => `${k.group}/${k.resource}`;

// isBuiltIn says whether a group is Kubernetes' own.
export function isBuiltIn(group) {
  return group === '' || ['apps', 'batch', 'autoscaling', 'policy'].includes(group)
    || /(^|\.)k8s\.io$/.test(group) && !/x-k8s\.io$/.test(group) && !/^(gateway\.networking|snapshot\.storage|metrics)\.k8s\.io$/.test(group);
}

// listable are the kinds that can be listed and that the sidebar shows.
export function listable(kinds) {
  return kinds.filter((k) => k.verbs.includes('list') && !HIDDEN.has(kindKey(k)));
}

// matches says whether a kind matches a search as kubectl would take it:
// its kind, plural, singular, short names or group.
export function matches(k, q) {
  const t = q.trim().toLowerCase();
  if (!t) return true;
  return [k.kind, k.resource, k.singular, k.group, ...(k.shortNames || [])].some((x) => x && x.toLowerCase().includes(t));
}

// sidebar arranges kinds: the sections of common kinds, then the other
// groups (custom ones first, then Kubernetes' own), each sorted. With
// rules (a rules review of the namespace), namespaced kinds the person may
// not list are left out, and cluster-scoped ones marked as denied.
export function sidebar(kinds, { review = null, q = '' } = {}) {
  const all = listable(kinds).filter((k) => matches(k, q));
  const denied = (k) => allows(review, 'list', k.group, k.resource) === false;
  const shown = all.filter((k) => !(k.namespaced && denied(k))).map((k) => ({ ...k, denied: denied(k) }));
  const by = new Map(shown.map((k) => [kindKey(k), k]));
  const used = new Set();
  const sections = SECTIONS.map((s) => {
    const items = s.kinds.map(([g, r]) => by.get(`${g}/${r}`)).filter(Boolean);
    items.forEach((k) => used.add(kindKey(k)));
    return { key: s.key, label: s.label, icon: s.icon, items };
  }).filter((s) => s.items.length);
  const groups = new Map();
  for (const k of shown) {
    if (used.has(kindKey(k))) continue;
    if (!groups.has(k.group)) groups.set(k.group, []);
    groups.get(k.group).push(k);
  }
  const list = [...groups.entries()].map(([group, items]) => ({
    group, builtIn: isBuiltIn(group), items: items.sort((a, b) => a.kind.localeCompare(b.kind)),
  }));
  const custom = list.filter((g) => !g.builtIn).sort((a, b) => a.group.localeCompare(b.group));
  const more = list.filter((g) => g.builtIn).sort((a, b) => a.group.localeCompare(b.group));
  return { sections, custom, more, hidden: all.length - shown.length };
}

// findKind is the kind of an apiVersion and kind (an owner reference's, an
// object's): in that version when the cluster serves the kind in it (so a
// body of that version goes to a path of that version), else in the
// version discovery chose.
export function findKind(kinds, apiVersion, kind) {
  const [g, v] = apiVersion.includes('/') ? apiVersion.split('/') : ['', apiVersion];
  const k = kinds.find((x) => x.group === g && x.kind === kind && x.version === v)
    || kinds.find((x) => x.group === g && x.kind === kind && !x.resource.includes('/'));
  if (!k) return null;
  return k.version !== v && (k.versions || []).includes(v) ? { ...k, version: v } : k;
}

// servedKind is the kind a plugin names, { group, kind, version? }, as the
// cluster serves it: in that version when one is named and served, else in
// the version discovery chose; null when the cluster does not serve it.
export function servedKind(kinds, gk) {
  if (!gk || !gk.kind) return null;
  const k = (kinds || []).find((x) => x.group === (gk.group || '') && x.kind === gk.kind && !x.resource.includes('/'));
  if (!k) return null;
  return gk.version && k.version !== gk.version && (k.versions || []).includes(gk.version) ? { ...k, version: gk.version } : k;
}

export function byResource(kinds, group, resource) {
  return kinds.find((k) => k.group === group && k.resource === resource) || null;
}

// apiVersionOf is a kind's apiVersion.
export const apiVersionOf = (k) => (k.group ? `${k.group}/${k.version}` : k.version);
