// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// "Hook up Claude" (ADR 0012): the setup, from Settings and from the user
// menu. It says what the feature does, that it needs an API key or a cloud
// provider and not a claude.ai subscription, keeps the key in the
// system's keychain, checks it, and lets the person choose, per context,
// whether Claude may propose changes and which built-in tools it may use.

import React, { useCallback, useEffect, useState } from 'react';
import { thatch } from '../../bridge.js';
import { Icon } from '../../Icon.jsx';
import './claude.css';
import { ErrBox } from '../../components.jsx';

export const TERMS_QUOTE = 'Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK.';
export const TERMS_URL = 'https://code.claude.com/docs/en/agent-sdk/overview';
export const KEYS_URL = 'https://platform.claude.com';

// SubscriptionNote is the note about API keys and subscriptions, in the
// setup and in the panel's settings.
export function SubscriptionNote() {
  return (
    <div className="claude-note" role="note">
      <Icon name="key" size={15} />
      <div>
        <p className="strong">An API key or a cloud provider, not a Claude subscription</p>
        <p>Anthropic's terms say that software from third parties, such as Thatch, uses an API key from the Claude Console, or Amazon Bedrock, Google Cloud's Vertex AI or Microsoft Foundry, and not a claude.ai login:</p>
        <blockquote>“{TERMS_QUOTE}”</blockquote>
        <p>So Thatch starts Claude only with the credentials you give here, and never with a claude.ai login your CLI may have. Its use is billed to that API account or cloud.
          {' '}<a href={TERMS_URL} onClick={(e) => { e.preventDefault(); thatch.openExternal(TERMS_URL); }}>Anthropic's note</a></p>
      </div>
    </div>
  );
}

