// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icon.jsx';
import { Brand, Link } from '../components.jsx';
import { kindKey, sidebar } from '../kinds.js';
import { listPath } from '../routes.js';
import { pluralLabel, stored, useCluster } from './cluster.jsx';

const FOLD_OVER = 6; // custom groups folded when there are more than this

// Sidebar is the cluster's kinds, from discovery: the common ones in
// sections, then custom resources by group, then the other API groups.
export function Sidebar({ current }) {
  const { context, kinds, review, navigate } = useCluster();
  const [q, setQ] = useState('');
  const openStore = useMemo(() => stored(context, 'open-groups', null), [context]);
  const [opened, setOpened] = useState(() => new Set(openStore.get() || []));
  const s = useMemo(() => sidebar(kinds, { review, q }), [kinds, review, q]);
  const searching = !!q.trim();
  const fold = s.custom.length > FOLD_OVER;
  const toggle = (key) => setOpened((o) => {
    const n = new Set(o);
    if (n.has(key)) n.delete(key); else n.add(key);
    openStore.set([...n]);
    return n;
  });
  const isOpen = (key, byDefault) => searching || opened.has(key) !== !!byDefault;
  const curKey = current ? kindKey(current) : '';
  const asideRef = useRef(null);
  // The current kind stays in view, when it is opened from elsewhere.
  useEffect(() => {
    const el = asideRef.current && asideRef.current.querySelector('.nav-item.on');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [curKey]);

  const item = (k) => (
    <Link key={kindKey(k)} to={listPath(k)} navigate={navigate}
      className={'nav-item kind' + (curKey === kindKey(k) ? ' on' : '') + (k.denied ? ' denied' : '')}
      title={`${k.kind} · ${k.group || 'core'}/${k.version}${k.shortNames.length ? ' · ' + k.shortNames.join(', ') : ''}${k.denied ? '\nYour user may not list these.' : ''}`}>
      <span className="nav-text">{pluralLabel(k)}</span>
      {k.denied && <Icon name="lock" size={11} />}
      {!k.namespaced && <span className="nav-scope" title="cluster-scoped">◦</span>}
    </Link>
  );

  const group = (g, byDefault) => {
    const key = 'g:' + g.group;
    const open = isOpen(key, byDefault);
    const holdsCurrent = g.items.some((k) => kindKey(k) === curKey);
    return (
      <div key={g.group} className="nav-group">
        <button className={'nav-group-head' + (holdsCurrent ? ' holds' : '')} onClick={() => toggle(key)} title={g.group || 'the core group'}>
          <Icon name={open || holdsCurrent ? 'chevronDown' : 'chevronRight'} size={12} />
          <span className="nav-group-name mono">{g.group || 'core'}</span>
          <span className="nav-count">{g.items.length}</span>
        </button>
        {(open || holdsCurrent) && g.items.map(item)}
      </div>
    );
  };

  return (
    <aside className="sidebar" ref={asideRef}>
      <a className="brand" href="#/" onClick={(e) => { e.preventDefault(); navigate('#/'); }}><Brand /></a>
      <label className="side-search">
        <Icon name="search" size={13} />
        <input placeholder="Find a kind…" value={q} onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQ('');
            if (e.key === 'Enter') {
              const first = [...s.sections.flatMap((x) => x.items), ...s.custom.flatMap((x) => x.items), ...s.more.flatMap((x) => x.items)][0];
              if (first) { navigate(listPath(first)); setQ(''); }
            }
          }} />
      </label>
      {s.sections.map((sec) => (
        <React.Fragment key={sec.key}>
          <div className="nav-label"><Icon name={sec.icon} size={12} /> {sec.label}</div>
          {sec.items.map(item)}
        </React.Fragment>
      ))}
      {s.custom.length > 0 && <div className="nav-label"><Icon name="blocks" size={12} /> Custom resources</div>}
      {s.custom.map((g) => group(g, !fold))}
      {s.more.length > 0 && (
        <>
          <div className="nav-label"><Icon name="globe" size={12} /> More API groups</div>
          {s.more.map((g) => group(g, false))}
        </>
      )}
      {searching && !s.sections.length && !s.custom.length && !s.more.length && <div className="muted small nav-none">No kind matches.</div>}
      {s.hidden > 0 && !searching && (
        <div className="muted small nav-none" title="A rules review of the namespace says your user may not list them.">
          {s.hidden} kind{s.hidden === 1 ? '' : 's'} hidden: not allowed here</div>
      )}
    </aside>
  );
}
