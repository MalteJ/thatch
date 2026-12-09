// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Crash } from '../Crash.jsx';
import { thatch } from '../bridge.js';
import { kube } from '../kube.js';
import { byResource } from '../kinds.js';
import { listPath, parseHash } from '../routes.js';
import { Icon } from '../Icon.jsx';
import { Brand, Empty, ErrBox, ThemePicker, touch } from '../components.jsx';
import { ALL, ClusterCtx, stored, useHash, useNamespaces } from './cluster.jsx';
import { Sidebar } from './Sidebar.jsx';
import { ListView } from './ListView.jsx';
import { ObjectPage } from './ObjectPage.jsx';
import { PluginsDialog, usePlugins } from './Plugins.jsx';
import { active } from '../plugins.js';
import { newWindowKey, openContext, openStart } from './open.js';
import { initial } from './initial.js';
import { MOD, PaletteButton } from './CommandPalette.jsx';
import { boxOf, FIT_CLASSES, fitOf, sideBySide } from './topbar.js';
import { declared } from '../plugin-host/declared.js';
import { pluginPageOf } from '../plugin-host/ui/Perspectives.jsx';
import { DeclaredList, hasDeclaredList } from '../plugin-host/ui/DeclaredList.jsx';
import { FlowLayer } from './actions/FlowLayer.jsx';
import { Recommend } from './Recommend.jsx';
import { currentOf, fromQueries, KUBERNETES, namespacesOf, parsePerspectiveRoute, perspectivePath, perspectivesOf, remembered, switcherItems, within } from '../plugin-host/perspectives.js';
import { PerspectivePage, PerspectiveSidebar } from '../plugin-host/ui/PerspectiveView.jsx';
import { useQueries } from '../plugin-host/ui/queries.js';
import { AddContextDialog } from '../plugin-host/ui/AddContextDialog.jsx';
import { ClaudeDock } from './claude/ClaudePanel.jsx';
import { openClaude } from './claude/dock.js';
import { AccountDialog } from './Account.jsx';
import { OidcSignIn, useOidcPrompt } from './OidcSignIn.jsx';

// In the browser (docs/web.md) the Claude Agent and the updates are the
// desktop app's, and a context opens in a tab.
const web = !!thatch.web;
const NEW_WINDOW = web ? 'a new tab' : 'a new window';

// ContextApp is a context's window: it connects to the cluster, and then
// shows its kinds, their lists and their objects.
export function ContextApp({ context }) {
  const [conn, setConn] = useState(null); // connect()'s answer
  const [lines, setLines] = useState([]);
  const [info, setInfo] = useState(null); // the context's entry in ContextsState
  const [attempt, setAttempt] = useState(0);
  const [asking, setAsking] = useState(0); // the attempt connect is at, when asked to wait (web)

  useEffect(() => {
    document.title = `${context} · Thatch`;
    thatch.contexts().then((s) => setInfo(s.contexts.find((c) => c.name === context) || null), () => {});
    return thatch.onContexts((s) => setInfo(s.contexts.find((c) => c.name === context) || null));
  }, [context]);

  useEffect(() => {
    let alive = true;
    setConn(null);
    setLines([]);
    setAsking(0);
    const off = thatch.onExecOutput(({ text }) => alive && setLines((l) => [...l, text].slice(-200)));
    // The desktop takes no argument, and is never asked to wait.
    thatch.connect({ onBusy: (n) => alive && setAsking(n) }).then((c) => alive && setConn(c), (e) => alive && setConn({ ok: false, kind: 'config', error: e.message || String(e) }));
    return () => { alive = false; off && off(); };
  }, [attempt]);

  if (!conn || !conn.ok) {
    return <Connecting context={context} info={info} conn={conn} lines={lines} asking={asking} retry={() => setAttempt((n) => n + 1)} />;
  }
  return <Cluster context={context} info={info} conn={conn} />;
}

