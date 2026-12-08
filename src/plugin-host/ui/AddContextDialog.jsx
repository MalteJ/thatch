// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// AddContextDialog is where the person confirms a context a plugin hands
// the window (kubeconfigs.js): a kubeconfig, for this session or kept, or
// a linked context, once. Then it offers to open it, here or in a window
// of its own. It answers the plugin as soon as the context is added.

import React, { useEffect, useState } from 'react';
import { thatch } from '../../bridge.js';
import { Icon } from '../../Icon.jsx';
import { ErrBox } from '../../components.jsx';
import { setAsker } from '../kubeconfigs.js';

const when = (ms) => {
  if (!ms) return null;
  const d = new Date(ms);
  const mins = Math.round((ms - Date.now()) / 60000);
  const rel = mins < 1 ? 'in less than a minute' : mins < 120 ? `in ${mins} min` : mins < 48 * 60 ? `in ${Math.round(mins / 60)} h` : `in ${Math.round(mins / 1440)} days`;
  return `${d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} (${rel})`;
};

function Rows({ rows }) {
  return (
    <dl className="add-ctx-rows">
      {rows.filter(([, v]) => v).map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}
    </dl>
  );
}

export function AddContextDialog() {
  const [req, setReq] = useState(null); // { request, resolve }
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [added, setAdded] = useState(null); // the context's name, once added

  useEffect(() => setAsker((request) => new Promise((resolve) => {
    setErr('');
    setAdded(null);
    setBusy(false);
    setReq({ request, resolve });
  })), []);

  useEffect(() => {
    if (!req) return undefined;
    const esc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  });

  if (!req) return null;
  const r = req.request;
  const pname = r.plugin.name || r.plugin.id;
  const answer = (v) => req.resolve(v);
  const close = () => {
    if (!added) answer(r.type === 'linked' && r.existing ? { added: false, existed: true, name: r.existing, opened: null } : { added: false });
    setReq(null);
  };
  const open = async (name, newWindow) => {
    if (r.type === 'linked' && r.existing && !added) answer({ added: false, existed: true, name, opened: newWindow ? 'window' : 'here' });
    setReq(null);
    await thatch.openContext(name, { newWindow });
  };
  const add = async (session) => {
    setBusy(true);
    setErr('');
    try {
      if (r.type === 'kubeconfig') {
        const res = await r.add(session);
        answer({ added: true, contexts: res.contexts, kept: session ? 'session' : 'kept' });
        setAdded(res.contexts[0]);
      } else {
        const res = await r.add();
        answer({ added: !res.existed, existed: !!res.existed, name: res.name });
        setAdded(res.name);
      }
    } catch (e) {
      setErr(e.message || String(e));
    }
    setBusy(false);
  };

  let title;
  let body;
  let foot;
  if (added) {
    title = <><Icon name="check" size={16} /> {added} is added</>;
    body = <p className="small">{r.type === 'linked'
      ? <>It is under <b>{r.source}</b> in the list of contexts. Thatch asks for its credentials when you open it, and keeps them in memory only.</>
      : <>It is in the list of contexts, from {pname}.</>}</p>;
    foot = (
      <>
        <span className="spacer" />
        <button className="ghost" onClick={close}>Close</button>
        <button onClick={() => open(added, true)}><Icon name="external" size={14} /> Open in a new window</button>
        <button className="primary" onClick={() => open(added, false)}><Icon name="login" size={14} /> Open</button>
      </>
    );
  } else if (r.type === 'kubeconfig') {
    const c = r.described.contexts[0];
    title = <><Icon name="key" size={16} /> Add a kubeconfig from {pname}?</>;
    body = (
      <>
        <p>The plugin <b>{pname}</b> wants to add a kubeconfig for the cluster <b>{r.name}</b>.</p>
        <Rows rows={[
          ['Context', <span className="mono">{c.name}{c.renamedFrom ? <span className="muted"> (its name {c.renamedFrom} is taken)</span> : null}</span>],
          ['Server', <span className="mono">{c.server || '—'}</span>],
          ['User', <span className="mono">{c.user || '—'}</span>],
          ['Namespace', c.namespace && <span className="mono">{c.namespace}</span>],
          ['Valid until', when(r.validUntil) || 'not known'],
          ['More contexts', r.described.contexts.length > 1 && r.described.contexts.slice(1).map((x) => x.name).join(', ')],
        ]} />
        {c.insecure && <p className="small warn-text"><Icon name="alert" size={13} /> It does not check the server&apos;s certificate (insecure-skip-tls-verify).</p>}
        <p className="small muted">For this session, it is gone when Thatch quits{r.validUntil ? ', or when it ends' : ''}. Kept, it is kept encrypted, as a pasted kubeconfig, until you remove it.</p>
      </>
    );
    foot = (
      <>
        <span className="spacer" />
        <button className="ghost" onClick={close} disabled={busy}>Cancel</button>
        <button onClick={() => add(false)} disabled={busy}><Icon name="lock" size={14} /> Keep it</button>
        <button className="primary" onClick={() => add(true)} disabled={busy}><Icon name="plus" size={14} /> Add for this session</button>
      </>
    );
  } else if (r.existing) {
    title = <><Icon name="link" size={16} /> Open {r.existing}?</>;
    body = <p>The plugin <b>{pname}</b> wants to open <b>{r.existing}</b>{r.badge ? <> with the role <b>{r.badge}</b></> : null}, which gets its credentials through <b>{r.source}</b>.</p>;
    foot = (
      <>
        <span className="spacer" />
        <button className="ghost" onClick={close}>Cancel</button>
        <button onClick={() => open(r.existing, true)}><Icon name="external" size={14} /> Open in a new window</button>
        <button className="primary" onClick={() => open(r.existing, false)}><Icon name="login" size={14} /> Open</button>
      </>
    );
  } else {
    title = <><Icon name="link" size={16} /> Add a linked context from {pname}?</>;
    body = (
      <>
        <p>The plugin <b>{pname}</b> wants to add the context <b>{r.name}</b>{r.badge ? <> with the role <b>{r.badge}</b></> : null}, whose credentials
          come through <b>{r.source}</b>.</p>
        <Rows rows={[
          ['Source', <span className="mono">{r.source}</span>],
          ['Target', <span className="mono">{r.name}</span>],
          ['Role', r.badge && <span className="chip">{r.badge}</span>],
          ['Request', <span className="mono small">POST {r.path}</span>],
        ]} />
        <p className="small muted">Thatch keeps only this request. When you open the context, it makes it with {r.source}&apos;s own login and keeps the
          kubeconfig it answers in memory only, asking again before it ends. When {r.source}&apos;s login ends, so does this context&apos;s.</p>
      </>
    );
    foot = (
      <>
        <span className="spacer" />
        <button className="ghost" onClick={close} disabled={busy}>Cancel</button>
        <button className="primary" onClick={() => add()} disabled={busy}><Icon name="plus" size={14} /> Add</button>
      </>
    );
  }
  return (
    <div className="dialog-back" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="dialog add-ctx-dialog" role="dialog" aria-label="Add a context">
        <div className="dialog-head">
          <h2>{title}</h2>
          <span className="spacer" />
          <button className="ghost icon-btn" onClick={close} title="Close"><Icon name="x" size={15} /></button>
        </div>
        {body}
        <ErrBox err={err} />
        <div className="dialog-foot">{foot}</div>
      </div>
    </div>
  );
}
