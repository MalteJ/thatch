// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The window's host of its plugins (ADR 0008): their declarations, found
// for the cluster's kinds, their frames, and the small pieces the
// declared views share.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import '../plugin-host.css';
import { thatch } from '../../bridge.js';
import { onTheme } from '../../theme.js';
import { isGranted } from '../../plugins.js';
import { objectPath } from '../../routes.js';
import { useCluster } from '../../views/cluster.jsx';
import { declared, glossTerms } from '../declared.js';
import { baseFor, Conn, frameUrl, makeFrame, themeOf } from '../frames.js';
import { until } from '../../format.js';
import { servedKind } from '../../kinds.js';

export const pluginBase = () => baseFor({ dev: !!thatch.dev, web: !!thatch.web, platform: thatch.platform, origin: location.origin });
// pluginFrame is the URL of a plugin's frame page.
const pluginFrame = (plugin) => frameUrl(pluginBase(), plugin.id, thatch.web ? plugin.version : undefined);

// usePluginHost is what the views need of the window's plugins: the
// index of their declarations, whether the context may change, and
// navigate.
export function usePluginHost() {
  const c = useCluster();
  const d = useMemo(() => declared(c.plugins, c.kinds), [c.plugins, c.kinds]);
  return { d, readOnly: !!(c.info && c.info.readOnly), navigate: c.navigate, kinds: c.kinds, ns: c.ns, cluster: c };
}

// navigateTo is a frame's navigate: a route of the window, or an object.
export function routeOf(to, kinds) {
  if (typeof to === 'string') {
    if (!to.startsWith('#/')) throw new Error('a route starts with #/');
    return to;
  }
  if (to && typeof to === 'object') {
    const k = servedKind(kinds, to);
    if (!k) throw new Error(`the cluster serves no ${to.kind}`);
    return objectPath(k, k.namespaced ? to.namespace : '', to.name, to.tab || '');
  }
  throw new Error('navigate to what?');
}

// ------------------------------------------------------------ frames --

const logic = new Map(); // plugin id → { conn, frame, version }
const views = new Set(); // the Conns of view frames
let themeOff = null;

function followTheme() {
  if (themeOff) return;
  themeOff = onTheme(() => {
    // the variables are set after the listeners run
    requestAnimationFrame(() => {
      const t = themeOf();
      for (const l of logic.values()) l.conn.setTheme(t);
      for (const c of views) c.setTheme(t);
    });
  });
}

// logicConn is a plugin's hidden frame, for its values and steps; made
// on first use, one per plugin and window. A plugin whose grant does not
// cover what it declares has none.
export function logicConn(plugin, hostExtra = {}) {
  if (!plugin || !plugin.main || !isGranted(plugin)) return null;
  const have = logic.get(plugin.id);
  if (have && have.version === plugin.version && have.plugin === plugin) return have.conn;
  if (have) { have.conn.close(); have.frame.remove(); }
  followTheme();
  const frame = makeFrame(document, pluginFrame(plugin), { hidden: true, title: `${plugin.name}: code` });
  document.body.appendChild(frame);
  const conn = new Conn(frame.contentWindow, { plugin, ...hostExtra });
  conn.setTheme(themeOf());
  logic.set(plugin.id, { conn, frame, version: plugin.version, plugin });
  return conn;
}

// closeFrames closes the frames of plugins no longer active.
export function closeFramesExcept(ids) {
  for (const [id, l] of logic) {
    if (!ids.has(id)) { l.conn.close(); l.frame.remove(); logic.delete(id); }
  }
}

// PluginView shows a plugin's view in a frame of its own, as high as
// its content.
export function PluginView({ plugin, view, props, className = '' }) {
  const { navigate, kinds } = usePluginHost();
  const box = useRef(null);
  const conn = useRef(null);
  const [h, setH] = useState(0);
  const [err, setErr] = useState('');
  const granted = isGranted(plugin);
  const nav = useRef(navigate);
  nav.current = navigate;

  useEffect(() => {
    if (!granted || !plugin.main || !box.current) return undefined;
    followTheme();
    const frame = makeFrame(document, pluginFrame(plugin), { title: `${plugin.name}: ${view}` });
    frame.style.height = '0px';
    box.current.appendChild(frame);
    const c = new Conn(frame.contentWindow, {
      plugin,
      navigate: (to) => { nav.current(routeOf(to, kinds)); return true; },
      onResize: (px) => setH(px),
    });
    c.setTheme(themeOf());
    views.add(c);
    conn.current = c;
    c.call('view', { name: view, props }, { timeout: 20000 }).catch((e) => setErr(e.message));
    return () => { views.delete(c); c.close(); frame.remove(); conn.current = null; };
    // the frame is made once per view; props go to it below
  }, [plugin, view, granted]); // eslint-disable-line react-hooks/exhaustive-deps

  const propsKey = JSON.stringify(props === undefined ? null : props);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (conn.current) conn.current.call('props', { props }).catch(() => {});
  }, [propsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const f = box.current && box.current.querySelector('iframe');
    if (f) f.style.height = `${h}px`;
  }, [h]);

  if (!granted) return <p className="muted small">The plugin {plugin.name} has not been granted what it asks for: its views do not run. Grant it in Plugins.</p>;
  return (
    <div className={'plugin-view ' + className} ref={box}>
      {err && <p className="muted small">{plugin.name}: {err}</p>}
    </div>
  );
}

