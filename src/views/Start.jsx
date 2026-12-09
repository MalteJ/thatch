// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Crash } from '../Crash.jsx';
import { thatch } from '../bridge.js';
import { Icon } from '../Icon.jsx';
import { ArmButton, Brand, ErrBox, ThemePicker } from '../components.jsx';
import { PluginsDialog } from './Plugins.jsx';
import { SetupDialog } from './claude/SetupDialog.jsx';
import { AccountButton, useAccount } from './Account.jsx';
import { newWindowKey, openContext } from './open.js';
import { initial } from './initial.js';

// The colours a context can be marked with, so that a production cluster
// is never mistaken for another (ADR 0003).
export const COLORS = ['#e5484d', '#f2994a', '#e2a93b', '#5fcf8e', '#46c9b3', '#7fb7e8', '#9ba7ff', '#c084fc'];

const SOURCE_KIND = { env: 'KUBECONFIG', default: 'default', file: 'added file', pasted: 'pasted', wsl: 'WSL', linked: 'linked', account: 'account' };
const SOURCE_ICON = { pasted: 'file', wsl: 'terminal', account: 'user' };

// In the browser (docs/web.md) a context opens in this tab or a new one,
// and every kubeconfig is in the account.
const web = !!thatch.web;
const NEW_WINDOW = web ? 'a new tab' : 'a new window';
// A phone has no Ctrl or ⌘ to open a tab of its own.
const touch = typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;

// sourceNote is what a source a plugin added says of itself: its plugin,
// and how long it is kept.
const sourceNote = (s) => [s.plugin ? `from ${s.plugin}` : '', s.session ? 'this session' : '',
  s.expiresAt ? `${s.expiresAt * 1000 < Date.now() ? 'ended' : 'until'} ${new Date(s.expiresAt * 1000).toLocaleTimeString(undefined, { timeStyle: 'short' })}` : '']
  .filter(Boolean).join(' · ');

// linkedOf are the linked contexts under a context (their source).
const linkedOf = (st, name) => st.contexts.filter((x) => x.linked && x.linked.from === name);

const hostOf = (url) => { try { return new URL(url).host; } catch { return url; } };

