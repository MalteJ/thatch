// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';
import { applySource, choices, choicesOf, derive, sourceProblems } from './schemafrom.js';
import { initial, validate } from '../views/actions/SchemaForm.jsx';

vi.mock('./ui/host.jsx', () => ({ Gloss: () => null, logicConn: () => null }));

const PROFILE = { metadata: { name: 'aws' }, spec: {
  kubernetes: { versions: [{ version: '1.31.2', classification: 'supported' }, { version: '1.30.6', classification: 'deprecated' }, { version: '1.32.0', classification: 'preview' }] },
  machineTypes: [{ name: 'm5.large' }, { name: 'm5.xlarge' }, { name: 'm5.large' }],
} };
const SPEC = {
  get: { group: 'core.gardener.cloud', kind: 'CloudProfile', name: '{{ answers.cloudProfileName }}' },
  fields: {
    kubernetesVersion: { items: '.spec.kubernetes.versions[*]', value: '.version', label: '{{ item.version }} ({{ item.classification }})',
      where: { path: '.classification', notEquals: 'deprecated' } },
    machineType: { enum: '.spec.machineTypes[*].name', default: 'last' },
  },
};

describe('a form from the cluster', () => {
  it('reads a field\'s choices by JSONPath, with labels, without repeats', () => {
    expect(choicesOf(SPEC.fields.machineType, [PROFILE])).toEqual([{ value: 'm5.large', label: 'm5.large' }, { value: 'm5.xlarge', label: 'm5.xlarge' }]);
    expect(choicesOf(SPEC.fields.kubernetesVersion, [PROFILE]).map((c) => c.label)).toEqual(['1.31.2 (supported)', '1.32.0 (preview)']);
    expect(choicesOf({ enum: '.metadata.name' }, [PROFILE, { metadata: { name: 'gcp' } }]).map((c) => c.value)).toEqual(['aws', 'gcp']);
  });

  it('sets them into the schema, as enum and enumLabels, with a default among them', () => {
    const s = applySource({ properties: { kubernetesVersion: { type: 'string', title: 'Version', default: '1.30.6' } } }, SPEC, PROFILE);
    expect(s.properties.kubernetesVersion).toEqual({ type: 'string', title: 'Version', enum: ['1.31.2', '1.32.0'],
      enumLabels: ['1.31.2 (supported)', '1.32.0 (preview)'], default: '1.31.2' });
    expect(s.properties.machineType).toMatchObject({ type: 'string', enum: ['m5.large', 'm5.xlarge'], default: 'm5.xlarge' });
    expect(initial(s, {})).toEqual({ kubernetesVersion: '1.31.2', machineType: 'm5.xlarge' });
    expect(validate(s, { kubernetesVersion: '1.30.6', machineType: 'm5.large' })).toEqual({ kubernetesVersion: 'not one of the choices' });
  });

  it('gives a select its words: enumLabels, an object by value, or oneOf', () => {
    expect(choices({ enum: ['a', 'b'], enumLabels: ['A', 'B'] })).toEqual([{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]);
    expect(choices({ enum: [1, 2], enumLabels: { 2: 'two' } })).toEqual([{ value: 1, label: '1' }, { value: 2, label: 'two' }]);
    expect(choices({ oneOf: [{ const: 'eu', title: 'Europe' }, { const: 'us' }] })).toEqual([{ value: 'eu', label: 'Europe' }, { value: 'us', label: 'us' }]);
    expect(choices({ type: 'string' })).toBeNull();
    expect(validate({ properties: { r: { oneOf: [{ const: 'eu' }] } } }, { r: 'us' })).toEqual({ r: 'not one of the choices' });
  });

  it('works derived fields out anew, and hidden ones never keep a stale answer', () => {
    const schema = { properties: {
      begin: { type: 'string', default: '220000+0100' },
      end: { type: 'string', default: '230000+0100' },
      words: { type: 'string', 'x-hidden': true, 'x-derive': 'from {{ answers.begin }} to {{ answers.end }}' },
      fixed: { type: 'string', 'x-hidden': true, default: 'v2' },
    } };
    // after Back, the answers given hold the old derived and hidden values
    const given = { begin: '010000+0100', words: 'from 220000+0100 to 230000+0100', fixed: 'v1' };
    const v = derive(schema, initial(schema, given), { answers: given });
    expect(v).toEqual({ begin: '010000+0100', end: '230000+0100', words: 'from 010000+0100 to 230000+0100', fixed: 'v2' });
    expect(derive(schema, { ...v, end: '020000+0100' }, {}).words).toBe('from 010000+0100 to 020000+0100');
  });

  it('checks a source', () => {
    expect(sourceProblems(SPEC, 'x')).toEqual([]);
    expect(sourceProblems({ query: { group: 'a', kind: 'B', where: { path: '.x', equals: 1 } }, fields: { n: { enum: '.metadata.name' } }, function: 'f' }, 'x')).toEqual([]);
    expect(sourceProblems({ get: { kind: 'B' } }, 'x')).toEqual(['x.get has no name']);
  });
});
