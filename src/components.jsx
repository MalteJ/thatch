// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icon.jsx';
import { ago, fmtDate, yamlLineText, yamlLines } from './format.js';
import { kube } from './kube.js';
import { DOT } from './tables.js';
import { thatch } from './bridge.js';
import { CHOICES, currentChoice, currentTheme, onTheme, setChoice } from './theme.js';

// touch: a touch screen. It has no keys to name, and a field that takes
// the focus by itself brings up a keyboard over half of what it filters.
export const touch = typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;

// BrandMark is Thatch's mark (build/icon.svg): a thatched roof, its straw
// in strokes from the ridge down to the eaves, over a dark hull.
export function BrandMark({ size = 26 }) {
  return (
    <svg className="brand-mark" viewBox="0 0 64 64" width={size} height={size} aria-hidden="true">
      <rect x="2" y="2" width="60" height="60" rx="14" className="brand-hull" />
      <g fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M10 36 L32 13 L54 36" className="brand-straw" strokeWidth="5" />
        <path d="M32 19 L23 36 M32 19 L28 36 M32 19 L32 36 M32 19 L36 36 M32 19 L41 36 M32 19 L18 36 M32 19 L46 36"
          className="brand-straw" strokeWidth="2.2" opacity=".85" />
        <path d="M17 42 L47 42" className="brand-sky" strokeWidth="4" />
        <path d="M21 49 L43 49" className="brand-sky" strokeWidth="4" opacity=".7" />
      </g>
    </svg>
  );
}

// Brand is the mark with the name.
export function Brand({ big }) {
  return (
    <span className={big ? 'login-brand' : 'brand-inner'}>
      <BrandMark size={big ? 40 : 26} />
      <span className={big ? 'login-name' : 'brand-name'}>Thatch</span>
    </span>
  );
}

// useNow re-renders every intervalMs, for relative times.
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

// usePoll runs load at once and every ms while the page is visible, and
// returns when it last succeeded and a function to run it now.
export function usePoll(load, ms) {
  const [lastOk, setLastOk] = useState(0);
  const ref = useRef(load);
  ref.current = load;
  const run = useCallback(async () => {
    try {
      const ok = await ref.current();
      if (ok !== false) setLastOk(Date.now());
    } catch {
      // the load reports its own error
    }
  }, []);
  useEffect(() => {
    let alive = true;
    let t;
    const tick = async () => {
      if (!alive) return;
      if (document.visibilityState !== 'hidden') await run();
      if (alive) t = setTimeout(tick, ms);
    };
    tick();
    return () => { alive = false; clearTimeout(t); };
  }, [run, ms]);
  return [lastOk, run];
}

// useCan asks once whether the person may do verb on a resource.
export function useCan(verb, resource, ns = '', group = '', sub = '', name = '') {
  const [allowed, setAllowed] = useState(null);
  useEffect(() => {
    let alive = true;
    setAllowed(null);
    kube.can(verb, resource, ns, group, sub, name).then((a) => alive && setAllowed(a)).catch(() => alive && setAllowed(false));
    return () => { alive = false; };
  }, [verb, resource, ns, group, sub, name]);
  return allowed;
}

// useTheme is the theme: the person's choice (system, light, dark), a
// function to change it, and the theme applied (light, dark).
export function useTheme() {
  const [st, setSt] = useState(() => ({ choice: currentChoice(), theme: currentTheme() }));
  useEffect(() => onTheme((choice, theme) => setSt({ choice, theme })), []);
  return [st.choice, setChoice, st.theme];
}

const THEME_LABELS = { system: 'System', light: 'Light', dark: 'Dark' };
const THEME_ICONS = { system: 'monitor', light: 'sun', dark: 'moon' };

// ThemePicker chooses the theme: System, Light or Dark, as a segmented
// control; compact, with icons only.
export function ThemePicker({ compact = false }) {
  const [choice, set] = useTheme();
  return (
    <div className={'seg theme-seg' + (compact ? ' icons' : '')} role="radiogroup" aria-label="Theme">
      {CHOICES.map((c) => (
        <button key={c} type="button" role="radio" aria-checked={choice === c} aria-label={THEME_LABELS[c]} className={choice === c ? 'on' : ''}
          title={c === 'system' ? 'Theme: follow the system' : `Theme: ${THEME_LABELS[c].toLowerCase()}`} onClick={() => set(c)}>
          <Icon name={THEME_ICONS[c]} size={13} />{!compact && ' ' + THEME_LABELS[c]}
        </button>
      ))}
    </div>
  );
}

