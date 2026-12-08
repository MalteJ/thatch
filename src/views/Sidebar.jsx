// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icon.jsx';
import { Brand, Link } from '../components.jsx';
import { openStart } from './open.js';
import { kindKey, listable, sidebar } from '../kinds.js';
import { kube, pathOf } from '../kube.js';
import { countKinds, countText, fold } from '../counts.js';
import { listPath } from '../routes.js';
import { pluralLabel, stored, useCluster } from './cluster.jsx';
import { Perspectives } from '../plugin-host/ui/Perspectives.jsx';

const FOLD_OVER = 6; // custom groups folded when there are more than this
const RECOUNT = 60e3; // counts again this often, while the window is seen

// The counts of a context's namespace, kept while the window is open: back
// in a namespace, its counts show at once, and are counted again.
const COUNTS = new Map();

// useKindCounts counts the objects of each kind that can be listed, in
// the namespace (all of them for ''), and again every minute while the
// window is visible. ready once the first count is done. A kind the
// person may not list answers 403, and folds away with the empty ones.
// (It does not wait for the rules review, which comes later and would
// start the count again.)
function useKindCounts(context, kinds, ns) {
  const key = `${context}|${ns}`;
  const targets = useMemo(() => listable(kinds), [kinds]);
  const targetsKey = targets.map(kindKey).join(' ');
  const [st, setSt] = useState(() => ({ key, counts: COUNTS.get(key) || new Map(), ready: COUNTS.has(key) }));
  const latest = useRef(targets);
  latest.current = targets;
  useEffect(() => {
    if (!targetsKey) return undefined;
    let alive = true;
    let ctl = null;
    let last = 0;
    setSt({ key, counts: COUNTS.get(key) || new Map(), ready: COUNTS.has(key) });
    const pass = async () => {
      if (ctl) return;
      ctl = new AbortController();
      const signal = ctl.signal;
      try {
        const counts = await countKinds(latest.current, ns, { get: kube.get, path: pathOf, signal });
        if (alive && !signal.aborted) {
          last = Date.now();
          COUNTS.set(key, counts);
          setSt({ key, counts, ready: true });
        }
      } finally { ctl = null; }
    };
    pass();
    const seen = () => document.visibilityState === 'visible';
    const t = setInterval(() => { if (seen()) pass(); }, RECOUNT);
    const vis = () => { if (seen() && Date.now() - last > RECOUNT) pass(); };
    document.addEventListener('visibilitychange', vis);
    return () => { alive = false; clearInterval(t); document.removeEventListener('visibilitychange', vis); if (ctl) ctl.abort(); };
  }, [key, ns, targetsKey]);
  return st.key === key ? st : { key, counts: COUNTS.get(key) || new Map(), ready: COUNTS.has(key) };
}

