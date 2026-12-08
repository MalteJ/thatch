// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// engines.thatch, read as the backend reads it: the shared cases.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { incompatible, needs, parseRange, satisfies, takesBefore } from './semver.js';
import { active, load } from './plugins.js';

const cases = JSON.parse(readFileSync(new URL('../crates/thatch-plugins/testdata/engines.json', import.meta.url), 'utf8'));

describe('a range', () => {
  it('takes the versions in it, case by case', () => {
    const wrong = cases.satisfies.filter(([r, v, want]) => satisfies(v, r) !== want);
    expect(wrong).toEqual([]);
  });
  it('is said in words', () => {
    for (const [r, words] of cases.needs) expect(needs(r)).toBe(words);
  });
  it('is not one when it is not written as one', () => {
    for (const r of cases.invalid) expect(parseRange(r), r).toBe(null);
  });
  it('says why a plugin does not fit', () => {
    expect(incompatible('>=0.2.0', '0.1.1')).toBe('needs Thatch ≥ 0.2.0; this is Thatch 0.1.1');
    expect(incompatible('>=0.2.0', '0.2.0-dev')).toBe('');
    expect(incompatible('>=0.2.0', '')).toBe('');
  });
});

describe('a plugin for another Thatch', () => {
  const manifest = (range) => ({
    id: 'acme.widgets', name: 'Widgets', version: '1.0.0', publisher: 'acme', engines: { thatch: range },
    activation: { apiGroups: ['widgets.acme.io'] },
  });
  it('is listed with what it needs, and never active', () => {
    const [p] = load([{ id: 'acme.widgets', version: '1.0.0', enabled: true, manifest: manifest('>=0.3.0') }], () => {}, '0.2.4');
    expect(p.problems).toEqual([]);
    expect(p.needs).toBe('needs Thatch ≥ 0.3.0; this is Thatch 0.2.4');
    expect(active([p], ['widgets.acme.io'])).toEqual([]);
    const [q] = load([{ id: 'acme.widgets', version: '1.0.0', enabled: true, manifest: manifest('^0.2') }], () => {}, '0.2.4');
    expect(q.needs).toBe('');
    expect(active([q], ['widgets.acme.io'])).toEqual([q]);
  });
  it('whose range is not one has a problem', () => {
    const [p] = load([{ id: 'acme.widgets', version: '1.0.0', enabled: true, manifest: manifest('soon') }], () => {}, '0.2.4');
    expect(p.problems).toContain('engines.thatch is not a version range');
  });
});

describe('takesBefore (ADR 0011: perspectives need Thatch 0.3.0)', () => {
  it('says whether a range takes a version before another', () => {
    const t = (r) => takesBefore(r, '0.3.0');
    expect([t('>=0.3.0'), t('^0.3.1'), t('0.3.x'), t('>0.2.99'), t('>=1.0.0 || ^0.3'), t('>=0.2.0 <0.2.5')]).toEqual([false, false, false, true, false, true]);
    expect([t('>=0.2.0'), t('*'), t('<1.0.0'), t('>=0.2.0 <0.3.0 || >=0.4.0'), t('=0.2.1')]).toEqual([true, true, true, true, true]);
    expect([t('>=0.4.0 <0.3.0'), t('nonsense')]).toEqual([false, false]);
  });
});
