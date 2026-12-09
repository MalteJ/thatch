// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// OidcSignIn is kubelogin's sign-in in the browser (thatch-backend
// docs/spec.md §9, docs/web.md), in a context's connecting card while
// connect() waits for it: a button opens the provider in a popup, which
// comes back to /oidc/callback. A provider whose client does not allow
// that address gets kubelogin's own, http://localhost:8000, instead; the
// popup then ends on a page that does not load, and the person pastes its
// address here. The vault worker holds the verifier and the tokens; this
// page sees the provider's address and, pasted, the code.

import React, { useEffect, useState } from 'react';
import { thatch } from '../bridge.js';
import { Icon } from '../Icon.jsx';
import { ErrBox } from '../components.jsx';

// useOidcPrompt is the sign-in waiting for the person, or null.
export function useOidcPrompt() {
  const o = thatch.oidc;
  const [p, setP] = useState(() => (o ? o.current() : null));
  useEffect(() => (o ? o.onPrompt(setP) : undefined), [o]);
  return p;
}

// popup opens the provider: a window of its own where the browser makes
// one, a tab on a phone. noopener: the provider's page gets no handle on
// this one.
const popup = (url) => window.open(url, 'thatch-oidc', 'popup,width=520,height=720,noopener,noreferrer');

export function OidcSignIn({ prompt }) {
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [opened, setOpened] = useState(false);
  useEffect(() => { setOpened(false); setAddress(''); }, [prompt.url]);
  const run = async (fn) => {
    setErr('');
    setBusy(true);
    try { await fn(); } catch (e) { setErr(e.message || String(e)); } finally { setBusy(false); }
  };
  const loop = prompt.mode === 'loopback';
  return (
    <div className="oidc">
      <div className="oidc-head">
        <Icon name="key" size={15} />
        <span><b>Sign in at {prompt.host}</b><br /><span className="small muted">The context's kubeconfig signs in there, as kubelogin does. The
          token stays in this browser.</span></span>
      </div>
      <ErrBox err={prompt.error} />
      <div className="row oidc-acts">
        <button className="primary" onClick={() => { popup(prompt.url); setOpened(true); }}>
          <Icon name="external" size={13} /> {opened ? 'Open the sign-in again' : `Sign in at ${prompt.host}`}</button>
        <button className="ghost small" onClick={() => run(() => thatch.oidc.cancel())}>Cancel</button>
      </div>
      {!loop && (
        <p className="small muted oidc-alt">Does {prompt.host} refuse this page's address (it names the redirect URI)?{' '}
          <button className="ghost small inline-btn" disabled={busy} onClick={() => run(() => thatch.oidc.loopback())}>Use kubelogin's address instead</button></p>
      )}
      {loop && (
        <form className="oidc-paste" onSubmit={(e) => { e.preventDefault(); run(() => thatch.oidc.paste(address)); }}>
          <p className="small muted">After the sign-in, the window ends on <span className="mono">{prompt.redirectUri}</span>, which does not load:
            nothing listens there. Copy that page's whole address from the address bar, and paste it here.</p>
          <div className="row">
            <input className="mono" placeholder={`${prompt.redirectUri}/?code=…&state=…`} value={address} onChange={(e) => setAddress(e.target.value)} />
            <button className="primary" disabled={busy || !address.trim()}>{busy ? <span className="spinner" /> : null} Sign in</button>
          </div>
        </form>
      )}
      <ErrBox err={err} onClose={() => setErr('')} />
    </div>
  );
}
