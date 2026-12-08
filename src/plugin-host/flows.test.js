// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The flow runner's state (ADR 0011): data passed between steps, steps
// skipped by their if, going back, and a run kept across a reload.

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { advance, applied, back, ctxOf, kubeconfig, newRun, renderAnswers, runStore, skipFrom, slim } from './flows.js';
import { renderText } from './template.js';

const EX = JSON.parse(readFileSync(new URL('../test-fixtures/perspective-example.json', import.meta.url), 'utf8'));
const FLOW = EX.contributions.flows[0];

const memory = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), m }; };

describe('a flow\'s run', () => {
  it('passes what a step gave to the next ones', () => {
    let r = newRun('example.shop', FLOW, { id: 'r1' });
    r = advance(FLOW, r, { object: { kind: 'Namespace', metadata: { name: 'north' } }, new: true, answers: {} });
    expect(r.at).toBe(1);
    const ctx = ctxOf(r, 'north');
    expect(renderAnswers(FLOW.steps[1].answers, ctx)).toEqual({ name: 'north' });
    r = advance(FLOW, r, { answers: { name: 'north' }, object: { apiVersion: 'shop.example.io/v1', kind: 'Store', metadata: { name: 'north', namespace: 'north', uid: 'u1', managedFields: [1] } } });
    expect(r.steps.store.object.metadata).toEqual({ name: 'north', namespace: 'north', uid: 'u1' });
    expect(r.answers).toEqual({ name: 'north' });
    expect(r.at).toBe(2); // the note's if holds: it runs
    r = advance(FLOW, r, {});
    expect(r.ended).toBe(true);
    expect(renderText(FLOW.end.title, ctxOf(r))).toBe('north is open');
  });
  it('skips a step whose if is empty or false', () => {
    let r = newRun('example.shop', FLOW, { id: 'r2' });
    r = advance(FLOW, r, { object: { kind: 'Namespace', metadata: { name: 'n' } } });
    r = advance(FLOW, r, { answers: {} }); // the store step gave no object
    expect(r.steps.note).toMatchObject({ skipped: true });
    expect(r.ended).toBe(true);
    const f2 = { ...FLOW, steps: [{ id: 'a', title: 'A', if: 'false', explain: 'x' }, ...FLOW.steps] };
    expect(skipFrom(f2, newRun('p', f2)).at).toBe(1);
  });
  it('goes back, forgetting what the later steps gave', () => {
    let r = newRun('example.shop', FLOW, { id: 'r3' });
    r = advance(FLOW, r, { object: { kind: 'Namespace', metadata: { name: 'n' } }, answers: { a: 1 } });
    r = advance(FLOW, r, { answers: { name: 'n' }, object: { kind: 'Store', metadata: { name: 'n' } } });
    const b = back(FLOW, r);
    expect(b.at).toBe(1);
    expect(b.steps.store).toBeUndefined();
    expect(b.answers).toEqual({ a: 1 });
  });
  it('is kept per context and read again after a reload', () => {
    const storage = memory();
    const s = runStore('ctx-a', storage);
    let r = newRun('example.shop', FLOW, { id: 'r4' });
    r = advance(FLOW, r, { object: { kind: 'Namespace', metadata: { name: 'n' } } });
    s.put(r);
    // a reload: a new store on the same storage
    const again = runStore('ctx-a', storage);
    expect(again.get('r4')).toEqual(JSON.parse(JSON.stringify(r)));
    expect(again.open('example.shop', 'open-store').map((x) => x.id)).toEqual(['r4']);
    expect(runStore('ctx-b', storage).all()).toEqual([]);
    again.put(advance(FLOW, advance(FLOW, again.get('r4'), {}), {}));
    expect(again.open('example.shop', 'open-store')).toEqual([]);
  });
  it('keeps that an action made its change, so that a reload does not make it again', () => {
    const storage = memory();
    let r = newRun('example.shop', FLOW, { id: 'r5' });
    r = advance(FLOW, r, { object: { kind: 'Namespace', metadata: { name: 'n' } } });
    r = applied(r, 'store', { apiVersion: 'shop.example.io/v1', kind: 'Store', metadata: { name: 'n', namespace: 'n', managedFields: [1] } }, { name: 'n' });
    runStore('ctx-a', storage).put(r);
    const again = runStore('ctx-a', storage).get('r5');
    expect(again.at).toBe(1);
    expect(again.steps.store).toEqual({ applied: { apiVersion: 'shop.example.io/v1', kind: 'Store', metadata: { name: 'n', namespace: 'n' } }, answers: { name: 'n' } });
    const done = advance(FLOW, again, { object: again.steps.store.applied, answers: again.steps.store.answers });
    expect(done.steps.store).toMatchObject({ done: true, object: { metadata: { name: 'n' } } });
    expect(done.steps.store.applied).toBeUndefined();
  });
  it('never keeps a Secret\'s data', () => {
    expect(slim({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 's' }, data: { token: 'x' } })).toEqual({ apiVersion: 'v1', kind: 'Secret', metadata: { name: 's' } });
    expect(slim({ kind: 'TokenRequest', metadata: { name: 's' }, status: { token: 'x' } }).status).toBeUndefined();
  });
});

describe('a kubeconfig', () => {
  it('is the server, the CA and the token, for the service account', () => {
    const y = kubeconfig({ server: 'https://k.example:6443', ca: 'Q0E=', namespace: 'north', name: 'agent', token: 'eyJ.x.y' });
    expect(y).toContain('server: https://k.example:6443');
    expect(y).toContain('certificate-authority-data: Q0E=');
    expect(y).toContain('token: eyJ.x.y');
    expect(y).toContain('current-context: agent@north');
    expect(y).toContain('  - name: agent@north');
  });
});
