// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { thatch } from '../bridge.js';
import { kube } from '../kube.js';
import { byResource } from '../kinds.js';
import { listPath, parseHash } from '../routes.js';
import { Icon } from '../Icon.jsx';
import { Brand, Empty, ErrBox, ThemePicker } from '../components.jsx';
import { ALL, ClusterCtx, stored, useHash, useNamespaces } from './cluster.jsx';
import { Sidebar } from './Sidebar.jsx';
import { ListView } from './ListView.jsx';
import { ObjectPage } from './ObjectPage.jsx';
import { PluginsDialog, usePlugins } from './Plugins.jsx';
import { active } from '../plugins.js';

// ContextApp is a context's window: it connects to the cluster, and then
// shows its kinds, their lists and their objects.
export function ContextApp({ context }) {
  const [conn, setConn] = useState(null); // connect()'s answer
  const [lines, setLines] = useState([]);
  const [info, setInfo] = useState(null); // the context's entry in ContextsState
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    document.title = `${context} · Thatch`;
    thatch.contexts().then((s) => setInfo(s.contexts.find((c) => c.name === context) || null), () => {});
    return thatch.onContexts((s) => setInfo(s.contexts.find((c) => c.name === context) || null));
  }, [context]);

  useEffect(() => {
    let alive = true;
    setConn(null);
    setLines([]);
    const off = thatch.onExecOutput(({ text }) => alive && setLines((l) => [...l, text].slice(-200)));
    thatch.connect().then((c) => alive && setConn(c), (e) => alive && setConn({ ok: false, kind: 'config', error: e.message || String(e) }));
    return () => { alive = false; off && off(); };
  }, [attempt]);

  if (!conn || !conn.ok) {
    return <Connecting context={context} info={info} conn={conn} lines={lines} retry={() => setAttempt((n) => n + 1)} />;
  }
  return <Cluster context={context} info={info} conn={conn} />;
}

const KIND_TITLE = {
  unreachable: 'The cluster cannot be reached',
  unauthorized: 'The cluster does not accept the credentials',
  exec: 'The exec plugin failed',
  config: 'The kubeconfig cannot be used',
};

const KIND_HINT = {
  unreachable: 'Check the network, a VPN or a proxy, and that the server in the kubeconfig is right.',
  unauthorized: 'The token or certificate may have expired. Sign in again with the tool that made the kubeconfig.',
  exec: 'Thatch runs the plugin as kubectl does. Check that it is installed and on your PATH, and what it wrote below.',
  config: 'The context, its cluster or its user may be missing or incomplete in the kubeconfig.',
};

