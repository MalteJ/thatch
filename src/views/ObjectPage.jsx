// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react';
import { aborted, allows, kube, pathOf } from '../kube.js';
import { apiVersionOf, byResource, findKind, listable } from '../kinds.js';
import { cellText, columns, rowTone, rowUid, statusColumn, toneOfWord } from '../tables.js';
import { profileFor } from '../profiles/index.js';
import { listPath, objectPath } from '../routes.js';
import { fmtDate } from '../format.js';
import { Icon } from '../Icon.jsx';
import { Ago, Conditions, CopyBtn, Dot, Empty, ErrBox, KV, Link, PageHead, Phase, Tabs, useNow, YamlView } from '../components.jsx';
import { pluralLabel, useCluster } from './cluster.jsx';
import { Cell } from './ListView.jsx';
import { Events, EventsTab, useObjectEvents } from './Events.jsx';
import { Logs } from './Logs.jsx';
import { useDeclaredPage } from '../plugin-host/ui/page.jsx';
import { ContainersCard, VolumesCard } from './Containers.jsx';
import { containerLanes, podContainers, templateOf } from '../containers.js';
import { setPageCommands } from './listed.js';
import { AskButtons } from './claude/AskButtons.jsx';

// useObject is an object, kept current by a watch on its name, and its
// row of the server's Table (the list's columns). Exported for its test.
export function useObject(kind, ns, name) {
  const [obj, setObj] = useState(null);
  const [row, setRow] = useState(null);
  const [table, setTable] = useState(null);
  const [err, setErr] = useState(null);
  const [gone, setGone] = useState(false);
  const path = pathOf(kind, ns, name);
  const listP = pathOf(kind, ns);

  useEffect(() => {
    let alive = true;
    let stop = () => {};
    const ctl = new AbortController();
    const load = async () => {
      const o = await kube.get(path, { signal: ctl.signal });
      if (alive) { setObj(o); setErr(null); setGone(false); }
      return o.metadata.resourceVersion;
    };
    load().then((rv) => {
      if (!alive) return;
      stop = kube.watch(listP, (ev) => {
        if (!alive || !ev.object) return;
        if (ev.type === 'DELETED') setGone(true);
        else setObj(ev.object);
      }, { resourceVersion: rv, query: { fieldSelector: `metadata.name=${name}` }, relist: load });
    }, (e) => {
      if (!alive || aborted(e)) return;
      if (e.status === 404) setGone(true);
      setErr(e);
    });
    return () => { alive = false; ctl.abort(); stop(); };
  }, [path, listP, name]);

  // The Table row, read again when the object changes; the read of its
  // last version, which no one waits for now, is aborted.
  const rv = obj && obj.metadata.resourceVersion;
  useEffect(() => {
    if (!rv) return undefined;
    let alive = true;
    const ctl = new AbortController();
    kube.table(path, { signal: ctl.signal }).then((t) => {
      if (!alive) return;
      const r = t.rows && t.rows[0];
      if (r) r.seen = Date.now();
      setTable(t);
      setRow(r || null);
    }, () => {});
    return () => { alive = false; ctl.abort(); };
  }, [path, rv]);

  return { obj, row, table, err, gone };
}

const at = (o, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), o);