// useValues are the values of a plugin's code for objects, in order:
// [{ text, at, tone } | string]. null while they are read.
export function useValues(plugin, names, objects, ctx) {
  const [vals, setVals] = useState(null);
  const key = useMemo(() => (objects || []).map((o) => `${o.metadata.uid}@${o.metadata.resourceVersion}`).join(',') + '|' + names.join(','), [objects, names]);
  useEffect(() => {
    if (!names.length || !objects || !objects.length) { setVals({}); return undefined; }
    const conn = logicConn(plugin);
    if (!conn) { setVals({}); return undefined; }
    let alive = true;
    Promise.all(names.map((n) => conn.call('value', { name: n, objects, ctx }).then((v) => [n, v], (e) => [n, objects.map(() => ({ text: '', error: e.message }))])))
      .then((pairs) => {
        if (!alive) return;
        const out = {};
        for (const [n, v] of pairs) objects.forEach((o, i) => { out[`${n}|${o.metadata.uid}`] = v[i]; });
        setVals(out);
      });
    return () => { alive = false; };
  }, [key, plugin]); // eslint-disable-line react-hooks/exhaustive-deps
  return vals;
}

// ValueText shows a value of a plugin's code: text, in which {at} is the
// time `at` from now ("in 15s", "3m ago"), so that it counts down.
export function ValueText({ v, now }) {
  if (v == null) return <span className="muted">—</span>;
  if (typeof v !== 'object') return String(v);
  if (v.error) return <span className="muted" title={v.error}>?</span>;
  let t = String(v.text || '');
  if (v.at && t.includes('{at}')) {
    // late: the text once the time is past (the cluster not there yet).
    if (v.late && new Date(v.at).getTime() < now) t = String(v.late);
    else t = t.replace('{at}', until(v.at, now));
  }
  return t ? <span title={v.title || undefined}>{t}</span> : <span className="muted">—</span>;
}

// Gloss shows a plugin's text with its glossary's terms explained on
// hover.
export function Gloss({ text, glossary }) {
  const { d } = usePluginHost();
  const g = glossary || d.glossary;
  const parts = useMemo(() => {
    const hits = glossTerms(text, g);
    if (!hits.length) return [text];
    const out = [];
    let at = 0;
    hits.forEach(([s, e, term], i) => {
      if (s > at) out.push(text.slice(at, s));
      out.push(<span key={i} className="gloss" tabIndex={0} data-term={term} title={`${term}: ${g[term]}`}>{text.slice(s, e)}</span>);
      at = e;
    });
    if (at < text.length) out.push(text.slice(at));
    return out;
  }, [text, g]);
  if (typeof text !== 'string') return null;
  return <>{parts}</>;
}

// Markdownish shows a plugin's explaining text: paragraphs, - lists,
// **bold**, *emphasis*, `code` and the glossary's terms; nothing of it is
// HTML.
export function Markdownish({ text }) {
  const blocks = String(text || '').split(/\n\s*\n/);
  const inline = (s, k) => s.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g).map((p, i) => {
    if (/^\*\*[^*]+\*\*$/.test(p)) return <b key={`${k}-${i}`}><Gloss text={p.slice(2, -2)} /></b>;
    if (/^\*[^*\s][^*]*\*$/.test(p)) return <em key={`${k}-${i}`}><Gloss text={p.slice(1, -1)} /></em>;
    if (/^`[^`]+`$/.test(p)) return <code key={`${k}-${i}`} className="mono">{p.slice(1, -1)}</code>;
    return <Gloss key={`${k}-${i}`} text={p} />;
  });
  return (
    <div className="md">
      {blocks.map((b, i) => {
        const lines = b.split('\n').filter((l) => l.trim());
        if (lines.length && lines.every((l) => /^\s*[-*] /.test(l))) {
          return <ul key={i}>{lines.map((l, j) => <li key={j}>{inline(l.replace(/^\s*[-*] /, ''), `${i}-${j}`)}</li>)}</ul>;
        }
        return <p key={i}>{inline(lines.join(' '), i)}</p>;
      })}
    </div>
  );
}