// Linked makes the URLs in an exec plugin's line clickable: they open in
// the system's browser.
function Linked({ text }) {
  const parts = text.split(/(https:\/\/[^\s"'<>]+)/g);
  return parts.map((p, i) => (i % 2
    ? <a key={i} href={p} onClick={(e) => { e.preventDefault(); thatch.openExternal(p.replace(/[.,;:)]+$/, '')); }}>{p}</a>
    : <React.Fragment key={i}>{p}</React.Fragment>));
}

function Connecting({ context, info, conn, lines, retry }) {
  const failed = conn && !conn.ok;
  return (
    <div className="login">
      <div className="login-card wide">
        <Brand big />
        <div className="connect-ctx" style={info && info.color ? { '--ctx': info.color } : undefined}>
          <span className={'ctx-stripe' + (info && info.color ? ' on' : '')} />
          <div>
            <b className="mono">{context}</b>
            {info && <div className="small muted mono">{info.server}</div>}
          </div>
        </div>
        {!failed && (
          <div className="connecting">
            <span className="spinner" />
            <span>{info && info.exec ? <>Signing in with <span className="mono">{info.execCommand || 'the exec plugin'}</span>…</> : 'Connecting…'}</span>
          </div>
        )}
        {failed && (
          <div className="errbox" role="alert">
            <Icon name="alert" size={15} />
            <span><b>{KIND_TITLE[conn.kind] || 'Thatch cannot connect'}</b><br />{conn.error}<br />
              <span className="muted small">{KIND_HINT[conn.kind] || ''}</span></span>
          </div>
        )}
        {lines.length > 0 && (
          <div className="exec-out">
            <div className="small muted">{info && info.execCommand ? info.execCommand : 'The exec plugin'} says:</div>
            <pre className="code small">{lines.map((l, i) => <div key={i}><Linked text={l} /></div>)}</pre>
          </div>
        )}
        {failed && <div className="row"><span className="spacer" /><button className="primary" onClick={retry}><Icon name="refresh" size={14} /> Try again</button></div>}
      </div>
    </div>
  );
}

// Cluster is the window once connected: discovery, the namespace, the
// rules review, and the routes.
function Cluster({ context, info, conn }) {
  const [hash, navigate] = useHash();
  const route = useMemo(() => parseHash(hash), [hash]);
  const [kinds, setKinds] = useState(null);
  const [discErr, setDiscErr] = useState('');
  const nsStore = useMemo(() => stored(context, 'namespace', null), [context]);
  const [ns, setNsState] = useState(() => {
    const v = nsStore.get();
    return v === null ? (conn.namespace || (info && info.namespace) || 'default') : v;
  });
  const nss = useNamespaces(context, conn.namespace || (info && info.namespace) || 'default');
  const [review, setReview] = useState(null);
  // The plugins this cluster's API groups make active (ADR 0008).
  const installed = usePlugins();
  const plugins = useMemo(() => (kinds && installed ? active(installed, kinds.map((k) => k.group)) : []), [kinds, installed]);

  const { remember } = nss;
  const setNs = useCallback((v) => {
    setNsState(v);
    nsStore.set(v);
    if (v) remember(v);
  }, [nsStore, remember]);

  const loadKinds = useCallback(() => {
    setDiscErr('');
    kube.discover().then(setKinds, (e) => setDiscErr(e.message));
  }, []);
  useEffect(() => { loadKinds(); }, [loadKinds]);

  // The rules review of the namespace (for all of them, of default: what
  // a cluster role allows shows in any namespace).
  useEffect(() => {
    let alive = true;
    setReview(null);
    kube.rules(ns || 'default').then((r) => alive && setReview(r), () => alive && setReview(null));
    return () => { alive = false; };
  }, [ns]);

  const value = useMemo(() => ({ context, info, conn, kinds: kinds || [], ns, setNs, review, navigate, nss, plugins }),
    [context, info, conn, kinds, ns, setNs, review, navigate, nss, plugins]);

  const kind = kinds && route.resource ? byResource(kinds, route.group, route.resource) : null;
  // the first page is the pods
  useEffect(() => {
    if (kinds && route.view === 'home') {
      const pods = byResource(kinds, '', 'pods');
      if (pods) navigate(listPath(pods), { replace: true });
    }
  }, [kinds, route.view, navigate]);

  let page = null;
  if (discErr) page = <ErrBox err={'Discovery failed: ' + discErr} />;
  else if (!kinds) page = <p className="muted">Reading what the cluster serves…</p>;
  else if (route.view !== 'home' && !kind) {
    page = <Empty icon="blocks" title="No such kind">The cluster serves no <span className="mono">{route.resource}</span>
      {route.group && <> in <span className="mono">{route.group}</span></>}.</Empty>;
  } else if (route.view === 'list') page = <ListView key={kind.group + '/' + kind.resource + '@' + ns} kind={kind} ns={ns} search={route.search} />;
  else if (route.view === 'object') {
    page = <ObjectPage key={`${kind.group}/${kind.resource}/${route.ns}/${route.name}`} kind={kind} ns={route.ns} name={route.name} tab={route.tab || 'overview'} />;
  }

  return (
    <ClusterCtx.Provider value={value}>
      <div className="app">
        <Sidebar current={kind} />
        <div className="main">
          <TopBar />
          <main className="content">{page}</main>
        </div>
      </div>
    </ClusterCtx.Provider>
  );
}

function TopBar() {
  const { context, info, conn } = React.useContext(ClusterCtx);
  const host = (() => { try { return new URL(conn.server).host; } catch { return conn.server; } })();
  return (
    <header className="topbar" style={info && info.color ? { '--ctx': info.color } : undefined}>
      <div className={'ctx-title' + (info && info.color ? ' colored' : '')} title={`${conn.server}\nKubernetes ${conn.version}`}>
        <span className="mono strong">{context}</span>
        <span className="muted small mono">{host} · {conn.version}</span>
      </div>
      {info && info.readOnly && <span className="chip ro" title="This context is marked read-only: the window offers no change."><Icon name="lock" size={10} /> read-only</span>}
      <NsPicker />
      <span className="spacer" />
      <UserMenu />
    </header>
  );
}

// NsPicker picks the namespace: from the cluster's list, or typed in by a
// person who may not list namespaces; or all of them.
function NsPicker() {
  const { ns, setNs, nss } = React.useContext(ClusterCtx);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const go = (n) => { setOpen(false); setQ(''); setNs(n); };
  const typed = q.trim();
  const names = nss.names.filter((n) => n.includes(typed));
  const valid = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(typed);
  return (
    <div className="switcher" ref={ref}>
      <button className={'switch' + (open ? ' on' : '')} onClick={() => setOpen(!open)} title="The namespace">
        <Icon name={ns === ALL ? 'layers' : 'building'} size={15} />
        <span className="switch-name mono">{ns === ALL ? 'all namespaces' : ns}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="switch-menu">
          <input autoFocus className="switch-filter" placeholder={nss.canList === false ? 'Type a namespace…' : 'Filter namespaces…'}
            value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && valid) go(names.includes(typed) || nss.canList === false ? typed : names[0] || typed); }} />
          <div className="switch-list">
            <button className={'switch-item' + (ns === ALL ? ' on' : '')} onClick={() => go(ALL)}>
              <Icon name="layers" size={14} /> all namespaces
            </button>
            {names.map((n) => (
              <button key={n} className={'switch-item' + (n === ns ? ' on' : '')} onClick={() => go(n)}>
                <Icon name="building" size={14} /> <span className="mono">{n}</span>
              </button>
            ))}
            {typed && valid && !names.includes(typed) && (
              <button className="switch-item" onClick={() => go(typed)}>
                <Icon name="arrowRight" size={14} /> open <span className="mono">{typed}</span>
              </button>
            )}
          </div>
          {nss.canList === false && <div className="switch-foot small muted">Your user may not list namespaces: type the one to open.</div>}
        </div>
      )}
    </div>
  );
}

