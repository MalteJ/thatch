# Thatch in the browser

The same window as the desktop app, served by the Thatch server
(thatch-backend, `cloud.thatch2000.de` or a company's own) and installable
on a phone as an app. thatch-backend `docs/spec.md` is the contract with
the server; this is the window's side.

- `npm run build:web` builds it into `dist-web/`, the directory the server
  serves (`THATCH_WEB_DIR`). `npm run build` still builds the desktop app
  into `dist/`, without any of it.
- `npm run dev:web` serves it on http://localhost:5174 and passes `/v1`,
  `/kube` (with WebSockets), `/oidc` and `/plugin-frame` on to
  `THATCH_BACKEND_URL` (default http://127.0.0.1:8080); it serves
  `/plugin-frame/_host/` itself (below). Start the server with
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
  server ending the session, clears it. It also keeps a sign-out the
  server has not heard of yet (below).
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

When opening fails, the server's answer says whose fault it is: a 400 or
404 is the kubeconfig's ("cannot be used"); a 403 (an address the server
may not connect to), a 502 (a name that does not resolve, a server that
does not answer) and the rest are the cluster's ("cannot be reached"). An
address that answers 404 for `/version` is said to be no Kubernetes API
server.

`ContextsState` in the browser has two more fields per context:
`oidcIssuer` (kubelogin's issuer, or null) and `unavailable` (the reason a
context opens only in the desktop app, or null). A source is of kind
`account`, with the id `account:<item id>`, or one a plugin added for the
session (`pasted:<uuid>`, `linked:<uuid>`; "Plugins", below).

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

## The session in the browser

Every tab of a browser has its own vault worker, and all of them share
one session cookie (its name is the server's business: nothing here
reads it). So the worker binds what it holds (the vault key, the items,
the revision it synced to) to the session `/v1/me` names, its id and its
account's:

- At the start, when another tab says it signed in (`unlocked`) or out
  (`signedOut`, with the session's id and why), and every five minutes,
  the worker asks `/v1/me`. A session that is not the one it holds (a
  tab signed in as someone else, or again) is taken over: what it held
  is dropped, and it opens with that session's kept key, or is
  `locked`. A 401 signs it out and tells the other tabs.
- Before it reads or writes the vault, or gives the server a context's
  credentials (`POST /v1/contexts`), it checks `/v1/me` again when its
  last check is older than 10 s, or was asked before another tab last
  said it signed in or out (that answer may name the session before). A
  check on its way when another tab speaks is followed by a new one. So
  a tab writes into, or opens a context as, another session only if it
  missed that tab's message (a tab of an older Thatch) and its last
  check is under 10 s old.
- A generation counter, counted up at every sign-out and sign-in, drops
  the answer of a sync, write or open that started before: a sign-out
  never leaves a sync's items behind, and a new session reads the vault
  from revision 0.
- A vault whose revision went below the worker's (the server's database
  put back from a backup) is read again whole.

What the account's status says in the browser (`AccountStatus`,
`docs/bridge.md`):

- `offline`: `/v1/me` failed without a 401 (no network, or the server
  failed) while no session was open in the tab. The gate shows "The
  server cannot be reached", with the address the keystore holds, and
  "Try again" (`thatch.account.retry()`); the worker tries again every
  20 s, when the browser is online again, and when the tab is looked at.
  No sign-in form: the person may well be signed in still. A tab that is
  open stays so while the server is away; its calls say what failed.
- `reason` and `notice`, after a sign-out the person did not ask for
  here: `ended` (the password was changed, the account reset, or the
  session ended elsewhere), `expired` (12 hours), `deleted`, `reset`,
  and `pending` (below). The sign-in page shows the notice. A deleted
  account's address is not offered again (`thatch-account-email`).
- **Signing out while the server cannot be reached** (or fails): the
  worker forgets the account here anyway, closes the contexts it opened
  as far as the server answers, keeps the sign-out in the keystore, and
  says `pending`: the cookie is HttpOnly, so the session and its open
  contexts live on the server until it hears of it. The worker tells it
  (`POST /v1/signout`) every 20 s, when the browser is online again, at
  the next start, and before the next sign-in; until then a reload shows
  nobody signed in, not "Unlock". It ends only the session that was
  signed out: when the cookie holds another by then, that one stays.
- Each context's places in this browser (`localStorage`
  `thatch:<context>:…`: its namespaces, routes, open groups, flows) name
  the account's contexts and objects: `webbridge.js` deletes them when
  the status turns `signedOut`, or another account signs in.

## Plugins

The marketplace's plugins (ADR 0008, 0010, 0011) run in the browser as on
the desktop: the same dialog (Settings → Plugins), the same grant, the
same tabs, actions, pages, perspectives and flows. Their code runs only in
sandboxed frames; it never runs beside the page that holds the session.

