// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { thatch } from '../bridge.js';
import { Icon } from '../Icon.jsx';
import { rank } from '../fuzzy.js';
import { listable, byResource, kindKey } from '../kinds.js';
import { listPath } from '../routes.js';
import { setChoice } from '../theme.js';
import { ALL, pluralLabel, useCluster } from './cluster.jsx';
import { listed, pageCommands } from './listed.js';
import { newWindowKey, openContext, openStart } from './open.js';
import { currentSubject, openClaude, questions } from './claude/dock.js';

// The keys that go to a kind: g then the letter (g p → Pods).
export const GO = { p: ['', 'pods'], d: ['apps', 'deployments'], s: ['', 'services'], c: ['', 'configmaps'], n: ['', 'nodes'],
  r: ['apps', 'replicasets'], e: ['', 'events'], i: ['networking.k8s.io', 'ingresses'], j: ['batch', 'jobs'] };
const GO_OF = Object.fromEntries(Object.entries(GO).map(([k, v]) => [v.join('/'), k]));

const PER_GROUP = 7;
const isTyping = (t) => t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
export const MOD = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? '⌘' : 'Ctrl';
// A touch screen has no keys to show: the palette leaves its shortcuts out.
const touch = typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;

// usePaletteKeys opens the palette on Ctrl/Cmd-K, and goes to a kind on
// g and a letter.
function usePaletteKeys(setOpen, go) {
  useEffect(() => {
    let g = 0;
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || document.querySelector('.cmdk-back, .dialog-back')) return;
      if (e.key === 'g') { g = Date.now(); return; }
      if (g && Date.now() - g < 1200 && GO[e.key]) { e.preventDefault(); go(GO[e.key]); }
      g = 0;
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen, go]);
}

// PaletteButton is the palette's place in the top bar, and the palette.
export function PaletteButton() {
  const { kinds, navigate } = useCluster();
  const [open, setOpen] = useState(false);
  const go = React.useCallback(([group, resource]) => {
    const k = byResource(kinds, group, resource);
    if (k) navigate(listPath(k));
  }, [kinds, navigate]);
  usePaletteKeys(setOpen, go);
  return (
    <>
      <button className="cmdk-trigger" onClick={() => setOpen(true)} title={`Search kinds, objects, namespaces and contexts (${MOD}+K)`}>
        <Icon name="search" size={14} />
        <span>Search or jump to…</span>
        <span className="spacer" />
        {!touch && <span className="cmdk-hint"><kbd>{MOD}</kbd> <kbd>K</kbd></span>}
      </button>
      {open && <CommandPalette onClose={() => setOpen(false)} />}
    </>
  );
}

