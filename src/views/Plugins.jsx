// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react';
import { thatch } from '../bridge.js';
import { load } from '../plugins.js';
import { incompatible } from '../semver.js';
import { Icon } from '../Icon.jsx';
import { ArmButton, ErrBox } from '../components.jsx';
import { Contributes, GrantDialog, Permissions } from '../plugin-host/ui/PluginSettings.jsx';

// thatchVersion is this Thatch's version, read once: plugins'
// engines.thatch are held to it.
let versionP = null;
export const thatchVersion = () => (versionP ||= thatch.version().then((v) => String(v || ''), () => ''));

// usePlugins are the installed plugins, as plugins.js loads them, and
// follows their changes (in any window). null until they and Thatch's
// version are read.
export function usePlugins() {
  const [installed, setInstalled] = useState(null);
  const [version, setVersion] = useState(null);
  useEffect(() => {
    let alive = true;
    thatchVersion().then((v) => alive && setVersion(v));
    thatch.plugins().then((l) => alive && setInstalled(l), () => alive && setInstalled([]));
    const off = thatch.onPlugins((l) => alive && setInstalled(l));
    return () => { alive = false; if (typeof off === 'function') off(); };
  }, []);
  return useMemo(() => (installed && version !== null ? load(installed, undefined, version) : null), [installed, version]);
}

// PluginsDialog is Settings → Plugins: the installed plugins, each with
// its permissions, granted or pending, and what it brings, to grant, turn
// on or off or remove; and one to install from a file, after the person
// grants what it asks for.
export function PluginsDialog({ onClose }) {
  const plugins = usePlugins();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(null); // { manifest, granted, fromFile, path, installedVersion }
  const [open, setOpen] = useState(() => new Set());
  const install = async () => {
    if (!thatch.inspectPluginFile) return run(thatch.installPluginFile());
    const r = await thatch.inspectPluginFile();
    if (!r) return undefined;
    if (r.problems && r.problems.length) throw new Error(`${r.id || 'The plugin'} cannot be installed: ${r.problems.join('; ')}.`);
    const needs = incompatible(r.manifest && r.manifest.engines && r.manifest.engines.thatch, await thatchVersion());
    if (needs) throw new Error(`${r.id || 'The plugin'} ${r.version || ''} cannot be installed: it ${needs}.`);
    setAsking({ manifest: r.manifest, granted: r.granted, fromFile: true, path: r.path, installedVersion: r.installed });
    return undefined;
  };
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape' && !asking) onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose, asking]);
  const run = (p) => { setErr(''); setBusy(true); p.catch((e) => setErr(e.message || String(e))).finally(() => setBusy(false)); };

  return (
    <div className="dialog-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog" role="dialog" aria-label="Plugins">
        <div className="dialog-head">
          <h2><Icon name="plug" size={16} /> Plugins</h2>
          <span className="spacer" />
          <button className="ghost icon-btn" onClick={onClose} title="Close"><Icon name="x" size={15} /></button>
        </div>
        <p className="muted small">A plugin brings what an application’s kinds mean. It is active in a window whose cluster
          serves one of its API groups.</p>
        <ErrBox err={err} onClose={() => setErr('')} />
        {!plugins && <p className="muted small">Reading the plugins…</p>}
        {plugins && plugins.length === 0 && <p className="muted small plugin-none">No plugin is installed.</p>}
        {plugins && plugins.length > 0 && (
          <ul className="plugins">
            {plugins.map((p) => (
              <li key={p.id} className={'plugin' + (p.enabled ? '' : ' off')}>
                <div className="plugin-main">
                  <div className="plugin-title">
                    <strong>{p.name}</strong> <span className="mono small muted">{p.version}</span>
                    {p.publisher && <span className="small muted">by {p.publisher}</span>}
                  </div>
                  <div className="small muted mono">{p.id}</div>
                  {p.groups.length > 0 && (
                    <div className="plugin-groups small">active with {p.groups.map((g) => <span key={g} className="chip mono">{g}</span>)}</div>
                  )}
                  {p.problems.length > 0 && <div className="small plugin-problem">Skipped: {p.problems.join('; ')}.</div>}
                  {p.problems.length === 0 && p.needs && <div className="small plugin-problem"><Icon name="alert" size={12} /> Not active: it {p.needs}.</div>}
                  {p.problems.length === 0 && (
                    <div className="small plugin-grant">
                      {p.pending.length === 0 && p.granted ? <span className="ok-text"><Icon name="check" size={12} /> granted</span>
                        : <><span className="warn-text"><Icon name="alert" size={12} /> {p.granted ? 'an update asks for more' : 'not granted yet'}</span>
                          {' '}<button className="small" disabled={busy} onClick={() => setAsking({ manifest: p.manifest, granted: p.granted, id: p.id })}>Grant…</button></>}
                      {' '}<button className="ghost small" onClick={() => setOpen((o) => { const n = new Set(o); if (n.has(p.id)) n.delete(p.id); else n.add(p.id); return n; })}>
                        <Icon name={open.has(p.id) ? 'chevronDown' : 'chevronRight'} size={12} /> Details</button>
                    </div>
                  )}
                  {open.has(p.id) && p.problems.length === 0 && (
                    <div className="plugin-details">
                      <Permissions declared={p.permissions} granted={p.granted} />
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
            ))}
          </ul>
        )}
        <div className="dialog-foot">
          <span className="small muted"><Icon name="globe" size={13} /> Marketplace: coming.</span>
          <span className="spacer" />
          <button disabled={busy} onClick={() => run(install())}><Icon name="folder" size={14} /> Install from file…</button>
        </div>
        {asking && <GrantDialog manifest={asking.manifest} granted={asking.granted} fromFile={asking.fromFile} installedVersion={asking.installedVersion}
          onCancel={() => setAsking(null)}
          onGrant={async () => {
            if (asking.fromFile) await thatch.installPluginFile(asking.path, { grant: true });
            else await thatch.grantPlugin(asking.id);
            setAsking(null);
          }} />}
      </div>
    </div>
  );
}
