// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The account (thatch-backend docs/spec.md §8): the one UI for
// thatch.account, on the desktop and in the browser. Its kubeconfigs are
// kept on the Thatch server, sealed with a key from the password, which
// never leaves this device; a forgotten password is answered by a reset
// that deletes them.
//
// - In the browser, AccountGate stands before the window: signing in,
//   signing up, unlocking, and the mails' links (/account/confirm#t=…,
//   /account/reset#t=…, whose token is posted only on a click).
// - On the desktop, AccountButton in the start window's head opens
//   AccountDialog: status, sign-in, sync, password, sessions.
// Nothing of it shows where thatch.account is not.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { thatch } from '../bridge.js';
import { Icon } from '../Icon.jsx';
import { Ago, ArmButton, Brand, ErrBox, ThemePicker, useNow } from '../components.jsx';
import { MIN_LENGTH, strength } from './password.js';

const LAST_EMAIL = 'thatch-account-email';
const web = !!thatch.web;

const lastEmail = () => { try { return localStorage.getItem(LAST_EMAIL) || ''; } catch { return ''; } };
const keepEmail = (e) => { try { localStorage.setItem(LAST_EMAIL, String(e || '').trim().toLowerCase()); } catch { /* none */ } };
// A deleted account's address is not offered again.
const forgetEmail = () => { try { localStorage.removeItem(LAST_EMAIL); } catch { /* none */ } };
const hostOf = (url) => { try { return new URL(url).host; } catch { return url || ''; } };
const tokenOf = (hash) => new URLSearchParams(String(hash || '').replace(/^#/, '')).get('t') || '';

// useAccount is the account's status, kept current; null until known.
export function useAccount() {
  const [st, setSt] = useState(null);
  useEffect(() => {
    const a = thatch.account;
    if (!a) return undefined;
    let alive = true;
    // The address goes before a sign-in form could show it again.
    const take = (s) => {
      if (!alive) return;
      if (s && s.reason === 'deleted') forgetEmail();
      setSt(s);
    };
    a.status().then(take, (e) => take({ state: 'signedOut', error: e.message || String(e), email: null, server: '' }));
    const off = a.onStatus(take);
    return () => { alive = false; off && off(); };
  }, []);
  return st;
}

// useRun runs an account call: busy while it runs, its error kept.
function useRun() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const run = useCallback(async (fn) => {
    setErr('');
    setBusy(true);
    try {
      return await fn();
    } catch (e) {
      setErr(e.message || String(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, err, setErr, run };
}

// --- parts ---------------------------------------------------------------------

function Field({ label, hint, children }) {
  return (
    <label className="field acct-field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

// Strength shows the password's estimated strength as a bar and a word.
function Strength({ password, email }) {
  const s = useMemo(() => strength(password, email), [password, email]);
  if (!password) return null;
  return (
    <div className={'pw-strength s' + s.score} aria-live="polite">
      <span className="pw-bar"><span style={{ width: `${s.score * 25}%` }} /></span>
      <span className="small">{s.score === 0 ? s.label : `Strength: ${s.label}`}</span>
    </div>
  );
}

// NewPassword is a new password typed twice, with its strength; ok says
// whether it may be used.
function NewPassword({ email, value, onChange, label = 'Password', autoFocus = false }) {
  const [a, b] = value;
  const mismatch = b && a !== b;
  return (
    <>
      <Field label={label} hint={`At least ${MIN_LENGTH} characters. A sentence of a few unusual words is good.`}>
        <input type="password" autoComplete="new-password" value={a} autoFocus={autoFocus} onChange={(e) => onChange([e.target.value, b])} />
      </Field>
      <Strength password={a} email={email} />
      <Field label={`${label}, again`}>
        <input type="password" autoComplete="new-password" value={b} aria-invalid={mismatch || undefined} onChange={(e) => onChange([a, e.target.value])} />
      </Field>
      {mismatch && <div className="small error">The two passwords differ.</div>}
    </>
  );
}

const newOk = ([a, b]) => [...a].length >= MIN_LENGTH && a === b;

// KeyWarning says once, plainly, what the password is.
function KeyWarning() {
  return (
    <div className="notice acct-key">
      <Icon name="key" size={15} />
      <span>This password is the key to your kubeconfigs: they are sealed with it before they leave this device. Nobody can bring
        them back without it, Thatch neither. If you forget it, a reset deletes everything in the account.</span>
    </div>
  );
}

// Notice is what the person should know that is not an error: why they
// were signed out, or that the server has not heard of a sign-out.
function Notice({ text }) {
  if (!text) return null;
  return <div className="notice acct-notice" role="status"><Icon name="flag" size={15} /><span>{text}</span></div>;
}

// --- the forms -----------------------------------------------------------------

export function SignIn({ onDone, toSignUp, toForgot, email: given }) {
  const [email, setEmail] = useState(given || lastEmail());
  const [pw, setPw] = useState('');
  const { busy, err, run } = useRun();
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      const s = await thatch.account.signIn(email, pw);
      keepEmail(email);
      setPw('');
      if (onDone) onDone(s);
    });
  };
  return (
    <form className="acct-form" onSubmit={submit}>
      <Field label="E-mail address"><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus={!email} required /></Field>
      <Field label="Password"><input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus={!!email} required /></Field>
      <ErrBox err={err} />
      <button className="primary acct-submit" disabled={busy || !email.trim() || !pw}>{busy ? <><span className="spinner" /> Opening the vault…</> : <>Sign in</>}</button>
      <div className="acct-links">
        {toSignUp && <button type="button" className="ghost small" onClick={toSignUp}>Create an account</button>}
        {toForgot && <button type="button" className="ghost small" onClick={toForgot}>Forgot the password?</button>}
      </div>
    </form>
  );
}

export function SignUp({ toSignIn }) {
  const [email, setEmail] = useState('');
  const [pws, setPws] = useState(['', '']);
  const [sent, setSent] = useState('');
  const { busy, err, run } = useRun();
  if (sent) {
    return (
      <div className="acct-form">
        <div className="acct-done"><Icon name="check" size={18} /><span>Check your mail. If <b>{sent}</b> can take a new account, a link to confirm it is
          on its way; it works for 24 hours.</span></div>
        {toSignIn && <button type="button" className="primary acct-submit" onClick={toSignIn}>Sign in once it is confirmed</button>}
      </div>
    );
  }
  const submit = (e) => {
    e.preventDefault();
    run(async () => {
      await thatch.account.signUp(email, pws[0]);
      keepEmail(email);
      setSent(email.trim());
      setPws(['', '']);
    });
  };
  return (
    <form className="acct-form" onSubmit={submit}>
      <Field label="E-mail address"><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus required /></Field>
      <NewPassword email={email} value={pws} onChange={setPws} />
      <KeyWarning />
      <ErrBox err={err} />
      <button className="primary acct-submit" disabled={busy || !email.trim() || !newOk(pws)}>{busy ? <><span className="spinner" /> Making the keys…</> : 'Create the account'}</button>
      {toSignIn && <div className="acct-links"><button type="button" className="ghost small" onClick={toSignIn}>I have an account</button></div>}
    </form>
  );
}

export function Forgot({ toSignIn }) {
  const [email, setEmail] = useState(lastEmail());
  const [sent, setSent] = useState('');
  const { busy, err, run } = useRun();
  if (sent) {
    return (
      <div className="acct-form">
        <div className="acct-done"><Icon name="check" size={18} /><span>If <b>{sent}</b> has an account, a mail with a link to reset it is on its way.
          The link works for 30 minutes.</span></div>
        {toSignIn && <button type="button" className="ghost acct-submit" onClick={toSignIn}><Icon name="arrowLeft" size={14} /> Back to sign-in</button>}
      </div>
    );
  }
  return (
    <form className="acct-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await thatch.account.requestReset(email); setSent(email.trim()); }); }}>
      <p className="muted">Nobody can tell you the password, or open the kubeconfigs without it. A reset gives you a new password and an
        <b> empty</b> account: everything in it is deleted.</p>
      <Field label="E-mail address"><input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus required /></Field>
      <ErrBox err={err} />
      <button className="primary acct-submit" disabled={busy || !email.trim()}>Send the reset link</button>
      {toSignIn && <div className="acct-links"><button type="button" className="ghost small" onClick={toSignIn}><Icon name="arrowLeft" size={12} /> Back to sign-in</button></div>}
    </form>
  );
}

function Unlock({ st }) {
  const [pw, setPw] = useState('');
  const { busy, err, run } = useRun();
  return (
    <form className="acct-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await thatch.account.unlock(pw); setPw(''); }); }}>
      <p className="muted">You are signed in as <b>{st.email}</b>, but {web ? 'this browser holds' : 'Thatch holds'} no key to your kubeconfigs
        now. Type your password to open them.</p>
      <Field label="Password"><input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} autoFocus required /></Field>
      <ErrBox err={err} />
      <button className="primary acct-submit" disabled={busy || !pw}>{busy ? <><span className="spinner" /> Opening the vault…</> : 'Unlock'}</button>
      <div className="acct-links"><button type="button" className="ghost small" onClick={() => run(() => thatch.account.signOut())}><Icon name="logout" size={12} /> Sign out</button></div>
    </form>
  );
}

function ChangePassword({ st, onDone }) {
  const [old, setOld] = useState('');
  const [pws, setPws] = useState(['', '']);
  const [done, setDone] = useState(false);
  const { busy, err, run } = useRun();
  if (done) return <div className="acct-done"><Icon name="check" size={16} /><span>The password is changed. Your other sessions were ended.</span></div>;
  return (
    <form className="acct-form" onSubmit={(e) => { e.preventDefault(); run(async () => { await thatch.account.changePassword(old, pws[0]); setOld(''); setPws(['', '']); setDone(true); if (onDone) onDone(); }); }}>
      <Field label="Current password"><input type="password" autoComplete="current-password" value={old} onChange={(e) => setOld(e.target.value)} autoFocus required /></Field>
      <NewPassword email={st.email} value={pws} onChange={setPws} label="New password" />
      <p className="small muted">The kubeconfigs stay as they are; the key that opens them is sealed with the new password. Your other
        sessions end.</p>
      <ErrBox err={err} />
      <button className="primary" disabled={busy || !old || !newOk(pws)}>{busy ? <><span className="spinner" /> Changing…</> : 'Change the password'}</button>
    </form>
  );
}

function Sessions() {
  const [list, setList] = useState(null);
  const now = useNow(30000);
  const { err, run } = useRun();
  const load = useCallback(() => run(async () => setList(await thatch.account.sessions())), [run]);
  useEffect(() => { load(); }, [load]);
  return (
    <div className="acct-sessions">
      <ErrBox err={err} />
      {!list && !err && <p className="muted small"><span className="spinner small" /> Reading the sessions…</p>}
      {list && (
        <ul className="plain acct-list">
          {list.map((s) => (
            <li key={s.id} className="acct-session">
              <Icon name={s.client === 'desktop' ? 'monitor' : 'globe'} size={15} />
              <div className="acct-session-text">
                <div><b>{s.device || (s.client === 'desktop' ? 'A desktop' : 'A browser')}</b>{s.current && <span className="chip on">this one</span>}</div>
                <div className="small muted">{s.client === 'desktop' ? 'Desktop' : 'Browser'} · signed in <Ago t={s.createdAt} now={now} /> · used <Ago t={s.lastUsedAt} now={now} /></div>
              </div>
              {!s.current && (
                <ArmButton className="ghost small danger" armedText="End it?" title="End this session: it is signed out"
                  onClick={() => run(async () => { await thatch.account.endSession(s.id); await load(); })}>End</ArmButton>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DeleteAccount() {
  const [pw, setPw] = useState('');
  const { busy, err, run } = useRun();
  return (
    <div className="acct-form">
      <p className="small muted">Deletes the account and every kubeconfig in it on the server, and ends every session. {web ? '' : 'The copies this desktop keeps stay here.'}</p>
      <Field label="Password"><input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} /></Field>
      <ErrBox err={err} />
      <div className="row"><ArmButton className="danger" armedText="Delete everything?" disabled={busy || !pw}
        onClick={() => run(async () => { await thatch.account.deleteAccount(pw); forgetEmail(); setPw(''); })}><Icon name="trash" size={13} /> Delete the account</ArmButton></div>
    </div>
  );
}

function ServerField({ st }) {
  const [url, setUrl] = useState(st.server || '');
  const { busy, err, run } = useRun();
  return (
    <form className="acct-form" onSubmit={(e) => { e.preventDefault(); run(() => thatch.account.setServer(url.trim())); }}>
      <Field label="Server" hint="The hosted one, or your company's own.">
        <span className="row acct-inline"><input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://cloud.thatch2000.de" />
          <button disabled={busy || !url.trim() || url.trim() === st.server}>Use it</button></span>
      </Field>
      <ErrBox err={err} />
    </form>
  );
}

// --- the dialog (both) and the button (the start window) -------------------------

const STATE_WORDS = { signedOut: 'Not signed in', locked: 'Locked', ready: 'Signed in', offline: 'The server cannot be reached' };

function Status({ st }) {
  // A sync that lands between two ticks is said as just now, not as of
  // the last tick.
  const now = Math.max(useNow(10000), Date.parse(st.lastSync) || 0);
  return (
    <div className="acct-status">
      <span className={'acct-avatar' + (st.state === 'ready' ? ' on' : '')}><Icon name={st.state === 'locked' ? 'lock' : 'user'} size={16} /></span>
      <div className="acct-status-text">
        <div className="strong break">{st.email || STATE_WORDS[st.state] || '—'}</div>
        <div className="small muted">
          {st.email ? <>{STATE_WORDS[st.state]} · </> : null}{hostOf(st.server)}
          {st.state === 'ready' && <> · {st.items} kubeconfig{st.items === 1 ? '' : 's'}</>}
        </div>
        {st.state === 'ready' && (
          <div className="small muted">{st.syncing ? <><span className="spinner small" /> Syncing…</> : st.lastSync ? <>Synced <Ago t={st.lastSync} now={now} /></> : 'Not synced yet'}</div>
        )}
      </div>
    </div>
  );
}

// AccountDialog is the account's panel: on the desktop from the start
// window, in the browser from the menus.
export function AccountDialog({ onClose }) {
  const st = useAccount();
  const [view, setView] = useState('home'); // home | signup | forgot | password | sessions | delete
  const { busy, err, setErr, run } = useRun();
  // A sync that lands takes the error of a Sync now that failed with it.
  const lastSync = st && st.lastSync;
  useEffect(() => { setErr(''); }, [lastSync, setErr]);
  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [onClose]);
  useEffect(() => { if (st && st.state !== 'ready' && ['password', 'sessions', 'delete'].includes(view)) setView('home'); }, [st, view]);
  if (!thatch.account) return null;
  const back = view !== 'home' && <button className="ghost small" onClick={() => setView('home')}><Icon name="arrowLeft" size={13} /> Account</button>;
  const TITLES = { signup: 'Create an account', forgot: 'Reset the account', password: 'Change the password', sessions: 'Sessions', delete: 'Delete the account' };
  return (
    <div className="dialog-back" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="dialog acct-dialog" role="dialog" aria-label="Account">
        <div className="dialog-head">
          <h2><Icon name="user" size={17} /> {TITLES[view] || 'Account'}</h2>
          <span className="spacer" />
          <button className="ghost icon-btn" onClick={onClose} title="Close" aria-label="Close"><Icon name="x" size={15} /></button>
        </div>
        {back}
        {!st && <p className="muted"><span className="spinner" /> Reading the account…</p>}
        {st && view === 'home' && (
          <>
            <Status st={st} />
            <Notice text={st.notice} />
            {st.error && <ErrBox err={st.error} />}
            {err !== st.error && <ErrBox err={err} />}
            {st.state === 'signedOut' && (
              <>
                {!web && <p className="small muted">An account keeps your kubeconfigs on the Thatch server, sealed with a key from your password, which
                  never leaves this computer. Your other computers and the browser get them from there.</p>}
                {st.canChangeServer && <ServerField st={st} />}
                <SignIn toSignUp={() => setView('signup')} toForgot={web ? () => setView('forgot') : null} />
              </>
            )}
            {st.state === 'locked' && <Unlock st={st} />}
            {st.state === 'offline' && thatch.account.retry && <Retry />}
            {st.state === 'ready' && (
              <div className="acct-actions">
                <button onClick={() => run(() => thatch.account.sync())} disabled={busy || st.syncing}><Icon name="refresh" size={13} /> Sync now</button>
                <button onClick={() => setView('sessions')}><Icon name="monitor" size={13} /> Sessions…</button>
                <button onClick={() => setView('password')}><Icon name="key" size={13} /> Change the password…</button>
                <button onClick={() => run(() => thatch.account.signOut())} disabled={busy}><Icon name="logout" size={13} /> Sign out</button>
                <span className="spacer" />
                <button className="ghost danger" onClick={() => setView('delete')}><Icon name="trash" size={13} /> Delete the account…</button>
              </div>
            )}
          </>
        )}
        {st && view === 'signup' && <SignUp toSignIn={() => setView('home')} />}
        {st && view === 'forgot' && <Forgot toSignIn={() => setView('home')} />}
        {st && view === 'password' && <ChangePassword st={st} />}
        {st && view === 'sessions' && <Sessions />}
        {st && view === 'delete' && <DeleteAccount />}
      </div>
    </div>
  );
}

// AccountButton opens the account's dialog; on the desktop only where
// thatch.account is.
export function AccountButton({ compact = false }) {
  const st = useAccount();
  const [open, setOpen] = useState(false);
  if (!thatch.account) return null;
  const label = st && st.state === 'ready' && st.email ? st.email : st && st.state === 'locked' ? 'Locked' : 'Account';
  return (
    <>
      <button className={'ghost small acct-btn' + (st && st.state === 'ready' ? ' signed' : '')} onClick={() => setOpen(true)}
        title={st && st.email ? `Account: ${st.email}` : 'Account: keep your kubeconfigs in your Thatch account'}>
        <Icon name={st && st.state === 'locked' ? 'lock' : 'user'} size={14} />{!compact && <span className="btn-text acct-btn-text">{label}</span>}
      </button>
      {open && <AccountDialog onClose={() => setOpen(false)} />}
    </>
  );
}

// --- the browser: the gate, and the mails' pages ----------------------------------

function Card({ title, lead, children, wide = false }) {
  return (
    <div className="login acct-page">
      <div className={'login-card acct-card' + (wide ? ' wide' : '')}>
        <div className="acct-card-head"><Brand big /><span className="spacer" /><ThemePicker compact /></div>
        {title && <h1 className="acct-title">{title}</h1>}
        {lead && <p className="acct-lead">{lead}</p>}
        {children}
      </div>
    </div>
  );
}

// home leaves a mail's page for the app, without the token in the address.
const home = () => { window.location.replace('/'); };

function ConfirmPage() {
  const [token] = useState(() => tokenOf(location.hash));
  const [done, setDone] = useState(null);
  const { busy, err, run } = useRun();
  useEffect(() => { history.replaceState(null, '', location.pathname); }, []);
  if (done) {
    return (
      <Card title="Your address is confirmed">
        <div className="acct-done"><Icon name="check" size={18} /><span><b>{done}</b> can sign in now.</span></div>
        <button className="primary acct-submit" onClick={home}>Sign in</button>
      </Card>
    );
  }
  return (
    <Card title="Confirm your address" lead="One click, and the account can be used.">
      {!token && <ErrBox err="This link holds no token. Open the link from the mail again, whole." />}
      <ErrBox err={err} />
      <button className="primary acct-submit" disabled={busy || !token} onClick={() => run(async () => {
        const r = await thatch.account.confirmSignup(token);
        if (r && r.email) keepEmail(r.email);
        setDone((r && r.email) || 'Your address');
      })}>{busy ? <><span className="spinner" /> Confirming…</> : 'Confirm'}</button>
    </Card>
  );
}

function ResetPage() {
  const [token] = useState(() => tokenOf(location.hash));
  const [pws, setPws] = useState(['', '']);
  const [sure, setSure] = useState(false);
  const [done, setDone] = useState(false);
  const { busy, err, run } = useRun();
  useEffect(() => { history.replaceState(null, '', location.pathname); }, []);
  if (done) {
    return (
      <Card title="The account is reset">
        <div className="acct-done"><Icon name="check" size={18} /><span>It is empty now, with your new password. Sign in, and add your kubeconfigs again.</span></div>
        <button className="primary acct-submit" onClick={home}>Sign in</button>
      </Card>
    );
  }
  return (
    <Card title="Reset your account" wide>
      <div className="errbox acct-reset-warn" role="note">
        <Icon name="alert" size={15} />
        <span><b>A reset deletes everything in the account:</b> every kubeconfig kept in it, and every session, in browsers and on
          desktops. Nobody can bring them back. Copies a desktop keeps stay on that desktop, and it can put them into the account again.</span>
      </div>
      {!token && <ErrBox err="This link holds no token. Open the link from the mail again, whole." />}
      <form className="acct-form" onSubmit={(e) => {
        e.preventDefault();
        run(async () => { await thatch.account.confirmReset(token, pws[0]); setPws(['', '']); setDone(true); });
      }}>
        <NewPassword value={pws} onChange={setPws} label="New password" autoFocus />
        <KeyWarning />
        <label className="check"><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} />
          <span className="check-text">Delete everything in the account and set the new password.</span></label>
        <ErrBox err={err} />
        <button className="primary danger-primary acct-submit" disabled={busy || !token || !sure || !newOk(pws)}>
          {busy ? <><span className="spinner" /> Resetting…</> : 'Reset the account'}</button>
      </form>
    </Card>
  );
}

// Retry asks the server again (the browser's, while it cannot be reached).
function Retry() {
  const { busy, err, run } = useRun();
  return (
    <div className="acct-form">
      <ErrBox err={err} />
      <button className="primary acct-submit" disabled={busy} onClick={() => run(() => thatch.account.retry())}>
        {busy ? <><span className="spinner" /> Asking the server…</> : <><Icon name="refresh" size={14} /> Try again</>}</button>
    </div>
  );
}

// Offline stands before the window while the server cannot be reached:
// the person may well be signed in still, and a sign-in form would say
// otherwise. The worker asks again by itself.
export function Offline({ st }) {
  return (
    <Card title="The server cannot be reached">
      <p className="acct-lead">{st.email ? <>You are still signed in as <b>{st.email}</b>. </> : null}Thatch opens your kubeconfigs once
        it reaches {hostOf(st.server) || 'the server'} again: check the connection. It tries again by itself.</p>
      {st.error && st.error !== 'The server cannot be reached.' && <ErrBox err={st.error} />}
      <Retry />
    </Card>
  );
}

export function SignedOut({ st }) {
  const [mode, setMode] = useState('signin');
  const titles = { signin: 'Sign in to Thatch', signup: 'Create an account', forgot: 'Forgot the password' };
  const leads = {
    signin: 'Your kubeconfigs are kept in your account, sealed with a key from your password.',
    signup: 'Your kubeconfigs are sealed in this browser before they go to the server.',
    forgot: null,
  };
  return (
    <Card title={titles[mode]} lead={leads[mode]}>
      {mode === 'signin' && <Notice text={st.notice} />}
      {st.error && mode === 'signin' && <ErrBox err={st.error} />}
      {mode === 'signin' && <SignIn toSignUp={() => setMode('signup')} toForgot={() => setMode('forgot')} />}
      {mode === 'signup' && <SignUp toSignIn={() => setMode('signin')} />}
      {mode === 'forgot' && <Forgot toSignIn={() => setMode('signin')} />}
      <p className="acct-fine small muted">In the browser, the server opens your clusters for you while you use them, with the context's
        credentials. The desktop app reaches them directly.</p>
    </Card>
  );
}

// AccountGate shows the window once the account is open (the browser's):
// before, it signs in, unlocks, or answers a mail's link.
export function AccountGate({ children }) {
  const st = useAccount();
  const path = location.pathname.replace(/\/+$/, '');
  if (path === '/account/confirm') return <ConfirmPage />;
  if (path === '/account/reset') return <ResetPage />;
  if (!thatch.account) return children;
  if (!st) {
    return (
      <div className="login acct-page"><div className="connecting"><span className="spinner" /> Opening Thatch…</div></div>
    );
  }
  if (st.state === 'signedOut') return <SignedOut st={st} />;
  if (st.state === 'offline') return <Offline st={st} />;
  if (st.state === 'locked') return <Card title="Unlock"><Unlock st={st} /></Card>;
  return children;
}
