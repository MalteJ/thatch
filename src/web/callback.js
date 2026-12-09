// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// /oidc/callback, where a provider sends the browser back after kubelogin's
// sign-in (thatch-backend docs/spec.md §9, docs/web.md). This page starts
// no vault worker and holds no key: it takes the address out of the
// address bar and its history, and hands it on the BroadcastChannel
// thatch-oidc to the vault worker of the tab that waits for the sign-in,
// which checks its state and exchanges the code with its PKCE verifier.

import { initTheme } from '../theme.js';
import '../styles.css';

export function run() {
  const href = location.href;
  history.replaceState(null, '', '/oidc/callback');
  initTheme(null);
  document.title = 'Signing in · Thatch';
  const root = document.getElementById('root');
  root.innerHTML = '<div class="login"><div class="login-card"><b class="login-name">Thatch</b><p class="cb-text"></p></div></div>';
  const text = root.querySelector('.cb-text');
  const say = (t, cls = '') => { text.textContent = t; text.className = 'cb-text ' + cls; };
  say('Signing you in…', 'muted');

  if (typeof BroadcastChannel !== 'function') {
    say('This browser cannot hand the sign-in back to Thatch. Use the desktop app for this cluster.', 'error');
    return;
  }
  const ch = new BroadcastChannel('thatch-oidc');
  let answered = false;
  ch.onmessage = (e) => {
    const m = e.data || {};
    if (m.type !== 'done' || answered) return;
    answered = true;
    if (m.ok) {
      say('You are signed in. This window closes; Thatch goes on in its tab.');
      setTimeout(() => window.close(), 900);
    } else say(m.message || 'The sign-in failed. Go back to Thatch and start it again.', 'error');
  };
  ch.postMessage({ type: 'callback', href });
  setTimeout(() => {
    if (!answered) say('No Thatch tab is waiting for this sign-in. Close this window and start the sign-in again in Thatch.', 'error');
  }, 8000);
}