// Dot is a status's dot: tone is a profile's (good, wait, warn, sleep,
// bad, off) or the dot's own (ok, busy, idle, sleep, bad, off).
export function Dot({ tone = 'off', title }) {
  return <span className={'dot dot-' + (DOT[tone] || tone || 'off')} title={title} />;
}

// Phase is a status word as a pill, in its tone's colour, with its dot.
// Lists, headers and conditions show states the same way.
export function Phase({ phase, tone, title }) {
  const t = DOT[tone] || tone || 'off';
  return <span className={'phase t-' + t} title={title}><span className={'dot dot-' + t} />{phase || '—'}</span>;
}

export function Ago({ t, now }) {
  if (!t) return <span className="muted">—</span>;
  return <span title={fmtDate(t)}>{ago(t, now)}</span>;
}

export function ErrBox({ err, onClose }) {
  if (!err) return null;
  return (
    <div className="errbox" role="alert">
      <Icon name="alert" size={15} />
      <span>{String(err)}</span>
      {onClose && <button className="ghost icon-btn" onClick={onClose} title="Dismiss"><Icon name="x" size={14} /></button>}
    </div>
  );
}

// LiveBadge says that a page polls and how fresh its data is.
export function LiveBadge({ lastOk, now }) {
  const stale = lastOk && now - lastOk > 20000;
  return (
    <span className={'live' + (stale ? ' stale' : '')} title={lastOk ? 'updated ' + ago(lastOk, now) : 'loading'}>
      <span className="live-dot" /> {stale ? 'stale' : 'live'}
    </span>
  );
}

// ArmButton asks for a second click before it acts.
export function ArmButton({ onClick, children, armedText = 'Click to confirm', className = 'danger', disabled, title }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return undefined;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button className={className + (armed ? ' armed' : '')} disabled={disabled} title={title}
      onClick={(e) => { e.stopPropagation(); if (armed) { setArmed(false); onClick(); } else setArmed(true); }}>
      {armed ? armedText : children}
    </button>
  );
}

export function CopyBtn({ text, title = 'Copy' }) {
  const [done, setDone] = useState(false);
  return (
    <button className="ghost icon-btn" title={title} onClick={async (e) => {
      e.stopPropagation();
      try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1200); } catch { /* none */ }
    }}><Icon name={done ? 'check' : 'copy'} size={13} /></button>
  );
}

export function PageHead({ title, sub, state, actions, children }) {
  return (
    <div className="page-head">
      <div className="page-title">
        <h1>{title}</h1>
        {state}
        <span className="spacer" />
        {actions}
      </div>
      {sub && <div className="page-sub">{sub}</div>}
      {children}
    </div>
  );
}

export function Fact({ n, children, className = '' }) {
  return <span className={'fact ' + className}><b>{n}</b> {children}</span>;
}

export function Tabs({ tabs, active, onSelect }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map((t) => (
        <button key={t.key} role="tab" aria-selected={active === t.key} className={'tab' + (active === t.key ? ' on' : '')}
          onClick={() => onSelect(t.key)}>
          {t.icon && <Icon name={t.icon} size={14} />} {t.label}
          {t.badge != null && <span className="tab-badge">{t.badge}</span>}
        </button>
      ))}
    </div>
  );
}

