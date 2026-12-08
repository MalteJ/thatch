// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isGranted, load, problems } from '../plugins.js';

const read = (f) => JSON.parse(fs.readFileSync(new URL(f, import.meta.url), 'utf8'));
const VECTORS = read('../../crates/thatch-plugins/testdata/manifests.json');
const SCHEMA = read('../../docs/plugin-manifest.schema.json');

describe('the manifest\'s rules', () => {
  it('find the problems of every shared case, word for word', () => {
    for (const c of VECTORS.cases) expect({ why: c.why, problems: problems(c.manifest) }).toEqual({ why: c.why, problems: c.problems });
  });

  it('are the schema\'s: its tones, verbs, widgets and steps', async () => {
    const { TONES, VERBS, WIDGETS, STEPS, HOST_TABS } = await import('./validate.js');
    const d = SCHEMA.$defs;
    expect(d.tone.enum).toEqual(TONES);
    expect(d.kubeRule.properties.verbs.items.enum).toEqual(VERBS);
    expect(d.widget.properties.widget.enum).toEqual(WIDGETS);
    expect(d.step.properties.type.enum).toEqual(STEPS);
    expect(d.tab.oneOf[0].enum).toEqual(HOST_TABS);
    expect(SCHEMA.required).toEqual(['id', 'name', 'version', 'publisher', 'engines', 'activation']);
  });
});

describe('a plugin\'s grant', () => {
  const m = VECTORS.cases.find((c) => c.why === 'all kinds of permissions, fine').manifest;
  const inst = (granted) => [{ id: m.id, version: m.version, enabled: true, manifest: m, granted }];

  it('is pending until the person grants what it declares', () => {
    const [p] = load(inst(null), () => {});
    expect(p.pending).toHaveLength(4);
    expect(isGranted(p)).toBe(false);
    const [q] = load(inst(m.permissions), () => {});
    expect(q.pending).toEqual([]);
    expect(isGranted(q)).toBe(true);
  });

  it('asks again for what an update adds', () => {
    const old = { kube: m.permissions.kube };
    const [p] = load(inst(old), () => {});
    expect(p.pending).toEqual([
      'forward a port (8443) to the pods a=b in feos-system: the door',
      'run commands in the pods a=b in x',
      'get tokens of service accounts for door',
    ]);
  });
});
