// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { aborted, kube, pathOf } from '../kube.js';
import { ageOf, applyEvent, cellText, columns, rowTone, rowUid, sortRows, statusColumn } from '../tables.js';
import { profileFor } from '../profiles/index.js';
import { objectPath } from '../routes.js';
import { Icon } from '../Icon.jsx';
import { Ago, Empty, ErrBox, PageHead, Phase, useNow } from '../components.jsx';
import { setListed } from './listed.js';
import { ContainerDots } from './Containers.jsx';
import { ALL, pluralLabel, useCluster } from './cluster.jsx';

const PAGE = 500;

// useTable lists a kind as the server's Table, a page at a time, and
// keeps it current with a Table watch.
// Pods' rows carry their whole object (includeObject=Object): the list
// shows their containers' states, which the server's columns do not.
const wantsObject = (kind) => kind.group === '' && kind.resource === 'pods';

export function useTable(kind, ns, labelSelector) {
  const includeObject = wantsObject(kind) ? 'Object' : 'Metadata';
  const [state, setState] = useState({ table: null, rows: null, cont: '', err: null, live: '' });
  const contRef = useRef('');
  const path = pathOf(kind, kind.namespaced ? ns : '');

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    // A list no longer shown is not read to its end.
    const ctl = new AbortController();
    const first = async () => {
      const t = await kube.table(path, { limit: PAGE, labelSelector, includeObject, signal: ctl.signal });
      const seen = Date.now();
      (t.rows || []).forEach((r) => { r.seen = seen; });
      contRef.current = (t.metadata && t.metadata.continue) || '';
      if (alive) setState((s) => ({ ...s, table: t, rows: t.rows || [], cont: contRef.current, err: null }));
      return t.metadata && t.metadata.resourceVersion;
    };
    setState({ table: null, rows: null, cont: '', err: null, live: '' });
    first().then((rv) => {
      if (!alive) return;
      stop = kube.watch(path, (ev) => {
        if (!alive || !ev.object) return;
        const row = ev.object.rows && ev.object.rows[0];
        if (row) row.seen = Date.now();
        setState((s) => (s.rows ? { ...s, rows: applyEvent(s.rows, ev, { addUnknown: !contRef.current }) } : s));
      }, {
        resourceVersion: rv, table: true, relist: first, query: { labelSelector, includeObject },
        onState: (live) => alive && setState((s) => ({ ...s, live })),
        onError: (e) => alive && e.status === 403 && setState((s) => ({ ...s, live: 'denied' })),
      });
    }, (e) => alive && !aborted(e) && setState((s) => ({ ...s, err: e, rows: [] })));
    return () => { alive = false; ctl.abort(); stop(); };
  }, [path, labelSelector, includeObject]);

  const more = useCallback(async () => {
    if (!contRef.current) return;
    try {
      const t = await kube.table(path, { limit: PAGE, labelSelector, includeObject, continue: contRef.current });
      const seen = Date.now();
      (t.rows || []).forEach((r) => { r.seen = seen; });
      contRef.current = (t.metadata && t.metadata.continue) || '';
      setState((s) => {
        const have = new Set(s.rows.map(rowUid));
        return { ...s, rows: [...s.rows, ...(t.rows || []).filter((r) => !have.has(rowUid(r)))], cont: contRef.current };
      });
    } catch (e) {
      setState((s) => ({ ...s, err: e.status === 410 ? new Error('The list changed too much meanwhile: open it again to read it from the start.') : e }));
    }
  }, [path, labelSelector, includeObject]);

  return { ...state, more };
}

// Cell shows a Table cell: an age as one that goes on, others as text.
export function Cell({ col, row, now }) {
  const v = row.cells[col.i];
  if (col.age) {
    const t = ageOf(col, v, row.object && row.object.metadata, row.seen || now);
    if (t != null && Number.isFinite(t)) return <Ago t={t} now={now} />;
  }
  const s = cellText(v);
  if (!s || s === '<none>') return <span className="muted">—</span>;
  return s;
}

