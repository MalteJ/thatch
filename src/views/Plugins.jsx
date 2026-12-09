// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Settings → Plugins (ADR 0008, ADR 0010): the installed plugins, the
// marketplace, and the plugins recommended for this cluster.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Crash } from '../Crash.jsx';
import { thatch } from '../bridge.js';
import { load } from '../plugins.js';
import { incompatible } from '../semver.js';
import { pageActions, parseIndex, recommended, search, updates, whyNot } from '../marketplace.js';
import { Glyph, Icon } from '../Icon.jsx';
import { Ago, ArmButton, Empty, ErrBox, Tabs, useNow, useUpdate } from '../components.jsx';
import { Contributes, GrantDialog, Permissions, skillsOf } from '../plugin-host/ui/PluginSettings.jsx';

// thatchVersion is this Thatch's version, read once: plugins'
// engines.thatch are held to it.
let versionP = null;
export const thatchVersion = () => (versionP ||= thatch.version().then((v) => String(v || ''), () => ''));

export function useThatchVersion() {
  const [v, setV] = useState(null);
  useEffect(() => { let alive = true; thatchVersion().then((x) => alive && setV(x)); return () => { alive = false; }; }, []);
  return v;
}

// usePlugins are the installed plugins, as plugins.js loads them, and
// follows their changes (in any window). null until they and Thatch's
// version are read.
export function usePlugins() {
  const [installed, setInstalled] = useState(null);
  const version = useThatchVersion();
  useEffect(() => {
    let alive = true;
    thatch.plugins().then((l) => alive && setInstalled(l), () => alive && setInstalled([]));
    const off = thatch.onPlugins((l) => alive && setInstalled(l));
    return () => { alive = false; if (typeof off === 'function') off(); };
  }, []);
  return useMemo(() => (installed && version !== null ? load(installed, undefined, version) : null), [installed, version]);
}

// useMarketplace is the marketplace's index as the backend has it (read
// at start, once a day and on refresh, without a cookie or anything about
// the person): { index (parsed), fetchedAt, error, busy, refresh }.
export function useMarketplace() {
  const [st, setSt] = useState({ index: null, fetchedAt: null, error: '', busy: true });
  const read = useCallback(async (refresh) => {
    if (!thatch.marketplaceIndex) { setSt({ index: null, fetchedAt: null, error: 'The marketplace is not available here.', busy: false }); return; }
    setSt((s) => ({ ...s, busy: true }));
    try {
      const r = await thatch.marketplaceIndex({ refresh });
      let index = null;
      let error = r.error || '';
      try { index = r.index ? parseIndex(r.index) : null; } catch (e) { error = e.message; }
      setSt({ index, fetchedAt: r.fetchedAt || null, error, busy: false });
    } catch (e) {
      setSt((s) => ({ ...s, error: e.message || String(e), busy: false }));
    }
  }, []);
  useEffect(() => {
    read(false);
    const off = thatch.onMarketplace ? thatch.onMarketplace(() => read(false)) : null;
    return () => { if (typeof off === 'function') off(); };
  }, [read]);
  return { ...st, refresh: () => read(true) };
}

// iconOf is a marketplace plugin's icon: its entry's, else the installed
// plugin's; null for none.
export const iconOf = (e, plugins) => (e && e.icon) || ((plugins || []).find((p) => p.id === (e && e.id)) || {}).icon || null;

// canonical is a value's JSON with its keys sorted, to compare two.
const canonical = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((y) => [y, x[y]])) : x));

// PluginsDialog is Settings → Plugins. groups are the API groups of the
// window's cluster (null in the list of contexts); tab and focus open it
// on a tab, or on a marketplace plugin's page.
// onInstalled(manifest), when given, hears of a plugin installed, or
// granted, for the first time: the window then shows what it brings.
export function PluginsDialog(props) {
  return thatch.web ? <BrowserPlugins {...props} /> : <DesktopPlugins {...props} />;
}

