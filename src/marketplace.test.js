// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The marketplace's index as the window reads it: its versions, what
// installs here, updates and what they ask for more, recommendations and
// search.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { installable, pageActions, parseIndex, recommended, search, suggestionOf, updateOf, updates, whyNot } from './marketplace.js';
import { compareVersions } from './semver.js';

const raw = JSON.parse(readFileSync(new URL('./test-fixtures/marketplace-index.json', import.meta.url), 'utf8'));
const index = parseIndex(raw);
const byId = (id) => index.plugins.find((e) => e.id === id);
const PERMS = byId('maltej.feos').versions[0].permissions;

describe('the index', () => {
  it('is read with its plugins and versions', () => {
    expect(index.signed).toBe(false);
    expect(index.plugins.map((e) => e.id)).toEqual(['maltej.feos', 'acme.widgets', 'acme.gadgets']);
    const f = byId('maltej.feos');
    expect(f.publisher.name).toBe('Malte Janduda');
    expect(f.groups).toContain('sandbox.feos.neonephos.org');
    expect(f.versions[0]).toMatchObject({ version: '0.2.0', released: true });
    expect(f.versions[0].sha256).toMatch(/^[0-9a-f]{64}$/);
  });
  it('is refused when it is not one; a bad entry or version is left out', () => {
    expect(() => parseIndex({ schema: 2, plugins: [] })).toThrow(/schema 1/);
    expect(() => parseIndex(null)).toThrow();
    const r = parseIndex({ schema: 1, plugins: [
      { id: 'Bad', name: 'x', versions: [] },
      { id: 'a.b', name: 'B', versions: [{ version: 'soon' }, { version: '1.0.0', url: 'http://x/y', sha256: 'f'.repeat(64) }, { version: '1.1.0' }] },
    ] });
    expect(r.plugins.map((e) => e.id)).toEqual(['a.b']);
    expect(r.problems).toHaveLength(2);
    // an http URL is not a package; a version without one is not released
    expect(r.plugins[0].versions.map((v) => [v.version, v.released])).toEqual([['1.1.0', false], ['1.0.0', false]]);
  });
  it('orders versions as semver does', () => {
    expect(['0.10.0', '0.2.0', '0.2.0-rc.1', '1.0.0'].sort(compareVersions)).toEqual(['0.2.0-rc.1', '0.2.0', '0.10.0', '1.0.0']);
  });
});

describe('what installs here', () => {
  it('is the newest released version this Thatch takes', () => {
    expect(installable(byId('maltej.feos'), '0.1.2').version).toBe('0.2.0');
    expect(installable(byId('maltej.feos'), '0.1.1')).toBe(null);
    expect(whyNot(byId('maltej.feos'), '0.1.1')).toBe('it needs Thatch ≥ 0.1.2; this is Thatch 0.1.1');
    expect(whyNot(byId('acme.widgets'), '0.2.0')).toBe('not released yet');
    expect(whyNot(byId('acme.gadgets'), '0.2.0')).toMatch(/needs Thatch ≥ 9\.0\.0/);
  });
});

describe('an update', () => {
  const installed = (version, granted) => ({ id: 'maltej.feos', version, granted });
  it('is a newer version that installs here', () => {
    expect(updateOf(installed('0.1.0', PERMS), byId('maltej.feos'), '0.1.2')).toMatchObject({ from: '0.1.0', to: { version: '0.2.0' }, more: [] });
    expect(updateOf(installed('0.2.0', PERMS), byId('maltej.feos'), '0.1.2')).toBe(null);
    expect(updateOf(installed('0.3.0', PERMS), byId('maltej.feos'), '0.1.2')).toBe(null);
    expect(updateOf(installed('0.1.0', PERMS), byId('maltej.feos'), '0.1.1')).toBe(null); // not for this Thatch
  });
  it('says what it asks for beyond the grant: then it is not taken by itself', () => {
    const less = { kube: PERMS.kube.filter((r) => !(r.resources || []).includes('rolebindings')) };
    const u = updateOf(installed('0.1.0', less), byId('maltej.feos'), '0.1.2');
    expect(u.more.length).toBeGreaterThan(0);
    expect(u.more.join(' ')).toMatch(/rolebindings/);
    expect(updateOf(installed('0.1.0', null), byId('maltej.feos'), '0.1.2').more.length).toBeGreaterThan(0);
  });
  it('is found for each installed plugin', () => {
    const m = updates([installed('0.1.0', PERMS), { id: 'x.y', version: '1.0.0' }], index, '0.1.2');
    expect([...m.keys()]).toEqual(['maltej.feos']);
    expect(updates([installed('0.1.0', PERMS)], null, '0.1.2').size).toBe(0);
  });
});