const KIND_TITLE = {
  unreachable: 'The cluster cannot be reached',
  unauthorized: 'The cluster does not accept the credentials',
  exec: 'The exec plugin failed',
  config: 'The kubeconfig cannot be used',
  // In the browser only (connect.js): the Thatch server runs as many of
  // the account's requests as it may; or a server asks to wait.
  busy: 'The Thatch server is busy for your account',
  limited: 'Too many requests for now',
};

const KIND_HINT = {
  unreachable: 'Check the network, a VPN or a proxy, and that the server in the kubeconfig is right.',
  unauthorized: 'The token or certificate may have expired. Sign in again with the tool that made the kubeconfig.',
  exec: 'Thatch runs the plugin as kubectl does. Check that it is installed and on your PATH, and what it wrote below.',
  config: 'The context, its cluster or its user may be missing or incomplete in the kubeconfig.',
  busy: 'All your Thatch tabs count together: their open contexts, requests, watches and log streams. Close some views or tabs, then try again.',
  limited: 'The message above says who asks to wait, and how long. Then try again.',
};

// Linked makes the URLs in an exec plugin's line clickable: they open in
// the system's browser.
function Linked({ text }) {
  const parts = text.split(/(https:\/\/[^\s"'<>]+)/g);
  return parts.map((p, i) => (i % 2
    ? <a key={i} href={p} onClick={(e) => { e.preventDefault(); thatch.openExternal(p.replace(/[.,;:)]+$/, '')); }}>{p}</a>
    : <React.Fragment key={i}>{p}</React.Fragment>));
}

export function Connecting({ context, info, conn, lines, asking = 0, retry }) {
  const failed = conn && !conn.ok;
  const prompt = useOidcPrompt();
  // A context the browser does not open says so, and that the desktop does.
  const desktop = failed && info && info.unavailable;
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
            {/* asking comes after the sign-in: the context is open then. */}
            <span>{prompt ? <>Signing in at <span className="mono">{prompt.host}</span>…</>
              : asking ? `The server asks to wait. Connecting, attempt ${asking}…`
                : info && info.oidcIssuer ? 'Signing in…'
                  : info && info.exec ? <>Signing in with <span className="mono">{info.execCommand || 'the exec plugin'}</span>…</> : 'Connecting…'}</span>
          </div>
        )}
        {!failed && prompt && <OidcSignIn prompt={prompt} />}
        {failed && (
          <div className="errbox" role="alert">
            <Icon name="alert" size={15} />
            <span><b>{desktop ? 'This context opens in the desktop app' : (web && info && info.oidcIssuer && conn.kind === 'exec') ? 'The sign-in failed' : KIND_TITLE[conn.kind] || 'Thatch cannot connect'}</b><br />{desktop ? String(conn.error).replace(/\s*It opens in the desktop app\.$/, '') : conn.error}<br />
              <span className="muted small">{desktop ? 'The browser reaches clusters through the Thatch server, which runs no command and reads no file. The desktop app reaches the cluster itself.'
                : web && conn.kind === 'unreachable' ? 'The Thatch server makes the requests: it reaches public API servers only, unless its operator allows a network.'
                  : (web && info && info.oidcIssuer && conn.kind === 'exec') ? 'Try again; the provider is asked once more.' : KIND_HINT[conn.kind] || ''}</span></span>
          </div>
        )}
        {lines.length > 0 && (
          <div className="exec-out">
            <div className="small muted">{info && info.execCommand ? info.execCommand : 'The exec plugin'} says:</div>
            <pre className="code small">{lines.map((l, i) => <div key={i}><Linked text={l} /></div>)}</pre>
          </div>
        )}
        <div className="row">
          <button className="ghost" onClick={() => openStart().catch(() => {})}><Icon name="arrowLeft" size={14} /> All clusters</button>
          <span className="spacer" />
          {failed && !desktop && <button className="primary" onClick={retry}><Icon name="refresh" size={14} /> Try again</button>}
        </div>
      </div>
    </div>
  );
}

