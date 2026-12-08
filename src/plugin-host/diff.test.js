// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { concernsStatus, diff, shown } from './diff.js';

const deployment = (generation, replicas, observed) => ({
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'web', namespace: 'shop', uid: 'u-1', generation, resourceVersion: String(100 + generation), creationTimestamp: '2026-12-01T00:00:00Z', selfLink: '/apis/apps/v1/namespaces/shop/deployments/web', managedFields: [{ manager: 'thatch' }], labels: { app: 'web' } },
  spec: { replicas },
  status: { observedGeneration: observed, replicas: observed },
});
const text = (d) => d.lines.filter((l) => l.op !== ' ').map((l) => l.op + l.text.trim());

describe('every diff shows only what the change changes', () => {
  it('a patch: not generation, resourceVersion or status, which the server sets', () => {
    const before = deployment(7, 2, 7);
    const after = deployment(8, 3, 7);
    const d = diff(before, after, { body: { spec: { replicas: 3 } } });
    expect(text(d)).toEqual(['-replicas: 2', '+replicas: 3']);
    // only in the display
    expect(after.metadata.generation).toBe(8);
    expect(after.status).toBeDefined();
  });

  it('a change of nothing but server fields is no change', () => {
    const d = diff(deployment(7, 2, 7), deployment(8, 2, 8), { body: { metadata: { annotations: null } } });
    expect(d.added + d.removed).toBe(0);
  });

  it('shows status when the change sets it', () => {
    const body = { status: { replicas: 5 } };
    expect(concernsStatus(body)).toBe(true);
    expect(concernsStatus({ spec: {} })).toBe(false);
    expect(text(diff(deployment(7, 2, 7), { ...deployment(7, 2, 7), status: { observedGeneration: 7, replicas: 5 } }, { body }))).toEqual(['-replicas: 7', '+replicas: 5']);
  });

  it('a create and a delete leave the server fields out too', () => {
    const c = diff(null, deployment(1, 1, 0), { body: { spec: { replicas: 1 } } }).lines.map((l) => l.text).join('\n');
    for (const k of ['uid', 'generation', 'resourceVersion', 'creationTimestamp', 'selfLink', 'managedFields', 'status', 'observedGeneration']) expect(c).not.toContain(k);
    expect(c).toContain('app: web');
    const del = diff(deployment(7, 2, 7), null).lines.map((l) => l.text).join('\n');
    expect(del).not.toContain('generation');
    expect(del).toContain('replicas: 2');
  });

  it('shown keeps null and an object without metadata', () => {
    expect(shown(null)).toBe(null);
    expect(shown({ a: 1 })).toEqual({ a: 1 });
  });
});