// ObjectPage is one object: what it is, its conditions, its events on a
// timeline, its children, its YAML, and a pod's logs.
export function ObjectPage({ kind, ns, name, tab: routeTab, search }) {
  const { navigate, kinds, plugins } = useCluster();
  const { obj, row, table, err, gone } = useObject(kind, ns, name);
  // What a plugin says of this kind's page (ADR 0008): its layout, its
  // status words, its actions and relations.
  const dp = useDeclaredPage(kind, obj);
  const tab = routeTab || dp.first;
  const now = useNow(1000);
  const profile = profileFor(kind.group, kind.kind, plugins);
  const [events, eventsErr] = useObjectEvents(kind, obj);
  const isPod = kind.group === '' && kind.kind === 'Pod';
  // A container's log: the Logs tab, with that container (and its
  // previous run's log, when asked).
  const onLogs = React.useCallback((container, previous = false) => {
    navigate(objectPath(kind, ns, name, 'logs') + `?container=${encodeURIComponent(container)}${previous ? '&previous=1' : ''}`);
  }, [navigate, kind, ns, name]);
  // The palette offers a pod's containers' logs.
  const ctrNames = isPod && obj ? podContainers(obj).flatMap((g) => g.items).map((c) => `${c.name}\t${c.kind}\t${c.state.restarts}`).join('\n') : '';
  useEffect(() => {
    if (!ctrNames) return undefined;
    setPageCommands(name, ctrNames.split('\n').flatMap((l) => {
      const [c, k, r] = l.split('\t');
      const hint = k === 'container' ? 'container' : k;
      return [
        { id: 'logs:' + c, label: `Logs: ${c}`, hint, icon: 'terminal', keys: [`Logs: ${c}`, `log ${c}`, c], run: () => onLogs(c) },
        Number(r) > 0 && { id: 'prev:' + c, label: `Previous logs: ${c}`, hint: `${r} restart${r === '1' ? '' : 's'}`, icon: 'history', keys: [`Previous logs: ${c}`, `log previous ${c}`], run: () => onLogs(c, true) },
      ].filter(Boolean);
    }));
    return () => setPageCommands('', []);
  }, [ctrNames, name, onLogs]);

  // The way back is the breadcrumb above the name (Crumbs).
  const back = null;
  const title = <span className="obj-name">{name}</span>;
  const crumbs = <Crumbs kind={kind} ns={ns} navigate={navigate} />;
  if (gone) {
    return <div className="page">{crumbs}<PageHead title={title} actions={back} />
      <Empty icon="box" title={`No such ${kind.kind}`}>There is no {kind.kind} <span className="mono">{name}</span>{ns && <> in {ns}</>} (any more).</Empty></div>;
  }
  if (!obj) {
    return <div className="page">{crumbs}<PageHead title={title} actions={back} />
      {err && err.status === 403 ? <Empty icon="lock" title={`Your user may not read this ${kind.kind}`}><span className="mono small">{err.message}</span></Empty>
        : <ErrBox err={err && err.message} />}
      {!err && <div className="facts-strip">{[0, 1, 2, 3].map((i) => <div key={i}><span className="skel" style={{ width: 48 }} /><span className="skel" style={{ width: 90, height: 12, marginTop: 6 }} /></div>)}</div>}</div>;
  }

  const cols = columns(table, { all: true });
  const sc = statusColumn(cols);
  const phase = (row && sc && cellText(row.cells[sc.i])) || (profile && profile.phaseField && at(obj, profile.phaseField)) || at(obj, 'status.phase');
  const tone = row && sc ? rowTone(cols, row, profile) : phase ? toneOfWord(phase, profile) : null;
  const warnings = (events || []).filter((e) => e.type === 'Warning').length;
  const tabs = dp.tabs([
    { key: 'overview', label: 'Overview', icon: 'dashboard' },
    { key: 'events', label: 'Events', icon: 'history', badge: events && events.length ? (warnings ? `${warnings} ⚠` : events.length) : undefined },
    { key: 'children', label: 'Children', icon: 'layers' },
    isPod && { key: 'logs', label: 'Logs', icon: 'terminal' },
    { key: 'yaml', label: 'YAML', icon: 'file' },
  ].filter(Boolean));
  // a layout may have the timeline and the events as tabs of their own
  const split = tabs.some((t) => t.key === 'timeline') && tabs.some((t) => t.key === 'events');
  const eventsTab = tabs.some((t) => t.key === 'events') ? 'events' : 'timeline';
  const go = (t) => navigate(objectPath(kind, ns, name, t === dp.first ? '' : t), { replace: true });

  return (
    <div className="page obj-page">
      {crumbs}
      <PageHead title={title}
        state={dp.status ? <span title={dp.status.text}><Phase phase={dp.status.label || phase} tone={dp.status.tone} /></span> : phase && <Phase phase={phase} tone={tone} />}
        actions={<>{dp.actions}<AskButtons kind={kind} obj={obj} />{back}</>}
        sub={<span className="muted"><span className="mono">{apiVersionOf(kind)}</span> · {(dp.decl && dp.decl.displayName) || kind.kind} · created <Ago t={obj.metadata.creationTimestamp} now={now} />{dp.status && dp.status.text && <> · {dp.status.text}</>}</span>} />
      <FactsStrip cols={cols} row={row} skip={sc} now={now} />
      {dp.notices}
      <Tabs tabs={tabs} active={tab} onSelect={go} />
      {tab === 'overview' && (dp.overview ? dp.overview({ events, profile, now, onEvents: () => go(eventsTab),
        parts: { children: <Children kind={kind} obj={obj} profile={profile} />, yaml: <Yaml obj={obj} />, logs: isPod && <Logs pod={obj} /> } })
        : <Overview kind={kind} obj={obj} row={row} cols={cols} kinds={kinds} navigate={navigate} now={now}
          events={events} profile={profile} onEvents={() => go(eventsTab)} onLogs={isPod ? onLogs : null} />)}
      {(tab === 'events' || tab === 'timeline') && <EventsTab key={tab} part={split ? (tab === 'events' ? 'list' : 'timeline') : 'both'} events={events} err={eventsErr} now={now} profile={profile}
        conditions={(obj.status && obj.status.conditions) || []} lanes={isPod ? containerLanes(obj) : undefined} created={obj.metadata.creationTimestamp} />}
      {tab === 'children' && <>{dp.relatedChildren}<Children kind={kind} obj={obj} profile={profile} /></>}
      {dp.tab(tab)}
      {tab === 'logs' && isPod && <Logs key={search ? search.toString() : ''} pod={obj} container={(search && search.get('container')) || ''} previous={!!(search && search.get('previous'))} />}
      {tab === 'yaml' && <Yaml obj={obj} />}
    </div>
  );
}

