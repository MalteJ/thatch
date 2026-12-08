// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A list as a plugin declares it (ADR 0008): a kind's objects with the
// plugin's columns (JSONPath, or values of its code), its status rules'
// words and tones, its actions in each row and in the list's head; or a
// perspective's entry: a kind's list filtered by selectors and a
// predicate. Without declared columns it shows the server's, of the
// objects' metadata only.

import React, { useMemo, useState } from 'react';
import { objectPath } from '../../routes.js';
import { cellText, columns, rowTone, rowUid, statusColumn } from '../../tables.js';
import { profileFor } from '../../profiles/index.js';
import { Icon } from '../../Icon.jsx';
import { Ago, Dot, Empty, ErrBox, PageHead, Phase, useNow } from '../../components.jsx';
import { ALL, pluralLabel, useCluster } from '../../views/cluster.jsx';
import { Cell, Skeleton } from '../../views/ListView.jsx';
import { ActionsBar } from '../../views/actions/ActionsBar.jsx';
import { get } from '../jsonpath.js';
import { holds } from '../predicate.js';
import { listColumns, statusOf } from '../declared.js';
import { Gloss, usePluginHost, useValues, ValueText } from './host.jsx';
import { useTableRows } from './objects.js';

const show = (v) => (v === undefined || v === null || v === '' ? null : Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v));

function DeclCell({ c, o, vals, now, plugin }) {
  if (c.value) return <ValueText v={vals ? vals[`${c.value}|${o.metadata.uid}`] : undefined} now={now} />;
  const v = get(o, c.path);
  if (c.type === 'age' || c.type === 'date') return <Ago t={v} now={now} />;
  const s = show(v);
  return s == null ? <span className="muted">—</span> : <span className={c.type === 'text' ? '' : 'mono small'}>{s}</span>;
  // plugin is for values of its code
}

// hasDeclaredList says whether a kind's list is drawn by its plugin.
export function hasDeclaredList(d, kind) {
  const decl = kind && d.kind(kind.group, kind.kind);
  return !!(decl && decl.columns && decl.columns.length);
}

