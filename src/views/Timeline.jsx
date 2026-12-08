// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icon.jsx';
import { callSpecs, clock, conditionLanes, lifeOf, pack, span, tickStep, toneOf } from '../timeline.js';

// Timeline is an object's life from left to right, as its events and a
// profile of its kind tell it (timeline.js, ADR 0005): a lane of its
// phases, one of its operations, one of its calls, one of the other
// events, and one for each of its conditions. The wheel zooms around the
// pointer, a drag pans, the presets follow the present; a click picks the
// event, which the list below shows.

const MIN_WINDOW = 5e3; // the tightest zoom, ms
const PRESETS = [
  { label: '5 min', ms: 300e3 },
  { label: '15 min', ms: 900e3 },
  { label: '1 h', ms: 3600e3 },
];
const BAR_PITCH = 26; // px between two rows of bars (22 high)
const MARK_PITCH = 16; // px between two rows of events
const MARK_W = 10; // px a mark is wide

// Conditions whose True is bad news.
const NEGATIVE = /Pressure$|Unavailable$|^Stalled$|^Reconciling$|Degraded|Failed|Failure$|Error$/;

export function conditionTone(c) {
  const neg = NEGATIVE.test(c.type);
  if (c.status === 'True') return neg ? 'bad' : 'good';
  if (c.status === 'False') return neg ? 'good' : 'bad';
  return 'wait';
}

const EMPTY = [];

