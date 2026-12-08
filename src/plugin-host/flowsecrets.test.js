// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Secret answers of a flow are never kept in the window's storage.

import { describe, expect, it } from 'vitest';
import { advance, isSecretField, newRun, resume, runStore, secretAnswers, storable } from './flows.js';

const contributions = {
  actions: [{
    id: 'make-machine', title: 'Make a machine',
    steps: [
      { type: 'ask', schema: { properties: { name: { type: 'string' }, ignition: { type: 'string', 'x-multiline': true } } } },
      { type: 'change', objects: [
        { op: 'create', object: { apiVersion: 'v1', kind: 'Secret', metadata: { name: '{{ answers.name }}-ignition' }, stringData: { ignition: '{{ answers.ignition }}' } } },
        { op: 'create', object: { apiVersion: 'compute.ironcore.dev/v1alpha1', kind: 'Machine', metadata: { name: '{{ answers.name }}' } } },
      ] },
    ],
  }, {
    id: 'rotate', title: 'Rotate', steps: [{ type: 'change', objects: [{ op: 'patch', kind: 'Secret', name: 'x', patch: { stringData: { token: '{{ answers.token }}' } } }] }],
  }],
  flows: [{
    id: 'new-machine', title: 'A new machine',
    steps: [
      { id: 'what', title: 'What', ask: { properties: { machine: { type: 'string' }, userData: { type: 'string', 'x-multiline': true }, password: { type: 'string', secret: true } } } },
      { id: 'make', title: 'Make it', action: 'make-machine', answers: { name: '{{ flow.answers.machine }}', ignition: '{{ flow.answers.userData }}' } },
      { id: 'done', title: 'Done', explain: 'ok' },
    ],
  }],
};
const flow = contributions.flows[0];

function memory() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), raw: m };
}

describe('secret answers', () => {
  it('are those marked secret, of type password, or that end up in a Secret', () => {
    expect(isSecretField({ type: 'string', secret: true })).toBe(true);
    expect(isSecretField({ type: 'string', format: 'password' })).toBe(true);
    expect(isSecretField({ type: 'string' })).toBe(false);
    const s = secretAnswers(contributions);
    // ignition and token go into Secrets; the flow's userData is handed to ignition; password is marked
    expect([...s].sort()).toEqual(['ignition', 'password', 'token', 'userData']);
  });

  it('are not kept: the run in storage has none, and asks again after a reload', () => {
    const secret = secretAnswers(contributions);
    const storage = memory();
    const store = runStore('ctx', storage, { secretOf: () => secret });
    let run = newRun('x.ironcore', flow);
    run = advance(flow, run, { answers: { machine: 'web-1', userData: '{"ignition":{"version":"3.4.0"}}', password: 'hunter2' } });
    expect(run.answers.userData).toContain('ignition'); // in memory, as given
    store.put(run);
    const kept = storage.raw.get('thatch:ctx:flows');
    expect(kept).not.toContain('hunter2');
    expect(kept).not.toContain('3.4.0');
    expect(kept).toContain('web-1');
    // read back, it goes back to the step that gave them
    const back = resume(flow, store.get(run.id));
    expect(back.at).toBe(0);
    expect(back.asksAgain).toBe(true);
    expect(back.answers).toEqual({});
    // a run without secret answers is read back as it was
    const plain = advance(flow, newRun('x.ironcore', flow), { answers: { machine: 'web-2' } });
    store.put(plain);
    expect(resume(flow, store.get(plain.id))).toEqual(plain);
  });

  it('are stripped from a step\'s applied answers and from sub-flows', () => {
    const secret = new Set(['ignition']);
    const run = { id: 'r', at: 2, answers: { name: 'a' }, steps: { make: { applied: { kind: 'Machine' }, answers: {} }, x: { applied: { answers: { ignition: 'raw' } }, answers: {} } }, subs: { sub: { id: 's', answers: { ignition: 'raw' }, steps: {} } } };
    const s = storable(run, secret);
    expect(JSON.stringify(s)).not.toContain('raw');
    expect(s.steps.x.forgot).toBe(true);
    expect(s.subs).toEqual({});
    expect(storable(run, new Set())).toBe(run);
  });
});