// DeclaredList is a kind's list, as a plugin declares it, or a
// perspective's entry (entry: its list's filters, label and actions).
export function DeclaredList({ kind, entry = null }) {
  const { d } = usePluginHost();
  const { ns, navigate, plugins } = useCluster();
  const decl = d.kind(kind.group, kind.kind);
  const list = entry && entry.list ? entry.list : {};
  const allNs = !!list.allNamespaces;
  const where = allNs ? ALL : ns;
  const full = !!(decl && decl.columns && decl.columns.length);
  // the server's table, with each row's object when the plugin's columns
  // read it: the plugin's columns are added to the server's
  const tab = useTableRows(kind, where, { labelSelector: list.labelSelector, fieldSelector: list.fieldSelector, includeObject: full ? 'Object' : 'Metadata' });
  const now = useNow(1000);
  const [q, setQ] = useState('');
  const profile = profileFor(kind.group, kind.kind, plugins);
  const all = kind.namespaced && where === ALL;

  const items = useMemo(() => {
    const raw = tab.rows && tab.rows.map((r) => ({ ...r.object, row: r }));
    if (!raw) return null;
    let out = list.where ? raw.filter((o) => holds(list.where, o)) : raw;
    const t = q.trim().toLowerCase();
    if (t) out = out.filter((o) => [o.metadata.name, o.metadata.namespace, ...(o.row ? o.row.cells.map(cellText) : [])].some((x) => x && String(x).toLowerCase().includes(t)));
    return out.slice().sort((a, b) => (all ? (a.metadata.namespace || '').localeCompare(b.metadata.namespace || '') : 0) || a.metadata.name.localeCompare(b.metadata.name));
  }, [tab.rows, list.where, q, all]);

  const valueNames = useMemo(() => (full ? decl.columns.filter((c) => c.value).map((c) => c.value) : []), [full, decl]);
  const vals = useValues(decl && decl.plugin, valueNames, full ? items : null, { ns: where });
  const tstatus = tab.table ? statusColumn(columns(tab.table)) : null;
  const merged = useMemo(() => listColumns(full ? decl : null, tab.table ? columns(tab.table).filter((c) => c.i !== 0) : [], tstatus), [full, decl, tab.table]); // eslint-disable-line react-hooks/exhaustive-deps
  const cols = merged.filter((m) => m.decl).map((m) => m.decl);
  const hasStatus = cols.some((c) => c.type === 'status');
  const err = tab.err;
  const live = tab.live;
  const rowActions = d.actionsFor(kind, 'row');
  // A kind's list has the actions of the perspectives' entries that are it.
  const kindEntries = entry ? [entry] : d.sections.flatMap((s) => s.entries).filter((e) => e.type === 'kind' && e.kind && e.kind.group === kind.group && e.kind.kind === kind.kind);
  const headActions = [...new Set([
    ...kindEntries.flatMap((e) => d.actionsOfEntry(e.plugin.id, e.id)),
    ...(entry ? [] : d.actionsFor(kind, 'perspective').filter((a) => !a.entries)),
  ])];
  const title = entry ? entry.label : (decl && decl.plural ? decl.plural[0].toUpperCase() + decl.plural.slice(1) : pluralLabel(kind));
  const scope = !kind.namespaced ? 'cluster-scoped' : all ? 'in all namespaces' : <>in <b className="mono">{where}</b></>;
  const forbidden = err && err.status === 403;

  return (
    <div className="page">
      <PageHead title={title}
        state={<>
          {items && <span className="count">{items.length}</span>}
          {live === 'live' && <span className="live" title="kept current by a watch"><span className="live-dot" /> live</span>}
        </>}
        actions={<ActionsBar actions={headActions} kind={kind} ns={where === ALL ? '' : where} />}
        sub={<span className="muted">
          {entry && entry.description ? <Gloss text={entry.description} /> : decl && decl.description ? <Gloss text={decl.description} /> : null}
          {(entry || (decl && decl.description)) && ' · '}
          <span className="mono">{kind.group ? `${kind.group}/${kind.version}` : kind.version}</span> · {kind.kind} · {scope}
          {list.labelSelector && <> · <span className="mono" title="label selector">{list.labelSelector}</span></>}
          <span className="plugin-mark" title={`as the plugin ${(entry ? entry.plugin : decl.plugin).name} shows it`}> · <Icon name="plug" size={11} /> {(entry ? entry.plugin : decl.plugin).name}</span>
        </span>} />
      <div className="list-tools">
        <label className="search"><Icon name="search" size={14} /><input placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      </div>
      {forbidden && <Empty icon="lock" title={`Your user may not list these ${kind.namespaced && !all ? 'in ' + where : 'here'}`}><span className="mono small">{err.message}</span></Empty>}
      {err && !forbidden && <ErrBox err={err.message} />}
      {!items && !err && <Skeleton />}
      {items && !forbidden && (
        <section className={'pane' + (items.length ? ' list-pane' : '')}>
          {items.length === 0 ? <Empty icon="inbox" title={q ? 'Nothing matches' : `No ${title.toLowerCase()}`}>{q ? 'Change the filter.' : <>There are none {scope}.</>}</Empty> : (
            <div className="table-wrap">
              <table className="table hover list">
                <thead>
                  <tr>
                    <th className="name-col">Name</th>
                    {all && <th>Namespace</th>}
                    {merged.map((m) => (m.decl ? <th key={'d' + m.decl.name} title={m.decl.description}>{m.decl.name}</th> : <th key={m.host.i} title={m.host.description}>{m.host.name}</th>))}
                    {rowActions.length > 0 && <th className="act-col" aria-label="Actions" />}
                  </tr>
                </thead>
                <tbody>
                  {items.map((o) => {
                    const st = full ? statusOf(decl, o) : null;
                    const tone = st ? st.tone : o.row && tstatus ? rowTone(columns(tab.table), o.row, profile) : null;
                    const to = objectPath(kind, o.metadata.namespace || '', o.metadata.name);
                    return (
                      <tr key={o.row ? rowUid(o.row) : o.metadata.uid} onClick={(e) => { if (!window.getSelection().toString()) navigate(to); e.preventDefault(); }}>
                        <td className="name-cell"><a href={to} onClick={(e) => e.preventDefault()} className="mono">{!hasStatus && (st || tstatus) && <Dot tone={tone || 'off'} title={st && st.text} />}{o.metadata.name}</a></td>
                        {all && <td className="ns-cell">{o.metadata.namespace}</td>}
                        {merged.map(({ decl: c, host: h }) => (h ? <td key={h.i} className="nowrap">{o.row && <Cell col={h} row={o.row} now={now} />}</td> : (
                          <td key={'d' + c.name} className={c.type === 'status' ? 'status-cell nowrap' : 'nowrap'}>
                            {c.type === 'status'
                              ? <Phase phase={(st && st.label) || show(get(o, c.path)) || '—'} tone={tone || 'off'} title={st ? st.text : undefined} />
                              : <DeclCell c={c} o={o} vals={vals} now={now} />}
                          </td>
                        )))}
                        {rowActions.length > 0 && <td className="act-cell"><ActionsBar actions={rowActions} kind={kind} obj={o} compact /></td>}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