// Cluster is the window once connected: discovery, the namespace, the
// rules review, and the routes.
function Cluster({ context, info, conn }) {
  const [hash, go] = useHash();
  // On a phone the sidebar is a drawer, behind the top bar's menu button;
  // going anywhere closes it.
  const [drawer, setDrawer] = useState(false);
  useEffect(() => { setDrawer(false); }, [hash]);
  // Escape closes it, for a tablet's keyboard.
  useEffect(() => {
    if (!drawer) return undefined;
    const esc = (e) => { if (e.key === 'Escape') setDrawer(false); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [drawer]);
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
  const groups = useMemo(() => (kinds ? [...new Set(kinds.map((k) => k.group))] : null), [kinds]);
  const plugins = useMemo(() => (groups && installed ? active(installed, groups) : []), [groups, installed]);

  // The perspective the route shows (ADR 0011): null is Kubernetes. Inside
  // one, routes of the Kubernetes view stay in it (within); its own pages
  // are its home, pages, lists and flows.
  const persps = useMemo(() => perspectivesOf(plugins), [plugins]);
  const pr = useMemo(() => parsePerspectiveRoute(hash), [hash]);
  const persp = useMemo(() => currentOf(hash, persps), [hash, persps]);
  const keyRef = useRef(null);
  keyRef.current = persp ? persp.key : null;
  const navigate = useCallback((to, opts) => go(within(keyRef.current, to), opts), [go]);
  const routeHash = pr ? (persp && pr.sub.type === 'inner' ? pr.sub.hash : '#/@') : hash;
  const route = useMemo(() => parseHash(routeHash), [routeHash]);
  const ready = !!kinds && installed !== null;
  // A perspective whose plugin is not active here: the Kubernetes view.
  useEffect(() => {
    if (ready && pr && !persp) go(pr.sub.type === 'inner' ? pr.sub.hash : '#/', { replace: true });
  }, [ready, pr, persp, go]);
  const kubeRoute = useMemo(() => stored(context, 'kube-route', null), [context]);
  const switcher = useMemo(() => switcherItems(persps), [persps]);
  const switchTo = useCallback((key) => {
    if (key === KUBERNETES) {
      const last = kubeRoute.get();
      go(typeof last === 'string' && last.startsWith('#/kinds/') ? last : '#/');
      return;
    }
    const last = stored(context, `route:${key}`, null).get();
    go(typeof last === 'string' && parsePerspectiveRoute(last) && parsePerspectiveRoute(last).key === key ? last : perspectivePath(key));
  }, [context, go, kubeRoute]);
  // A plugin installed in this window, for the first time: its first
  // perspective, once the window has it (its plugins come by onPlugins).
  const [opening, setOpening] = useState(null); // a plugin's id
  useEffect(() => {
    if (!opening) return undefined;
    const s = persps.find((x) => x.plugin.id === opening && !x.disabled);
    if (s) { setOpening(null); switchTo(s.key); return undefined; }
    const t = setTimeout(() => setOpening(null), 15000);
    return () => clearTimeout(t);
  }, [opening, persps, switchTo]);
  // Ctrl/Cmd-1…9 switch.
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || !/^[1-9]$/.test(e.key)) return;
      const it = switcher[Number(e.key) - 1];
      if (!it || it.disabled) return;
      e.preventDefault();
      switchTo(it.key);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [switcher, switchTo]);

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

  const value = useMemo(() => ({ context, info, conn, kinds: kinds || [], groups, ns, setNs, review, navigate, nss, plugins,
    hash, go, perspective: persp, switcher, switchTo, openPlugin: setOpening, drawer, setDrawer }),
  [context, info, conn, kinds, groups, ns, setNs, review, navigate, nss, plugins, hash, go, persp, switcher, switchTo, drawer]);

  const kind = kinds && route.resource ? byResource(kinds, route.group, route.resource) : null;
  // A plugin's page (ADR 0008), its routes beside routes.js's.
  const pluginPage = useMemo(() => pluginPageOf(hash), [hash]);
  // Each context remembers where the person was: coming back to it, they
  // land there again. Else the first page is the pods.
  const routeStore = useMemo(() => stored(context, 'route', null), [context]);
  useEffect(() => {
    if (route.view === 'list' || route.view === 'object' || pluginPage || persp) routeStore.set(hash);
    if (!pr && (route.view === 'list' || route.view === 'object')) kubeRoute.set(hash);
    if (persp) stored(context, `route:${persp.key}`, null).set(hash);
  }, [route.view, hash, routeStore, pluginPage, persp, pr, kubeRoute, context]);
  useEffect(() => {
    if (ready && route.view === 'home' && !pluginPage && !pr) {
      const last = routeStore.get();
      const there = remembered(last, persps);
      if (there) { go(there, { replace: true }); return; }
      const back = typeof last === 'string' && last.startsWith('#/kinds/') ? parseHash(last) : null;
      if (back && byResource(kinds, back.group, back.resource)) { navigate(last, { replace: true }); return; }
      if (typeof last === 'string' && pluginPageOf(last)) { navigate(last, { replace: true }); return; }
      const pods = byResource(kinds, '', 'pods');
      if (pods) navigate(listPath(pods), { replace: true });
    }
  }, [ready, kinds, route.view, navigate, go, routeStore, pluginPage, pr, persps]);

  let page = null;
  if (discErr) page = <ErrBox err={'Discovery failed: ' + discErr} />;
  else if (!kinds) page = <p className="muted">Reading what the cluster serves…</p>;
  else if (pluginPage) page = pluginPage;
  else if (pr && !persp) page = <p className="muted">Reading the plugins…</p>;
  else if (persp && pr.sub.type !== 'inner') page = <PerspectivePage key={persp.key} perspective={persp} sub={pr.sub} />;
  else if (route.view !== 'home' && !kind) {
    page = <Empty icon="blocks" title="No such kind">The cluster serves no <span className="mono">{route.resource}</span>
      {route.group && <> in <span className="mono">{route.group}</span></>}.</Empty>;
  } else if (route.view === 'list') {
    page = hasDeclaredList(declared(plugins, kinds), kind) ? <DeclaredList key={kind.group + '/' + kind.resource + '@' + ns} kind={kind} />
      : <ListView key={kind.group + '/' + kind.resource + '@' + ns} kind={kind} ns={ns} search={route.search} />;
  }
  else if (route.view === 'object') {
    page = <ObjectPage key={`${kind.group}/${kind.resource}/${route.ns}/${route.name}`} kind={kind} ns={route.ns} name={route.name} tab={route.tab} search={route.search} />;
  }

  return (
    <ClusterCtx.Provider value={value}>
      <div className={'app' + (drawer ? ' drawer-open' : '')}>
        {persp ? <PerspectiveSidebar perspective={persp} current={kind} /> : <Sidebar current={kind} />}
        {drawer && <div className="drawer-back" onClick={() => setDrawer(false)} aria-hidden="true" />}
        <div className="main">
          <TopBar />
          {groups && <Recommend groups={groups} />}
          <main className="content">{page}</main>
          <FlowLayer />
          <AddContextDialog />
        </div>
        {!web && <ClaudeDock />}
      </div>
    </ClusterCtx.Provider>
  );
}

