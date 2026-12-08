// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { kube } from '../kube.js';
import { MAX_LINES, ansiSegments, containersOf, logRequest, splitLine, stripAnsi } from '../logs.js';
import { Icon } from '../Icon.jsx';
import { CopyBtn, ErrBox } from '../components.jsx';

const ROW = 19; // px a line is high, unwrapped
const WRAPPED_MAX = 2000; // lines shown when they wrap (not virtualised)

let seq = 0;

// Logs is a pod's container's log (ADR 0006): followed as it grows, the
// previous run's when asked, filtered, wrapped or not. Up to MAX_LINES are
// kept; unwrapped, only the lines in view are drawn.
export function Logs({ pod, container: wanted = '', previous: wantPrevious = false }) {
  const ns = pod.metadata.namespace;
  const name = pod.metadata.name;
  const containers = useMemo(() => containersOf(pod), [pod]);
  const [container, setContainer] = useState(() => ((containers.find((x) => x.name === wanted) || containers[0]) || {}).name || '');
  const [previous, setPrevious] = useState(!!wantPrevious);
  const [follow, setFollow] = useState(true);
  const [wrap, setWrap] = useState(() => localStorage.getItem('thatch-log-wrap') === '1');
  const [times, setTimes] = useState(() => localStorage.getItem('thatch-log-times') !== '0');
  const [q, setQ] = useState('');
  const [lines, setLines] = useState([]);
  const [state, setState] = useState('loading'); // loading, live, ended, error
  const [err, setErr] = useState('');
  const [dropped, setDropped] = useState(0);
  const boxRef = useRef(null);
  const stick = useRef(true);
  const [scroll, setScroll] = useState({ top: 0, height: 400 });

  useEffect(() => {
    if (!container) return undefined;
    const ctl = new AbortController();
    let buf = [];
    let all = [];
    let cut = 0;
    let raf = 0;
    setLines([]);
    setDropped(0);
    setErr('');
    setState('loading');
    stick.current = true;
    const flush = () => {
      raf = 0;
      if (!buf.length) return;
      all = all.concat(buf);
      buf = [];
      if (all.length > MAX_LINES) { cut += all.length - MAX_LINES; all = all.slice(-MAX_LINES); }
      setLines(all);
      setDropped(cut);
    };
    const live = follow && !previous;
    const req = logRequest(ns, name, { container, previous, follow: live });
    kube.stream(req.path, (line) => {
      const { ts, text } = splitLine(line);
      buf.push({ id: ++seq, ts, text, plain: stripAnsi(text) });
      if (!raf) raf = requestAnimationFrame(flush);
      setState((s) => (s === 'loading' ? (live ? 'live' : 'ended') : s));
    }, { signal: ctl.signal, query: req.query })
      .then(() => {
        if (ctl.signal.aborted) return;
        flush();
        setState('ended');
      }, (e) => {
        if (ctl.signal.aborted) return;
        flush();
        setErr(e.message);
        setState('error');
      });
    return () => { ctl.abort(); cancelAnimationFrame(raf); };
  }, [ns, name, container, previous, follow]);

  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? lines.filter((l) => l.plain.toLowerCase().includes(t)) : lines;
  }, [lines, q]);
  const drawn = wrap ? shown.slice(-WRAPPED_MAX) : shown;

  // Keep to the end while the person has not scrolled away from it.
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [drawn, wrap]);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return undefined;
    const ro = new ResizeObserver(() => setScroll({ top: el.scrollTop, height: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const onScroll = (e) => {
    const el = e.currentTarget;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    setScroll({ top: el.scrollTop, height: el.clientHeight });
  };
  const toEnd = () => {
    stick.current = true;
    const el = boxRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  const c = containers.find((x) => x.name === container);
  let body;
  if (wrap) {
    body = drawn.map((l) => <Line key={l.id} l={l} times={times} />);
  } else {
    const first = Math.max(0, Math.floor(scroll.top / ROW) - 20);
    const last = Math.min(drawn.length, Math.ceil((scroll.top + scroll.height) / ROW) + 20);
    body = (
      <div className="log-virtual" style={{ height: drawn.length * ROW }}>
        <div style={{ transform: `translateY(${first * ROW}px)` }}>
          {drawn.slice(first, last).map((l) => <Line key={l.id} l={l} times={times} />)}
        </div>
      </div>
    );
  }

  return (
    <section className="pane fill logs">
      <div className="pane-toolbar">
        <label className="inline-field">
          <span className="muted small">container</span>
          <select value={container} onChange={(e) => { setContainer(e.target.value); setPrevious(false); }} className="mono">
            {containers.map((x) => <option key={x.name} value={x.name}>{x.name}{x.kind !== 'container' ? ` (${x.kind})` : ''}</option>)}
          </select>
        </label>
        <label className="check small" title={c && c.restarts ? `It restarted ${c.restarts} times` : 'It has not restarted'}>
          <input type="checkbox" checked={previous} disabled={!c || !c.restarts} onChange={(e) => setPrevious(e.target.checked)} /> previous run
        </label>
        <label className="check small"><input type="checkbox" checked={follow} disabled={previous} onChange={(e) => setFollow(e.target.checked)} /> follow</label>
        <label className="check small"><input type="checkbox" checked={wrap} onChange={(e) => {
          localStorage.setItem('thatch-log-wrap', e.target.checked ? '1' : '0'); setWrap(e.target.checked);
        }} /> wrap</label>
        <label className="check small"><input type="checkbox" checked={times} onChange={(e) => {
          localStorage.setItem('thatch-log-times', e.target.checked ? '1' : '0'); setTimes(e.target.checked);
        }} /> times</label>
        <label className="search"><Icon name="search" size={13} />
          <input placeholder="Filter lines…" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <span className="spacer" />
        <span className={'small ' + (state === 'live' ? 'ok' : 'muted')}>
          {state === 'loading' && 'reading…'}
          {state === 'live' && <><span className="live-dot inline" /> following</>}
          {state === 'ended' && (follow && !previous ? 'the log ended' : 'the last 500 lines')}
        </span>
        <CopyBtn text={shown.map((l) => (times && l.ts ? l.ts + ' ' : '') + l.plain).join('\n')} title="Copy the lines shown" />
        <button className="ghost small" onClick={toEnd} title="Jump to the end"><Icon name="chevronDown" size={13} /> End</button>
      </div>
      {err && <ErrBox err={err} />}
      <div className={'log-box' + (wrap ? ' wrap' : '')} ref={boxRef} onScroll={onScroll}>
        {dropped > 0 && <div className="log-note">{dropped} older line{dropped === 1 ? '' : 's'} let go: Thatch keeps the last {MAX_LINES}.</div>}
        {wrap && shown.length > WRAPPED_MAX && <div className="log-note">The last {WRAPPED_MAX} of {shown.length} lines; unwrap to see them all.</div>}
        {state !== 'loading' && !err && shown.length === 0 && <div className="log-note">{lines.length ? 'No line matches.' : 'The log is empty.'}</div>}
        {body}
      </div>
    </section>
  );
}

function Line({ l, times }) {
  return (
    <div className="log-line">
      {times && <span className="log-ts" title={l.ts}>{l.ts ? l.ts.slice(11, 23) : ''}</span>}
      <span className="log-text">{ansiSegments(l.text).map(([t, cls], i) => (cls ? <span key={i} className={cls}>{t}</span> : t))}</span>
    </div>
  );
}
