// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react';
import { aborted, kube } from '../kube.js';
import { callOf, callSpecs, eventCount, eventTime } from '../timeline.js';
import { ago, zulu } from '../format.js';
import { Icon } from '../Icon.jsx';
import { Empty, ErrBox } from '../components.jsx';
import { Timeline } from './Timeline.jsx';

// newestFirst sorts events by their time; those of the same second by
// when they were written, and then by name, which recorders end with the
// time in hex.
const newestFirst = (a, b) => (new Date(eventTime(b)) - new Date(eventTime(a)))
  || (new Date(b.metadata.creationTimestamp) - new Date(a.metadata.creationTimestamp))
  || (b.metadata.name.length - a.metadata.name.length) || b.metadata.name.localeCompare(a.metadata.name);

// useObjectEvents are an object's events, newest first, kept current by a
// watch: those whose involvedObject.uid is its UID, or, where its
// reporters wrote none that way (a node's kubelet names the node by its
// name), those of its kind and name. A namespaced object's events are in
// its namespace; a cluster-scoped one's anywhere, or in default.
export function useObjectEvents(kind, obj) {
  const [events, setEvents] = useState(null);
  const [err, setErr] = useState('');
  const uid = obj && obj.metadata.uid;
  const ns = obj && obj.metadata.namespace;
  const name = obj && obj.metadata.name;

  useEffect(() => {
    if (!uid) return undefined;
    let alive = true;
    let stop = () => {};
    // The events of an object no longer shown are not read to their end.
    const ctl = new AbortController();
    const byId = new Map();
    const publish = () => alive && setEvents([...byId.values()].sort(newestFirst));
    const mine = (e) => {
      const io = e.involvedObject || e.regarding || {};
      return !io.uid || io.uid === uid || io.uid === name;
    };
    const paths = ns ? [`/api/v1/namespaces/${encodeURIComponent(ns)}/events`] : ['/api/v1/events', '/api/v1/namespaces/default/events'];
    const selectors = [
      `involvedObject.uid=${uid}`,
      `involvedObject.kind=${kind.kind},involvedObject.name=${name}`,
    ];

    // first finds the path and selector that give events, lists them, and
    // returns them with what to watch.
    const first = async () => {
      let last = null;
      for (const path of paths) {
        for (const fieldSelector of selectors) {
          try {
            const items = await kube.list(path, { fieldSelector, signal: ctl.signal });
            const got = items.filter(mine);
            if (got.length || fieldSelector === selectors.at(-1)) return { path, fieldSelector, items: got, rv: items.resourceVersion };
          } catch (e) {
            last = e;
            if (e.status !== 403) throw e;
            break;
          }
        }
      }
      throw last || new Error('no events');
    };
    const load = async () => {
      const r = await first();
      byId.clear();
      for (const e of r.items) byId.set(e.metadata.uid, e);
      publish();
      return r;
    };
    load().then((r) => {
      if (!alive) return;
      setErr('');
      stop = kube.watch(r.path, (ev) => {
        if (!ev.object || !ev.object.metadata || !mine(ev.object)) return;
        if (ev.type === 'DELETED') byId.delete(ev.object.metadata.uid);
        else byId.set(ev.object.metadata.uid, ev.object);
        publish();
      }, { resourceVersion: r.rv, query: { fieldSelector: r.fieldSelector }, relist: async () => (await load()).rv });
    }, (e) => {
      if (!alive || aborted(e)) return;
      setErr(e.status === 403 ? 'Your user may not list the events here.' : e.message);
      setEvents([]);
    });
    return () => { alive = false; ctl.abort(); stop(); };
  }, [uid, ns, name, kind.kind]);

  return [events, err];
}

const isCallOf = (profile) => {
  const reasons = new Set(callSpecs(profile).map((s) => s.reason));
  return (e) => reasons.has(e.reason);
};

function EventIcon({ e, profile }) {
  const icons = (profile && profile.icons) || {};
  const name = icons[e.reason] || (e.type === 'Warning' ? 'alert' : 'activity');
  return <span className={'ev-icon' + (e.type === 'Warning' ? ' warn' : '')}><Icon name={name} size={13} /></span>;
}