describe('recommendations', () => {
  it('are the plugins whose groups the cluster serves, not installed', () => {
    expect(recommended(index, ['', 'apps', 'sandbox.feos.neonephos.org'], []).map((e) => e.id)).toEqual(['maltej.feos']);
    expect(recommended(index, new Set(['sandbox.gardener.cloud']), []).map((e) => e.id)).toEqual(['maltej.feos']);
    expect(recommended(index, ['sandbox.feos.neonephos.org'], [{ id: 'maltej.feos' }])).toEqual([]);
    expect(recommended(index, ['apps'], [])).toEqual([]);
    expect(recommended(index, null, [])).toEqual([]);
    expect(suggestionOf(byId('maltej.feos'), ['sandbox.gardener.cloud'])).toBe(byId('maltej.feos').suggestion);
    expect(suggestionOf(byId('acme.widgets'), ['apps', 'widgets.acme.io'])).toBe('This cluster serves widgets.acme.io. The plugin Widgets knows it — install it?');
  });
});

describe('search', () => {
  it('finds by name, description, publisher and group', () => {
    expect(search(index, '').length).toBe(3);
    expect(search(index, 'feos').map((e) => e.id)).toEqual(['maltej.feos']);
    expect(search(index, 'acme later').map((e) => e.id)).toEqual(['acme.gadgets']);
    expect(search(index, 'widgets.acme.io').map((e) => e.id)).toEqual(['acme.widgets']);
    expect(search(index, 'Janduda')).toHaveLength(1);
    expect(search(index, 'nothing-like-it')).toEqual([]);
  });
});

describe('a marketplace plugin page\'s buttons', () => {
  const entry = { id: 'maltej.gardener', versions: [
    { version: '0.2.0', released: true, engines: '>=0.5.0' },
    { version: '0.1.1', released: true, engines: '>=0.4.0' },
    { version: '0.0.9', released: true, engines: '>=0.3.0' },
  ] };
  const one = { id: 'x', versions: [{ version: '0.1.1', released: true, engines: '>=0.4.0' }] };

  it('Install the newest when it fits', () => {
    const a = pageActions(one, { version: '0.4.0' });
    expect([a.main.label, a.main.disabled, a.thatch, a.older]).toEqual(['Install 0.1.1', false, null, null]);
  });
  it('the newest needs a newer Thatch: disabled, with why, and the update that is ready', () => {
    const a = pageActions(one, { version: '0.3.0', update: { status: 'ready', version: '0.4.1' } });
    expect([a.main.label, a.main.disabled]).toEqual(['Install 0.1.1', true]);
    expect(a.main.why).toMatch(/0\.4\.0/);
    expect(a.thatch).toEqual({ do: 'restart', label: 'Update Thatch to 0.4.1' });
  });
  it('without an update that fits: check for one; a download that fits: get it', () => {
    expect(pageActions(one, { version: '0.3.0', update: { status: 'idle' } }).thatch.do).toBe('check');
    expect(pageActions(one, { version: '0.3.0', update: { status: 'ready', version: '0.3.5' } }).thatch.do).toBe('check');
    expect(pageActions(one, { version: '0.3.0', update: { status: 'none' } }).thatch.note).toMatch(/No newer/);
    expect(pageActions(one, { version: '0.3.0', update: { status: 'checking' } }).thatch.disabled).toBe(true);
    expect(pageActions(one, { version: '0.3.0', update: { status: 'unsupported', version: '0.4.1', url: 'https://x/tag/v0.4.1' } }).thatch).toMatchObject({ do: 'open', label: 'Get Thatch 0.4.1' });
    expect(pageActions(one, { version: '0.3.0', update: { status: 'downloading', version: '0.4.1' } }).thatch.disabled).toBe(true);
  });
  it('an older version that fits this Thatch is offered too', () => {
    const a = pageActions(entry, { version: '0.4.0', update: { status: 'idle' } });
    expect([a.main.label, a.main.disabled, a.older.label]).toEqual(['Install 0.2.0', true, 'Install 0.1.1 (for this Thatch)']);
    const b = pageActions(entry, { version: '0.4.0', had: { version: '0.0.9' } });
    expect([b.main.label, b.older.label]).toEqual(['Update to 0.2.0', 'Update to 0.1.1 (for this Thatch)']);
    expect(pageActions(entry, { version: '0.4.0', had: { version: '0.1.1' } }).older).toBe(null);
  });
  it('installed at the newest; not released', () => {
    expect(pageActions(one, { version: '0.4.0', had: { version: '0.1.1' } }).installed).toBe('0.1.1');
    expect(pageActions({ versions: [] }, { version: '0.4.0' }).why).toBe('not released yet');
  });
});