export function Timeline({ events, profile = null, conditions = EMPTY, lanes = EMPTY, created = null, calls: showCalls, now, selected, onSelect }) {
  const life = useMemo(() => lifeOf(events, profile), [events, profile]);
  // The phases the line leaves out (profile.quiet): an object that is
  // stored away, or gone, does nothing, and its bar would only stretch to
  // now. Its operations and events show when it went there.
  const quiet = useMemo(() => new Set((profile && profile.quiet) || []), [profile]);
  const conds = useMemo(() => conditionLanes(conditions), [conditions]);
  const callLabel = (callSpecs(profile)[0] || {}).label || 'calls';
  const [win, setWin] = useState(null); // [from, to] in ms; null: all of it
  const [follow, setFollow] = useState(0); // the preset's ms that follows now
  const [tip, setTip] = useState(null);
  const [width, setWidth] = useState(800);
  const bodyRef = useRef(null);
  const trackRef = useRef(null);
  const drag = useRef(null);
  const dragged = useRef(false);

  useLayoutEffect(() => {
    const el = trackRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth || 800));
    ro.observe(el);
    setWidth(el.clientWidth || 800);
    return () => ro.disconnect();
  }, []);

  const phases = useMemo(() => life.phases.filter((p) => !quiet.has(p.phase)), [life, quiet]);
  const hasData = Number.isFinite(life.min);
  // Without events, the conditions' last hour, or since the first of
  // them changed.
  const starts = [...conds.map((c) => c.start), ...lanes.flatMap((l) => l.bars.map((b) => b.start))];
  const condLo = starts.length ? Math.max(now - 3600e3, Math.min(...starts)) : now - 60e3;
  const lo = hasData ? life.min : condLo;
  // up to now while the object is up, else up to its last event
  const busy = phases.some((p) => p.end == null) || life.ops.some((o) => o.end == null) || conds.length > 0 || lanes.length > 0;
  // The oldest event: what came before is gone (the server keeps events
  // for an hour by default), unless the object is no older.
  const createdMs = created ? new Date(created).getTime() : NaN;
  const gone = hasData && (!Number.isFinite(createdMs) || createdMs < life.min - 60e3) ? life.min : null;
  const hi = !hasData || busy ? now : life.max;
  const margin = Math.max(2e3, (hi - lo) * 0.03);
  let view = win || [lo - margin, hi + margin];
  if (follow) view = [now - follow, now + follow * 0.03];
  const dur = Math.max(1, view[1] - view[0]);
  const pxPerMs = width / dur;
  const x = (t) => ((t - view[0]) / dur) * 100;

  const zoomAt = (f, factor) => {
    const anchor = view[0] + f * dur;
    let a = anchor - (anchor - view[0]) * factor;
    let b = anchor + (view[1] - anchor) * factor;
    if (b - a < MIN_WINDOW) { a = anchor - MIN_WINDOW * f; b = a + MIN_WINDOW; }
    setFollow(0);
    setWin([a, b]);
  };

  // A non-passive wheel listener, so that the page does not scroll as
  // well; sideways the wheel pans.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return undefined;
    const onWheel = (e) => {
      e.preventDefault();
      setTip(null);
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const shift = e.deltaX / pxPerMs;
        setFollow(0);
        setWin([view[0] + shift, view[1] + shift]);
        return;
      }
      const r = trackRef.current.getBoundingClientRect();
      zoomAt(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), e.deltaY > 0 ? 1.25 : 0.8);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  });

  // A drag pans; it takes the pointer only once it moves, so that a click
  // still reaches what is under it.
  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, view, id: e.pointerId, moved: false };
    dragged.current = false;
  };
  const onPointerMove = (e) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    if (!d.moved && Math.abs(dx) < 4) return;
    if (!d.moved) { d.moved = true; e.currentTarget.setPointerCapture(d.id); setTip(null); }
    const shift = -dx / pxPerMs;
    setFollow(0);
    setWin([d.view[0] + shift, d.view[1] + shift]);
  };
  const onPointerUp = () => { dragged.current = !!drag.current?.moved; drag.current = null; };
  const pick = (uid) => (e) => {
    e.stopPropagation();
    if (dragged.current) return;
    setTip(null);
    onSelect(uid === selected ? null : uid);
  };
  const hover = (node) => ({
    onMouseEnter: (e) => !drag.current && setTip({ x: e.clientX, y: e.clientY, node }),
    onMouseMove: (e) => !drag.current && setTip({ x: e.clientX, y: e.clientY, node }),
    onMouseLeave: () => setTip(null),
  });

  const step = tickStep(dur, Math.max(2, Math.floor(width / 90)));
  const ticks = [];
  for (let t = Math.ceil(view[0] / step) * step; t <= view[1]; t += step) ticks.push(t);
  const grid = ticks.map((t) => <span key={t} className="tl-grid" style={{ left: x(t) + '%' }} />);
  const nowLine = now >= view[0] && now <= view[1] && <span className="tl-now" style={{ left: x(now) + '%' }} />;
  const inView = (it) => (it.end ?? now) >= view[0] && it.start <= view[1];
  // what is on screen at least this wide, in ms
  const atLeast = (px) => px / pxPerMs;

  const calls = showCalls ? life.calls : [];
  const callRows = pack(calls.map((c) => ({ id: c.id, start: c.start, end: Math.max(c.end, c.start + atLeast(3)) })), atLeast(2));
  const opRows = pack(life.ops.map((o) => ({ id: o.id, start: o.start, end: Math.max(o.end ?? now, o.start + atLeast(3)) })), atLeast(2));
  const markRows = pack(life.marks.map((m) => ({ id: m.id, start: m.start - atLeast(MARK_W / 2), end: Math.max(m.end, m.start) + atLeast(MARK_W / 2) })), atLeast(2));

  // a bar's label: its name where it fits, and how long it took where
  // that fits too
  const label = (name, ms) => {
    const px = ms * pxPerMs;
    const took = span(ms);
    if (px < 16 + name.length * 6.5) return null;
    return <span className="tl-text">{name}{px >= 20 + (name.length + 1 + took.length) * 6.5 && <span className="tl-dim"> {took}</span>}</span>;
  };

  const bar = (start, end) => {
    const l = Math.max(-1, x(start));
    return { left: l + '%', width: Math.max(0, Math.min(101, x(end)) - l) + '%' };
  };

  return (
    <section className="pane tl">
      <div className="tl-bar">
        <b className="tl-title">Lifecycle</b>
        <span className="tl-legend">
          {[...new Set(phases.map((p) => p.phase))].map((ph) => <span key={ph} className={'tl-key tone-' + (toneOf(profile, ph) || 'off')}>{ph}</span>)}
        </span>
        {gone && <span className="tl-gone" title="The API server keeps events for an hour by default.">events before {clock(gone, 60e3)} UTC are gone</span>}
        <span className="spacer" />
        <button className="ghost mini" title="zoom in" onClick={() => zoomAt(0.5, 0.5)}><Icon name="plus" size={12} /></button>
        <button className="ghost mini" title="zoom out" onClick={() => zoomAt(0.5, 2)}>−</button>
        <span className="tl-sep" />
        {PRESETS.map((p) => (
          <button key={p.label} className={'ghost mini' + (follow === p.ms ? ' on' : '')}
            onClick={() => { setFollow(p.ms); setWin(null); }}>{p.label}</button>
        ))}
        <button className={'ghost mini' + (!win && !follow ? ' on' : '')} onClick={() => { setFollow(0); setWin(null); }}>all</button>
      </div>
      <div className="tl-body" ref={bodyRef} onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={onPointerUp} onPointerCancel={onPointerUp} onClick={() => !dragged.current && onSelect(null)}>
        <div className="tl-row tl-axis">
          <div className="tl-label">UTC</div>
          <div className="tl-track" ref={trackRef}>
            {ticks.filter((t) => (t - view[0]) * pxPerMs > 28 && (view[1] - t) * pxPerMs > 28)
              .map((t) => <span key={t} className="tl-tick" style={{ left: x(t) + '%' }}>{clock(t, step)}</span>)}
          </div>
        </div>

        {phases.length > 0 && <div className="tl-row">
          <div className="tl-label">phase</div>
          <div className="tl-track tl-phases">
            {grid}
            {gone && gone > view[0] && <span className="tl-before" style={{ left: 0, width: x(gone) + '%' }} />}
            {phases.filter(inView).map((p) => {
              const end = p.end ?? now;

              return (
                <div key={p.id} role="button" style={bar(p.start, end)} {...hover(<PhaseTip p={p} now={now} />)}
                  className={`tl-phase tone-${toneOf(profile, p.phase) || 'off'}${p.end == null ? ' open' : ''}${selected === p.ev.metadata.uid ? ' sel' : ''}`}
                  onClick={pick(p.ev.metadata.uid)}>
                  {label(p.phase, end - p.start)}
                </div>
              );
            })}
            {nowLine}
          </div>
        </div>}

        {life.ops.length > 0 && (
          <div className="tl-row">
            <div className="tl-label">operations</div>
            <div className="tl-track" style={{ height: 8 + opRows.n * BAR_PITCH }}>
              {grid}
              {life.ops.filter(inView).map((o) => {
                const end = o.end ?? now;
                const uid = o.ev.metadata.uid;
                return (
                  <div key={o.id} role="button" {...hover(<OpTip o={o} now={now} />)}
                    style={{ ...bar(o.start, Math.max(end, o.start + atLeast(3))), top: 6 + opRows.row.get(o.id) * BAR_PITCH }}
                    className={`tl-call tl-op tone-${toneOf(profile, o.op, o.target) || 'good'}${o.ok ? '' : ' failed'}${o.end == null ? ' open' : ''}${selected === uid ? ' sel' : ''}`}
                    onClick={pick(uid)}>
                    {label(o.op, end - o.start)}
                  </div>
                );
              })}
              {nowLine}
            </div>
          </div>
        )}

        {calls.length > 0 && (
          <div className="tl-row">
            <div className="tl-label">{callLabel}</div>
            <div className="tl-track" style={{ height: 8 + callRows.n * BAR_PITCH }}>
              {grid}
              {calls.filter(inView).map((c) => (
                <div key={c.id} role="button" {...hover(<CallTip c={c} />)}
                  style={{ ...bar(c.start, Math.max(c.end, c.start + atLeast(3))), top: 6 + callRows.row.get(c.id) * BAR_PITCH }}
                  className={`tl-call ${c.outcome}${selected === c.id ? ' sel' : ''}`} onClick={pick(c.id)}>
                  {label(c.tool, c.end - c.start)}
                </div>
              ))}
              {nowLine}
            </div>
          </div>
        )}

        {life.marks.length > 0 && (
          <div className="tl-row">
            <div className="tl-label">events</div>
            <div className="tl-track" style={{ height: 14 + markRows.n * MARK_PITCH }}>
              {grid}
              {life.marks.filter(inView).map((m) => {
                const uid = m.ev.metadata.uid;
                const cls = `${m.warn ? ' warn' : ''}${selected === uid ? ' sel' : ''}`;
                const top = 7 + markRows.row.get(m.id) * MARK_PITCH;
                const spanned = (m.end - m.start) * pxPerMs >= MARK_W;
                return spanned
                  ? <div key={m.id} role="button" className={'tl-span' + cls} style={{ ...bar(m.start, m.end), top }}
                    {...hover(<MarkTip m={m} />)} onClick={pick(uid)} />
                  : <div key={m.id} role="button" className={'tl-mark' + cls} style={{ left: x(m.end) + '%', top }}
                    {...hover(<MarkTip m={m} />)} onClick={pick(uid)} />;
              })}
              {nowLine}
            </div>
          </div>
        )}

        {conds.map((c) => (
          <div key={c.id} className="tl-row tl-cond">
            <div className="tl-label" title={c.type}>{c.type}</div>
            <div className="tl-track">
              {grid}
              {c.start > view[0] && <span className="tl-before" style={{ left: 0, width: x(c.start) + '%' }}
                {...hover(<><div className="tl-tip-title">{c.type}</div><div className="muted">Not known before {clock(c.start)}: conditions keep only their last transition.</div></>)} />}
              <div role="button" className={`tl-phase tl-condbar tone-${conditionTone(c)} open`} style={bar(c.start, now)}
                {...hover(<CondTip c={c} now={now} />)} onClick={(e) => e.stopPropagation()}>
                {label(`${c.status}${c.reason ? ' · ' + c.reason : ''}`, now - c.start)}
              </div>
              {nowLine}
            </div>
          </div>
        ))}

        {lanes.map((l) => (
          <div key={l.id} className="tl-row tl-cond tl-ctr">
            <div className="tl-label" title={`${l.label}${l.kind !== 'container' ? ` (${l.kind})` : ''}`}>{l.label}</div>
            <div className="tl-track">
              {grid}
              {l.bars.map((b, i) => (
                <div key={i} role="button" className={`tl-phase tl-condbar tone-${b.tone}${b.end == null ? ' open' : ''}`} style={bar(b.start, b.end == null ? now : b.end)}
                  {...hover(<><div className="tl-tip-title">{l.label} · {b.text}</div>
                    <div className="muted mono">{clock(b.start)} – {b.end == null ? 'now' : clock(b.end)} · {span((b.end == null ? now : b.end) - b.start)}</div>
                    {b.detail && <div>{b.detail}</div>}</>)} onClick={(e) => e.stopPropagation()}>
                  {label(b.text, (b.end == null ? now : b.end) - b.start)}
                </div>
              ))}
              {nowLine}
            </div>
          </div>
        ))}
      </div>
      {tip && <Tip x={tip.x} y={tip.y}>{tip.node}</Tip>}
    </section>
  );
}

