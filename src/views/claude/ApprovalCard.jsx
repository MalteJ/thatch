// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// An approval card (ADR 0007, ADR 0012): what Claude proposes, waiting for
// the person. A change shows the server's dry run as a diff of the object
// before and after, with Apply, Edit and Reject; a plugin's action is
// gone through in its own dialog, with Claude's answers filled in; a
// permission the CLI asks for is allowed or denied. Nothing changes until
// the person says so here.

import React, { useMemo, useState } from 'react';
import { diff } from '../../plugin-host/diff.js';
import { Icon } from '../../Icon.jsx';
import { ArmButton } from '../../components.jsx';
import { DiffView } from '../actions/DiffView.jsx';

const OUTCOME = {
  applied: { icon: 'check', tone: 'ok', words: 'Applied' },
  rejected: { icon: 'x', tone: 'muted', words: 'Rejected' },
  done: { icon: 'check', tone: 'ok', words: 'Done' },
  allowed: { icon: 'check', tone: 'ok', words: 'Allowed' },
  'timed out': { icon: 'history', tone: 'warn', words: 'Not answered in time' },
  closed: { icon: 'x', tone: 'muted', words: 'The session ended' },
};

// cardModel is what a card shows of a pending item: its title, its diff,
// and which answers it offers.
export function cardModel(item) {
  const d = item.data || {};
  if (item.kind === 'change') {
    const df = diff(d.before || null, d.after || null, { body: d.body });
    return {
      icon: d.op === 'delete' ? 'trash' : d.op === 'create' ? 'plus' : 'layers',
      title: d.title || `${d.op} ${d.kind} ${d.name}`,
      diff: df,
      danger: d.op === 'delete',
      edit: d.op !== 'delete' && !d.secret, // a Secret's card has masks, not its values
      note: d.op === 'delete' && Array.isArray(d.finalizers) && d.finalizers.length ? `Finalizers hold it until they are done: ${d.finalizers.join(', ')}` : '',
      edited: !!d.edited,
    };
  }
  if (item.kind === 'action' || item.kind === 'flow') {
    const t = d.target || {};
    return {
      icon: item.kind === 'flow' ? 'route' : 'play',
      title: `${d.pluginName || d.plugin}: ${d.title}${t.name ? ` on ${[t.namespace, t.name].filter(Boolean).join('/')}` : ''}`,
      answers: d.answers || {},
    };
  }
  return { icon: 'shield', title: `Use ${d.tool || 'a tool'}`, input: d.input };
}

function Resolved({ outcome }) {
  const o = OUTCOME[outcome] || { icon: 'check', tone: 'muted', words: outcome };
  return <span className={`approval-outcome tone-${o.tone}`}><Icon name={o.icon} size={12} /> {o.words}</span>;
}

// ApprovalCard: item is the card; outcome, once answered; decide(decision)
// answers it; runAction(item) goes through a plugin's action or flow.
export function ApprovalCard({ item, outcome = null, decide, runAction, readOnly = false }) {
  const m = useMemo(() => cardModel(item), [item]);
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(() => JSON.stringify((item.data && item.data.body) || {}, null, 2));
  const [why, setWhy] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const open = !outcome;
  const answer = (d) => { setErr(''); setBusy(true); Promise.resolve(decide(d)).catch((e) => setErr(e.message || String(e))).finally(() => setBusy(false)); };
  const sendEdit = () => {
    let body;
    try { body = JSON.parse(text); } catch (e) { setErr(`Not JSON: ${e.message}`); return; }
    setEditing(false);
    answer({ decision: 'edit', body });
  };
  const d = item.data || {};
  return (
    <section className={'approval' + (open ? ' open' : '') + (m.danger ? ' danger-card' : '')} aria-label={m.title}>
      <div className="approval-head">
        <Icon name={m.icon} size={14} />
        <span className="strong approval-title">{m.title}</span>
        <span className="spacer" />
        {open ? <span className="chip warn">Waits for you</span> : <Resolved outcome={outcome} />}
      </div>
      {item.reason && <p className="approval-reason"><span className="muted">Claude: </span>{item.reason}</p>}
      {item.kind === 'change' && (
        <>
          {m.edited && <p className="small muted">Your edit, checked again by the server's dry run:</p>}
          {open && <DiffView diff={m.diff} title={`${d.kind} ${d.namespace ? d.namespace + '/' : ''}${d.name}`} note={m.note || 'dry run'} />}
          {editing && (
            <div className="approval-edit">
              <label className="small muted" htmlFor={`edit-${item.id}`}>{d.op === 'create' ? 'The object' : 'The merge patch'} (JSON)</label>
              <textarea id={`edit-${item.id}`} className="mono" rows={Math.min(18, text.split('\n').length + 1)} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
            </div>
          )}
        </>
      )}
      {(item.kind === 'action' || item.kind === 'flow') && open && (
        <dl className="approval-answers">
          {Object.entries(m.answers).length === 0 && <dd className="muted small">No answers given.</dd>}
          {Object.entries(m.answers).map(([k, v]) => (<React.Fragment key={k}><dt className="mono small">{k}</dt><dd className="mono small">{typeof v === 'string' ? v : JSON.stringify(v)}</dd></React.Fragment>))}
        </dl>
      )}
      {item.kind === 'permission' && open && <pre className="code approval-input">{JSON.stringify(m.input || {}, null, 2)}</pre>}
      {err && <div className="errbox"><Icon name="alert" size={14} /><span>{err}</span></div>}
      {open && (
        <div className="approval-foot">
          {item.kind === 'change' && !editing && (
            <>
              {m.danger
                ? <ArmButton className="danger" armedText="Click to delete" disabled={busy || readOnly} onClick={() => answer({ decision: 'apply' })}><Icon name="trash" size={13} /> Delete</ArmButton>
                : <button className="primary" disabled={busy || readOnly || !m.diff.lines.length} onClick={() => answer({ decision: 'apply' })}><Icon name="check" size={13} /> Apply</button>}
              {m.edit && <button disabled={busy} onClick={() => setEditing(true)}><Icon name="file" size={13} /> Edit</button>}
            </>
          )}
          {item.kind === 'change' && editing && (
            <>
              <button className="primary" disabled={busy} onClick={sendEdit}><Icon name="refresh" size={13} /> Dry run again</button>
              <button className="ghost" onClick={() => setEditing(false)}>Cancel</button>
            </>
          )}
          {(item.kind === 'action' || item.kind === 'flow') && (
            <button className="primary" disabled={busy || readOnly || !runAction} onClick={() => runAction(item)}>
              <Icon name={item.kind === 'flow' ? 'route' : 'play'} size={13} /> {item.kind === 'flow' ? 'Open the flow…' : 'Go through it…'}
            </button>
          )}
          {item.kind === 'permission' && <button className="primary" disabled={busy} onClick={() => answer({ decision: 'allow' })}><Icon name="check" size={13} /> Allow once</button>}
          <span className="spacer" />
          <input className="approval-why" placeholder="Why not (optional)" value={why} onChange={(e) => setWhy(e.target.value)} aria-label="Why not" />
          <button disabled={busy} onClick={() => answer({ decision: 'reject', message: why })}><Icon name="x" size={13} /> {item.kind === 'permission' ? 'Deny' : 'Reject'}</button>
        </div>
      )}
    </section>
  );
}
