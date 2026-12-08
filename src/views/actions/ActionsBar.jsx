// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Where a plugin's actions are offered (ADR 0008): on a kind's page, in
// its list's rows, and in a perspective. An action is offered when its
// `when` holds of the object, the context is not read-only (for one that
// changes), the plugin is granted what it declares, and the access
// reviews of what it changes say yes: one the person may not do is
// hidden.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { kube } from '../../kube.js';
import { Icon } from '../../Icon.jsx';
import { offered, splitActions } from '../../plugin-host/declared.js';
import { plan, reviewsOf } from '../../plugin-host/changes.js';
import { answersUsed } from '../../plugin-host/template.js';
import { usePluginHost } from '../../plugin-host/ui/host.jsx';
import { apiVersionOf } from '../../kinds.js';
import { startFlow, updateFlow } from './FlowLayer.jsx';

const reviews = new Map(); // key → { at, p }
const FRESH = 60_000;

function canCached(r) {
  const key = [r.verb, r.group, r.resource, r.namespace, r.name].join('|');
  const have = reviews.get(key);
  if (have && Date.now() - have.at < FRESH) return have.p;
  const p = kube.can(r.verb, r.resource, r.namespace, r.group, '', r.name).catch(() => false);
  reviews.set(key, { at: Date.now(), p });
  return p;
}

// coarse are the reviews an action needs before anything is answered:
// its change steps' objects, whose names may wait for the answers. A
// namespace still to be answered is the window's, or, in all namespaces,
// left to the check step, which reviews what was answered.
const ANSWER = 'x\u2063';
function coarse(a, ctx, kinds) {
  const out = [];
  for (const s of a.steps) {
    if (s.type !== 'change') continue;
    let planned = [];
    const answers = Object.fromEntries(answersUsed(s.objects).map((n) => [n, ANSWER]));
    // Each object the step may make, whatever is answered.
    const every = { ...s, objects: s.objects.map(({ if: _, ...o }) => o) };
    try { planned = plan(every, { ...ctx, answers }, kinds); } catch { planned = []; }
    for (const r of reviewsOf(planned)) {
      const ns = r.namespace && r.namespace.includes(ANSWER) ? ctx.ns : r.namespace;
      if (ns === '' && r.namespace) continue;
      out.push({ ...r, namespace: ns, name: r.verb === 'create' ? '' : r.name });
    }
  }
  return out;
}

// useAllowed is the actions of a list the person may do.
function useAllowed(actions, ctx, kinds) {
  const [ok, setOk] = useState(null);
  const key = actions.map((a) => a.key).join(',') + '|' + (ctx.object ? ctx.object.metadata.uid : '') + '|' + ctx.ns;
  useEffect(() => {
    let alive = true;
    Promise.all(actions.map(async (a) => {
      const rs = coarse(a, ctx, kinds);
      const all = await Promise.all(rs.map(canCached));
      return all.every(Boolean);
    })).then((r) => alive && setOk(new Set(actions.filter((_, i) => r[i]).map((a) => a.key))));
    return () => { alive = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return ok;
}

const kindCtx = (k) => (k ? { group: k.group, version: k.version, kind: k.kind, apiVersion: apiVersionOf(k), plural: k.resource, namespaced: k.namespaced } : null);

// ActionsBar offers the actions of a place: buttons on a page, or a menu
// in a row (compact).
export function ActionsBar({ actions, kind, obj, ns, compact = false }) {
  const { readOnly, kinds } = usePluginHost();
  const [running, setRunning] = useState(null);
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const where = (obj && obj.metadata.namespace) || ns || '';
  const ctx = useMemo(() => ({ object: obj || null, ns: where, kind: kindCtx(kind) }), [obj, where, kind]);
  const shown = useMemo(() => (actions || []).filter((a) => offered(a, obj, { readOnly })), [actions, obj, readOnly]);
  const allowed = useAllowed(shown, ctx, kinds);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const list = allowed ? shown.filter((a) => allowed.has(a.key)) : [];
  // The flow this bar started gets its object as it changes.
  useEffect(() => { if (running) updateFlow(running, obj); }, [running, obj]);
  const run = (a) => setRunning(startFlow({ action: a, kind, obj, ns: where }));
  if (!list.length) return null;
  if (compact) {
    return (
      <span className="row-actions" ref={ref} onClick={(e) => e.stopPropagation()}>
        <button className="ghost icon-btn" title="Actions" aria-label="Actions" onClick={() => setOpen(!open)}><span className="kebab">⋯</span></button>
        {open && (
          <div className="menu row-menu">
            {list.map((a) => (
              <button key={a.key} className={'menu-item' + (a.danger ? ' danger-item' : '')} onClick={() => { setOpen(false); run(a); }}>
                {a.icon && <Icon name={a.icon} size={13} />} {a.title}
              </button>
            ))}
          </div>
        )}
      </span>
    );
  }
  // A page's head: a few buttons, the rest in ⋯, the destructive ones
  // there, apart and red (splitActions).
  const { buttons, menu, danger } = splitActions(list);
  const item = (a) => (
    <button key={a.key} className={'menu-item' + (a.danger ? ' danger-item' : '')} title={a.description || a.title} onClick={() => { setOpen(false); run(a); }}>
      {a.icon ? <Icon name={a.icon} size={13} /> : <span className="menu-icon-gap" />} {a.title}
    </button>
  );
  return (
    <span className="actions-bar" ref={ref}>
      {buttons.map((a, i) => (
        <button key={a.key} className={i === 0 && (a.primary || a.first) ? 'primary' : ''} onClick={() => run(a)} title={a.description || a.title}>
          {a.icon && <Icon name={a.icon} size={14} />} {a.title}
        </button>
      ))}
      {(menu.length > 0 || danger.length > 0) && (
        <span className="actions-more">
          <button className={'icon-btn' + (open ? ' on' : '')} title="More actions" aria-label="More actions" aria-expanded={open} onClick={() => setOpen(!open)}>
            <span className="kebab">⋯</span>
          </button>
          {open && (
            <div className="menu row-menu actions-menu" role="menu">
              {menu.map(item)}
              {menu.length > 0 && danger.length > 0 && <div className="menu-sep" />}
              {danger.map(item)}
            </div>
          )}
        </span>
      )}
    </span>
  );
}