// Chips shows labels or annotations as key=value chips; long values fold.
function Chips({ map, long = false }) {
  const [open, setOpen] = useState(false);
  const entries = Object.entries(map || {});
  if (!entries.length) return <span className="muted">—</span>;
  if (long) {
    const shown = open ? entries : entries.slice(0, 8);
    return (
      <div className="annos">
        {shown.map(([k, v]) => (
          <div key={k} className="anno"><span className="mono anno-k" title={k}>{k}</span>
            <span className="mono anno-v" title={v.length > 300 ? 'Copy it to read it whole' : undefined}>{v.length > 300 ? v.slice(0, 300) + '…' : v}</span>
            <span>{v.length > 60 && <CopyBtn text={v} />}</span></div>
        ))}
        {entries.length > 8 && <button className="ghost small" onClick={() => setOpen(!open)}>{open ? 'Fewer' : `All ${entries.length}`}</button>}
      </div>
    );
  }
  return <div className="labels">{entries.map(([k, v]) => <span key={k} className="chip label mono" title={`${k}=${v}`}>{k}{v ? '=' + v : ''}</span>)}</div>;
}

function Overview({ kind, obj, row, cols, kinds, navigate, now, events, profile, onEvents, onLogs }) {
  const m = obj.metadata;
  const st = obj.status || {};
  const owners = (m.ownerReferences || []).map((o) => {
    const k = findKind(kinds, o.apiVersion, o.kind);
    const label = <><span className="muted">{o.kind}</span> <span className="mono">{o.name}</span>{o.controller && <span className="chip">controller</span>}</>;
    return k ? <Link key={o.uid} to={objectPath(k, k.namespaced ? m.namespace : '', o.name)} navigate={navigate} className="owner">{label}</Link>
      : <span key={o.uid} className="owner">{label}</span>;
  });
  const nsKind = byResource(kinds, '', 'namespaces');
  const gen = m.generation;
  const seen = st.observedGeneration;
  const isPod = kind.group === '' && kind.kind === 'Pod';
  const template = !isPod && templateOf(obj);
  return (
    <div className="grid2">
      {isPod && obj.spec && <>
        <ContainersCard pod={obj} now={now} onLogs={onLogs} kinds={kinds} navigate={navigate} ns={m.namespace} />
        <VolumesCard spec={obj.spec} kinds={kinds} navigate={navigate} ns={m.namespace} />
      </>}
      {template && <>
        <ContainersCard spec={template} template now={now} kinds={kinds} navigate={navigate} ns={m.namespace} />
        <VolumesCard spec={template} kinds={kinds} navigate={navigate} ns={m.namespace} />
      </>}
      <section className="pane pad">
        <h3>Details</h3>
        <KV rows={[
          ['Name', <span className="mono break">{m.name} <CopyBtn text={m.name} /></span>],
          kind.namespaced && ['Namespace', nsKind ? <Link to={objectPath(nsKind, '', m.namespace)} navigate={navigate} className="mono">{m.namespace}</Link> : <span className="mono">{m.namespace}</span>],
          ['Created', <span title={fmtDate(m.creationTimestamp)}><Ago t={m.creationTimestamp} now={now} /> <span className="muted small">· {fmtDate(m.creationTimestamp)}</span></span>],
          owners.length > 0 && ['Owned by', <div className="owners">{owners}</div>],
          gen != null && ['Generation', seen == null ? <span className="mono">{gen}</span>
            : seen < gen ? <span className="warn"><Icon name="alert" size={13} /> The controller has not seen the latest change: generation {gen}, observed {seen}.</span>
              : <span><span className="mono">{gen}</span> <span className="muted small">· seen by its controller</span></span>],
          m.deletionTimestamp && ['Deleting', <span className="warn">since <Ago t={m.deletionTimestamp} now={now} />{m.finalizers && m.finalizers.length ? `, waiting for ${m.finalizers.join(', ')}` : ''}</span>],
          ['UID', <span className="mono small muted">{m.uid}</span>],
        ]} />
      </section>
      <section className="pane pad">
        <h3>As the server lists it</h3>
        {row ? (
          <KV rows={cols.filter((c) => c.i !== 0).map((c) => [c.name, c === statusColumn(cols)
            ? <Phase phase={cellText(row.cells[c.i]) || '—'} tone={rowTone(cols, row, profile) || 'off'} />
            : <span className={c.age ? '' : 'break'} title={c.description}><Cell col={c} row={row} now={now} /></span>])} />
        ) : <p className="muted small">The server's columns are read…</p>}
      </section>
      <section className="pane pad span2">
        <h3>Labels</h3>
        <Chips map={m.labels} />
        <h3 className="gap">Annotations</h3>
        <Chips map={m.annotations} long />
      </section>
      {Array.isArray(st.conditions) && (
        <section className="pane pad span2">
          <h3>Conditions</h3>
          <Conditions conditions={st.conditions} now={now} />
        </section>
      )}
      <section className="pane pad span2">
        <h3 className="row">Latest events<span className="spacer" />
          {events && events.length > 0 && <button className="ghost small" onClick={onEvents}>All {events.length} <Icon name="arrowRight" size={12} /></button>}</h3>
        {events && events.length === 0 ? <p className="muted small">None. The cluster keeps events for an hour by default.</p>
          : <Events events={events} now={now} profile={profile} limit={5} compact />}
      </section>
    </div>
  );
}

const PARALLEL = 8;

// mapLimit runs fn on each item, at most n at a time.
async function mapLimit(items, n, fn) {
  let i = 0;
  const run = async () => { while (i < items.length) { const it = items[i++]; await fn(it); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}

// Children are the objects whose owner reference names this one: in the
// kinds its profile names, or else in every kind the person may list in
// its namespace (cluster-scoped kinds, for a cluster-scoped owner).
function Children({ kind, obj, profile }) {
  const { kinds, review, navigate, plugins } = useCluster();
  const [found, setFound] = useState([]);
  const [progress, setProgress] = useState({ done: 0, of: 0, denied: 0 });
  const now = useNow(5000);
  const uid = obj.metadata.uid;
  const ns = obj.metadata.namespace || '';

  const candidates = useMemo(() => {
    const named = profile && profile.children && profile.children.length
      ? profile.children.map((c) => kinds.find((k) => k.group === c.group && k.kind === c.kind)).filter(Boolean) : null;
    if (named) return named;
    return listable(kinds).filter((k) => (ns ? k.namespaced : !k.namespaced) && k.resource !== 'events'
      && allows(review, 'list', k.group, k.resource) !== false);
  }, [kinds, review, profile, ns]);

  useEffect(() => {
    let alive = true;
    const ctl = new AbortController();
    setFound([]);
    setProgress({ done: 0, of: candidates.length, denied: 0 });
    mapLimit(candidates, PARALLEL, async (k) => {
      if (!alive) return;
      let denied = 0;
      try {
        const t = await kube.table(pathOf(k, k.namespaced ? ns : ''), { signal: ctl.signal });
        const seen = Date.now();
        const rows = (t.rows || []).filter((r) => ((r.object && r.object.metadata && r.object.metadata.ownerReferences) || []).some((o) => o.uid === uid));
        rows.forEach((r) => { r.seen = seen; });
        if (rows.length && alive) setFound((f) => [...f, { kind: k, table: t, rows }]);
      } catch (e) {
        if (e.name === 'AbortError') return;
        denied = 1;
      }
      if (alive) setProgress((p) => ({ ...p, done: p.done + 1, denied: p.denied + denied }));
    });
    return () => { alive = false; ctl.abort(); };
  }, [candidates, uid, ns]);

  const busy = progress.done < progress.of;
  const sorted = found.slice().sort((a, b) => a.kind.kind.localeCompare(b.kind.kind));
  return (
    <>
      <div className="row ev-filter">
        <span className="muted small">
          {busy ? <><span className="spinner small" /> Looking in {progress.done} of {progress.of} kinds…</>
            : <>Looked in {progress.of} kind{progress.of === 1 ? '' : 's'}{profile && profile.children && profile.children.length ? ', as the profile names them' : ns ? ` in ${ns}` : ' (cluster-scoped)'}
              {progress.denied ? `; ${progress.denied} could not be read` : ''}.</>}
        </span>
      </div>
      {!busy && sorted.length === 0 && <Empty icon="layers" title="No children">No object names this one as its owner.</Empty>}
      {sorted.map(({ kind: k, table, rows }) => {
        const cols = columns(table);
        const sc = statusColumn(cols);
        const prof = profileFor(k.group, k.kind, plugins);
        const age = cols.find((c) => c.age && c.name === 'Age');
        return (
          <section key={k.group + '/' + k.resource} className="pane">
            <div className="pane-toolbar"><h3>{pluralLabel(k)}</h3><span className="muted small mono">{apiVersionOf(k)}</span><span className="chip">{rows.length}</span></div>
            <table className="table hover compact">
              <thead><tr><th>Name</th>{sc && <th>{sc.name}</th>}<th>Age</th></tr></thead>
              <tbody>
                {rows.map((r) => {
                  const m = r.object.metadata;
                  const to = objectPath(k, m.namespace || '', m.name);
                  return (
                    <tr key={rowUid(r)} onClick={() => navigate(to)}>
                      <td className="name-cell"><a href={to} onClick={(e) => e.preventDefault()} className="mono">{sc && <Dot tone={rowTone(cols, r, prof) || 'off'} />}{m.name}</a></td>
                      {sc && <td className="small nowrap">{cellText(r.cells[sc.i])}</td>}
                      <td className="small nowrap">{age ? <Cell col={age} row={r} now={now} /> : <Ago t={m.creationTimestamp} now={now} />}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </section>
        );
      })}
    </>
  );
}

// Yaml is the object as the API server has it, managedFields left out
// unless asked for.
function Yaml({ obj }) {
  const [managed, setManaged] = useState(false);
  const clean = useMemo(() => {
    if (managed) return obj;
    const c = JSON.parse(JSON.stringify(obj));
    if (c.metadata) delete c.metadata.managedFields;
    return c;
  }, [obj, managed]);
  const has = !!(obj.metadata && obj.metadata.managedFields);
  return (
    <>
      {has && (
        <div className="row ev-filter">
          <label className="check"><input type="checkbox" checked={managed} onChange={(e) => setManaged(e.target.checked)} /> show managedFields</label>
        </div>
      )}
      <YamlView value={clean} note={managed || !has ? 'The object as the API server has it.' : 'The object as the API server has it, without managedFields.'} />
    </>
  );
}

// Crumbs is the way back above an object's name: its kind's list, and its
// namespace.
function Crumbs({ kind, ns, navigate }) {
  return (
    <nav className="obj-kind" aria-label="Breadcrumb">
      <Link to={listPath(kind)} navigate={navigate}><Icon name="arrowLeft" size={13} /> {pluralLabel(kind)}</Link>
      {ns && <><span className="sep">/</span><span>{ns}</span></>}
    </nav>
  );
}

// FactsStrip is an object's facts at a glance, under its name: the
// columns the server lists it with, but its name, its status (the pill
// beside the name) and the ones too long to glance at.
function FactsStrip({ cols, row, skip, now }) {
  if (!row) return null;
  const facts = cols.filter((c) => c.i !== 0 && c !== skip).map((c) => ({ c, text: cellText(row.cells[c.i]) }))
    .filter(({ c, text }) => c.age || (text && text !== '<none>' && text.length <= 64)).slice(0, 6);
  if (!facts.length) return null;
  return (
    <div className="facts-strip">
      {facts.map(({ c }) => (
        <div key={c.i} title={c.description}><span>{c.name}</span><b><Cell col={c} row={row} now={now} /></b></div>
      ))}
    </div>
  );
}
