// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// An object's page as its plugin lays it out (ADR 0008): which tabs, in
// which order, which first; the overview as a grid of widgets, the host's
// or the plugin's; its status in the plugin's words; its relations to
// other objects; its actions. ObjectPage asks useDeclaredPage and draws
// what it gives, or its own page for a kind no plugin lays out.

import React, { useEffect, useMemo, useState } from 'react';
import { aborted, kube, pathOf } from '../../kube.js';
import { objectPath } from '../../routes.js';
import { fmtDate } from '../../format.js';
import { Icon } from '../../Icon.jsx';
import { Ago, Conditions, CopyBtn, Empty, KV, Link } from '../../components.jsx';
import { Events } from '../../views/Events.jsx';
import { Timeline } from '../../views/Timeline.jsx';
import { ActionsBar } from '../../views/actions/ActionsBar.jsx';
import { all as allOf, get } from '../jsonpath.js';
import { renderText } from '../template.js';
import { holds } from '../predicate.js';
import { noticesOf, statusOf } from '../declared.js';
import { useBusyWith } from '../../views/actions/FlowLayer.jsx';
import { Gloss, PluginView, usePluginHost } from './host.jsx';
import { servedKind } from '../../kinds.js';

const TAB = {
  overview: { label: 'Overview', icon: 'dashboard' },
  events: { label: 'Events', icon: 'history' },
  timeline: { label: 'Timeline', icon: 'history' },
  children: { label: 'Children', icon: 'layers' },
  logs: { label: 'Logs', icon: 'terminal' },
  yaml: { label: 'YAML', icon: 'file' },
};

const TONE_DOT = { good: 'ok', wait: 'busy', warn: 'idle', sleep: 'sleep', bad: 'bad', off: 'off' };

const show = (v) => (v === undefined || v === null || v === '' ? null : Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? JSON.stringify(v) : String(v));

// ------------------------------------------------------------ relations --

// useRelations finds the objects a kind's relations name: [{ rel, kind,
// items: [{ name, namespace, to, obj? }], err }].
export function useRelations(decl, obj) {
  const { kinds } = usePluginHost();
  const [found, setFound] = useState([]);
  const rels = (decl && decl.relations) || [];
  const key = obj ? `${obj.metadata.uid}@${obj.metadata.resourceVersion}` : '';
  useEffect(() => {
    if (!obj || !rels.length) { setFound([]); return undefined; }
    let alive = true;
    // The object changed, or its page went: the lists of its last version
    // are not read to their end.
    const ctl = new AbortController();
    const ctx = { object: obj, ns: obj.metadata.namespace || '' };
    Promise.all(rels.map(async (rel) => {
      const k = servedKind(kinds, rel.target);
      if (!k) return { rel, kind: null, items: [], err: `the cluster serves no ${rel.target.kind}` };
      const ns = k.namespaced ? (rel.namespace !== undefined ? renderText(rel.namespace, ctx) : ctx.ns) : '';
      const link = (name, n = ns) => ({ name, namespace: n, to: objectPath(k, n, name) });
      try {
        if (rel.namePath || rel.nameTemplate) {
          const names = rel.namePath ? allOf(obj, rel.namePath).flatMap((v) => (Array.isArray(v) ? v : [v])).map((v) => (v && typeof v === 'object' ? v.name : v)).filter(Boolean)
            : [renderText(rel.nameTemplate, ctx)].filter(Boolean);
          return { rel, kind: k, items: names.map((n) => link(String(n))) };
        }
        const items = await kube.list(pathOf(k, ns), {
          labelSelector: rel.selector ? renderText(rel.selector, ctx) : undefined,
          fieldSelector: rel.fieldSelector ? renderText(rel.fieldSelector, ctx) : undefined,
          signal: ctl.signal,
        });
        let hits = rel.refersBack ? items.filter((o) => allOf(o, rel.refersBack).flatMap((v) => (Array.isArray(v) ? v : [v])).some((v) => v === obj.metadata.name)) : items;
        if (rel.where) hits = hits.filter((o) => holds(rel.where, o));
        return { rel, kind: k, items: hits.map((o) => ({ ...link(o.metadata.name, o.metadata.namespace || ''), obj: o })) };
      } catch (e) {
        if (aborted(e)) throw e;
        return { rel, kind: k, items: [], err: e.status === 403 ? 'your user may not list them' : e.message };
      }
    })).then((r) => alive && setFound(r), () => {});
    return () => { alive = false; ctl.abort(); };
  }, [key, decl]); // eslint-disable-line react-hooks/exhaustive-deps
  return found;
}