// BrowserPlugins is the plugins' dialog in the browser (docs/web.md):
// plugins come there later; their frames are to run in sandboxes of their
// own, never beside the credentials.
function BrowserPlugins({ onClose, focus = null, tab: firstTab = 'installed' }) {
  const [tab, setTab] = useState(focus ? 'marketplace' : firstTab === 'recommended' ? 'marketplace' : firstTab);
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  return (
    <div className="dialog-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog plugins-dialog" role="dialog" aria-label="Plugins">
        <div className="dialog-head">
          <h2><Icon name="plug" size={16} /> Plugins</h2>
          <span className="spacer" />
          <button className="ghost icon-btn" onClick={onClose} title="Close" aria-label="Close"><Icon name="x" size={15} /></button>
        </div>
        <Tabs tabs={[{ key: 'installed', label: 'Installed', icon: 'plug' }, { key: 'marketplace', label: 'Marketplace', icon: 'globe' }]} active={tab} onSelect={setTab} />
        <div className="plugins-body">
          <Empty icon={tab === 'marketplace' ? 'globe' : 'plug'} title="Plugins come to the browser later">
            {tab === 'marketplace'
              ? 'The marketplace is in the desktop app for now. In the browser, a plugin is to run walled off on its own, away from the page that reaches your clusters, and that is not built yet.'
              : 'The desktop app runs plugins today: they bring an application\'s meaning to its custom resources, perspectives and flows. In the browser they follow, each walled off on its own.'}
          </Empty>
        </div>
      </div>
    </div>
  );
}