// Start is the start window: the kubeconfigs and their contexts, adding
// and removing kubeconfigs, and each context's preferences.
export function Start() {
  const [showPlugins, setShowPlugins] = useState(false);
  const [showClaude, setShowClaude] = useState(false);
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const [version, setVersion] = useState('');
  const [q, setQ] = useState('');
  const [over, setOver] = useState(false);

  useEffect(() => {
    document.title = 'Thatch';
    thatch.contexts().then(setSt, (e) => setErr(e.message));
    thatch.version().then(setVersion, () => {});
    const off = thatch.onContexts(setSt);
    const offDrop = thatch.onFileDrop(async (paths) => {
      setOver(false);
      setErr('');
      try {
        let s = null;
        for (const p of paths) s = await thatch.addKubeconfigFile(p);
        if (s) setSt(s);
      } catch (e) { setErr(e.message || String(e)); }
    });
    return () => { off && off(); offDrop && offDrop(); };
  }, []);

  // The drop zone lights up while a file is dragged over the window.
  useEffect(() => {
    let n = 0;
    const enter = (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) { n++; setOver(true); } };
    const leave = () => { n = Math.max(0, n - 1); if (!n) setOver(false); };
    const drop = () => { n = 0; setOver(false); };
    document.addEventListener('dragenter', enter);
    document.addEventListener('dragleave', leave);
    document.addEventListener('drop', drop);
    return () => { document.removeEventListener('dragenter', enter); document.removeEventListener('dragleave', leave); document.removeEventListener('drop', drop); };
  }, []);

  const act = async (fn) => {
    setErr('');
    try {
      const s = await fn();
      if (s && s.contexts) setSt(s);
      return true;
    } catch (e) {
      setErr(e.message || String(e));
      return false;
    }
  };

  const account = useAccount();

  const groups = useMemo(() => {
    if (!st) return [];
    const t = q.trim().toLowerCase();
    const names = new Set(st.contexts.map((c) => c.name));
    const match = (c) => !t || [c.name, c.cluster, c.server, c.user, c.namespace].some((x) => x && x.toLowerCase().includes(t));
    // A linked context is shown under its source; one whose source is gone,
    // in a section of its own.
    return st.sources.map((s) => ({
      source: s,
      contexts: st.contexts.filter((c) => c.source === s.id && !(c.linked && names.has(c.linked.from)))
        .filter((c) => match(c) || linkedOf(st, c.name).some(match)),
    })).filter((g) => g.source.kind !== 'linked' || g.contexts.length);
  }, [st, q]);

  return (
    <div className={'start' + (over ? ' dropping' : '')}>
      <div className="start-card">
        <div className="start-head">
          <Brand big />
          <span className="spacer" />
          {version && <span className="version">{version}</span>}
          <button className="ghost small" onClick={() => setShowPlugins(true)} title="Settings: plugins"><Icon name="plug" size={14} /><span className="btn-text"> Plugins</span></button>
          {!web && <button className="ghost small" onClick={() => setShowClaude(true)} title="Settings: Hook up Claude"><Icon name="message" size={14} /><span className="btn-text"> Hook up Claude</span></button>}
          <AccountButton />
          <ThemePicker compact />
        </div>
        {showPlugins && <Crash where="Plugins" onClose={() => setShowPlugins(false)}><PluginsDialog onClose={() => setShowPlugins(false)} /></Crash>}
        {showClaude && <SetupDialog onClose={() => setShowClaude(false)} />}
        <div className="start-title">
          <h1>Open a cluster</h1>
          <p className="start-lead">{web ? (touch ? 'Pick a context to open it.' : 'Pick a context. It opens in this tab; with Ctrl or ⌘, in a new one.') : 'Pick a context. It opens here; with Ctrl or ⌘, in a window of its own.'}</p>
        </div>

        <ErrBox err={err} onClose={() => setErr('')} />
        {st && !st.encryption && (
          <div className="notice small"><Icon name="lock" size={13} /> No keychain is available on this system: a pasted
            kubeconfig is kept only until Thatch quits.</div>
        )}

        {st && st.contexts.length > 6 && (
          <label className="search start-search"><Icon name="search" size={14} />
            {/* not on a phone: its keyboard would cover the list */}
            <input placeholder="Filter contexts…" value={q} onChange={(e) => setQ(e.target.value)} autoFocus={!touch} /></label>
        )}

        {!st && !err && (
          <div className="ctx-list" aria-busy="true" aria-label="Reading the kubeconfigs">
            {[0, 1, 2].map((i) => (
              <div key={i} className="ctx-row"><div className="ctx-main"><span className="ctx-avatar" />
                <div className="ctx-text"><span className="skel" style={{ width: 160, height: 12 }} /><span className="skel" style={{ width: 260, marginTop: 6 }} /></div></div></div>
            ))}
          </div>
        )}
        {st && st.sources.length === 0 && (
          <div className="empty"><span className="empty-icon"><Icon name="key" size={22} /></span><div className="empty-title">No kubeconfig yet</div>
            <div className="muted small">{web ? 'Your account holds none. Add one below: it is sealed in this browser before it goes to the server.'
              : <>Thatch reads <span className="mono">KUBECONFIG</span>, or <span className="mono">~/.kube/config</span>. Add one below.</>}</div></div>
        )}

        <div className="sources">
          {groups.map(({ source: s, contexts }) => (
            <section key={s.id} className="source">
              <div className="source-head">
                <Icon name={SOURCE_ICON[s.kind] || 'folder'} size={14} />
                <span className="source-label" title={s.path || s.label}>{s.label}</span>
                <span className="chip">{SOURCE_KIND[s.kind] || s.kind}</span>
                {sourceNote(s) && <span className="small muted">{sourceNote(s)}</span>}
                <span className="spacer" />
                <span className="source-count">{s.contexts} context{s.contexts === 1 ? '' : 's'}</span>
                {(s.kind === 'file' || s.kind === 'pasted') && account && account.state === 'ready' && thatch.account.upload && (
                  <button className="ghost small" title="Put this kubeconfig into your account: sealed with its key, for your other devices and the browser"
                    onClick={() => act(() => thatch.account.upload(s.id))}><Icon name="user" size={13} /><span className="btn-text"> Into the account</span></button>
                )}
                {(s.kind === 'file' || s.kind === 'pasted' || s.kind === 'linked') && (
                  <ArmButton className="ghost small danger" armedText="Remove it?" title="Remove this kubeconfig from Thatch (the file stays)"
                    onClick={() => act(() => thatch.removeSource(s.id))}><Icon name="x" size={13} /></ArmButton>
                )}
                {s.kind === 'account' && (
                  <ArmButton className="ghost small danger" armedText="Delete it from the account?" title="Delete this kubeconfig from your account, on every device"
                    onClick={() => act(() => thatch.removeSource(s.id))}><Icon name="x" size={13} /></ArmButton>
                )}
              </div>
              {s.error && <div className="errbox small"><Icon name="alert" size={14} /><span>{s.error}</span></div>}
              {contexts.length > 0 && (
                <div className="ctx-list">
                  {contexts.map((c) => (
                    <React.Fragment key={c.name}>
                      <ContextRow c={c} current={st.current === c.name} act={act} />
                      {linkedOf(st, c.name).map((l) => <ContextRow key={l.name} c={l} act={act} nested />)}
                    </React.Fragment>
                  ))}
                </div>
              )}
            </section>
          ))}
        </div>

        <AddKubeconfig act={act} over={over} />
      </div>
    </div>
  );
}

