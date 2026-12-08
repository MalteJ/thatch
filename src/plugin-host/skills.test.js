// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { frontmatter, problems } from './skills.js';
import { problems as manifestProblems } from '../plugins.js';

const VECTORS = JSON.parse(fs.readFileSync(new URL('../../crates/thatch-plugins/testdata/skills.json', import.meta.url), 'utf8'));

describe('a plugin\'s skills', () => {
  it('are checked as the backend checks them, word for word', () => {
    for (const c of VECTORS.cases) expect({ why: c.why, problems: problems(c.manifest, c.files) }).toEqual({ why: c.why, problems: c.problems });
  });

  it('have a frontmatter', () => {
    expect(frontmatter('---\nname: feos\ndescription: Sandboxes.\n---\n# x')).toEqual({ name: 'feos', description: 'Sandboxes.' });
    expect(frontmatter('# none')).toBe(null);
  });

  it('are declared as { id, path: skills/<name> }', () => {
    const m = (skills) => ({ id: 'maltej.feos', name: 'FeOS', version: '1', publisher: 'maltej', engines: { thatch: '>=0.3.0' }, activation: { apiGroups: ['x'] }, contributions: { skills } });
    expect(manifestProblems(m([{ id: 'feos', path: 'skills/feos' }]))).toEqual([]);
    expect(manifestProblems(m([{ id: 'feos', path: '../feos' }, { id: 'feos', path: 'skills/feos' }, { path: 'skills/x' }]))).toEqual([
      'contributions.skills[0].path is not a folder skills/<name>',
      'contributions.skills[1].id is there twice',
      'contributions.skills[2] has no id',
    ]);
    expect(manifestProblems(m({}))).toEqual(['contributions.skills is not a list']);
  });
});
