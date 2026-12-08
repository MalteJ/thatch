// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The Claude Agent panel (ADR 0012), docked on the right of a context's
// window, Ctrl/Cmd-J: the conversation of the window's one session, with
// Claude's tool calls as compact rows, its proposals as cards to apply or
// reject, what the session cost, its audit log, and the way to use the
// same tools from the person's own terminal.

import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { thatch } from '../../bridge.js';
import { Icon } from '../../Icon.jsx';
import './claude.css';
import { CopyBtn, Dot, ErrBox, Tabs } from '../../components.jsx';
import { kube, pathOf } from '../../kube.js';
import { declared, offered } from '../../plugin-host/declared.js';
import { perspectivesOf, perspectivePath } from '../../plugin-host/perspectives.js';
import { ActionFlow } from '../actions/ActionFlow.jsx';
import { useCluster } from '../cluster.jsx';
import { MOD } from '../CommandPalette.jsx';
import { ApprovalCard } from './ApprovalCard.jsx';
import { SetupDialog } from './SetupDialog.jsx';
import { Text } from './Text.jsx';
import { EVENT } from './dock.js';
import { initial, reduce, summary, toolLabel, usageLine } from './stream.js';


const STATE_WORDS = { starting: 'Starting…', ready: 'Ready', busy: 'Working…', stopped: 'Stopped', error: 'Stopped by an error', idle: 'Not started' };
const STATE_TONE = { starting: 'wait', ready: 'ok', busy: 'busy', stopped: 'off', error: 'bad', idle: 'off' };