// CommandPalette finds kinds, the objects of the list on screen,
// namespaces, contexts and the window's actions, fuzzily, by keyboard.
export function CommandPalette({ onClose }) {
  const { context, kinds, navigate, ns, setNs, nss, switcher, switchTo, perspective } = useCluster();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const [contexts, setContexts] = useState([]);
  const listRef = useRef(null);
  const inputRef = useRef(null);
  useEffect(() => { thatch.contexts().then((s) => setContexts((s && s.contexts) || []), () => {}); }, []);
  useEffect(() => { inputRef.current && inputRef.current.focus(); }, []);

  const sources = useMemo(() => {
    const here = listed();
    const objects = (here.kind ? here.items : []).map((o) => ({
      id: 'o:' + o.ns + '/' + o.name, label: o.name, hint: o.ns || '', icon: 'box', mono: true,
      keys: [o.name, o.ns && `${o.ns}/${o.name}`], run: () => navigate(o.to),
    }));
    const kindItems = listable(kinds).map((k) => {
      const key = GO_OF[`${k.group}/${k.resource}`];
      return {
        id: 'k:' + kindKey(k), label: pluralLabel(k), hint: k.group || 'core', icon: 'layers', go: key,
        keys: [pluralLabel(k), k.kind, ...(k.shortNames || []), k.group && `${k.group} ${k.kind}`],
        run: () => navigate(listPath(k)),
      };
    });
    const nsItems = [{ name: ALL, label: 'All namespaces' }, ...(nss.names || []).map((n) => ({ name: n, label: n }))].map((n) => ({
      id: 'n:' + n.name, label: n.label, hint: n.name === ns ? 'current' : 'namespace', icon: n.name === ALL ? 'layers' : 'building', mono: n.name !== ALL,
      keys: [n.label, n.name && `ns ${n.name}`], run: () => setNs(n.name),
    }));
    const ctxItems = contexts.filter((c) => c.name !== context).map((c) => ({
      id: 'c:' + c.name, label: c.name, hint: (() => { try { return new URL(c.server).host; } catch { return c.server; } })(),
      icon: 'server', color: c.color, mono: true, keys: [c.name, c.cluster, `context ${c.name}`],
      run: (e) => openContext(c.name, newWindowKey(e)),
    }));
    const actions = [
      { id: 'a:start', label: 'All clusters', hint: 'the list of contexts', icon: 'home', keys: ['All clusters', 'start contexts back'], run: () => openStart() },
      { id: 'a:plugins', label: 'Plugins…', hint: 'settings', icon: 'plug', keys: ['Plugins', 'settings'], run: () => window.dispatchEvent(new CustomEvent('thatch:plugins')) },
      // The Claude Agent is the desktop app's (docs/web.md).
      ...(thatch.web ? [] : [
        { id: 'a:claude', label: 'Claude: Open the Claude Agent', hint: `${MOD}+J`, icon: 'message', keys: ['Claude Agent', 'claude ask chat ai assistant'], run: () => openClaude() },
        ...(currentSubject() ? [(() => {
          const { kind, obj } = currentSubject();
          return { id: 'a:claude-ask', label: `Claude: Ask about ${obj.metadata.name}`, hint: kind.kind, icon: 'message', keys: [`Claude ask ${obj.metadata.name}`, 'claude explain this'], run: () => openClaude({ ask: questions.about(kind, obj) }) };
        })()] : []),
        { id: 'a:claude-setup', label: 'Claude: Hook up Claude…', hint: 'settings', icon: 'key', keys: ['Claude Hook up', 'claude api key settings'], run: () => openClaude({ setup: true }) },
      ]),
      ...['system', 'light', 'dark'].map((t) => ({
        id: 'a:theme-' + t, label: `Theme: ${t[0].toUpperCase() + t.slice(1)}`, hint: 'appearance', icon: t === 'system' ? 'monitor' : t === 'light' ? 'sun' : 'moon',
        keys: [`Theme ${t}`, `${t} mode appearance`], run: () => setChoice(t),
      })),
    ];
    // ADR 0011: the perspectives, Ctrl/Cmd-1…9.
    const perspItems = (switcher || []).filter((it) => !it.disabled).map((it) => ({
      id: 'p:' + it.key, label: `Switch to ${it.title}`, hint: (perspective ? perspective.key : 'kubernetes') === it.key ? 'current' : it.shortcut && !touch ? `${MOD}+${it.shortcut}` : 'perspective',
      icon: it.key === 'kubernetes' ? 'kubernetes' : it.icon, keys: [it.title, `perspective ${it.title}`, `switch ${it.title}`], run: () => switchTo(it.key),
    }));
    const page = pageCommands();
    return [
      { key: 'page', label: page.label || 'This page', items: page.items },
      { key: 'objects', label: here.kind ? pluralLabel(here.kind) + ' here' : 'Objects', items: objects },
      { key: 'kinds', label: 'Kinds', items: kindItems },
      { key: 'namespaces', label: 'Namespaces', items: nsItems },
      { key: 'contexts', label: 'Contexts', items: ctxItems },
      { key: 'perspectives', label: 'Perspectives', items: perspItems.length > 1 ? perspItems : [] },
      { key: 'actions', label: 'Actions', items: actions },
    ];
  }, [kinds, nss, ns, contexts, context, navigate, setNs, switcher, switchTo, perspective]);

  // Without a query: a few of each; with one, the best of each, the
  // groups in the order of their best match.
  const groups = useMemo(() => {
    const t = q.trim();
    if (!t) {
      const common = new Set(Object.values(GO).map((x) => x.join('/')));
      return sources.map((g) => ({
        ...g,
        items: (g.key === 'kinds' ? g.items.filter((k) => common.has(k.id.slice(2))) : g.items).slice(0, g.key === 'objects' ? 5 : PER_GROUP)
          .map((item) => ({ item, hits: [] })),
      })).filter((g) => g.items.length);
    }
    return sources.map((g) => {
      const r = rank(t, g.items, (x) => x.keys).slice(0, PER_GROUP);
      return { ...g, items: r, best: r.length ? r[0].score : -Infinity };
    }).filter((g) => g.items.length).sort((a, b) => b.best - a.best);
  }, [q, sources]);
  const flat = useMemo(() => groups.flatMap((g) => g.items.map((x) => x.item)), [groups]);
  useEffect(() => setAt(0), [q]);
  useEffect(() => {
    const el = listRef.current && listRef.current.querySelector('.cmdk-item.on');
    if (el) el.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const run = (item, e) => { onClose(); item.run(e); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey)) { e.preventDefault(); setAt((i) => Math.min(flat.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey)) { e.preventDefault(); setAt((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter' && flat[at]) { e.preventDefault(); run(flat[at], e); }
  };

  let n = -1;
  return (
    <div className="cmdk-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="cmdk" role="dialog" aria-label="Command palette" onKeyDown={onKey}>
        <div className="cmdk-input">
          <Icon name="search" size={16} />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search kinds, objects, namespaces, contexts…"
            role="combobox" aria-expanded="true" aria-controls="cmdk-list" aria-activedescendant={flat[at] ? 'cmdk-' + at : undefined} spellCheck={false} />
          {/* a phone has no Escape: the palette's own close (styles.css, 15.) */}
          <button className="ghost icon-btn cmdk-close" onClick={onClose} title="Close" aria-label="Close"><Icon name="x" size={15} /></button>
        </div>
        <div className="cmdk-list" id="cmdk-list" role="listbox" ref={listRef}>
          {groups.map((g) => (
            <div key={g.key} role="group" aria-label={g.label}>
              <div className="cmdk-group">{g.label}</div>
              {g.items.map(({ item, hits }) => {
                n += 1;
                const i = n;
                return (
                  <div key={item.id} id={'cmdk-' + i} role="option" aria-selected={i === at} className={'cmdk-item' + (i === at ? ' on' : '')}
                    onMouseMove={() => i !== at && setAt(i)} onClick={(e) => run(item, e)}>
                    {item.color !== undefined ? <span className={'ctx-stripe' + (item.color ? ' on' : '')} style={item.color ? { '--ctx': item.color } : undefined} />
                      : <Icon name={item.icon} size={15} />}
                    <span className={'cmdk-label' + (item.mono ? ' mono' : '')}><Marked text={item.label} hits={hits} /></span>
                    {item.go && !touch && <span className="cmdk-hint"><kbd>G</kbd> <kbd>{item.go.toUpperCase()}</kbd></span>}
                    {item.hint && <span className="cmdk-hint">{item.hint}</span>}
                  </div>
                );
              })}
            </div>
          ))}
          {!flat.length && <div className="cmdk-none">Nothing matches <b>{q}</b>.</div>}
        </div>
        <div className="cmdk-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> move</span>
          <span><kbd>↵</kbd> open</span>
          <span><kbd>{MOD}</kbd><kbd>↵</kbd> context in a new window</span>
          <span className="spacer" />
          <span><kbd>Esc</kbd> close</span>
        </div>
      </div>
    </div>
  );
}

// Marked is a text with the characters a match found marked.
function Marked({ text, hits }) {
  if (!hits || !hits.length) return text;
  const set = new Set(hits);
  const out = [];
  let run = '';
  let on = false;
  for (let i = 0; i < text.length; i++) {
    const hit = set.has(i);
    if (hit !== on && run) { out.push(on ? <mark key={i}>{run}</mark> : run); run = ''; }
    on = hit;
    run += text[i];
  }
  if (run) out.push(on ? <mark key="end">{run}</mark> : run);
  return out;
}