function TopBar() {
  const { info, drawer, setDrawer } = React.useContext(ClusterCtx);
  const color = info && info.color;
  const ref = useRef(null);
  const fit = useTopbarFit(ref);
  return (
    <header ref={ref} className={'topbar' + (color ? ' colored' : '') + (fit ? ' ' + fit : '')} style={color ? { '--ctx': color } : undefined}>
      <button className="ghost icon-btn drawer-btn" onClick={() => setDrawer(!drawer)} aria-expanded={drawer} aria-label="Kinds" title="The cluster's kinds">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 6h16M4 12h16M4 18h16" /></svg>
      </button>
      <NsPicker />
      <PaletteButton />
      <ClusterMenu />
    </header>
  );
}

// useTopbarFit is the fullest fit of the bar whose parts lie side by side
// within it (topbar.js): tried before each paint, with the classes put on
// and taken off again at once, and again when the bar's width or a part's
// changes (the window, the sidebar, the Claude panel; a font that loads).
const PARTS = ['.switch', '.cmdk-trigger', '.ctx-btn'];
function useTopbarFit(ref) {
  const [fit, setFit] = useState('');
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el || !el.clientWidth) return;
    const keep = el.className;
    const base = keep.split(/\s+/).filter((c) => c && !FIT_CLASSES.includes(c));
    const parts = PARTS.map((s) => el.querySelector(s));
    const found = fitOf((f) => {
      el.className = [...base, ...(f ? f.split(' ') : [])].join(' ');
      return sideBySide(el.getBoundingClientRect(), parts.map(boxOf));
    });
    el.className = keep;
    setFit(found);
  }, [ref]);
  // Each render: the namespace, a perspective's label and the context's
  // name come with them.
  React.useLayoutEffect(measure);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    PARTS.forEach((s) => { const p = el.querySelector(s); if (p) ro.observe(p); });
    return () => ro.disconnect();
  }, [ref, measure]);
  return fit;
}

