// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// An action's `finally` (ADR 0008): change steps that put back what its
// steps changed for a while. They run once the flow ends after one of its
// changes was made, however it ends: done, stopped, timed out, failed or
// closed. Each goes as every change does (a dry run first, then the change
// with the resourceVersion read), on the object as it is then, and is
// tried again on a conflict, read anew. They need no confirmation: the
// person confirmed the change they undo.

import { pathOf } from '../kube.js';
import { apply, dryRun, plan } from './changes.js';
import * as relay from './relay.js';

const TRIES = 3;

const served = (kinds, k) => k && kinds.find((x) => x.group === (k.group || '') && x.kind === k.kind && !x.resource.includes('/'));

// runFinally runs an action's finally steps; ctx is the flow's (object,
// started, answers, ns, kind). It gives what each did: [{ title, ok,
// skipped, error }]. It does not throw.
export async function runFinally(plugin, steps, ctx, kinds) {
  const out = [];
  const k = ctx.object ? served(kinds, ctx.kind) : null;
  for (const step of steps || []) {
    const title = step.title || 'Put back';
    let res = null;
    for (let t = 1; t <= TRIES && !res; t++) {
      try {
        let object = ctx.object;
        if (k) {
          try {
            object = await relay.call(plugin, pathOf(k, ctx.object.metadata.namespace || '', ctx.object.metadata.name));
          } catch (e) {
            if (e.status === 404) { res = { title, ok: true, skipped: true, gone: true }; break; }
            throw e;
          }
        }
        const planned = plan(step, { ...ctx, object }, kinds);
        if (!planned.length) { res = { title, ok: true, skipped: true }; break; }
        const prepared = await dryRun(plugin, planned);
        const bad = prepared.find((p) => p.error);
        if (bad) {
          if (bad.error.status === 409 && t < TRIES) continue;
          res = { title, ok: false, error: bad.error };
          break;
        }
        const done = await apply(plugin, prepared);
        const failed = done.find((d) => d.error);
        if (failed && failed.conflict && t < TRIES) continue;
        res = failed ? { title, ok: false, error: failed.error } : { title, ok: true };
      } catch (e) {
        res = { title, ok: false, error: e };
      }
    }
    out.push(res || { title, ok: false, error: new Error('it changed meanwhile, each time it was tried') });
  }
  return out;
}
