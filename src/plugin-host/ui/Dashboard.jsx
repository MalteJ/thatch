// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A perspective's dashboard (ADR 0011): its home or a page, the host's
// widgets in a grid of four columns, each over its queries' objects
// (queries.js), worked out by dashboard.js. Or a page of the plugin's
// code.

import React, { useMemo, useState } from 'react';
import { Icon } from '../../Icon.jsx';
import { Ago, Empty, Link, Phase, useNow } from '../../components.jsx';
import { objectPath } from '../../routes.js';
import { activity, attention, breakdown, distribution, eventTime, inUnit, meters, queriesOf, rows, stat } from '../dashboard.js';
import { statusOf } from '../declared.js';
import { renderText } from '../template.js';
import { useQueries } from './queries.js';
import { perspectivePath, sidebarEntries } from '../perspectives.js';
import { Gloss, Markdownish, PluginView, usePluginHost, useValues, ValueText } from './host.jsx';
import { askClaude, questions } from '../../views/claude/dock.js';

export function Dashboard({ perspective, dash, title, description }) {
  const { ns, cluster } = usePluginHost();
  const plugin = perspective.plugin;
  const nsWord = (perspective.namespace && perspective.namespace.label) || 'Namespace';
  if (dash.view) {
    return (
      <div className="page">
        <div className="page-head"><div className="page-title"><h1>{title}</h1></div>
          {description && <div className="page-sub muted"><Gloss text={description} /></div>}</div>
        <PluginView plugin={plugin} view={dash.view} props={{ ns }} />
      </div>
    );
  }
  const where = ns ? <>{nsWord} <span className="mono">{ns}</span></> : (perspective.namespace && perspective.namespace.all) || 'All namespaces';
  return (
    <div className="page dash-page">
      <div className="page-head">
        <div className="page-title"><h1>{title}</h1></div>
        <div className="page-sub muted">{where}{description ? <> · <Gloss text={description} /></> : null}</div>
      </div>
      <div className="dash-grid">
        {dash.widgets.map((w, i) => <Widget key={`${ns}/${i}`} w={w} perspective={perspective} ns={ns} cluster={cluster} />)}
      </div>
    </div>
  );
}

function Widget({ w, perspective, ns, cluster }) {
  const { d } = usePluginHost();
  const qs = useMemo(() => queriesOf(w), [w]);
  const res = useQueries(perspective.plugin, qs, d.served, ns);
  const main = res[0];
  const span = w.span || (w.widget === 'stat' ? 1 : 2);
  const title = w.title ? renderText(w.title, { ns }) : '';
  const linkTo = w.link ? entryRoute(perspective, w.link, d.served) : null;
  let body;
  if (main && main.missing) body = <p className="muted small">The cluster serves no {w.query ? w.query.kind : 'such kind'}.</p>;
  else if (main && main.refused) body = <p className="muted small" title={main.refused}><Icon name="lock" size={12} /> The plugin may not read these.</p>;
  else if (main && main.err) body = <p className="muted small" title={main.err.message}><Icon name="lock" size={12} /> {main.err.status === 403 ? 'You may not read these here.' : main.err.message}</p>;
  else if (main && main.items === null) body = <div className="dash-loading"><span className="skel" /><span className="skel short" /></div>;
  else body = <WidgetBody w={w} res={res} perspective={perspective} ns={ns} cluster={cluster} d={d} />;
  return (
    <section className={`dash-card dash-${w.widget} span-${span}`} aria-label={title || w.widget}>
      {(title || linkTo) && w.widget !== 'stat' && (
        <header className="dash-head">
          <h2>{title}</h2>
          {w.description && <span className="muted small"><Gloss text={w.description} /></span>}
          <span className="spacer" />
          {linkTo && <Link to={linkTo} navigate={cluster.navigate} className="dash-more">All <Icon name="arrowRight" size={11} /></Link>}
        </header>
      )}
      {body}
    </section>
  );
}

// entryRoute is a sidebar entry's (or a page's) route, by id.
function entryRoute(s, id, served) {
  for (const sec of sidebarEntries(s, served)) {
    const e = sec.items.find((x) => x.id === id);
    if (e) return e.to;
  }
  return (s.pages || []).some((p) => p.id === id) ? perspectivePath(s.key, 'page', id) : null;
}

const fmt = (n) => (n === null || n === undefined ? '—' : Number.isInteger(n) ? String(n) : n.toFixed(1));

function ObjLink({ o, kind, cluster, children }) {
  if (!kind) return <span className="mono">{children || o.metadata.name}</span>;
  return <Link to={objectPath(kind, o.metadata.namespace || '', o.metadata.name)} navigate={cluster.navigate} className="mono">{children || o.metadata.name}</Link>;
}