// NsPicker picks the namespace: from the cluster's list, or typed in by a
// person who may not list namespaces; or all of them. A perspective may
// name it (Tenant) and offer the namespaces it uses first, the others
// behind Show all (ADR 0011).
function NsPicker() {
  const { ns, setNs, nss, perspective, plugins, kinds } = React.useContext(ClusterCtx);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [showAll, setShowAll] = useState(false);
  const spec = perspective && perspective.namespace;
  const fromQs = useMemo(() => fromQueries(spec).map((x) => ({ ...x, namespace: 'all' })), [spec]);
  const served = useMemo(() => declared(plugins, kinds).served, [plugins, kinds]);
  const res = useQueries(perspective ? perspective.plugin : null, fromQs, served, '');
  const offered = useMemo(() => (spec && res.every((r) => r.items !== null) ? namespacesOf(spec, res.map((r) => r.items)) : null), [spec, res]);
  const label = (spec && spec.label) || '';
  const allLabel = (spec && spec.all) || 'All namespaces';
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
  const pool = offered && !showAll ? [...new Set([...offered, ...(ns && !offered.includes(ns) ? [ns] : [])])].sort() : nss.names;
  const names = pool.filter((n) => n.includes(typed));
  const valid = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(typed);
  return (
    <div className="switcher" ref={ref}>
      <button className={'switch' + (open ? ' on' : '')} onClick={() => setOpen(!open)} title={label ? `${label}: a namespace` : 'The namespace'}>
        <Icon name={ns === ALL ? 'layers' : 'building'} size={15} />
        {label && <span className="switch-label">{label}</span>}
        <span className="switch-name">{ns === ALL ? allLabel : ns}</span>
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="switch-menu">
          <input autoFocus={!touch} className="switch-filter" placeholder={nss.canList === false ? 'Type a namespace…' : label ? `Filter ${label.toLowerCase()}s…` : 'Filter namespaces…'}
            value={q} onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && valid) go(names.includes(typed) || nss.canList === false ? typed : names[0] || typed); }} />
          <div className="switch-list">
            <button className={'switch-item' + (ns === ALL ? ' on' : '')} onClick={() => go(ALL)}>
              <Icon name="layers" size={14} /> {allLabel}
            </button>
            {names.map((n) => (
              <button key={n} className={'switch-item' + (n === ns ? ' on' : '')} onClick={() => go(n)}>
                <Icon name="building" size={14} /> <span>{n}</span>
              </button>
            ))}
            {typed && valid && !names.includes(typed) && (
              <button className="switch-item" onClick={() => go(typed)}>
                <Icon name="arrowRight" size={14} /> open <span className="mono">{typed}</span>
              </button>
            )}
          </div>
          {offered && nss.canList !== false && (
            <button className="switch-foot switch-more small" onClick={() => setShowAll((x) => !x)}>
              {showAll ? <>Only those of {perspective.title}</> : <>Show all namespaces ({nss.names.length})</>}
            </button>
          )}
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

// activatesOn says whether a manifest's plugin is active with these API
// groups (plugins.js active, before it is loaded).
const activatesOn = (m, groups) => !!(m && m.activation && Array.isArray(m.activation.apiGroups) && groups
  && m.activation.apiGroups.some((g) => groups.includes(g)));