// Events is a list of events, newest first; a call (the profile's calls)
// shows its name apart from its message.
export function Events({ events, err, now, profile, limit = 0, compact = false, selected = null, onSelect = null }) {
  if (err) return <ErrBox err={err} />;
  if (!events) return <p className="muted small pad">Loading…</p>;
  if (events.length === 0) return <Empty icon="history" title="No events">The cluster keeps events for an hour by default.</Empty>;
  const isCall = isCallOf(profile);
  const specs = callSpecs(profile);
  const shown = limit ? events.slice(0, limit) : events;
  return (
    <section className={compact ? '' : 'pane'}>
      <ol className="events">
        {shown.map((e) => {
          const n = eventCount(e);
          const comp = e.reportingComponent || (e.source && e.source.component) || e.reportingController || '';
          const call = isCall(e) ? callOf(e, specs.find((s) => s.reason === e.reason)) : null;
          const tool = call && call.tool !== e.reason ? call.tool : '';
          const msg = call && tool ? e.message.slice(e.message.indexOf(tool) + tool.length).replace(/^:\s*|^\s+/, '') : e.message || e.note;
          const part = e.involvedObject && e.involvedObject.fieldPath;
          return (
            <li key={e.metadata.uid} data-ev={e.metadata.uid} onClick={onSelect ? () => onSelect(e.metadata.uid) : undefined}
              className={'event' + (e.type === 'Warning' ? ' warning' : '') + (call ? ' call' : '')
                + (onSelect ? ' pickable' : '') + (selected === e.metadata.uid ? ' sel' : '')}>
              <EventIcon e={e} profile={profile} />
              <div className="ev-body">
                <div className="ev-head">
                  <b>{e.reason}</b>
                  {tool && <i className="ev-tool">{tool}</i>}
                  {part && <span className="chip" title="the part of the object">{part.replace(/^spec\./, '')}</span>}
                  {n > 1 && <span className="chip" title={`seen ${n} times since ${zulu(e.firstTimestamp || e.eventTime)}`}>×{n}</span>}
                  {e.type === 'Warning' && <span className="chip warn">Warning</span>}
                  <span className="spacer" />
                  <span className="small muted nowrap mono" title={zulu(eventTime(e))}>{ago(eventTime(e), now)}</span>
                </div>
                {msg && <div className="ev-msg">{msg}</div>}
                {!compact && comp && <div className="small muted mono">{comp}{e.reportingInstance ? ' · ' + e.reportingInstance : ''}</div>}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

// EventsTab is all events, the calls shown or not: on a time line, and
// as a list. An event picked on the one is marked on the other.
// part is 'both', or 'timeline' or 'list' when they are tabs of their own.
export function EventsTab({ events, err, now, profile, conditions, lanes, created, part = 'both' }) {
  const [calls, setCalls] = useState(() => localStorage.getItem('thatch-event-calls') !== '0');
  const [sel, setSel] = useState(null);
  const isCall = useMemo(() => isCallOf(profile), [profile]);
  const n = (events || []).filter(isCall).length;
  const callWord = (callSpecs(profile)[0] || {}).label || 'calls';
  const toggle = () => {
    localStorage.setItem('thatch-event-calls', calls ? '0' : '1');
    setCalls(!calls);
  };
  const pick = (uid) => {
    setSel(uid);
    if (uid) {
      requestAnimationFrame(() => {
        const el = document.querySelector(`[data-ev="${CSS.escape(uid)}"]`);
        if (el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      });
    }
  };
  const shownEvents = useMemo(() => events && (calls ? events : events.filter((e) => !isCall(e))), [events, calls, isCall]);
  return (
    <>
      {part !== 'list' && ((events && events.length > 0) || (conditions && conditions.length > 0)) && (
        <Timeline events={events || []} profile={profile} conditions={conditions} lanes={lanes} created={created} calls={calls} now={now}
          selected={sel} onSelect={pick} />
      )}
      {part === 'timeline' && !(events && events.length) && !(conditions && conditions.length) && <p className="muted small">No events. The cluster keeps events for an hour by default.</p>}
      {part === 'timeline' ? null : <>
      {n > 0 && (
        <div className="row ev-filter">
          <label className="check"><input type="checkbox" checked={calls} onChange={toggle} /> show the {n} {n === 1 ? callWord.replace(/s$/, '') : callWord}</label>
        </div>
      )}
      <Events events={shownEvents} err={err} now={now} profile={profile} limit={500}
        selected={sel} onSelect={(uid) => setSel(uid === sel ? null : uid)} />
      </>}
    </>
  );
}