function DesktopPlugins({ onClose, groups = null, tab: firstTab = 'installed', focus = null, onInstalled = null }) {
  const plugins = usePlugins();
  const version = useThatchVersion();
  const market = useMarketplace();
  const [tab, setTab] = useState(focus ? 'marketplace' : firstTab);
  const [page, setPage] = useState(focus); // a marketplace plugin's id
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(null);
  const update = useUpdate();
  const ups = useMemo(() => (plugins && version !== null ? updates(plugins, market.index, version) : new Map()), [plugins, market.index, version]);
  const recs = useMemo(() => recommended(market.index, groups, plugins), [market.index, groups, plugins]);

  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape' && !asking) { if (page) setPage(null); else onClose(); } };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose, asking, page]);
  const run = (p) => { setErr(''); setBusy(true); return Promise.resolve(p).catch((e) => setErr(e.message || String(e))).finally(() => setBusy(false)); };

  // From a file: the package is read, then its permissions are asked for.
  const installFile = async () => {
    if (!thatch.inspectPluginFile) return thatch.installPluginFile();
    const r = await thatch.inspectPluginFile();
    if (!r) return undefined;
    if (r.problems && r.problems.length) throw new Error(`${r.id || 'The plugin'} cannot be installed: ${r.problems.join('; ')}.`);
    const needs = incompatible(r.manifest && r.manifest.engines && r.manifest.engines.thatch, await thatchVersion());
    if (needs) throw new Error(`${r.id || 'The plugin'} ${r.version || ''} cannot be installed: it ${needs}.`);
    setAsking({ manifest: r.manifest, granted: r.granted, origin: 'file', installedVersion: r.installed, fresh: !r.installed,
      go: () => thatch.installPluginFile(r.path, { grant: true }) });
    return undefined;
  };
  // From the marketplace: the backend downloads the package and checks its
  // SHA-256 against the index; its permissions must be those the
  // catalogue reviewed; then they are asked for, unless an update asks for
  // no more than was granted.
  const installMarket = async (entry, v, { quiet = false } = {}) => {
    const r = await thatch.marketplaceInspect(entry.id, v.version);
    if (r.problems && r.problems.length) throw new Error(`${entry.name} ${v.version} cannot be installed: ${r.problems.join('; ')}.`);
    if (v.permissions && canonical(r.manifest.permissions || {}) !== canonical(v.permissions)) {
      throw new Error(`${entry.name} ${v.version} is not installed: its package asks for other permissions than its entry in the marketplace says.`);
    }
    const had = plugins && plugins.find((p) => p.id === entry.id);
    const u = ups.get(entry.id);
    if (quiet && had && u && !u.more.length) return thatch.marketplaceInstall(entry.id, v.version, { grant: false });
    setAsking({ manifest: r.manifest, granted: r.granted, origin: 'market', sha256: r.sha256, installedVersion: r.installed, fresh: !r.installed && !had,
      go: () => thatch.marketplaceInstall(entry.id, v.version, { grant: true }) });
    return undefined;
  };

  const entryOf = (id) => market.index && market.index.plugins.find((e) => e.id === id);
  const tabs = [
    { key: 'installed', label: 'Installed', icon: 'plug', badge: ups.size ? `${ups.size} ↑` : undefined },
    { key: 'marketplace', label: 'Marketplace', icon: 'globe' },
    { key: 'recommended', label: 'Recommended for this cluster', icon: 'star', badge: recs.length || undefined },
  ];

  return (
    <div className="dialog-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog plugins-dialog" role="dialog" aria-label="Plugins">
        <div className="dialog-head">
          <h2><Icon name="plug" size={16} /> Plugins</h2>
          <span className="spacer" />
          <button className="ghost icon-btn" onClick={onClose} title="Close"><Icon name="x" size={15} /></button>
        </div>
        <Tabs tabs={tabs} active={tab} onSelect={(t) => { setTab(t); setPage(null); }} />
        <ErrBox err={err} onClose={() => setErr('')} />
        <div className="plugins-body">
          {page && entryOf(page)
            ? <MarketPage entry={entryOf(page)} plugins={plugins} back={() => setPage(null)} />
            : tab === 'installed'
              ? <Installed plugins={plugins} ups={ups} busy={busy} run={run} open={(id) => { setTab('marketplace'); setPage(id); }}
                update={(p, u) => run(installMarket(entryOf(p.id), u.to, { quiet: true }))} grant={(p) => setAsking({ manifest: p.manifest, granted: p.granted, fresh: !p.granted,
                  go: () => thatch.grantPlugin(p.id) })} />
              : tab === 'marketplace'
                ? <Market market={market} plugins={plugins} version={version} ups={ups} open={setPage} />
                : <Recommended market={market} recs={recs} groups={groups} plugins={plugins} version={version} ups={ups} open={setPage} />}
        </div>
        <div className="dialog-foot plugins-foot">
          <span className="small muted plugins-trust" title="A plugin's entry and each of its versions are reviewed by pull request in the marketplace's catalogue.">
            <Icon name="shield" size={13} /> Marketplace packages are checked against their SHA-256; the index is not signed yet.</span>
          <span className="spacer" />
          {/* a plugin's page: its own action; the lists: a package from a file */}
          {page && entryOf(page)
            ? <PageFoot actions={pageActions(entryOf(page), { had: plugins && plugins.find((p) => p.id === page), version, update })} busy={busy}
              install={(v) => run(installMarket(entryOf(page), v))} run={run} />
            : <button disabled={busy} onClick={() => run(installFile())}><Icon name="folder" size={14} /> Install from file…</button>}
        </div>
        {asking && <Crash where="Installing the plugin" onClose={() => setAsking(null)}><GrantDialog manifest={asking.manifest} granted={asking.granted} fromFile={asking.origin === 'file'} fromMarket={asking.origin === 'market'}
          sha256={asking.sha256} installedVersion={asking.installedVersion}
          onCancel={() => setAsking(null)}
          onGrant={async () => {
            await asking.go();
            setAsking(null);
            if (asking.fresh && onInstalled) onInstalled(asking.manifest);
          }} /></Crash>}
      </div>
    </div>
  );
}