// ClusterMenu, at the top right, is the cluster: its button shows the
// context, with its colour and whether it is read-only. Its menu has the
// context's server and the person's identity in it, the other contexts to
// switch to (in place; Ctrl/Cmd-click or the icon for a new window), the
// way back to the list, the theme, the plugins and the updates.
function ClusterMenu() {
  const { context, info, conn, groups: apiGroups, openPlugin } = React.useContext(ClusterCtx);
  const [open, setOpen] = useState(false);
  const [showPlugins, setShowPlugins] = useState(false); // false, or { focus }
  const [showAccount, setShowAccount] = useState(false);
  // The command palette's "Plugins…" opens them here; a recommendation, on
  // its plugin's page.
  useEffect(() => {
    const show = (e) => setShowPlugins({ focus: (e.detail && e.detail.focus) || null });
    window.addEventListener('thatch:plugins', show);
    return () => window.removeEventListener('thatch:plugins', show);
  }, []);
  const [up, setUp] = useState(null);
  const [version, setVersion] = useState('');
  const [err, setErr] = useState('');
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
  const go = (fn) => { setErr(''); fn().then(() => setOpen(false), (e) => setErr(e.message || String(e))); };
  const user = conn.user && conn.user.username;
  const groups = ((conn.user && conn.user.groups) || []).filter((g) => g !== 'system:authenticated');
  const words = up ? UPDATE_WORDS[up.status] : '';
  const color = info && info.color;
  const readOnly = info && info.readOnly;
  return (
    <div className="usermenu" ref={ref}>
      <button className={'user-btn ctx-btn' + (open ? ' on' : '')} onClick={() => setOpen(!open)}
        title={`${context}\n${conn.server}${user ? '\n' + user : ''}`} style={color ? { '--ctx': color } : undefined}>
        <span className={'avatar' + (color ? ' colored' : '')}>{initial(context)}</span>
        <span className="user-name">{context}</span>
        {readOnly && <span className="chip ro" title="This context is marked read-only: the window offers no change."><Icon name="lock" size={10} /> read-only</span>}
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div className="menu">
          <div className="menu-head menu-here" style={color ? { '--ctx': color } : undefined}>
            <span className={'ctx-stripe' + (color ? ' on' : '')} />
            <div className="menu-here-text">
              <div className="strong break">{context}</div>
              <div className="small muted break">{conn.server}</div>
              <div className="small muted">Kubernetes {conn.version}</div>
              <div className="small muted break">{user ? <span className="mono">{user}</span> : <>user: <span className="mono">{info ? info.user : '—'}</span></>}</div>
              {groups.length > 0 && <div className="small muted break">groups: {groups.join(', ')}</div>}
            </div>
          </div>
          {err && <div className="errbox"><Icon name="alert" size={14} /><span>{err}</span></div>}
          <OtherContexts context={context} go={go} />
          <button className="menu-item" onClick={() => go(() => openStart())}><Icon name="home" size={14} /> All clusters…</button>
          <div className="menu-sep" />
          <div className="menu-label">Theme</div>
          <div className="menu-theme"><ThemePicker /></div>
          {thatch.account && <button className="menu-item" onClick={() => { setOpen(false); setShowAccount(true); }}><Icon name="user" size={14} /> Account…</button>}
          <button className="menu-item" onClick={() => { setOpen(false); setShowPlugins({}); }}><Icon name="plug" size={14} /> Plugins…</button>
          {web
            ? <div className="menu-item menu-off" title="The Claude Agent runs Claude Code on your computer: it is in the desktop app."><Icon name="message" size={14} /> Claude Agent <span className="spacer" /><span className="small muted">desktop app only</span></div>
            : <>
              <button className="menu-item" onClick={() => { setOpen(false); openClaude({ toggle: true }); }}><Icon name="message" size={14} /> Claude Agent <span className="spacer" />{!touch && <span className="small muted">{MOD}+J</span>}</button>
              <button className="menu-item" onClick={() => { setOpen(false); openClaude({ setup: true }); }}><Icon name="key" size={14} /> Hook up Claude…</button>
            </>}
          <div className="menu-sep" />
          <div className="menu-label">Thatch {version}{web ? ' in the browser' : ''}</div>
          {up && !web && (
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
      {showAccount && <AccountDialog onClose={() => setShowAccount(false)} />}
      {showPlugins && <Crash where="Plugins" onClose={() => setShowPlugins(false)}><PluginsDialog groups={apiGroups} focus={showPlugins.focus} onClose={() => setShowPlugins(false)}
        onInstalled={(m) => {
          // A plugin this cluster makes active: the dialog closes, and its
          // perspective opens (or its parts of the Kubernetes view show).
          if (!activatesOn(m, apiGroups)) return;
          setShowPlugins(false);
          openPlugin(m.id);
        }} /></Crash>}
    </div>
  );
}

const hostOf = (server) => { try { return new URL(server).host; } catch { return server || ''; } };

// OtherContexts are the contexts to switch to, by their kubeconfig, with a
// filter when there are many.
function OtherContexts({ context, go }) {
  const [st, setSt] = useState(null);
  const [q, setQ] = useState('');
  useEffect(() => {
    thatch.contexts().then(setSt, () => setSt({ sources: [], contexts: [] }));
    return thatch.onContexts(setSt);
  }, []);
  const others = st ? st.contexts.filter((c) => c.name !== context) : [];
  const t = q.trim().toLowerCase();
  const names = new Set(st ? st.contexts.map((c) => c.name) : []);
  const match = (c) => !t || [c.name, c.cluster, c.server, c.user, c.namespace].some((x) => x && x.toLowerCase().includes(t));
  // linked contexts under their source (this one's too), as on the start page
  const under = (name) => others.filter((x) => x.linked && x.linked.from === name && match(x));
  const groups = st ? st.sources.map((s) => ({
    source: s,
    contexts: st.contexts.filter((c) => c.source === s.id && !(c.linked && names.has(c.linked.from)))
      .filter((c) => (c.name !== context && match(c)) || under(c.name).length),
  })).filter((g) => g.contexts.length) : [];
  if (!st) return <div className="menu-empty small muted">Reading the contexts…</div>;
  if (!others.length) return null;
  return (
    <>
      <div className="menu-label">Switch to</div>
      {others.length > 8 && (
        <label className="search menu-search"><Icon name="search" size={13} />
          <input placeholder="Filter contexts…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus={!touch} /></label>
      )}
      <div className="menu-ctxs">
        {groups.map(({ source: s, contexts }) => (
          <div key={s.id}>
            {groups.length > 1 && <div className="menu-src small muted mono" title={s.path || s.label}>{s.label}</div>}
            {contexts.flatMap((c) => [c, ...under(c.name)]).filter((c) => c.name !== context).map((c) => (
              <div key={c.name} className={'menu-kc' + (c.linked ? ' linked' : '')} style={c.color ? { '--ctx': c.color } : undefined}>
                <button className="menu-item" title={`Open ${c.name} here; Ctrl or ⌘ for ${NEW_WINDOW}`}
                  onClick={(e) => go(() => openContext(c.name, newWindowKey(e)))}>
                  <span className={'ctx-stripe' + (c.color ? ' on' : '')} />
                  <span className="menu-kc-text">
                    <span className="mono">{c.linked ? c.name.replace(`${c.linked.from} › `, '› ') : c.name}</span>
                    <span className="small muted">{c.linked ? `through ${c.linked.from}` : hostOf(c.server)}</span>
                  </span>
                  {c.linked && c.linked.badge && <span className={'chip role role-' + c.linked.badge.replace(/[^a-z]/gi, '')}>{c.linked.badge}</span>}
                  {c.readOnly && <Icon name="lock" size={12} />}
                </button>
                <button className="ghost icon-btn" title={`Open ${c.name} in ${NEW_WINDOW}`} onClick={() => go(() => openContext(c.name, true))}>
                  <Icon name="external" size={13} />
                </button>
              </div>
            ))}
          </div>
        ))}
        {t && !groups.length && <div className="menu-empty small muted">No context matches.</div>}
      </div>
    </>
  );
}
