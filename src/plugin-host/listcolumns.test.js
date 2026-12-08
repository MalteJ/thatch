// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { listColumns } from './declared.js';

const host = [{ i: 1, name: 'Ready' }, { i: 2, name: 'Phase' }, { i: 3, name: 'Restarts' }, { i: 4, name: 'Age' }];
const words = (cs) => cs.map((m) => (m.decl ? `+${m.decl.name}` : m.host.name));

describe('a kind list\'s columns', () => {
  it('a plugin\'s columns are added to the host\'s', () => {
    expect(words(listColumns({ columns: [{ name: 'Gateway', path: '.spec.gw' }] }, host, host[1]))).toEqual(['+Gateway', 'Ready', 'Phase', 'Restarts', 'Age']);
    expect(words(listColumns(null, host))).toEqual(['Ready', 'Phase', 'Restarts', 'Age']);
  });
  it('one may replace a column, in its place; "status" is the host\'s status column', () => {
    const decl = { columns: [{ name: 'State', path: '.status.state', type: 'status', replaces: 'status' }, { name: 'Up', path: '.x', replaces: ['ready'] }] };
    expect(words(listColumns(decl, host, host[1]))).toEqual(['+Up', '+State', 'Restarts', 'Age']);
  });
  it('hideColumns leaves host columns out; a replaced column the server lacks is added', () => {
    const decl = { hideColumns: ['Restarts'], columns: [{ name: 'Size', path: '.s', replaces: 'Capacity' }] };
    expect(words(listColumns(decl, host, host[1]))).toEqual(['Ready', 'Phase', 'Age', '+Size']);
  });
});