- **The index** comes through the server: `GET /v1/plugins/index`
  (spec §12), which fetches the marketplace's `index.json` (an hour's
  cache, its ETag, the copy it had when the marketplace is away) and
  drops what is unsound, as the desktop's `market.rs` does.
- **A package** is fetched, checked and unpacked by the server, the first
  time a frame or `GET /v1/plugins/<id>/<version>` asks for it: a GitHub
  release asset only, its SHA-256 the index's, its manifest's id and
  version the entry's, every name inside the package. It is not the
  page's to download; the page never sees a package.
- **Frames** load `/plugin-frame/<id>/<version>/.thatch-frame.html`: the
  `iframe`'s `sandbox="allow-scripts"` and the answer's CSP
  (`sandbox allow-scripts`, `connect-src 'none'`, scripts of
  `/plugin-frame/_host/` and the plugin's own directory, `frame-ancestors`
  the app's origin) give the frame an opaque origin: no cookie, no
  storage of the app's, no request of its own. It talks to the window only
  by `postMessage` (`frames.js`), and every request it asks for goes
  through `relay.js`'s checks of the manifest and the grant, then the
  transport. The version is in the path, so an update is a new origin's
  files, never a cached mix. `/plugin-frame/_host/plugin-api.js` and
  `frame.css` are the web build's own (`vite.config.js`, `webFrame`),
  the window's version of the plugin API; the frame's import map sends a
  plugin's `/_host/…` imports there.
- **What is installed** is kept in this browser (`src/web/plugins.js`,
  IndexedDB `thatch-plugins`): id, version, SHA-256, manifest, icons,
  whether it is on, and what was granted. It is not synced: a plugin's
  grant is the person's decision on a device, as on the desktop, and the
  account's vault keeps only what the server cannot read (spec §2), while
  a grant the server stored could be changed by whoever runs it. The
  server does not check grants (it never sees one): the page's relay is
  the gate, and the frames, having no network, cannot go around it. Tabs
  of one browser follow each other (`BroadcastChannel` `thatch-plugins`).
- **Updates**: the window installs a newer version by itself when it asks
  for no more than was granted (`plugins.js`'s `updates`), as on the
  desktop; else the dialog asks.
- **Contexts a plugin hands the window** (ADR 0011) are the vault
  worker's (`plugincontexts.js`): `addKubeconfig` (with
  `kubeconfigs: { add: true }`) keeps a kubeconfig in the account, sealed,
  or for this session only; `addLinkedContext` keeps a recipe whose
  request goes through the source context's proxy, and the credentials it
  answers stay in the worker's memory. Session ones are sealed with the
  session's key in IndexedDB (`keystore.saveKept`) and go at sign-out or
  at the end of their `ttl`. As in the browser at all, a kubeconfig must
  carry its credentials (no exec, no files) and be one the browser opens.
- Not in the browser: a package from a file (`inspectPluginFile`,
  `installPluginFile` answer that the desktop app installs it), and
  plugins' skills for the Claude Agent (`pluginSkills()` is `[]`).

## What the browser does not do

- The Claude Agent: the menus say "desktop app only"; the dock, its
  shortcut and the object pages' "Ask Claude" are not there.
- Plugins from a file: the browser installs from the marketplace only.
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
  page; touch targets are 40 px at least (the theme's buttons, the
  colour swatches and small buttons too), and inputs 16 px so phones do
  not zoom. The window scrolls, not the body (`overflow-x` hidden on
  `html`, clipped on `body`), so iOS hides its bars and taps to the top.
  The viewport has `interactive-widget=resizes-content`: the keyboard
  makes the page shorter, so a focused field stays in view. Escape
  closes the drawer. On a touch screen nothing focuses by itself (the
  contexts' filter), the palette shows no keyboard shortcuts, and Paste
  brings its box into view. `styles.css`, section 15. Wider windows keep the desktop's
  layout.
- `public/manifest.webmanifest`: name Thatch, `start_url` `/`,
  `display: standalone`, dark theme colours, icons of 192 and 512 px, also
  maskable. Chrome on Android offers "Install app".
- `sw.js` (made by `vite.config.js`'s `webShell` at build time) keeps the
  app shell: `index.html` network first, the hashed assets, icons and
  manifest from the cache. It never touches `/v1`, `/kube` or `/oidc`.
  Only the app's own pages (`/`, `/index.html`, `/account/…`) are
  answered and kept as `index.html`, and only an HTML answer: any other
  address opened as a page (`/healthz`, an icon, the manifest) goes to
  the network alone, so it never becomes what an offline start shows.
  Offline the app starts and says the server cannot be reached. Only the
  built page registers it.
