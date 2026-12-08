// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// useAskSchema is an ask step's form (an action's, or a flow's): its
// schema as it is, or made with its schemaFrom (plugin-host/schemafrom.js):
// the plugin's code, or an object or a query of the cluster, read for the
// plugin (within its permissions), its fields' choices by JSONPath, and
// then the plugin's code if it names it. It is made anew when the answers
// before it change, so that a step after Back shows what fits them.

import { useEffect, useState } from 'react';
import { pathOf } from '../../kube.js';
import { servedKind } from '../../kinds.js';
import { call } from '../../plugin-host/relay.js';
import { holds } from '../../plugin-host/predicate.js';
import { renderText } from '../../plugin-host/template.js';
import { applySource } from '../../plugin-host/schemafrom.js';
import { logicConn } from '../../plugin-host/ui/host.jsx';

// readSource reads a schemaFrom's object or list for a plugin.
export async function readSource(plugin, spec, ctx, kinds, call_ = call) {
  const ref = spec.get || spec.query;
  const k = servedKind(kinds, ref);
  if (!k) throw new Error(`the cluster serves no ${ref.kind}`);
  const ns = k.namespaced ? renderText(ref.namespace === undefined ? '{{ ns }}' : ref.namespace, ctx) : '';
  if (spec.get) {
    const name = renderText(spec.get.name, ctx);
    if (!name) throw new Error(`no ${ref.kind} is chosen yet`);
    return call_(plugin, pathOf(k, ns, name));
  }
  const query = {};
  if (ref.labelSelector) query.labelSelector = renderText(ref.labelSelector, ctx);
  const list = await call_(plugin, pathOf(k, ns), { query });
  const items = (list && list.items) || [];
  return ref.where ? items.filter((o) => holds(ref.where, o)) : items;
}

export function useAskSchema(plugin, base, schemaFrom, ctx, kinds) {
  const [st, setSt] = useState({ schema: schemaFrom ? null : base, err: '' });
  const answersKey = JSON.stringify((ctx && (ctx.answers || (ctx.flow && ctx.flow.answers))) || {});
  useEffect(() => {
    if (!schemaFrom) { setSt({ schema: base, err: '' }); return undefined; }
    let alive = true;
    setSt({ schema: null, err: '' });
    const fn = typeof schemaFrom === 'string' ? schemaFrom : schemaFrom.function;
    (async () => {
      let schema = base || null;
      let source;
      if (typeof schemaFrom === 'object') {
        source = await readSource(plugin, schemaFrom, ctx, kinds);
        schema = applySource(base, schemaFrom, source, ctx);
      }
      if (fn) {
        const conn = logicConn(plugin);
        if (!conn) throw new Error(`The plugin's code does not run: grant ${plugin.name} what it asks for.`);
        // What the frame gets is data: the object, the answers, where; the
        // source read and the schema so far.
        const data = JSON.parse(JSON.stringify({ ...ctx, ...(source !== undefined ? { source, schema } : {}) }));
        const s = await conn.call('step', { name: fn, ctx: data });
        if (!s || typeof s !== 'object' || typeof s.properties !== 'object') throw new Error('The plugin\'s code gave no form.');
        schema = s;
      }
      if (alive) setSt({ schema, err: '' });
    })().catch((e) => alive && setSt({ schema: null, err: e.message || String(e) }));
    return () => { alive = false; };
  }, [schemaFrom, base, answersKey]); // eslint-disable-line react-hooks/exhaustive-deps
  return st;
}