// Installed: each installed plugin, with its permissions, granted or
// pending, what it brings, and its update.
function Installed({ plugins, ups, busy, run, open, update, grant }) {
  const [shown, setShown] = useState(() => new Set());
  if (!plugins) return <p className="muted small">Reading the plugins…</p>;
  if (!plugins.length) return <Empty icon="plug" title="No plugin is installed">Find one in the marketplace, or install one from a file.</Empty>;
  return (
    <>
      <p className="muted small">A plugin brings what an application’s kinds mean. It is active in a window whose cluster serves one of its API groups.
        Updates that ask for no more than you granted come by themselves; the others wait here.</p>
      <ul className="plugins">
        {plugins.map((p) => {
          const u = ups.get(p.id);
          return (
            <li key={p.id} className={'plugin' + (p.enabled ? '' : ' off')}>
              <div className="plugin-main">
                <div className="plugin-title">
                  {p.icon && <Glyph svg={p.icon} size={18} />}
                  <strong>{p.name}</strong> <span className="mono small muted">{p.version}</span>
                  {p.publisher && <span className="small muted">by {p.publisher}</span>}
                </div>
                <div className="small muted mono">{p.id}</div>
                {p.groups.length > 0 && (
                  <div className="plugin-groups small">active with {p.groups.map((g) => <span key={g} className="chip mono">{g}</span>)}</div>
                )}
                {p.problems.length > 0 && <div className="small plugin-problem">Skipped: {p.problems.join('; ')}.</div>}
                {p.problems.length === 0 && p.needs && <div className="small plugin-problem"><Icon name="alert" size={12} /> Not active: it {p.needs}.</div>}
                {u && (
                  <div className="small plugin-update">
                    <Icon name="download" size={12} /> {u.to.version} is in the marketplace{u.more.length ? '; it asks for more:' : '.'}
                    {' '}<button className="small primary" disabled={busy} onClick={() => update(p, u)}>Update to {u.to.version}{u.more.length ? '…' : ''}</button>
                  </div>
                )}
                {p.problems.length === 0 && (
                  <div className="small plugin-grant">
                    {p.pending.length === 0 && p.granted ? <span className="ok-text"><Icon name="check" size={12} /> granted</span>
                      : <><span className="warn-text"><Icon name="alert" size={12} /> {p.granted ? 'an update asks for more' : 'not granted yet'}</span>
                        {' '}<button className="small" disabled={busy} onClick={() => grant(p)}>Grant…</button></>}
                    {' '}<button className="ghost small" onClick={() => setShown((o) => { const n = new Set(o); if (n.has(p.id)) n.delete(p.id); else n.add(p.id); return n; })}>
                      <Icon name={shown.has(p.id) ? 'chevronDown' : 'chevronRight'} size={12} /> Details</button>
                    <button className="ghost small" onClick={() => open(p.id)}><Icon name="globe" size={12} /> In the marketplace</button>
                  </div>
                )}
                {shown.has(p.id) && p.problems.length === 0 && (
                  <div className="plugin-details">
                    <Permissions declared={p.permissions} granted={p.granted} skills={skillsOf(p.manifest)} />
                    <Contributes m={p.manifest} />
                  </div>
                )}
              </div>
              <label className="plugin-toggle small">
                <input type="checkbox" checked={p.enabled} disabled={busy}
                  onChange={(e) => run(thatch.setPluginEnabled(p.id, e.target.checked))} /> enabled
              </label>
              <ArmButton className="ghost small-btn" title="Remove the plugin" armedText="Remove" disabled={busy} onClick={() => run(thatch.removePlugin(p.id))}>
                <Icon name="trash" size={14} />
              </ArmButton>
            </li>
          );
        })}
      </ul>
    </>
  );
}

// IndexState says when the index was read, and why it could not be.
function IndexState({ market }) {
  const now = useNow(60000);
  return (
    <span className="small muted market-state">
      {market.busy ? <><span className="spinner small" /> Reading the index…</>
        : market.fetchedAt ? <>Index read <Ago t={market.fetchedAt} now={now} /></> : null}
      {market.error && <span className="warn-text"> · {market.error}</span>}
      <button className="ghost small" disabled={market.busy} onClick={market.refresh} title="Read the index again"><Icon name="refresh" size={12} /> Refresh</button>
    </span>
  );
}