// ListWidget is a list widget: its columns are paths' values, or values
// of the plugin's code (Thatch 0.4).
function ListWidget({ w, main, kind, decl, ns, cluster, now, plugin, filter, setFilter }) {
  const rs = rows(main.items, w, filter);
  const cols = w.columns || [];
  const names = useMemo(() => cols.filter((c) => c.value && !c.path).map((c) => c.value), [w]); // eslint-disable-line react-hooks/exhaustive-deps
  const objects = useMemo(() => rs.map((r) => r.object), [rs.map((r) => `${r.object.metadata.uid}@${r.object.metadata.resourceVersion}`).join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const vals = useValues(plugin, names, names.length ? objects : null, { ns });
  return (
    <>
      {w.filter && <label className="search dash-filter"><Icon name="search" size={13} /><input placeholder="Filter…" value={filter} onChange={(e) => setFilter(e.target.value)} /></label>}
      {!rs.length ? <p className="muted small">{filter ? 'Nothing matches.' : w.empty || 'None here.'}</p> : (
        <table className="dash-table">
          <thead><tr><th>Name</th>{!ns && kind && kind.namespaced && <th>Namespace</th>}{decl && decl.status && <th>Status</th>}{cols.map((c) => <th key={c.name}>{c.name}</th>)}</tr></thead>
          <tbody>
            {rs.map((r) => {
              const st = decl ? statusOf(decl, r.object) : null;
              return (
                <tr key={r.object.metadata.uid || r.object.metadata.name}>
                  <td><ObjLink o={r.object} kind={kind} cluster={cluster} /></td>
                  {!ns && kind && kind.namespaced && <td className="mono muted">{r.object.metadata.namespace}</td>}
                  {decl && decl.status && <td>{st ? <Phase phase={st.label} tone={st.tone} title={st.text} /> : <span className="muted">—</span>}</td>}
                  {r.cells.map((c, i) => (
                    <td key={i} className={cols[i].type === 'mono' ? 'mono' : ''}>
                      {cols[i].value && !cols[i].path ? <ValueText v={vals ? vals[`${cols[i].value}|${r.object.metadata.uid}`] : undefined} now={now} />
                        : cols[i].type === 'age' ? <Ago t={c} now={now} /> : c || <span className="muted">—</span>}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
}

function WidgetBody({ w, res, perspective, ns, cluster, d }) {
  const main = res[0];
  const now = useNow(30000);
  const [filter, setFilter] = useState('');
  const kind = main && main.kind;
  const decl = kind ? d.kind(kind.group, kind.kind) : null;
  const title = w.title ? renderText(w.title, { ns }) : '';
  switch (w.widget) {
    case 'stat': {
      // a sum may be shown in a unit (GiB of quantities like 32Gi)
      const unit = w.sum && w.unit ? w.unit : '';
      const n = inUnit(stat(main.items, w), unit);
      const of = w.of ? inUnit(stat(res[1].items, { sum: w.sum }), unit) : null;
      const inner = (
        <>
          <span className="stat-label">{title}</span>
          <span className="stat-num">{fmt(n)}{of !== null && <span className="stat-of"> of {fmt(of)}</span>}{unit && <span className="stat-of"> {unit}</span>}</span>
        </>
      );
      const to = w.link ? entryRoute(perspective, w.link, d.served) : null;
      return <div className={`stat tone-${w.tone || 'off'}${w.tone ? ' toned' : ''}`}>{to ? <Link to={to} navigate={cluster.navigate} className="stat-link">{inner}</Link> : inner}</div>;
    }
    case 'distribution': {
      const parts = distribution(main.items, w);
      const total = parts.reduce((n, p) => n + p.count, 0);
      if (!total) return <p className="muted small">{w.empty || 'None here.'}</p>;
      const as = w.as || 'bar';
      return (
        <>
          {as !== 'tiles' && (
            <>
              <div className="dist-bar" role="img" aria-label={parts.map((p) => `${p.value}: ${p.count}`).join(', ')}>
                {parts.map((p) => <span key={p.value} className={`dist-seg tone-${p.tone}`} style={{ flexGrow: p.count }} title={`${p.value}: ${p.count}`} />)}
              </div>
              {as === 'bar' && (
                <ul className="dist-legend">
                  {parts.map((p) => <li key={p.value}><Phase phase={p.value} tone={p.tone} /> <b>{p.count}</b></li>)}
                </ul>
              )}
            </>
          )}
          {as !== 'bar' && (
            <div className="dist-tiles">
              {parts.map((p) => (
                <div key={p.value} className={`dist-tile tone-${p.tone}`}>
                  <span className="stat-num">{p.count}</span>
                  <Phase phase={p.value} tone={p.tone} />
                </div>
              ))}
            </div>
          )}
        </>
      );
    }
    case 'breakdown': {
      const keyItems = w.keys ? res[1].items : null;
      const list = breakdown(main.items, w, keyItems);
      const max = Math.max(1, ...list.map((r) => r.count));
      const byNs = w.by === '.metadata.namespace';
      if (!list.length) return <p className="muted small">{w.empty || 'None here.'}</p>;
      return (
        <ul className="breakdown">
          {list.map((r) => (
            <li key={r.key}>
              {byNs && r.key !== '—'
                ? <button className="linklike mono" onClick={() => cluster.setNs(r.key)} title={`Show ${r.key}`}>{r.key}</button>
                : <span className="mono">{r.key}</span>}
              <span className="bar"><span style={{ width: `${(100 * r.count) / max}%` }} /></span>
              <b className="num">{r.count}</b>
            </li>
          ))}
        </ul>
      );
    }
    case 'list':
      return <ListWidget w={w} main={main} kind={kind} decl={decl} ns={ns} cluster={cluster} now={now} plugin={perspective.plugin} filter={filter} setFilter={setFilter} />;
    case 'meter': {
      const ms = meters(main.items, w, w.count ? res[1].items : null);
      if (!ms.length) return <p className="muted small">{w.empty || 'None here.'}</p>;
      return (
        <ul className="meters">
          {ms.map((m) => (
            <li key={m.object.metadata.uid || m.label}>
              <ObjLink o={m.object} kind={kind} cluster={cluster}>{m.label}</ObjLink>
              <span className={'bar' + (m.share !== null && m.share >= 0.9 ? ' full' : '')}><span style={{ width: `${m.share === null ? 0 : m.share * 100}%` }} /></span>
              <span className="num">{fmt(m.value)}{m.max !== null && <span className="muted"> / {fmt(m.max)}</span>}</span>
            </li>
          ))}
        </ul>
      );
    }
    case 'attention': {
      // as queriesOf: the widget's query, then each rule's query and lookups
      let k = 1;
      const idx = (w.rules || []).map((r) => {
        const q = r.query ? k++ : 0;
        const ls = (r.lookup ? [].concat(r.lookup) : []).map(() => k++);
        return { q, ls };
      });
      const list = attention(w, (r, i) => (r.query ? res[idx[i].q].items : main.items) || [], (r, i, j) => (res[idx[i].ls[j]] && res[idx[i].ls[j]].items) || []);
      if (!list.length) return <p className="ok-text small"><Icon name="check" size={13} /> {w.empty || 'Nothing needs attention.'}</p>;
      return (
        <ul className="attention">
          {list.slice(0, w.limit || 8).map((a) => {
            // a row of a rule's own query links to its own kind
            const k = a.kind ? d.served(a.kind) : kind;
            const dl = a.kind ? d.kind(a.kind.group, a.kind.kind) : decl;
            const st = !a.pill && dl && dl.status ? statusOf(dl, a.object) : null;
            const word = a.pill || (st && st.label) || (a.object.status && a.object.status.phase) || a.tone;
            return (
            <li key={a.object.metadata.uid || a.object.metadata.name}>
              <Phase phase={word} tone={a.tone} />
              <span className="attention-what">
                <ObjLink o={a.object} kind={k} cluster={cluster} />
                {a.object.metadata.namespace && !ns && <span className="muted small mono"> · {a.object.metadata.namespace}</span>}
                <span className="small">{a.title}</span>
              </span>
              <button className="ghost small attention-explain" title="Ask the Claude Agent" onClick={() => askClaude(questions.explain(`${k ? k.kind : 'object'} ${a.object.metadata.namespace ? a.object.metadata.namespace + '/' : ''}${a.object.metadata.name}`, a.title))}>
                <Icon name="message" size={12} /> Explain
              </button>
            </li>
            );
          })}
        </ul>
      );
    }
    case 'activity': {
      const k2 = w.query ? d.served(w.query) : null;
      const evs = activity(main.items, w.query ? { group: w.query.group, kind: w.query.kind } : null, w.limit || 10);
      if (!evs.length) return <p className="muted small">{w.empty || 'Nothing happened lately.'}</p>;
      return (
        <ul className="activity">
          {evs.map((e) => (
            <li key={e.metadata.uid || e.metadata.name} className={e.type === 'Warning' ? 'warn' : ''}>
              <span className="act-reason">{e.reason}</span>
              <span className="act-what">
                {k2 ? <ObjLink o={{ metadata: { name: e.involvedObject.name, namespace: e.involvedObject.namespace } }} kind={k2} cluster={cluster} />
                  : <span className="mono">{e.involvedObject.name}</span>}
                <span className="small muted"> {e.message}</span>
              </span>
              <span className="small muted act-when"><Ago t={eventTime(e)} now={now} /></span>
            </li>
          ))}
        </ul>
      );
    }
    case 'text':
      return <div className="dash-text"><Markdownish text={renderText(w.text, { ns })} /></div>;
    case 'view':
      // with a query, the view gets its objects
      return <PluginView plugin={perspective.plugin} view={w.view} props={w.query && res[0] ? { ns, items: res[0].items } : { ns }} />;
    default:
      return <Empty icon="plug" title="No such widget" />;
  }
}
