// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Settings → Plugins, its plugin parts (ADR 0008, ADR 0010): a plugin's
// permissions in words, granted or pending; what it contributes; and the
// dialog in which the person grants what it asks for, at install and
// when an update asks for more.

import React, { useEffect, useState } from 'react';
import { perspectiveLine } from '../contributes.js';
import { Icon } from '../../Icon.jsx';
import { missing, words } from '../permissions.js';
import { ErrBox } from '../../components.jsx';

const kindName = (k) => `${k.displayName || k.kind}${k.group ? ` (${k.group})` : ''}`;

// Contributes says what a plugin brings, in short.
export function Contributes({ m }) {
  const c = (m && m.contributions) || {};
  const persp = c.perspectives || [];
  const kinds = (c.kinds || []).filter((k) => k.columns || k.layout || k.status || k.relations || k.displayName);
  const timelines = (c.kinds || []).filter((k) => k.timeline);
  const actions = c.actions || [];
  const terms = Object.keys(c.glossary || {});
  const rows = [
    persp.length > 0 && ['Perspectives', persp.map(perspectiveLine).join('; ')],
    kinds.length > 0 && ['Pages for', kinds.map(kindName).join(', ')],
    timelines.length > 0 && ['Timelines of', [...new Set(timelines.map((k) => k.displayName || k.kind))].join(', ')],
    actions.length > 0 && ['Actions', actions.map((a) => a.title).join(', ')],
    terms.length > 0 && ['Glossary', `${terms.length} term${terms.length === 1 ? '' : 's'}`],
    skillsOf(m).length > 0 && ['For Claude', `${skillsOf(m).length === 1 ? 'a skill' : `${skillsOf(m).length} skills`}: how to operate its objects, text only`],
    m && m.main && ['Code', <>its own, <span className="mono">{m.main}</span>, in a walled-off frame: no network, the cluster only through Thatch</>],
  ].filter(Boolean);
  if (!rows.length) return null;
  return (
    <dl className="kv small plugin-contrib">
      {rows.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}
    </dl>
  );
}

// skillsOf are a manifest's (or a marketplace entry's) skills for Claude.
export const skillsOf = (m) => (m && ((m.contributions && m.contributions.skills) || m.skills)) || [];

// SkillNote: a plugin brings a skill for Claude (Thatch 0.4): text that
// tells Claude how to operate its objects, never a permission.
function SkillNote({ skills }) {
  if (!skills || !skills.length) return null;
  return (
    <li className="note" title="Text only: how to operate its objects. It reads and changes nothing by itself.">
      <Icon name="book" size={12} /> <span className="perms-what">brings a skill for Claude{skills.length > 1 ? ` (${skills.map((s) => s.id).join(', ')})` : ''}</span>
    </li>
  );
}

// Permissions lists what a plugin declares, each granted or pending; with
// marks false, only what it declares (a plugin never granted anything).
// skills: its skills for Claude, noted below them.
export function Permissions({ declared, granted, marks = true, skills = [] }) {
  const all = words(declared);
  const pend = new Set(missing(granted, declared));
  if (!all.length) {
    return (
      <>
        <p className="small muted">It asks for no permission: it only shows what Thatch reads anyway.</p>
        {skills.length > 0 && <ul className="perms"><SkillNote skills={skills} /></ul>}
      </>
    );
  }
  return (
    <ul className="perms">
      {all.map((w) => (
        <li key={w} className={!marks ? 'asked' : pend.has(w) ? 'pending' : 'granted'}>
          <Icon name={!marks ? 'arrowRight' : pend.has(w) ? 'alert' : 'check'} size={12} /> <span className="perms-what">{w}</span>
          {marks && pend.has(w) && <span className="chip">not granted</span>}
        </li>
      ))}
      <SkillNote skills={skills} />
    </ul>
  );
}

// GrantDialog asks the person to grant a plugin what it asks for: at
// install (fromFile: nobody reviewed it; fromMarket: its package checked
// against the index's SHA-256), or for an update that asks for more.
export function GrantDialog({ manifest, granted = null, fromFile = false, fromMarket = false, sha256 = '', installedVersion = null, onGrant, onCancel }) {
  const installs = fromFile || fromMarket;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onCancel(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onCancel]);
  const perms = (manifest && manifest.permissions) || {};
  const more = granted ? missing(granted, perms) : null;
  const go = async () => {
    setBusy(true);
    setErr('');
    try { await onGrant(); } catch (e) { setErr(e.message || String(e)); setBusy(false); }
  };
  return (
    <div className="dialog-back grant-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="dialog grant-dialog" role="dialog" aria-label={`Grant ${manifest.name}`}>
        <div className="dialog-head">
          <h2><Icon name="shield" size={16} /> {installedVersion && installs ? `Update ${manifest.name}?` : installs ? `Install ${manifest.name}?` : `Grant ${manifest.name}?`}</h2>
          <span className="spacer" />
          <button className="ghost icon-btn" onClick={onCancel} title="Close"><Icon name="x" size={15} /></button>
        </div>
        <div className="grant-who">
          <b>{manifest.name}</b> <span className="mono small muted">{manifest.version}</span> <span className="small muted">by {manifest.publisher}</span>
          <div className="small muted mono">{manifest.id}{installedVersion ? ` · installed: ${installedVersion}` : ''}</div>
          {manifest.description && <p className="small">{manifest.description}</p>}
        </div>
        {fromFile && <p className="small warn-text"><Icon name="alert" size={13} /> From a file: nobody reviewed it. Install it only if you trust where it comes from.</p>}
        {fromMarket && <p className="small muted grant-source"><Icon name="shield" size={13} /> From the marketplace: its package is the one its entry pins
          {sha256 ? <> (SHA-256 <span className="mono" title={sha256}>{sha256.slice(0, 16)}…</span>)</> : null}. The index is not signed yet.</p>}
        <h3 className="small">{more && more.length ? 'It asks for more than you granted:' : 'It asks to:'}</h3>
        <Permissions declared={perms} granted={granted} marks={!!granted} skills={skillsOf(manifest)} />
        <p className="small muted">Thatch holds it to these, on every request it makes; your own rights in each cluster still apply. It is active only
          in windows whose cluster serves {((manifest.activation && manifest.activation.apiGroups) || []).map((g, i) => <React.Fragment key={g}>{i > 0 && ', '}<span className="mono">{g}</span></React.Fragment>)}.</p>
        <Contributes m={manifest} />
        <ErrBox err={err} />
        <div className="dialog-foot">
          <span className="small muted">{granted && !(more && more.length) ? 'Granted already.' : 'Until you grant it, its code does not run and its actions change nothing.'}</span>
          <span className="spacer" />
          <button className="ghost" onClick={onCancel} disabled={busy}>Not now</button>
          <button className="primary" onClick={go} disabled={busy}><Icon name="check" size={14} /> {installedVersion && installs ? 'Grant and update' : installs ? 'Grant and install' : 'Grant'}</button>
        </div>
      </div>
    </div>
  );
}
