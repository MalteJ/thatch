// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Perspectives in the window (ADR 0011): the switcher top left, a
// perspective's sidebar, and its pages: its home (one in a namespace, one
// for all of them), its other pages, its filtered lists and its flows.
// Routes of the Kubernetes view inside a perspective (its kinds' lists
// and objects) are the window's own pages, with the perspective's
// sidebar.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Glyph, Icon } from '../../Icon.jsx';
import { BrandMark, Empty, Link, touch } from '../../components.jsx';
import { useCluster } from '../../views/cluster.jsx';
import { openStart } from '../../views/open.js';
import { MOD } from '../../views/CommandPalette.jsx';
import { entryOn, KUBERNETES, parsePerspectiveRoute, sidebarEntries } from '../perspectives.js';
import { RUNS_CHANGED, runStore } from '../flows.js';
import { DeclaredList } from './DeclaredList.jsx';
import { Dashboard } from './Dashboard.jsx';
import { FlowPage } from './FlowPage.jsx';
import { usePluginHost } from './host.jsx';
import { useQueries } from './queries.js';

// Switcher is the brand top left: Thatch's mark, the perspective shown
// and a chevron; its menu switches (also Ctrl/Cmd-1…9).
export function Switcher() {
  const { switcher, perspective, switchTo } = useCluster();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const items = switcher || [];
  const cur = perspective ? perspective.key : KUBERNETES;
  const curItem = items.find((i) => i.key === cur) || items[0];
  return (
    <div className="pswitch" ref={ref}>
      <button className={'brand pswitch-btn' + (open ? ' open' : '')} onClick={() => setOpen((o) => !o)} aria-haspopup="menu" aria-expanded={open}
        title="Switch the perspective">
        {curItem && curItem.svg ? <Glyph svg={curItem.svg} size={26} className="pswitch-mark" /> : <BrandMark size={26} />}
        <span className="pswitch-name">
          <span className="brand-name">{curItem ? curItem.title : 'Thatch'}</span>
          {curItem && curItem.key !== KUBERNETES && <span className="pswitch-by">Thatch · {curItem.plugin.name}</span>}
        </span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="pswitch-menu" role="menu">
          <div className="menu-label">Perspectives</div>
          {items.map((it) => (
            <button key={it.key} role="menuitemradio" aria-checked={it.key === cur} className={'pswitch-item' + (it.key === cur ? ' on' : '')}
              disabled={it.disabled} title={it.disabled ? `Grant the plugin ${it.plugin.name} what it asks for first (Plugins…)` : ''}
              onClick={() => { setOpen(false); switchTo(it.key); }}>
              <span className={'pswitch-icon' + (it.svg ? ' own' : '')}>{it.key === KUBERNETES ? <BrandMark size={20} /> : <Glyph svg={it.svg} name={it.icon} size={it.svg ? 22 : 16} />}</span>
              <span className="pswitch-text">
                <span className="pswitch-title">{it.title}</span>
                <span className="pswitch-desc small muted">{it.disabled ? 'Not granted yet' : it.description}</span>
              </span>
              {it.shortcut && !touch && <span className="cmdk-hint"><kbd>{MOD}</kbd> <kbd>{it.shortcut}</kbd></span>}
            </button>
          ))}
          <div className="menu-sep" />
          <button className="menu-item" onClick={() => { setOpen(false); openStart().catch(() => {}); }}><Icon name="home" size={14} /> All clusters…</button>
        </div>
      )}
    </div>
  );
}

