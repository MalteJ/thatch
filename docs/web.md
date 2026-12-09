# Thatch in the browser

The same window as the desktop app, served by the Thatch server
(thatch-backend, `cloud.thatch2000.de` or a company's own) and installable
on a phone as an app. thatch-backend `docs/spec.md` is the contract with
the server; this is the window's side.

- `npm run build:web` builds it into `dist-web/`, the directory the server
  serves (`THATCH_WEB_DIR`). `npm run build` still builds the desktop app
  into `dist/`, without any of it.
- `npm run dev:web` serves it on http://localhost:5174 and passes `/v1`,
  `/kube` (with WebSockets) and `/oidc` on to `THATCH_BACKEND_URL`
  (default http://127.0.0.1:8080). Start the server with
  `THATCH_PUBLIC_URL=http://localhost:5174`, so that its mails link to the
  dev page and its Origin checks pass.
- `npm run icons:web` renders the app's icons (`src/web/icons.mjs`) into
  `src/web/public/icons/`; they are committed.

## What runs where

`vite --mode web` takes `src/web/index.html`; `src/bridge.js` and
`src/transport.js` pick `src/web/webbridge.js` and
`src/web/webtransport.js` by `import.meta.env.MODE`, so the rest of `src/`
is the desktop's, unchanged.

- **The page** (`webbridge.js`) is `thatch` as `docs/bridge.md` describes
  it, plus `thatch.web = true` and `thatch.oidc`. It holds no
  kubeconfig, token, key or certificate: it sees contexts as the desktop
  window does (`ContextsState`), and opaque context ids.
- **The vault worker** (`vault.worker.js`) holds everything secret. It
  signs in, keeps the vault key, opens the account's items, reads the
  kubeconfigs (`kubeconfig.js`), and gives the server one context's
  credentials when that context is opened (`POST /v1/contexts`, spec §5).
  The page asks it by message; nothing it answers carries a secret.
- **The keystore** (`keystore.js`, IndexedDB `thatch-keys`) keeps the vault
  key across reloads, wrapped with a non-extractable AES-GCM key of this
  browser, for one session and at most 12 hours. Signing out, or the
  server ending the session, clears it.
- **The transport** (`webtransport.js`) sends the window's requests to
  `/kube/<id>/<path>` with `X-Thatch: 1`; the server adds the context's
  credentials. Paths are those of the API server only (`/api`, `/apis`,
  `/version`, `/openapi`, …), without dot segments. When the server has
  forgotten a context (it restarted, or the context timed out) the
  transport opens it again once and repeats the request.

Every request to the server is same-origin, with the session cookie and
`X-Thatch: 1`; errors are `{ error, message }` (spec §3).

## Contexts the browser opens

The server connects to the API server; it runs no command and reads no
file (spec §11). `kubeconfig.js`'s `classify` sorts each context:

- **direct**: a token, a client certificate and key, a username and
  password, or none, with the server's CA inline (or the public roots)
  and an `https://` server.
- **oidc**: an exec plugin that is kubelogin's `get-token`
  (`kubectl oidc-login`, `kubelogin`, `kubectl-oidc_login`), as ADR 0003
  reads it (`kubelogin.js`). The browser signs in itself (below).
- **desktop**: everything else: other exec plugins (gardenlogin, aws,
  gcloud, Azure's kubelogin), auth-providers, files (`tokenFile`,
  `certificate-authority`, `client-certificate`), `proxy-url`, an `http://`
  server, kubelogin flags the browser cannot follow (another grant type,
  a CA for the provider, `--insecure-skip-tls-verify`, extra request
  headers, `--oidc-pkce-method=no`). The start page lists these with a
  "desktop app" chip and the reason; `connect()` answers
  `{ ok: false, kind: 'exec', error: '… It opens in the desktop app.' }`.
- **broken**: the kubeconfig lacks the context's cluster or user.

`ContextsState` in the browser has two more fields per context:
`oidcIssuer` (kubelogin's issuer, or null) and `unavailable` (the reason a
context opens only in the desktop app, or null). Every source is of kind
`account`, with the id `account:<item id>`.

## OIDC sign-in

For a kubelogin context the worker does what kubelogin does, with the
browser for the loopback server:

1. It asks the server for the provider's discovery document
   (`POST /v1/oidc/discover`) and checks its issuer.
2. The window shows the prompt (`thatch.oidc.onPrompt`): a button opens
   the provider in a popup (`window.open` on a click, so it is not
   blocked), with PKCE S256, a state and a nonce, and the redirect
   `<origin>/oidc/callback`.
3. `/oidc/callback` is this app (the server serves `index.html` there): it
   hands the address to the worker over the `BroadcastChannel`
   `thatch-oidc`, takes itself out of the history, and closes.
4. The worker exchanges the code through `POST /v1/oidc/token` (the
   provider's token endpoint does not answer browsers), checks the ID
   token's issuer, audience and nonce, and opens the context with the
   token.

A provider that knows only kubelogin's own redirect (`http://localhost:8000`)
redirects there: the prompt then offers "Use kubelogin's address
instead", and the person pastes the address the browser could not open.

Tokens stay in this browser (IndexedDB, sealed with the session's key),
keyed like the desktop's token cache; a refresh token renews them through
`/v1/oidc/token` (`grantType: 'refresh_token'`). They are never synced.
The browser signs in with PKCE only: the server's token exchange takes a
code with its verifier.

## The account in the window

`src/views/Account.jsx`:

- In the browser, `AccountGate` comes before the window: sign in, create
  an account (the password twice, 12 characters at least, a strength hint,
  and the warning that the password is the key), forgotten password. The
  links in the server's mails, `/account/confirm#t=…` and
  `/account/reset#t=…`, are pages of it; the token leaves the address bar
  at once and is sent only on a click.
- `AccountDialog` (the start page's "Account" button, and "Account…" in a
  context's menu): status, sync, sessions, changing the password, signing
  out, deleting the account. On the desktop it signs in and has "Into the
  account" on file and pasted sources.

## What the browser does not do

- The Claude Agent: the menus say "desktop app only"; the dock, its
  shortcut and the object pages' "Ask Claude" are not there.
- Plugins: `thatch.plugins()` is `[]`; the plugins dialog says they come
  to the browser later.
- Updates: `thatch.update` is `disabled`; the server's version is the
  app's.
- Files: there are no paths. A kubeconfig is chosen or dropped as a file,
  or pasted, and goes into the account sealed.
- New windows: a context opens in this tab, or with Ctrl or ⌘ in a new
  one (`?context=<name>`).

## Phones and the installed app

- Up to 700 px wide, the sidebar is a drawer behind the top bar's menu
  button; the top bar keeps the namespace, search and the cluster's menu;
  menus, dialogs and the command palette (with its own close button) fill
  the screen; wide tables scroll sideways inside their pane, never the
  page; touch targets are 40 px at least, and inputs 16 px so phones do
  not zoom. `styles.css`, section 15. Wider windows keep the desktop's
  layout.
- `public/manifest.webmanifest`: name Thatch, `start_url` `/`,
  `display: standalone`, dark theme colours, icons of 192 and 512 px, also
  maskable. Chrome on Android offers "Install app".
- `sw.js` (made by `vite.config.js`'s `webShell` at build time) keeps the
  app shell: `index.html` network first, the hashed assets, icons and
  manifest from the cache. It never touches `/v1`, `/kube` or `/oidc`.
  Offline the app starts and says the server cannot be reached. Only the
  built page registers it.