function ContextRow({ c, current, act, nested = false }) {
  const [prefs, setPrefs] = useState(false);
  const open = (e, newWindow = newWindowKey(e)) => act(() => openContext(c.name, newWindow));
  const l = c.linked;
  return (
    <div className={'ctx-row' + (nested ? ' ctx-linked' : '')} style={c.color ? { '--ctx': c.color } : undefined}>
      <div className="ctx-main" role="button" tabIndex={0} onClick={open} onKeyDown={(e) => e.key === 'Enter' && open(e)}
        title={`Open ${c.name}; Ctrl or ⌘ for ${NEW_WINDOW}`}>
        <span className={'ctx-avatar' + (c.color ? ' colored' : '')} aria-hidden="true">{initial(c.name)}</span>
        <div className="ctx-text">
          <div className="ctx-name">
            <b>{c.name}</b>
            {current && <span className="chip">current</span>}
            {l && l.badge && <span className={'chip role role-' + l.badge.replace(/[^a-z]/gi, '')}>{l.badge}</span>}
            {c.readOnly && <span className="chip ro"><Icon name="lock" size={10} /> read-only</span>}
            {c.exec && <span className="chip exec" title={c.oidcIssuer ? `Signs in at ${hostOf(c.oidcIssuer)}, as kubelogin does` : `Its user runs an exec plugin to sign in: ${c.execCommand || 'a command'}`}>
              <Icon name="terminal" size={10} /> {c.execCommand || 'exec'}</span>}
            {c.unavailable && <span className="chip desk" title={`${c.unavailable} It opens in the desktop app.`}><Icon name="monitor" size={10} /> desktop app</span>}
          </div>
          <div className="ctx-facts small muted">
            {l
              ? <span title={`Its credentials come through ${l.from}, from ${l.plugin}`}><Icon name="link" size={11} /> through {l.from}</span>
              : <span title={c.server}><Icon name="server" size={11} /> {hostOf(c.server)}</span>}
            {l ? (c.server && <span title={c.server}><Icon name="server" size={11} /> {hostOf(c.server)}</span>) : <span><Icon name="users" size={11} /> {c.user}</span>}
            {c.namespace && <span><Icon name="building" size={11} /> {c.namespace}</span>}
          </div>
        </div>
      </div>
      <div className="ctx-acts">
        <button className={'ghost icon-btn' + (prefs ? ' on' : '')} title="Preferences" aria-label="Preferences" onClick={() => setPrefs(!prefs)}><Icon name="settings" size={14} /></button>
        <button className="ghost icon-btn" title={`Open ${c.name} in ${NEW_WINDOW}`} aria-label={`Open in ${NEW_WINDOW}`} onClick={(e) => open(e, true)}><Icon name="external" size={14} /></button>
        {l && (
          <ArmButton className="ghost icon-btn danger" armedText="Remove?" title={`Remove ${c.name} from Thatch`}
            onClick={() => act(() => thatch.removeSource(`linked:${l.id}`))}><Icon name="x" size={13} /></ArmButton>
        )}
        <button className="primary small open-btn" onClick={open} title={`Open ${c.name}; Ctrl or ⌘ for ${NEW_WINDOW}`}>Open <Icon name="arrowRight" size={12} /></button>
      </div>
      {prefs && (
        <div className="ctx-prefs">
          <label className="check"><input type="checkbox" checked={c.readOnly}
            onChange={(e) => act(() => thatch.setContextPrefs(c.name, { readOnly: e.target.checked }))} /> Read-only: offer no change at all</label>
          <div className="swatches">
            <span className="muted small">Colour</span>
            <button className={'swatch none' + (!c.color ? ' on' : '')} title="None" onClick={() => act(() => thatch.setContextPrefs(c.name, { color: null }))} />
            {COLORS.map((col) => (
              <button key={col} className={'swatch' + (c.color === col ? ' on' : '')} style={{ background: col }} title={col}
                onClick={() => act(() => thatch.setContextPrefs(c.name, { color: col }))} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function AddKubeconfig({ act, over }) {
  const [paste, setPaste] = useState(false);
  const [text, setText] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const box = useRef(null);
  // The paste box opens below the drop zone, on a phone below the fold:
  // it comes into view, its text area ready for the paste.
  useEffect(() => {
    if (!paste || !box.current) return;
    box.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    const ta = box.current.querySelector('textarea');
    if (ta) ta.focus({ preventScroll: true });
  }, [paste]);
  const add = async () => {
    setBusy(true);
    if (await act(() => thatch.addKubeconfigText(text, label.trim() || 'pasted'))) { setText(''); setLabel(''); setPaste(false); }
    setBusy(false);
  };
  return (
    <section className="add-kc">
      <div className={'drop-zone' + (over ? ' on' : '')}>
        <Icon name="plus" size={18} />
        <span className="drop-text"><b>Add a kubeconfig</b><span className="small">Drop a file here, choose one, or paste it.</span></span>
        <button className="small" onClick={() => act(() => thatch.addKubeconfigFile())}><Icon name="folder" size={13} /> Choose a file…</button>
        <button className={'small' + (paste ? ' on' : '')} onClick={() => setPaste(!paste)}><Icon name="file" size={13} /> Paste</button>
      </div>
      {web
        ? <p className="muted small fine">A kubeconfig is sealed in this browser with your account's key before it goes to the server, which cannot
          read it. When you open a context, the server gets that context's credentials for as long as it is open.</p>
        : <p className="muted small fine">Thatch keeps a file's path and reads it where it is. A pasted kubeconfig is kept encrypted with the
          system's keychain. No window ever sees a token or a key.</p>}
      {paste && (
        <div className="paste" ref={box}>
          <input placeholder="A label, e.g. staging" value={label} onChange={(e) => setLabel(e.target.value)} />
          <textarea className="mono kubeconfig" placeholder={'apiVersion: v1\nkind: Config\nclusters: …'} value={text}
            onChange={(e) => setText(e.target.value)} spellCheck={false} />
          <div className="row">
            <span className="spacer" />
            <button className="ghost" onClick={() => setPaste(false)}>Cancel</button>
            <button className="primary" disabled={busy || !text.trim()} onClick={add}>Add</button>
          </div>
        </div>
      )}
    </section>
  );
}