// Sidebar is the cluster's kinds, from discovery: the common ones in
// sections, then custom resources by group, then the other API groups.
export function Sidebar({ current }) {
  const { context, kinds, review, navigate, ns } = useCluster();
  const [q, setQ] = useState('');
  const openStore = useMemo(() => stored(context, 'open-groups', null), [context]);
  const [opened, setOpened] = useState(() => new Set(openStore.get() || []));
  const emptyStore = useMemo(() => stored(context, 'show-empty', null), [context]);
  const [showEmpty, setShowEmpty] = useState(() => new Set(emptyStore.get() || []));
  const s = useMemo(() => sidebar(kinds, { review, q }), [kinds, review, q]);
  const searching = !!q.trim();
  const { counts, ready } = useKindCounts(context, kinds, ns);
  const foldGroups = s.custom.length > FOLD_OVER;
  const toggle = (key) => setOpened((o) => {
    const n = new Set(o);
    if (n.has(key)) n.delete(key); else n.add(key);
    openStore.set([...n]);
    return n;
  });
  const isOpen = (key, byDefault) => searching || opened.has(key) !== !!byDefault;
  const curKey = current ? kindKey(current) : '';
  const f = useMemo(() => fold(s, counts, { current: curKey, ready, searching }), [s, counts, curKey, ready, searching]);
  const toggleEmpty = (key) => setShowEmpty((o) => {
    const n = new Set(o);
    if (n.has(key)) n.delete(key); else n.add(key);
    emptyStore.set([...n]);
    return n;
  });
  // The quiet toggle under a section that shows (or hides) its empty ones.
  const emptyToggle = (key, n, what = 'empty') => n > 0 && (
    <button className="nav-empty" onClick={() => toggleEmpty(key)} aria-expanded={showEmpty.has(key)}
      title={showEmpty.has(key) ? 'Hide them again' : 'Kinds without objects here'}>
      <Icon name={showEmpty.has(key) ? 'chevronDown' : 'plus'} size={11} /> {n} {what}
    </button>
  );
  const asideRef = useRef(null);
  // The current kind stays in view, when it is opened from elsewhere.
  useEffect(() => {
    const el = asideRef.current && asideRef.current.querySelector('.nav-item.on');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [curKey]);

  const item = (k, empty = false) => (
    <Link key={kindKey(k)} to={listPath(k)} navigate={navigate}
      className={'nav-item kind' + (curKey === kindKey(k) ? ' on' : '') + (k.denied ? ' denied' : '') + (empty ? ' dim' : '')}
      title={`${k.kind} · ${k.group || 'core'}/${k.version}${k.shortNames.length ? ' · ' + k.shortNames.join(', ') : ''}${k.denied ? '\nYour user may not list these.' : ''}`}>
      <span className="nav-text">{pluralLabel(k)}</span>
      {k.denied && <Icon name="lock" size={11} />}
      {!k.namespaced && <span className="nav-scope" title="cluster-scoped">◦</span>}
      {ready && <span className="nav-num">{countText(counts.get(kindKey(k)))}</span>}
    </Link>
  );

  // A group: its kinds with objects, then its empty ones, dimmed.
  const group = (g, byDefault, empty = false) => {
    const key = 'g:' + g.group;
    const open = isOpen(key, byDefault);
    const holdsCurrent = g.items.some((k) => kindKey(k) === curKey);
    return (
      <div key={g.group} className={'nav-group' + (empty ? ' dim' : '')}>
        <button className={'nav-group-head' + (holdsCurrent ? ' holds' : '')} onClick={() => toggle(key)} title={g.group || 'the core group'}>
          <Icon name={open || holdsCurrent ? 'chevronDown' : 'chevronRight'} size={12} />
          <span className="nav-group-name mono">{g.group || 'core'}</span>
          <span className="nav-count">{g.items.length}</span>
        </button>
        {(open || holdsCurrent) && <>{g.shown.map((k) => item(k))}{g.empty.map((k) => item(k, true))}</>}
      </div>
    );
  };

  return (
    <aside className="sidebar" ref={asideRef}>
      <a className="brand" href="#/" title="All clusters" onClick={(e) => { e.preventDefault(); openStart().catch(() => {}); }}><Brand /></a>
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
      {!searching && <Perspectives current={current} />}
      {f.sections.map((sec) => (
        <React.Fragment key={sec.key}>
          <div className="nav-label"><Icon name={sec.icon} size={12} /> {sec.label}</div>
          {sec.shown.map((k) => item(k))}
          {emptyToggle(sec.key, sec.empty.length)}
          {showEmpty.has(sec.key) && sec.empty.map((k) => item(k, true))}
        </React.Fragment>
      ))}
      {s.custom.length > 0 && <div className="nav-label"><Icon name="blocks" size={12} /> Custom resources</div>}
      {f.custom.groups.map((g) => group(g, !foldGroups))}
      {emptyToggle('custom', f.custom.emptyGroups.length, f.custom.emptyGroups.length === 1 ? 'empty group' : 'empty groups')}
      {showEmpty.has('custom') && f.custom.emptyGroups.map((g) => group(g, false, true))}
      {s.more.length > 0 && (
        <>
          <div className="nav-label"><Icon name="globe" size={12} /> More API groups</div>
          {f.more.groups.map((g) => group(g, false))}
          {emptyToggle('more', f.more.emptyGroups.length, f.more.emptyGroups.length === 1 ? 'empty group' : 'empty groups')}
          {showEmpty.has('more') && f.more.emptyGroups.map((g) => group(g, false, true))}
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