// PerspectiveSidebar is a perspective's sidebar: its sections and entries,
// with the number of each kind's (or list's) objects in the namespace,
// and the open runs of a flow.
export function PerspectiveSidebar({ perspective, current }) {
  const { navigate, hash, context, ns } = useCluster();
  const { d } = usePluginHost();
  const secs = useMemo(() => sidebarEntries(perspective, d.served), [perspective, d.served]);
  const counted = useMemo(() => secs.flatMap((s) => s.items).filter((e) => (e.type === 'kind' || e.type === 'list') && e.count !== false && e.kind), [secs]);
  const queries = useMemo(() => counted.map((e) => ({ group: e.kind.group, kind: e.kind.kind, namespace: e.list && e.list.allNamespaces ? 'all' : 'current',
    selector: e.list && e.list.labelSelector, fieldSelector: e.list && e.list.fieldSelector, where: e.list && e.list.where })), [counted]);
  const res = useQueries(perspective.plugin, queries, d.served, ns);
  const counts = new Map(counted.map((e, i) => [e.id, res[i] && res[i].items ? res[i].items.length : null]));
  const on = entryOn(secs, parsePerspectiveRoute(hash), current ? `${current.group}/${current.resource}` : '');
  const runs = useMemo(() => runStore(context), [context]);
  const [, bump] = useState(0);
  useEffect(() => {
    const on = () => bump((n) => n + 1);
    window.addEventListener(RUNS_CHANGED, on);
    return () => window.removeEventListener(RUNS_CHANGED, on);
  }, []);
  return (
    <aside className="sidebar persp-sidebar">
      <Switcher />
      {secs.map((sec) => (
        <React.Fragment key={sec.key}>
          {sec.title && <div className="nav-label">{sec.title}</div>}
          {sec.items.map((e) => {
            const open = e.type === 'flow' ? runs.open(perspective.plugin.id, e.flow).length : 0;
            if (!e.to) {
              return <div key={e.id} className="nav-item kind dim" title="The cluster does not serve it">{e.icon && <Icon name={e.icon} size={14} />}<span className="nav-text">{e.label}</span></div>;
            }
            return (
              <Link key={e.id} to={e.to} navigate={navigate} className={'nav-item kind persp-item' + (on === e.id ? ' on' : '')} title={e.description || ''}>
                {e.icon && <Icon name={e.icon} size={14} />}
                <span className="nav-text">{e.label}</span>
                {counts.has(e.id) && counts.get(e.id) !== null && <span className="nav-num">{counts.get(e.id)}</span>}
                {open > 0 && <span className="nav-num accent" title={`${open} not finished`}>{open}</span>}
              </Link>
            );
          })}
        </React.Fragment>
      ))}
      <div className="persp-foot small muted"><Icon name="plug" size={11} /> {perspective.plugin.name} {perspective.plugin.version}</div>
    </aside>
  );
}

// PerspectivePage is the page of a perspective's route that is not a
// route of the Kubernetes view: its home, a page, a list entry or a flow.
export function PerspectivePage({ perspective, sub }) {
  const { ns } = useCluster();
  const { d } = usePluginHost();
  if (sub.type === 'home') {
    const dash = !ns && perspective.homeAll ? perspective.homeAll : perspective.home;
    return <Dashboard perspective={perspective} dash={dash} title={homeTitle(perspective)} description={perspective.description} />;
  }
  if (sub.type === 'page') {
    const p = (perspective.pages || []).find((x) => x.id === sub.id);
    if (!p) return <Empty icon="plug" title="No such page">{perspective.title} has no page {sub.id}.</Empty>;
    return <Dashboard perspective={perspective} dash={p} title={p.title} description={p.description} />;
  }
  if (sub.type === 'list') {
    const e = (perspective.sidebar || []).flatMap((s) => s.items).find((x) => x.id === sub.id && x.list);
    const kind = e ? d.served(e.list) : null;
    if (!e) return <Empty icon="plug" title="No such list">{perspective.title} has no list {sub.id}.</Empty>;
    if (!kind) return <Empty icon="blocks" title="Not served here">The cluster serves no {e.list.kind}.</Empty>;
    const entry = { ...e, type: 'list', plugin: perspective.plugin, kind, gk: e.list };
    return <DeclaredList key={`${perspective.key}/${e.id}@${ns}`} kind={kind} entry={entry} />;
  }
  if (sub.type === 'flow') {
    const flow = (perspective.plugin.flows || []).find((f) => f.id === sub.flow);
    if (!flow) return <Empty icon="plug" title="No such flow">The plugin {perspective.plugin.name} has no flow {sub.flow}.</Empty>;
    return <FlowPage key={`${flow.id}/${sub.run}`} perspective={perspective} flow={flow} runId={sub.run} />;
  }
  return null;
}

const homeTitle = (s) => {
  for (const sec of s.sidebar || []) for (const e of sec.items) if (e.home) return e.label;
  return s.title;
};