// KV is a definition list of facts.
export function KV({ rows }) {
  return (
    <dl className="kv">
      {rows.filter(Boolean).map(([k, v]) => (
        <React.Fragment key={k}>
          <dt>{k}</dt>
          <dd>{v == null || v === '' ? <span className="muted">—</span> : v}</dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

export function Empty({ icon = 'inbox', title, children }) {
  return (
    <div className="empty">
      <span className="empty-icon"><Icon name={icon} size={22} /></span>
      <div className="empty-title">{title}</div>
      {children && <div className="muted small">{children}</div>}
    </div>
  );
}

// Link is an anchor that navigates in the app.
export function Link({ to, navigate, children, className, title }) {
  return (
    <a href={to} className={className} title={title} onClick={(e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      navigate(to);
    }}>{children}</a>
  );
}

export function Conditions({ conditions, now }) {
  if (!conditions || conditions.length === 0) return <p className="muted small">No conditions.</p>;
  return (
    <table className="table compact">
      <thead><tr><th>Type</th><th>Status</th><th>Reason</th><th>Message</th><th>Since</th></tr></thead>
      <tbody>
        {conditions.map((c) => (
          <tr key={c.type}>
            <td className="mono">{c.type}</td>
            <td><Dot tone={c.status === 'True' ? 'ok' : c.status === 'False' ? 'bad' : 'off'} /> {c.status}</td>
            <td className="mono small">{c.reason}</td>
            <td className="small">{c.message || <span className="muted">—</span>}</td>
            <td className="small nowrap"><Ago t={c.lastTransitionTime} now={now} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const FOLD_WORDS = { map: ['key', 'keys'], item: ['key', 'keys'], list: ['item', 'items'], text: ['line', 'lines'] };

// YamlView shows a JSON value as YAML, coloured, its maps, lists and blocks
// of text folding at the chevron in the gutter. The folds stay as they are
// when the value is read again (they are kept by the value's paths); Copy
// takes the whole text, folded or not.
export function YamlView({ value, note, className = '' }) {
  const lines = useMemo(() => yamlLines(value), [value]);
  const text = useMemo(() => lines.map(yamlLineText).join('\n'), [lines]);
  const [folded, setFolded] = useState(() => new Set());
  const anyFold = lines.some((l) => l.fold);
  const toggle = (id) => setFolded((f) => {
    const n = new Set(f);
    if (n.has(id)) n.delete(id); else n.add(id);
    return n;
  });
  const top = Math.min(...lines.filter((l) => l.fold).map((l) => l.fold.depth));
  return (
    <section className={'pane yaml-pane ' + className}>
      <div className="pane-toolbar">
        {note && <span className="muted small">{note}</span>}
        <span className="spacer" />
        {anyFold && <>
          <button type="button" className="ghost small" onClick={() => setFolded(new Set())} title="Unfold everything">
            <Icon name="chevronDown" size={13} /> Expand all</button>
          <button type="button" className="ghost small" title="Fold down to the top level"
            onClick={() => setFolded(new Set(lines.filter((l) => l.fold && l.fold.depth === top).map((l) => l.fold.id)))}>
            <Icon name="chevronRight" size={13} /> Collapse all</button>
        </>}
        <CopyBtn text={text} title="Copy YAML" />
      </div>
      <div className="code yaml" role="tree">
        {lines.map((l, i) => {
          if (l.anc.some((id) => folded.has(id))) return null;
          const closed = l.fold && folded.has(l.fold.id);
          const dash = l.toks[0] && l.toks[0][0] === 'p' && l.toks[0][1].startsWith('-') ? 2 : 0;
          const hang = l.indent * 2 + dash + 2;
          return (
            <div key={i} className={'yl' + (l.fold ? ' foldable' : '')} role="treeitem"
              aria-expanded={l.fold ? !closed : undefined}>
              <span className="yl-gut">
                {l.fold && <button type="button" className="yl-fold" tabIndex={-1}
                  aria-label={closed ? 'Expand' : 'Collapse'} onClick={() => toggle(l.fold.id)}>
                  <Icon name={closed ? 'chevronRight' : 'chevronDown'} size={12} /></button>}
              </span>
              <span className="yl-text" style={{ paddingLeft: hang + 'ch', textIndent: -hang + 'ch' }}>
                {'  '.repeat(l.indent)}
                {l.toks.map(([c, t], j) => c ? <span key={j} className={'y-' + c}>{t}</span> : t)}
                {closed && <button type="button" className="yl-more" onClick={() => toggle(l.fold.id)}
                  title="Expand">{' '}{l.fold.n} {FOLD_WORDS[l.fold.kind][l.fold.n === 1 ? 0 : 1]}</button>}
              </span>
            </div>
          );
        })}
      </div>
    </section>
  );
}

const LATER = 30 * 60_000; // ms that Later hides the note about a new version

// useUpdate is the state of Thatch's updates (ADR 0009), from the bridge.
export function useUpdate() {
  const [st, setSt] = useState(null);
  useEffect(() => {
    const u = thatch.update;
    if (!u) return undefined;
    let alive = true;
    u.state().then((x) => alive && setSt(x)).catch(() => {});
    const off = u.onState((x) => setSt(x));
    return () => { alive = false; off && off(); };
  }, []);
  return st;
}

// UpdateNote says, at the foot of the window, that a new version of Thatch
// is downloaded, with a button that restarts into it. Later hides it for
// half an hour.
export function UpdateNote() {
  const st = useUpdate();
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (!hidden) return undefined;
    const t = setTimeout(() => setHidden(false), LATER);
    return () => clearTimeout(t);
  }, [hidden]);
  if (!st || st.status !== 'ready' || hidden) return null;
  return (
    <div className="update-note" role="status" aria-live="polite">
      <Icon name="refresh" size={16} />
      <div className="update-text">
        <b>Thatch {st.version} is ready.</b>
        <span className="muted small">Restart Thatch to use it.</span>
      </div>
      <button type="button" className="primary small" onClick={() => thatch.update.restart()}>
        <Icon name="refresh" size={13} /> Restart now</button>
      <button type="button" className="ghost small" onClick={() => setHidden(true)}>Later</button>
    </div>
  );
}