const UPDATE_WORDS = {
  disabled: 'Updates are off', idle: '', checking: 'Checking for updates…', none: 'Thatch is up to date',
  available: 'An update is available', downloading: 'Downloading the update', ready: 'An update is ready',
  error: 'The update check failed', unsupported: 'This build does not update itself',
};

// UserMenu is who the person is in this cluster, the theme, and updates.
function UserMenu() {
  const { context, info, conn } = React.useContext(ClusterCtx);
  const [open, setOpen] = useState(false);
  const [showPlugins, setShowPlugins] = useState(false);
  const [up, setUp] = useState(null);
  const [version, setVersion] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    thatch.version().then(setVersion, () => {});
    thatch.update.state().then(setUp, () => {});
    return thatch.update.onState(setUp);
  }, []);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', esc); };
  }, [open]);
  const user = conn.user && conn.user.username;
  const shown = user || (info && info.user) || context;
  const groups = ((conn.user && conn.user.groups) || []).filter((g) => g !== 'system:authenticated');
  const words = up ? UPDATE_WORDS[up.status] : '';
  return (
    <div className="usermenu" ref={ref}>
      <button className={'user-btn' + (open ? ' on' : '')} onClick={() => setOpen(!open)} title={user || ''}>
        <span className="avatar">{(shown.replace(/^system:serviceaccount:[^:]*:/, '')[0] || '?').toUpperCase()}</span>
        <span className="user-text">
          <span className="user-name mono">{shown.replace(/^system:serviceaccount:/, 'sa:')}</span>
          <span className="user-ctx">{user ? 'signed in' : 'kubeconfig user'}</span>
        </span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="menu">
          <div className="menu-head">
            <div className="mono strong break">{user || <span className="muted">The cluster did not say who you are.</span>}</div>
            {groups.length > 0 && <div className="small muted break">groups: {groups.join(', ')}</div>}
            <div className="small muted break">user entry <span className="mono">{info ? info.user : '—'}</span></div>
            <div className="small muted break mono">{conn.server} · {conn.version}</div>
          </div>
          <div className="menu-label">Theme</div>
          <div className="menu-theme"><ThemePicker /></div>
          <button className="menu-item" onClick={() => { setOpen(false); setShowPlugins(true); }}><Icon name="plug" size={14} /> Plugins…</button>
          <div className="menu-sep" />
          <div className="menu-label">Thatch {version}</div>
          {up && (
            <>
              {words && <div className="menu-empty small muted">{words}{up.version && up.status !== 'none' ? ` (${up.version})` : ''}
                {up.status === 'downloading' && up.percent != null ? ` · ${Math.round(up.percent)}%` : ''}
                {up.error ? `: ${up.error}` : ''}</div>}
              {up.url && (up.status === 'available' || up.status === 'unsupported') && (
                <button className="menu-item" onClick={() => thatch.openExternal(up.url)}><Icon name="link" size={14} /> The release’s page</button>
              )}
              {up.status === 'ready'
                ? <button className="menu-item" onClick={() => thatch.update.restart()}><Icon name="refresh" size={14} /> Restart into {up.version}</button>
                : <button className="menu-item" disabled={up.status === 'checking' || up.status === 'downloading' || up.status === 'unsupported'}
                  onClick={() => thatch.update.check().then(setUp, () => {})}><Icon name="refresh" size={14} /> Check for updates</button>}
              <label className="menu-item check-item">
                <input type="checkbox" checked={!!up.auto} disabled={up.status === 'unsupported'}
                  onChange={(e) => thatch.update.setAuto(e.target.checked).then(setUp, () => {})} /> Update automatically
              </label>
            </>
          )}
        </div>
      )}
      {showPlugins && <PluginsDialog onClose={() => setShowPlugins(false)} />}
    </div>
  );
}