function PhaseTip({ p, now }) {
  const end = p.end ?? now;
  return (
    <>
      <div className="tl-tip-title">{p.phase}</div>
      <div className="muted mono">{clock(p.start)} → {p.end == null ? 'now' : clock(end)} · {span(end - p.start)}</div>
      {p.ev.message && <div>{p.ev.message}</div>}
    </>
  );
}

function CondTip({ c, now }) {
  return (
    <>
      <div className="tl-tip-title">{c.type} = {c.status}{c.reason && <span className="muted"> · {c.reason}</span>}</div>
      <div className="muted mono">since {clock(c.start)} · {span(now - c.start)}</div>
      {c.message && <div>{c.message}</div>}
    </>
  );
}

function OpTip({ o, now }) {
  const end = o.end ?? now;
  return (
    <>
      <div className="tl-tip-title">{o.op} {o.end == null
        ? <span className="muted">(not done yet)</span>
        : <span className={o.ok ? 'muted' : 'bad'}>→ {o.endEv.reason}</span>}</div>
      {o.ev.involvedObject && o.ev.involvedObject.fieldPath && <div className="muted mono small">{o.ev.involvedObject.fieldPath}</div>}
      <div className="muted mono">{clock(o.start)} → {o.end == null ? 'now' : clock(end)} · {span(end - o.start)}</div>
      {o.ev.message && <div>{o.ev.message}</div>}
      {o.endEv && o.endEv.message && <div className="muted">{o.endEv.message}</div>}
    </>
  );
}

