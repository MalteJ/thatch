// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useState } from 'react';
import { thatch } from '../bridge.js';
import { load } from '../plugins.js';
import { Icon } from '../Icon.jsx';
import { ArmButton, ErrBox } from '../components.jsx';

// usePlugins are the installed plugins, as plugins.js loads them, and
// follows their changes (in any window). null until they are read.
export function usePlugins() {
  const [installed, setInstalled] = useState(null);
  useEffect(() => {
    let alive = true;
    thatch.plugins().then((l) => alive && setInstalled(l), () => alive && setInstalled([]));
    const off = thatch.onPlugins((l) => alive && setInstalled(l));
    return () => { alive = false; if (typeof off === 'function') off(); };
  }, []);
  return useMemo(() => (installed ? load(installed) : null), [installed]);
}

// PluginsDialog is Settings → Plugins: the installed plugins, each to turn
// on or off or to remove, and one to install from a file.
export function PluginsDialog({ onClose }) {
  const plugins = usePlugins();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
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
          <button disabled={busy} onClick={() => run(thatch.installPluginFile())}><Icon name="folder" size={14} /> Install from file…</button>
        </div>
      </div>
    </div>
  );
}