// ListView is a kind's objects in a namespace, or in all of them, as the
// server's Table.
export function ListView({ kind, ns, search }) {
  const { navigate, plugins } = useCluster();
  const [sel, setSel] = useState(search.get('l') || '');
  const [selInput, setSelInput] = useState(sel);
  const [q, setQ] = useState('');
  const [wide, setWide] = useState(() => localStorage.getItem('thatch-wide-columns') === '1');
  const [sort, setSort] = useState({ col: null, desc: false });
  const now = useNow(5000);
  const all = kind.namespaced && ns === ALL;
  const { table, rows, cont, err, live, more } = useTable(kind, ns, sel);
  const profile = profileFor(kind.group, kind.kind, plugins);

  const cols = useMemo(() => columns(table, { all: wide }), [table, wide]);
  const [cursor, setCursor] = useState(-1);
  const filterRef = useRef(null);
  const bodyRef = useRef(null);
  const hidden = table ? (table.columnDefinitions || []).filter((c) => c.priority > 0).length : 0;
  const ageCol = cols.find((c) => c.name === 'Age');
  const status = statusColumn(cols);

  const shown = useMemo(() => {
    if (!rows) return [];
    const t = q.trim().toLowerCase();
    const f = t ? rows.filter((r) => [...r.cells, r.object && r.object.metadata && r.object.metadata.namespace]
      .some((c) => cellText(c).toLowerCase().includes(t))) : rows;
    if (sort.col === null) {
      return f.slice().sort((a, b) => ((all ? (a.object?.metadata?.namespace || '').localeCompare(b.object?.metadata?.namespace || '') : 0)
        || cellText(a.cells[0]).localeCompare(cellText(b.cells[0]))));
    }
    return sortRows(f, sort.col, sort.desc, ageCol);
  }, [rows, q, sort, all, ageCol]);

  const head = (label, col, cls = '') => (
    <th className={cls + ' sortable' + (sort.col === col ? ' sorted' : '')}
      onClick={() => setSort((s) => (s.col === col ? (s.desc ? { col: null, desc: false } : { col, desc: true }) : { col, desc: false }))}>
      {label}{sort.col === col && <Icon name="chevronDown" size={11} className={sort.desc ? '' : 'flip'} />}
    </th>
  );

  const linkOf = (r) => {
    const meta = (r.object && r.object.metadata) || {};
    const name = meta.name || cellText(r.cells[0]);
    return { name, ns: meta.namespace || '', to: objectPath(kind, meta.namespace || '', name) };
  };

  // The command palette offers the objects on screen.
  useEffect(() => {
    setListed(kind, shown.map(linkOf));
    return () => setListed(null, []);
  }, [kind, shown]); // eslint-disable-line react-hooks/exhaustive-deps

  // The keyboard: ↑ and ↓ move through the rows, Enter opens one, / is the
  // filter, Escape leaves it.
  useEffect(() => setCursor(-1), [q, sort, sel]);
  useEffect(() => {
    const onKey = (e) => {
      const t = e.target;
      const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (document.querySelector('.cmdk-back, .dialog-back, .menu, .switch-menu')) return;
      if (e.key === '/' && !typing) { e.preventDefault(); filterRef.current && filterRef.current.focus(); return; }
      if (typing && t !== filterRef.current) return;
      if (e.key === 'Escape' && t === filterRef.current) { if (q) setQ(''); else t.blur(); return; }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!shown.length) return;
        e.preventDefault();
        setCursor((c) => Math.max(0, Math.min(shown.length - 1, c + (e.key === 'ArrowDown' ? 1 : -1))));
      } else if (e.key === 'Enter' && (shown[cursor] || (t === filterRef.current && shown.length))) {
        // from the filter, Enter opens the first row
        e.preventDefault();
        navigate(linkOf(shown[cursor] || shown[0]).to);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // every render: it reads the current rows and cursor
  useEffect(() => {
    const el = cursor >= 0 && bodyRef.current && bodyRef.current.children[cursor];
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  const where = !kind.namespaced ? 'cluster-scoped' : all ? 'in all namespaces' : <>in <b className="mono">{ns}</b></>;
  const forbidden = err && err.status === 403;
  return (
    <div className="page">
      <PageHead
        title={pluralLabel(kind)}
        state={<>
          {rows && <span className="count">{rows.length}{cont ? '+' : ''}</span>}
          {live === 'live' && <span className="live" title="kept current by a watch"><span className="live-dot" /> live</span>}
          {live === 'retrying' && <span className="live stale" title="the watch broke; Thatch connects again"><span className="live-dot" /> reconnecting</span>}
        </>}
        sub={<span className="muted"><span className="mono">{kind.group ? `${kind.group}/${kind.version}` : kind.version}</span> · {kind.kind} · {where}</span>} />

      <div className="list-tools">
        <label className="search"><Icon name="search" size={14} />
          <input ref={filterRef} placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} />
          {!q && <kbd title="Press / to filter">/</kbd>}</label>
        <form className="selector" onSubmit={(e) => { e.preventDefault(); setSel(selInput.trim()); }}>
          <Icon name="tag" size={14} />
          <input className="mono" placeholder="Labels, e.g. app=web" value={selInput} onChange={(e) => setSelInput(e.target.value)}
            title="A label selector, sent to the server. Enter applies it." />
          {sel && <button type="button" className="ghost icon-btn" title="Clear the selector" onClick={() => { setSel(''); setSelInput(''); }}><Icon name="x" size={12} /></button>}
        </form>
        <span className="spacer" />
        {hidden > 0 && (
          <button className={'ghost small' + (wide ? ' on' : '')} onClick={() => {
            localStorage.setItem('thatch-wide-columns', wide ? '0' : '1');
            setWide(!wide);
          }} title="The columns that kubectl shows with -o wide">
            <Icon name="layers" size={13} /> {wide ? 'Fewer columns' : `${hidden} more column${hidden === 1 ? '' : 's'}`}
          </button>
        )}
      </div>

      {forbidden && (
        <Empty icon="lock" title={`Your user may not list ${pluralLabel(kind).toLowerCase()} ${kind.namespaced && !all ? 'in ' + ns : 'here'}`}>
          <span className="mono small">{err.message}</span>
          {kind.namespaced && !all && <div>Another namespace may allow it.</div>}
        </Empty>
      )}
      {err && !forbidden && <ErrBox err={err.message} />}
      {!rows && !err && <Skeleton />}
      {rows && !forbidden && (
        <section className={'pane' + (shown.length ? ' list-pane' : '')}>
          {shown.length === 0 ? (
            <Empty icon="inbox" title={rows.length ? 'Nothing matches' : `No ${pluralLabel(kind).toLowerCase()}`}>
              {rows.length ? 'Change the filter.' : sel ? 'None has these labels.' : where === 'cluster-scoped' ? '' : <>There are none {where}.</>}
            </Empty>
          ) : (
            <div className="table-wrap">
              <table className="table hover list">
                <thead>
                  <tr>
                    {cols.map((c, j) => (
                      <React.Fragment key={c.i}>
                        {head(c.name, c.i, c.i === 0 ? 'name-col' : '')}
                        {j === 0 && all && head('Namespace', -1)}
                        {c === status && wantsObject(kind) && <th title="Each container's state">Containers</th>}
                      </React.Fragment>
                    ))}
                  </tr>
                </thead>
                <tbody ref={bodyRef}>
                  {shown.map((r, i) => {
                    const { name, ns: rowNs, to } = linkOf(r);
                    const tone = rowTone(cols, r, profile);
                    return (
                      <tr key={rowUid(r)} className={i === cursor ? 'cursor' : undefined}
                        onClick={(e) => { if (!window.getSelection().toString()) navigate(to); e.preventDefault(); }}>
                        {cols.map((c, j) => (
                          <React.Fragment key={c.i}>
                            <td className={j === 0 ? 'name-cell' : c === status ? 'status-cell nowrap' : 'nowrap'}>
                              {j === 0 ? <a href={to} onClick={(e) => e.preventDefault()} className="mono">{name}</a>
                                : c === status ? <Phase phase={cellText(r.cells[c.i]) || '—'} tone={tone || 'off'} />
                                  : <Cell col={c} row={r} now={now} />}
                            </td>
                            {j === 0 && all && <td className="ns-cell">{rowNs}</td>}
                            {c === status && wantsObject(kind) && <td className="ctr-cell"><ContainerDots pod={r.object} /></td>}
                          </React.Fragment>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {cont && (
            <div className="pane-foot row">
              <span className="muted small">The first {rows.length} are shown.</span>
              <button className="small" onClick={more}>Load {PAGE} more</button>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

// Skeleton stands in for a list while it loads, in the list's shape.
export function Skeleton() {
  const widths = [[46, 14, 10, 12], [38, 16, 10, 12], [52, 12, 10, 10], [42, 18, 10, 12], [34, 14, 10, 12], [48, 12, 10, 10]];
  return (
    <section className="pane" aria-busy="true" aria-label="Loading">
      <table className="table list">
        <tbody>
          {widths.map((w, i) => (
            <tr key={i} className="skeleton-row">
              {w.map((x, j) => <td key={j} style={{ width: `${x}%` }}><span className="skel" style={{ width: `${60 + ((i * 7 + j * 13) % 35)}%`, animationDelay: `${i * 60}ms` }} /></td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