function CallTip({ c }) {
  return (
    <>
      <div className="tl-tip-title">{c.tool} <span className={c.outcome === 'ok' ? 'muted' : c.outcome === 'exit' ? 'warn' : 'bad'}>{c.result}</span></div>
      <div className="muted mono">{clock(c.start)} → {clock(c.end)}</div>
      {c.what && <div className="mono tl-what">{c.what.length > 240 ? c.what.slice(0, 240) + '…' : c.what}</div>}
    </>
  );
}

function MarkTip({ m }) {
  return (
    <>
      <div className="tl-tip-title">{m.ev.reason}</div>
      <div className="muted mono">{m.end > m.start ? `${clock(m.start)} → ${clock(m.end)} · ${span(m.end - m.start)}` : clock(m.end)}</div>
      {m.ev.message && <div>{m.ev.message}</div>}
    </>
  );
}

// Tip is the hover card by the pointer, kept inside the window.
function Tip({ x, y, children }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: x + 14, top: y + 16 });
  useLayoutEffect(() => {
    const r = ref.current.getBoundingClientRect();
    let left = x + 14;
    if (left + r.width > window.innerWidth - 8) left = x - 14 - r.width;
    let top = y + 16;
    if (top + r.height > window.innerHeight - 8) top = y - 16 - r.height;
    const p = { left: Math.max(8, left), top: Math.max(8, top) };
    setPos((c) => (c.left === p.left && c.top === p.top ? c : p));
  }, [x, y, children]);
  return <div ref={ref} className="tl-tip" style={pos}>{children}</div>;
}