export function SetupDialog({ onClose, onOpenPanel = null }) {
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [check, setCheck] = useState(null); // { ok, message } | 'checking'
  const [model, setModel] = useState('');
  const load = useCallback(() => thatch.agent.status().then((s) => { setSt(s); setModel((s.settings && s.settings.model) || ''); }, (e) => setErr(e.message || String(e))), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  const run = (p) => { setErr(''); return Promise.resolve(p).then(load, (e) => setErr(e.message || String(e))); };
  const mode = st && st.mode;
  const ctx = st && st.context;
  const choice = (ctx && ctx.choice) || { writes: true, builtin: [] };
  const setChoice = (c) => run(thatch.agent.setSettings({ context: ctx.name, choice: { ...choice, ...c } }));
  const doCheck = () => { setCheck('checking'); thatch.agent.check().then(setCheck, (e) => setCheck({ ok: false, message: e.message || String(e) })); };
  const ready = !!st && !!st.claude && (mode === 'apiKey' ? st.hasKey : mode === 'cloud' ? !!st.cloud : false);

  return (
    <div className="dialog-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog claude-setup" role="dialog" aria-label="Hook up Claude">
        <div className="dialog-head">
          <h2><Icon name="message" size={16} /> Hook up Claude <span className="tab-badge">Preview</span></h2>
          <span className="spacer" />
          <button className="ghost icon-btn" onClick={onClose} title="Close" aria-label="Close"><Icon name="x" size={15} /></button>
        </div>
        <p>The <b>Claude Agent</b> helps you understand and operate the cluster of a window. It reads what the window's context lets you read, through Thatch's tools, with your rights. When it proposes a change, Thatch checks it with a dry run and shows you the diff; nothing changes until you apply it. It never sees a Secret's values, and it reaches no other cluster.</p>
        <ErrBox err={err} onClose={() => setErr('')} />
        {!st ? <p className="muted">Reading…</p> : (
          <>
            <div className="claude-cli">
              <Icon name="terminal" size={14} />
              {st.claude
                ? <span>Uses your installed Claude Code CLI: <span className="mono">{st.claude.path}</span>{st.claude.version ? <span className="muted"> ({st.claude.version})</span> : <span className="danger"> ({st.claude.error})</span>}</span>
                : <span className="danger">{st.missing} <a href={st.installUrl} onClick={(e) => { e.preventDefault(); thatch.openExternal(st.installUrl); }}>How to install it</a></span>}
            </div>

            <SubscriptionNote />

            <fieldset className="claude-modes">
              <legend className="strong">Sign in with</legend>
              <label className="claude-mode">
                <input type="radio" name="claude-mode" checked={mode !== 'cloud'} onChange={() => run(thatch.agent.setSettings({ mode: 'apiKey' }))} />
                <span><b>An Anthropic API key</b><br /><span className="small muted">Kept in your system's keychain{st.encryption ? '' : ' (none is available here: Thatch cannot keep a key)'}. Create one in the <a href={KEYS_URL} onClick={(e) => { e.preventDefault(); thatch.openExternal(KEYS_URL); }}>Claude Console</a>.</span></span>
              </label>
              {mode !== 'cloud' && (
                <div className="claude-key">
                  {st.hasKey && !replacing
                    ? (
                      <div className="row">
                        <span className="chip"><Icon name="lock" size={11} /> A key is kept in the keychain</span>
                        <button className="small" onClick={() => setReplacing(true)}>Replace</button>
                        <button className="small ghost danger" onClick={() => run(thatch.agent.forgetKey())}>Forget it</button>
                      </div>
                    )
                    : (
                      <form className="row" onSubmit={(e) => { e.preventDefault(); run(thatch.agent.setKey(key).then(() => { setKey(''); setReplacing(false); })); }}>
                        <input type="password" autoComplete="off" spellCheck={false} placeholder="sk-ant-…" value={key} onChange={(e) => setKey(e.target.value)} aria-label="API key" className="mono grow" />
                        <button className="primary" type="submit" disabled={!key.trim() || !st.encryption}>Keep in the keychain</button>
                      </form>
                    )}
                </div>
              )}
              <label className={'claude-mode' + (st.cloud ? '' : ' off')}>
                <input type="radio" name="claude-mode" disabled={!st.cloud} checked={mode === 'cloud'} onChange={() => run(thatch.agent.setSettings({ mode: 'cloud', provider: st.cloud.provider }))} />
                <span><b>A cloud provider from my environment</b><br />
                  <span className="small muted">{st.cloud ? `${st.cloud.label}, as your login shell's environment sets it up.` : 'None is set up in your login shell: set CLAUDE_CODE_USE_BEDROCK, CLAUDE_CODE_USE_VERTEX or CLAUDE_CODE_USE_FOUNDRY and its credentials, then open this again.'}</span></span>
              </label>
            </fieldset>

            <div className="row claude-check">
              <button disabled={!ready || check === 'checking'} onClick={doCheck}><Icon name="shield" size={13} /> Check</button>
              {check === 'checking' && <span className="muted small">Checking…</span>}
              {check && check !== 'checking' && <span className={'small ' + (check.ok ? 'ok-text' : 'danger')}><Icon name={check.ok ? 'check' : 'alert'} size={12} /> {check.message}</span>}
              <span className="spacer" />
              <label className="small muted" htmlFor="claude-model">Model</label>
              <input id="claude-model" className="claude-model" placeholder="the CLI's default" value={model} onChange={(e) => setModel(e.target.value)} onBlur={() => run(thatch.agent.setSettings({ model }))} />
            </div>

            {ctx && (
              <fieldset className="claude-ctx">
                <legend className="strong">In {ctx.name}</legend>
                {ctx.readOnly
                  ? <p className="small"><span className="chip ro"><Icon name="lock" size={10} /> read-only</span> You marked this context read-only: Claude can read it, and proposes nothing.</p>
                  : (
                    <label className="check-item">
                      <input type="checkbox" checked={choice.writes} onChange={(e) => setChoice({ writes: e.target.checked })} />
                      <span>Claude may propose changes <span className="muted small">(each one waits for your Apply)</span></span>
                    </label>
                  )}
                <p className="small muted">Claude's own tools stay off: no shell, no files of this computer. Turn on only what you want it to have:</p>
                {(st.builtinChoices || []).map((b) => (
                  <label key={b} className="check-item">
                    <input type="checkbox" checked={choice.builtin.includes(b)} onChange={(e) => setChoice({ builtin: e.target.checked ? [...choice.builtin, b] : choice.builtin.filter((x) => x !== b) })} />
                    <span className="mono">{b}</span> <span className="muted small">{b === 'WebFetch' ? 'reads a web page; asks you each time' : 'searches the web; asks you each time'}</span>
                  </label>
                ))}
              </fieldset>
            )}
          </>
        )}
        <div className="dialog-foot">
          <span className="small muted">Changes apply to the next session.</span>
          <span className="spacer" />
          {onOpenPanel && <button className="primary" disabled={!ready} onClick={() => { onClose(); onOpenPanel(); }}><Icon name="message" size={13} /> Open the Claude Agent</button>}
          <button onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}