// ToolRow is one tool call: a line, and its input and answer when opened.
export function ToolRow({ item }) {
  const [open, setOpen] = useState(false);
  const state = !item.done ? 'running' : item.isError ? 'error' : 'done';
  return (
    <div className={`tool-row ${state}`}>
      <button className="tool-row-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
        <span className="tool-row-state" aria-label={state}>{state === 'running' ? <span className="spinner" /> : <Icon name={state === 'error' ? 'alert' : 'check'} size={12} />}</span>
        <span className="mono tool-row-name">{toolLabel(item.name)}</span>
        <span className="mono tool-row-sum">{summary(item.name, item.input)}</span>
      </button>
      {open && (
        <div className="tool-row-body">
          <div className="small muted">Input</div>
          <pre className="code">{JSON.stringify(item.input, null, 2)}</pre>
          {item.done && (
            <>
              <div className="small muted">{item.isError ? 'Answer (an error)' : 'Answer'}</div>
              <pre className="code">{item.result && item.result.length > 6000 ? item.result.slice(0, 6000) + '\n…' : item.result}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Audit({ entries }) {
  if (!entries.length) return <p className="muted small claude-pad">No tool was called in this session yet.</p>;
  return (
    <ol className="claude-audit">
      {entries.slice().reverse().map((e) => (
        <li key={e.seq} className={e.isError ? 'error' : ''}>
          <div className="row">
            <span className="mono small">{new Date(e.at).toLocaleTimeString()}</span>
            <span className="mono strong">{e.tool}</span>
            <span className="spacer" />
            <span className="small muted">{e.ms} ms</span>
            {e.isError && <Icon name="alert" size={12} />}
          </div>
          <div className="mono small muted break">{JSON.stringify(e.params)}</div>
          <div className="mono small break">{e.result}</div>
        </li>
      ))}
    </ol>
  );
}

// Terminal: the command that gives the person's own Claude Code this
// window's tools, and the plugins' skills for it.
function Terminal({ info }) {
  const [t, setT] = useState(null);
  const [err, setErr] = useState('');
  const [plan, setPlan] = useState(null);
  const [wrote, setWrote] = useState(null);
  const run = (p) => { setErr(''); return Promise.resolve(p).catch((e) => setErr(e.message || String(e))); };
  const skills = (info && info.skills) || [];
  return (
    <div className="claude-pad claude-terminal">
      <p className="strong">Use from your terminal</p>
      <p className="small">Your own Claude Code can use this window's tools too: run this command, and <span className="mono">{t ? t.name : 'thatch-…'}</span> is among its MCP servers while this session runs. It reaches only this window's context; every change it proposes still waits for your Apply here.</p>
      <ErrBox err={err} onClose={() => setErr('')} />
      {t
        ? (
          <>
            <div className="claude-cmd"><code className="mono">{t.command}</code><CopyBtn text={t.command} title="Copy the command" /></div>
            <p className="small muted">The token is this session's: it ends with the session, or now:</p>
            <button className="small" onClick={() => run(thatch.agent.terminalRevoke().then(() => setT(null)))}><Icon name="x" size={12} /> Revoke the token</button>
          </>
        )
        : <button onClick={() => run(thatch.agent.terminal().then(setT))}><Icon name="terminal" size={13} /> Show the command</button>}
      {skills.length > 0 && (
        <>
          <p className="strong">The plugins' skills</p>
          <p className="small">This session loads {skills.map((s) => s.name).join(', ')} from its plugins. Your own Claude Code does not have them; you can export them to a folder, or install them for it.</p>
          <div className="row">
            <button className="small" onClick={() => run(thatch.agent.exportSkills().then((w) => w && setWrote(w)))}><Icon name="download" size={12} /> Export to a folder…</button>
            <button className="small" onClick={() => run(thatch.agent.skills().then(setPlan))}><Icon name="book" size={12} /> Install for Claude Code…</button>
          </div>
          {plan && (
            <div className="claude-confirm" role="alertdialog" aria-label="Install the skills">
              <p className="small">Thatch would write these files into <span className="mono">{plan.root}</span>{plan.files.some((f) => f.exists) ? '; those marked exist and are replaced' : ''}:</p>
              <ul className="mono small">{plan.files.map((f) => <li key={f.path}>{f.path}{f.exists ? ' (replaced)' : ''}</li>)}</ul>
              <div className="row">
                <button className="primary small" onClick={() => run(thatch.agent.installSkills({ confirmed: true }).then((w) => { setPlan(null); setWrote(w); }))}>Write {plan.files.length} files</button>
                <button className="small ghost" onClick={() => setPlan(null)}>Cancel</button>
              </div>
            </div>
          )}
          {wrote && <p className="small ok-text"><Icon name="check" size={12} /> Wrote {wrote.length} files.</p>}
        </>
      )}
    </div>
  );
}

// ClaudePanel: onClose hides it; ask, a question to send once it runs.
export function ClaudePanel({ onClose, ask = null, onAsked }) {
  const { context, info: ctxInfo, ns, plugins, kinds, navigate } = useCluster();
  const [s, dispatch] = useReducer(reduce, undefined, initial);
  const [st, setSt] = useState(null); // agent.status()
  const [err, setErr] = useState('');
  const [text, setText] = useState('');
  const [tab, setTab] = useState('chat');
  const [setup, setSetup] = useState(false);
  const [acting, setActing] = useState(null); // { id, action, kind, obj, ns }
  const started = useRef(false);
  const bottom = useRef(null);
  const input = useRef(null);

  // The session says it too: the backend's word is the one that holds.
  const readOnly = !!((ctxInfo && ctxInfo.readOnly) || (s.info && s.info.readOnly));
  const hooked = st && st.claude && (st.mode === 'apiKey' ? st.hasKey : st.mode === 'cloud' ? !!st.cloud : false);
  const load = useCallback(() => thatch.agent.status().then(setSt, (e) => setErr(e.message || String(e))), []);
  useEffect(() => { load(); }, [load]);

  const start = useCallback((resume = false) => {
    setErr('');
    started.current = true;
    return thatch.agent.start({ namespace: ns || null, resume }, (e) => dispatch(e))
      .then((i) => dispatch({ type: 'info', info: i }), (e) => { started.current = false; setErr(e.message || String(e)); throw e; });
  }, [ns]);
  useEffect(() => { if (hooked && !started.current) start().catch(() => {}); }, [hooked, start]);

  const send = useCallback(async (words) => {
    const t = String(words || '').trim();
    if (!t) return;
    setErr('');
    try {
      if (!started.current || s.status === 'stopped' || s.status === 'error') await start(s.status === 'stopped');
      await thatch.agent.send(t);
      setText('');
    } catch (e) { setErr(e.message || String(e)); }
  }, [s.status, start]);

  // A question from a button: sent once the session is there.
  useEffect(() => {
    if (!ask || !hooked) return;
    setTab('chat');
    send(ask);
    if (onAsked) onAsked();
  }, [ask, hooked]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { if (bottom.current && bottom.current.scrollIntoView) bottom.current.scrollIntoView({ block: 'end' }); }, [s.items.length, s.items[s.items.length - 1]]);
  useEffect(() => { if (input.current) input.current.focus(); }, []);

  const decide = (id) => (d) => thatch.agent.decide(id, d);
  // A plugin's action: gone through in the card, with Claude's answers.
  const runAction = async (item) => {
    const d = item.data || {};
    setErr('');
    if (item.kind === 'flow') {
      const p = perspectivesOf(plugins).find((x) => x.plugin.id === d.plugin && !x.disabled);
      if (!p) { setErr(`No perspective of ${d.pluginName || d.plugin} shows its flows here.`); return; }
      navigate(perspectivePath(p.key, 'flow', d.id));
      await thatch.agent.decide(item.id, { decision: 'done', result: 'Thatch opened the flow\'s page; the person goes through it there.' });
      return;
    }
    const action = declared(plugins, kinds).actions.find((a) => a.key === `${d.plugin}/${d.id}`);
    if (!action) { setErr(`The action ${d.id} of ${d.plugin} is not here.`); return; }
    let kind = null;
    let obj = null;
    const t = d.target || {};
    if (t.name) {
      kind = kinds.find((k) => (action.kinds || []).some((x) => (x.group || '') === k.group && x.kind === k.kind) && (!t.kind || t.kind === k.kind));
      if (!kind) { setErr(`This cluster serves no ${t.kind || 'kind'} the action works on.`); return; }
      try { obj = await kube.get(pathOf(kind, t.namespace || '', t.name)); } catch (e) { setErr(`${t.kind} ${t.name}: ${e.message}`); return; }
    }
    if (!offered(action, obj, { readOnly })) { setErr(`${action.title} is not offered for ${t.name || 'this'} now.`); return; }
    setActing({ id: item.id, action, kind, obj, ns: t.namespace || ns || '' });
  };
  const actingCard = (item) => (acting && acting.id === item.id ? (
    <ActionFlow action={acting.action} kind={acting.kind} obj={acting.obj} ns={acting.ns}
      embed={{
        answers: (item.data && item.data.answers) || {},
        onDone: ({ result }) => { setActing(null); thatch.agent.decide(item.id, { decision: 'done', result: result ?? null }); },
        onCancel: () => { setActing(null); thatch.agent.decide(item.id, { decision: 'reject', message: 'The person closed the action before its end.' }); },
      }} />
  ) : null);

  const info = s.info;
  const usage = usageLine(s);
  const pendingCount = Object.keys(s.pending).length;
  const tabs = [
    { key: 'chat', label: 'Conversation', icon: 'message', badge: pendingCount || undefined },
    { key: 'audit', label: 'Activity', icon: 'history', badge: s.audit.length || undefined },
    { key: 'terminal', label: 'Terminal', icon: 'terminal' },
  ];

  return (
    <aside className="claude-panel" aria-label="Claude Agent">
      <div className="claude-head">
        <Icon name="message" size={15} />
        <span className="strong">Claude Agent</span>
        <span className="tab-badge" title="A preview: it may change, and it has had little use against a real Claude yet">Preview</span>
        <Dot tone={pendingCount ? 'warn' : STATE_TONE[s.status] || 'off'} title={STATE_WORDS[s.status]} />
        <span className="small muted">{pendingCount ? 'Waits for you' : STATE_WORDS[s.status] || s.status}</span>
        <span className="spacer" />
        {(s.status === 'ready' || s.status === 'busy' || s.status === 'starting') && <button className="ghost icon-btn" title="Stop the session" aria-label="Stop the session" onClick={() => thatch.agent.stop().catch((e) => setErr(e.message || String(e)))}><Icon name="pause" size={13} /></button>}
        <button className="ghost icon-btn" title="Hook up Claude" aria-label="Hook up Claude" onClick={() => setSetup(true)}><Icon name="settings" size={14} /></button>
        <button className="ghost icon-btn" title={`Close (${MOD}+J)`} aria-label="Close" onClick={onClose}><Icon name="x" size={14} /></button>
      </div>
      <div className="claude-sub small">
        <span className="mono" title="The session reaches this context only">{context}</span>
        {info && info.namespace && <span className="muted"> · {info.namespace}</span>}
        {readOnly && <span className="chip ro"><Icon name="lock" size={10} /> read-only: no changes</span>}
        {info && !readOnly && !info.writes && <span className="chip ro">proposes no changes</span>}
        {info && info.credentials && <span className="chip" title="How Claude signs in">{info.credentials.kind === 'apiKey' ? 'API key' : info.credentials.label || 'cloud'}</span>}
        {info && (info.skills || []).map((k) => <span key={k.name} className="chip" title={`Skill of ${k.plugin}: ${k.description || ''}`}><Icon name="book" size={10} /> {k.name}</span>)}
      </div>
      <Tabs tabs={tabs} active={tab} onSelect={setTab} />
      <ErrBox err={err} onClose={() => setErr('')} />

      {tab === 'chat' && (
        <div className="claude-body">
          {st && !hooked && (
            <div className="claude-pad">
              <p className="strong">Claude is not hooked up yet</p>
              <p className="small">{st.claude ? 'Give Thatch an Anthropic API key, or use a cloud provider your environment sets up.' : st.missing}</p>
              <button className="primary" onClick={() => setSetup(true)}><Icon name="key" size={13} /> Hook up Claude…</button>
            </div>
          )}
          {hooked && s.items.length === 0 && s.status !== 'starting' && (
            <div className="claude-pad claude-empty">
              <p>Ask about what you see in <span className="mono">{context}</span>: why something fails, what an object is for, what changed. Claude reads through Thatch, with your rights{readOnly ? '; this context is read-only, so it proposes nothing' : ', and every change it proposes waits for you'}.</p>
              {s.status === 'stopped' && <button className="small" onClick={() => start(true).catch(() => {})}><Icon name="history" size={12} /> Resume the last session</button>}
            </div>
          )}
          {s.items.map((it) => {
            if (it.kind === 'user') return <div key={it.key} className="claude-user">{it.text}</div>;
            if (it.kind === 'text') return <div key={it.key} className={'claude-text' + (it.streaming ? ' streaming' : '') + (it.error ? ' error' : '')}><Text text={it.text} /></div>;
            if (it.kind === 'tool') return <ToolRow key={it.key} item={it} />;
            if (it.kind === 'notice') return <p key={it.key} className={`claude-notice tone-${it.tone}`}>{it.text}</p>;
            if (it.kind === 'approval') {
              const card = s.pending[it.id] || (s.resolved[it.id] && s.resolved[it.id].card);
              if (!card) return null;
              return (
                <div key={it.key}>
                  <ApprovalCard item={card} outcome={s.resolved[it.id] ? s.resolved[it.id].outcome : null} decide={decide(it.id)} runAction={runAction} readOnly={readOnly} />
                  {actingCard(card)}
                </div>
              );
            }
            return null;
          })}
          <div ref={bottom} />
        </div>
      )}
      {tab === 'audit' && <div className="claude-body"><Audit entries={s.audit} /></div>}
      {tab === 'terminal' && <div className="claude-body"><Terminal info={info} /></div>}

      <form className="claude-input" onSubmit={(e) => { e.preventDefault(); send(text); }}>
        <textarea ref={input} rows={2} value={text} placeholder={hooked ? 'Ask Claude about this cluster…' : 'Hook up Claude first'} disabled={!hooked}
          aria-label="Message to Claude"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(text); } }} />
        <div className="row">
          <span className="small muted claude-usage" title="What the CLI reported for this session">{usage}</span>
          <span className="spacer" />
          <button className="primary small" type="submit" disabled={!hooked || !text.trim() || s.status === 'busy'}><Icon name="arrowRight" size={12} /> Send</button>
        </div>
      </form>
      {setup && <SetupDialog onClose={() => { setSetup(false); load(); }} />}
    </aside>
  );
}

// ClaudeDock is the panel's place in a context's window: it opens and
// closes on Ctrl/Cmd-J and on openClaude (dock.js), and keeps the
// conversation while it is hidden.
export function ClaudeDock() {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [ask, setAsk] = useState(null);
  const [setup, setSetup] = useState(false);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === 'j' || e.key === 'J')) {
        e.preventDefault();
        setOpen((o) => !o);
        setMounted(true);
      }
    };
    const onEvent = (e) => {
      const d = e.detail || {};
      if (d.setup) { setSetup(true); return; }
      setMounted(true);
      if (d.toggle) setOpen((o) => !o); else setOpen(true);
      if (d.ask) setAsk(d.ask);
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener(EVENT, onEvent);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener(EVENT, onEvent); };
  }, []);
  const panel = useMemo(() => (mounted ? (
    <div className={'claude-dock' + (open ? ' open' : '')} hidden={!open}>
      <ClaudePanel onClose={() => setOpen(false)} ask={ask} onAsked={() => setAsk(null)} />
    </div>
  ) : null), [mounted, open, ask]);
  return (
    <>
      {panel}
      {setup && <SetupDialog onClose={() => setSetup(false)} onOpenPanel={() => { setMounted(true); setOpen(true); }} />}
    </>
  );
}
