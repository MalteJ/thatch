// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The profiles built into Thatch (ADR 0005), for Kubernetes' own kinds:
// data, which lifeOf (timeline.js) reads. Other kinds' profiles come from
// plugins (ADR 0008, plugins.js). A kind without one has its events as
// marks.

import { DEPLOYMENT, REPLICASET } from './deployment.js';
import { NODE } from './node.js';
import { POD } from './pod.js';
import { pluginProfile } from '../plugins.js';

export const PROFILES = [POD, DEPLOYMENT, REPLICASET, NODE];

const BY = new Map();
for (const p of PROFILES) for (const g of p.groups || [p.group]) BY.set(`${g}/${p.kind}`, p);

// profileFor is the profile of a group's kind, or null: an active
// plugin's (plugins.js), which wins, or Thatch's own.
export function profileFor(group, kind, plugins = []) {
  return pluginProfile(plugins, group, kind) || BY.get(`${group || ''}/${kind}`) || null;
}

export { DEPLOYMENT, NODE, POD, REPLICASET };