// Market: the marketplace's plugins, searched.
function Market({ market, plugins, version, ups, open }) {
  const [q, setQ] = useState('');
  const found = useMemo(() => search(market.index, q), [market.index, q]);
  return (
    <>
      <div className="list-tools market-tools">
        <label className="search"><Icon name="search" size={14} />
          <input placeholder="Search by name, description or API group…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus /></label>
        <span className="spacer" />
        <IndexState market={market} />
      </div>
      {!market.index && !market.busy && <Empty icon="globe" title="The marketplace cannot be read">{market.error || 'Try Refresh.'}</Empty>}
      {market.index && !found.length && <Empty icon="search" title="Nothing matches">Change the search.</Empty>}
      {found.length > 0 && <div className="market-cards">{found.map((e) => <Card key={e.id} e={e} plugins={plugins} version={version} ups={ups} open={open} />)}</div>}
    </>
  );
}

// Recommended: what this cluster's API groups recommend.
function Recommended({ market, recs, groups, plugins, version, ups, open }) {
  if (!groups) return <Empty icon="star" title="Open a cluster">The plugins its API groups use are shown here.</Empty>;
  return (
    <>
      <div className="list-tools market-tools">
        <span className="small muted">Plugins that activate on an API group this cluster serves; worked out here, nothing about the cluster is sent.</span>
        <span className="spacer" />
        <IndexState market={market} />
      </div>
      {market.index && !recs.length && <Empty icon="check" title="Nothing to recommend">No plugin in the marketplace knows this cluster’s API groups, or it is installed.</Empty>}
      {recs.length > 0 && <div className="market-cards">{recs.map((e) => <Card key={e.id} e={e} plugins={plugins} version={version} ups={ups} open={open} groups={groups} />)}</div>}
    </>
  );
}

// state is what a marketplace plugin is here, in short.
function stateOf(e, plugins, version, ups) {
  const had = plugins && plugins.find((p) => p.id === e.id);
  if (had && ups.get(e.id)) return { tone: 'accent', text: `Update: ${ups.get(e.id).to.version}` };
  if (had) return { tone: 'ok', text: `Installed: ${had.version}` };
  const why = version === null ? '' : whyNot(e, version);
  return why ? { tone: 'muted', text: why } : null;
}

