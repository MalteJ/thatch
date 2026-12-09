// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The web build's entry (docs/web.md): the OIDC callback page by itself,
// else the window, behind the account (views/Account.jsx, AccountGate).
// Only the built page registers the service worker.

if (location.pathname === '/oidc/callback') {
  import('./callback.js').then((m) => m.run());
} else {
  import('./app.jsx').then((m) => m.start());
  if (import.meta.env.PROD && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch((e) => console.warn('service worker:', e.message));
    });
  }
}
