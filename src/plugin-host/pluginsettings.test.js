// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The Plugins dialog's parts, rendered with the real manifests of the four
// plugins in the marketplace (src/test-fixtures/plugins, copies of their
// thatch-plugin.json): a new install, an update that asks for more, and a
// grant. Thatch 0.4.0 blanked the window here for every plugin with a
// perspective (Contributes read the old perspective shape).

import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { browser, text } from '../test-render.js';
import { perspectiveLine } from './contributes.js';

const DIR = path.resolve(__dirname, '../test-fixtures/plugins');
const MANIFESTS = fs.readdirSync(DIR).filter((f) => f.endsWith('.json')).sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8')));

let html;
let ui;
let foot;
beforeAll(async () => {
  ({ html } = await browser());
  ui = await import('./ui/PluginSettings.jsx');
  foot = await import('../views/Plugins.jsx');
});

const noop = () => {};
// less is what was granted before an update that asks for more: all but
// the first rule
const less = (perms) => ({ ...perms, kube: (perms.kube || []).slice(1) });

describe('the four plugins of the marketplace', () => {
  it('are all here, each with a perspective', () => {
    expect(MANIFESTS.map((m) => m.id)).toEqual(['maltej.feos', 'maltej.gardener', 'maltej.ironcore', 'maltej.istio']);
    for (const m of MANIFESTS) expect((m.contributions.perspectives || []).length).toBeGreaterThan(0);
  });

  for (const m of MANIFESTS) {
    describe(m.name, () => {
      it('a new install from the marketplace', () => {
        const t = text(html(ui.GrantDialog, { manifest: m, fromMarket: true, sha256: 'a'.repeat(64), onGrant: noop, onCancel: noop }));
        expect(t).toContain(`Install ${m.name}?`);
        expect(t).toContain('Grant and install');
        expect(t).toContain(text(perspectiveLine(m.contributions.perspectives[0])));
      });
      it('a new install from a file', () => {
        const t = text(html(ui.GrantDialog, { manifest: m, fromFile: true, onGrant: noop, onCancel: noop }));
        expect(t).toContain('nobody reviewed it');
      });
      it('an update that asks for more than was granted', () => {
        const t = text(html(ui.GrantDialog, { manifest: m, fromMarket: true, installedVersion: '0.0.1', granted: less(m.permissions), onGrant: noop, onCancel: noop }));
        expect(t).toContain(`Update ${m.name}?`);
        expect(t).toContain('It asks for more than you granted');
        expect(t).toContain('Grant and update');
      });
      it('a grant of what it asks for, and one granted already', () => {
        expect(text(html(ui.GrantDialog, { manifest: m, onGrant: noop, onCancel: noop }))).toContain(`Grant ${m.name}?`);
        expect(text(html(ui.GrantDialog, { manifest: m, granted: m.permissions, onGrant: noop, onCancel: noop }))).toContain('Granted already.');
      });
      it('its permissions and what it brings, on their own', () => {
        expect(html(ui.Permissions, { declared: m.permissions, granted: null, skills: ui.skillsOf(m) })).not.toBe('');
        expect(html(ui.Permissions, { declared: m.permissions, granted: less(m.permissions), marks: true })).not.toBe('');
        expect(text(html(ui.Contributes, { m }))).toContain(m.contributions.perspectives[0].title);
      });
      it('its marketplace page\'s foot', () => {
        const actions = { installed: null, main: { version: { version: m.version }, label: `Install ${m.version}`, disabled: true, why: 'It needs Thatch ≥ 0.4.0; this is Thatch 0.3.0.' },
          thatch: { do: 'restart', label: 'Update Thatch to 0.4.2' }, older: null };
        const t = text(html(foot.PageFoot, { actions, busy: false, install: noop, run: noop }));
        expect(t).toContain('Update Thatch to 0.4.2');
        expect(t).toContain(`Install ${m.version}`);
      });
    });
  }
});