function Card({ e, plugins, version, ups, open, groups }) {
  const v = e.versions.find((x) => x.released) || e.versions[0];
  const st = stateOf(e, plugins, version, ups);
  const has = groups ? new Set(groups) : null;
  return (
    <button className="market-card" onClick={() => open(e.id)}>
      <div className="market-card-head">
        <span className={'market-icon' + (iconOf(e, plugins) ? ' own' : '')}><Glyph svg={iconOf(e, plugins)} name="plug" size={iconOf(e, plugins) ? 22 : 16} /></span>
        <span className="market-name"><strong>{e.name}</strong><span className="small muted"> by {e.publisher.name || e.publisher.id}</span></span>
        <span className="mono small muted">{v ? v.version : ''}</span>
      </div>
      <p className="small market-desc">{e.description}</p>
      <div className="plugin-groups small">{e.groups.map((g) => <span key={g} className={'chip mono' + (has && has.has(g) ? ' on' : '')}>{g}</span>)}</div>
      <div className="market-card-foot small muted">
        {e.license && <span>{e.license}</span>}
        {e.repository && <span className="mono">{e.repository.replace(/^https:\/\/github\.com\//, '')}</span>}
        <span className="spacer" />
        {st && <span className={'chip market-state-' + st.tone}>{st.text}</span>}
      </div>
    </button>
  );
}

// PageFoot is a marketplace plugin's page's action, in the dialog's foot
// (pageActions): Install or Update, disabled with why when it needs
// another Thatch, then how to get that Thatch, and a version that fits
// this one.
export function PageFoot({ actions: a, busy, install, run }) {
  if (a.installed) return <span className="ok-text small"><Icon name="check" size={13} /> Installed: {a.installed}</span>;
  if (!a.main) return <span className="chip">{a.why}</span>;
  const t = a.thatch;
  const thatchDo = t && {
    restart: () => thatch.update.restart(),
    open: () => thatch.openExternal(t.url),
    check: () => run(thatch.update.check()),
  }[t.do];
  return (
    <span className="page-foot">
      {a.main.why && <span className="small warn-text page-why">{a.main.why}</span>}
      {t && (
        <>
          {t.note && <span className="small muted">{t.note}</span>}
          <button className={t.do === 'restart' ? 'primary' : ''} disabled={t.disabled} onClick={thatchDo || undefined}>
            <Icon name="refresh" size={14} /> {t.label}</button>
        </>
      )}
      {a.older && <button disabled={busy} onClick={() => install(a.older.version)}><Icon name="download" size={14} /> {a.older.label}</button>}
      <button className="primary" disabled={busy || a.main.disabled} title={a.main.why || undefined} onClick={() => install(a.main.version)}>
        <Icon name="download" size={14} /> {a.main.label}</button>
    </span>
  );
}

// MarketPage is a marketplace plugin's page: what it is, its versions and
// what its newest asks for; its action is in the dialog's foot (PageFoot).
function MarketPage({ entry: e, plugins, back }) {
  const had = plugins && plugins.find((p) => p.id === e.id);
  const shown = e.versions.find((x) => x.released) || e.versions[0] || null;
  return (
    <div className="market-page">
      <button className="ghost small" onClick={back}><Icon name="arrowLeft" size={12} /> Marketplace</button>
      <div className="market-page-head">
        <span className={'market-icon big' + (iconOf(e, plugins) ? ' own' : '')}><Glyph svg={iconOf(e, plugins)} name="plug" size={iconOf(e, plugins) ? 34 : 22} /></span>
        <div className="market-page-title">
          <h3>{e.name} {shown && <span className="mono small muted">{shown.version}</span>}</h3>
          <div className="small muted">by {e.publisher.name || e.publisher.id}{e.publisher.github ? ` (github.com/${e.publisher.github})` : ''} · <span className="mono">{e.id}</span></div>
        </div>
        <span className="spacer" />
        {had && <span className="ok-text small"><Icon name="check" size={13} /> Installed: {had.version}</span>}
      </div>
      {e.description && <p>{e.description}</p>}
      <dl className="kv small market-facts">
        <dt>Licence</dt><dd>{e.license || '—'}</dd>
        <dt>Repository</dt><dd>{e.repository ? <a href={e.repository} onClick={(ev) => { ev.preventDefault(); thatch.openExternal(e.repository); }} className="mono">{e.repository}</a> : '—'}</dd>
        <dt>Active with</dt><dd><span className="plugin-groups">{e.groups.map((g) => <span key={g} className="chip mono">{g}</span>)}</span></dd>
        <dt>Versions</dt>
        <dd>
          {e.versions.length === 0 && <span className="muted">not released yet</span>}
          <ul className="market-versions">
            {e.versions.map((v) => (
              <li key={v.version}>
                <span className="mono">{v.version}</span>
                {v.engines && <span className="muted"> · Thatch {v.engines}</span>}
                {!v.released && <span className="muted"> · not released yet</span>}
                {v.sha256 && <span className="mono faint" title={`SHA-256 ${v.sha256}`}> · {v.sha256.slice(0, 12)}…</span>}
              </li>
            ))}
          </ul>
        </dd>
      </dl>
      <h4 className="small">{shown ? `${shown.version} asks to:` : 'What it asks for'}</h4>
      {shown && shown.permissions ? <Permissions declared={shown.permissions} granted={had ? had.granted : null} marks={!!(had && had.granted)} skills={skillsOf(shown.manifest || shown)} />
        : <p className="small muted">Its entry names no permissions; the package's are shown before it is installed.</p>}
    </div>
  );
}