function RelationLinks({ found, navigate, d }) {
  const rows = found.filter((f) => f.rel.show !== 'children');
  if (!rows.length) return <p className="muted small">None.</p>;
  return (
    <KV rows={rows.map((f) => [f.rel.name, f.err ? <span className="muted small">{f.err}</span>
      : f.items.length ? <span className="rel-links">{f.items.map((it) => {
        const st = it.obj && f.kind ? statusOf(d.kind(f.kind.group, f.kind.kind), it.obj) : null;
        return <Link key={it.namespace + '/' + it.name} to={it.to} navigate={navigate} className="mono" title={st ? st.text : ''}>{it.name}{st && <span className="muted small"> · {st.label}</span>}</Link>;
      })}</span> : <span className="muted">—</span>])} />
  );
}

// RelatedChildren are the relations shown as children: a section each.
export function RelatedChildren({ found, navigate, plugin }) {
  const { d } = usePluginHost();
  const rows = found.filter((f) => (f.rel.show || 'both') !== 'links' && (f.items.length || f.err));
  if (!rows.length) return null;
  return rows.map((f) => (
    <section key={f.rel.name} className="pane">
      <div className="pane-toolbar"><h3>{f.rel.name}</h3><span className="chip">{f.items.length}</span><span className="spacer" /><span className="muted small plugin-mark" title={`A relation ${plugin.name} declares`}><Icon name="plug" size={11} /> {plugin.name}</span></div>
      {f.err ? <p className="muted small pad">{f.err}</p> : (
        <table className="table hover compact">
          <tbody>
            {f.items.map((it) => {
              const st = it.obj && f.kind ? statusOf(d.kind(f.kind.group, f.kind.kind), it.obj) : null;
              const detail = it.obj && f.rel.detail ? show(get(it.obj, f.rel.detail)) : null;
              return (
                <tr key={it.namespace + '/' + it.name} onClick={() => navigate(it.to)}>
                  <td className="name-cell"><a href={it.to} onClick={(e) => e.preventDefault()} className="mono">{it.name}</a></td>
                  <td className="small">{st ? <span title={st.text}><span className={'dot dot-' + TONE_DOT[st.tone]} /> {st.label}</span> : <span className="mono">{detail}</span>}</td>
                  <td className="small nowrap">{it.obj && <Ago t={it.obj.metadata.creationTimestamp} now={Date.now()} />}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  ));
}

// -------------------------------------------------------------- widgets --

function KeyValues({ w, obj, now }) {
  const ctx = { object: obj, ns: obj.metadata.namespace || '' };
  return (
    <dl className="kv">{w.items.map((it, i) => {
      const v = it.path ? get(obj, it.path) : renderText(it.template, ctx);
      let node;
      if (it.type === 'age' || it.type === 'date') node = v ? <span title={fmtDate(v)}><Ago t={v} now={now} /></span> : null;
      else if (it.type === 'list') node = Array.isArray(v) && v.length ? <span className="labels">{v.map((x, i) => <span key={i} className="chip mono">{show(x && typeof x === 'object' ? x.name || x : x)}</span>)}</span> : null;
      else {
        const s = show(v);
        node = s == null ? null : <span className={it.type === 'text' ? '' : 'mono small break'}>{s}{it.type === 'mono' && s.length > 20 && <CopyBtn text={s} />}</span>;
      }
      return (
        <React.Fragment key={i}>
          <dt><Gloss text={it.label} /></dt>
          <dd>{node == null || node === '' ? <span className="muted">—</span> : node}</dd>
        </React.Fragment>
      );
    })}</dl>
  );
}

function StatusWidget({ st, obj }) {
  if (!st) return <p className="muted small">No rule of the plugin says anything of it now.</p>;
  const ready = ((obj.status && obj.status.conditions) || []).find((c) => c.type === 'Ready');
  return (
    <div className="status-widget">
      <div className={'status-big tone-' + st.tone}><span className={'dot dot-' + (TONE_DOT[st.tone] || 'off')} /> {st.label}</div>
      {st.text && <p className="status-text"><Gloss text={st.text} /></p>}
      {ready && ready.message && !(st.text || '').includes(ready.message) && <p className="muted small">{ready.reason}: {ready.message}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- page --

// useDeclaredPage is what an object's plugin says of its page: null for a
// kind no plugin declares. parts are ObjectPage's own (children, yaml,
// logs) for widgets of those names.
// ------------------------------------------------------------- notices --

// Notices are what a kind's plugin says of an object above its page when
// their `when` holds: something left as it should not be, with the
// action that sets it right. None shows while an action runs on the
// object: it may be what that action does for a while.
function Notices({ decl, obj, kind, d }) {
  const busy = useBusyWith(obj && obj.metadata.uid);
  const list = noticesOf(decl, obj);
  if (busy || !list.length) return null;
  const ctx = { object: obj, ns: obj.metadata.namespace || '' };
  return list.map((n, i) => {
    const a = n.action ? d.action(decl.plugin.id, n.action) : null;
    return (
      <div key={i} className={'plugin-notice tone-' + (n.tone || 'warn')} role="status">
        <Icon name="alert" size={16} />
        <div className="plugin-notice-body">
          <b><Gloss text={renderText(n.title, ctx)} /></b>
          {n.text && <div className="small"><Gloss text={renderText(n.text, ctx)} /></div>}
        </div>
        {a && <ActionsBar actions={[a]} kind={kind} obj={obj} />}
        <span className="small muted" title={`Said by the plugin ${decl.plugin.name}`}><Icon name="plug" size={12} /> {decl.plugin.name}</span>
      </div>
    );
  });
}

export function useDeclaredPage(kind, obj) {
  const { d, navigate } = usePluginHost();
  const decl = kind ? d.kind(kind.group, kind.kind) : null;
  const relations = useRelations(decl, obj);
  return useMemo(() => {
    const st = decl && obj ? statusOf(decl, obj) : null;
    const layout = (decl && decl.layout) || null;
    const pageActions = kind ? d.actionsFor(kind, 'page') : [];
    return {
      decl,
      status: st,
      first: (layout && (layout.first || (layout.tabs && (typeof layout.tabs[0] === 'string' ? layout.tabs[0] : layout.tabs[0].id)))) || 'overview',
      // tabs orders the page's tabs as the layout says, with its plugin's
      // views as tabs of their own.
      tabs: (hostTabs) => {
        if (!layout || !layout.tabs) return hostTabs;
        const by = new Map(hostTabs.map((t) => [t.key, t]));
        return layout.tabs.map((t) => {
          // the timeline is the events tab's, with a key of its own
          const host = by.get(t === 'timeline' ? 'events' : t);
          if (typeof t === 'string') return host ? { ...host, key: t, label: TAB[t].label } : null;
          return { key: t.id, label: t.label, icon: t.icon || 'plug' };
        }).filter(Boolean);
      },
      // tab draws a plugin view's tab.
      tab: (key) => {
        const t = layout && layout.tabs && layout.tabs.find((x) => typeof x === 'object' && x.id === key);
        if (!t || !obj) return null;
        return <PluginView plugin={decl.plugin} view={t.view} props={{ object: obj, kind: { group: kind.group, kind: kind.kind }, ns: obj.metadata.namespace || '' }} />;
      },
      actions: pageActions.length ? <ActionsBar actions={pageActions} kind={kind} obj={obj} /> : null,
      notices: decl && obj && decl.notices ? <Notices decl={decl} obj={obj} kind={kind} d={d} /> : null,
      relatedChildren: decl ? <RelatedChildren found={relations} navigate={navigate} plugin={decl.plugin} /> : null,
      // overview draws the layout's widgets, or null for ObjectPage's own.
      overview: layout && layout.overview ? ({ events, profile, now, onEvents, parts }) => (
        <div className="grid2 declared-overview">
          {layout.overview.map((w, i) => {
            const span = w.span === 1 ? '' : ' span2';
            const head = w.title && <h3>{w.title}</h3>;
            let inner = null;
            if (w.widget === 'status') inner = <StatusWidget st={st} obj={obj} />;
            else if (w.widget === 'conditions') inner = <Conditions conditions={(obj.status && obj.status.conditions) || []} now={now} />;
            else if (w.widget === 'keyValues') inner = <KeyValues w={w} obj={obj} now={now} />;
            else if (w.widget === 'relations') inner = <RelationLinks found={relations} navigate={navigate} d={d} />;
            else if (w.widget === 'labels') inner = <span className="labels">{Object.entries(obj.metadata.labels || {}).map(([k, v]) => <span key={k} className="chip label mono">{k}={v}</span>)}</span>;
            else if (w.widget === 'timeline') {
              inner = (events && events.length) || (obj.status && obj.status.conditions)
                ? <Timeline events={events || []} profile={profile} conditions={(obj.status && obj.status.conditions) || []} created={obj.metadata.creationTimestamp} calls now={now} />
                : <p className="muted small">No events. The cluster keeps events for an hour by default.</p>;
            } else if (w.widget === 'events') {
              inner = <>
                {events && events.length > 0 && <div className="row"><span className="spacer" /><button className="ghost small" onClick={onEvents}>All {events.length} <Icon name="arrowRight" size={12} /></button></div>}
                {events && events.length === 0 ? <p className="muted small">None. The cluster keeps events for an hour by default.</p>
                  : <Events events={events} now={now} profile={profile} limit={w.limit || 5} compact />}
              </>;
            } else if (w.widget === 'view') {
              inner = <PluginView plugin={decl.plugin} view={w.view} props={{ object: obj, kind: { group: kind.group, kind: kind.kind }, ns: obj.metadata.namespace || '' }} />;
            } else if (parts && parts[w.widget]) {
              return <div key={i} className={'span2 widget-' + w.widget}>{head}{parts[w.widget]}</div>;
            }
            return <section key={i} className={'pane pad widget-' + w.widget + span}>{head}{inner}</section>;
          })}
        </div>
      ) : null,
    };
  }, [decl, obj, kind, relations, d, navigate]);
}

export { Empty };
