# ADR 0013: An account, whose vault the server cannot read, and Thatch in the browser

**Status:** Proposed · **Date:** 2026-12-09

A person may sign in to a Thatch account with an e-mail address and a
password. The account keeps their kubeconfigs on the Thatch server,
sealed with a key that comes from the password and never reaches the
server. The desktop app syncs them; the browser version at
`https://cloud.thatch2000.de` opens them, and there, only there, the
server is the proxy to the clusters. Without an account, Thatch works as
before.

The server is its own repository, `thatch2000/thatch-backend`. Its
`docs/concept.md` gives the reasons, and its `docs/spec.md` is the
contract between server, desktop and browser. This ADR records what it
changes here.

## Context

ADR 0001 said: no server of its own, no account, not a web app. ADR 0002
said: the window holds no credential. ADR 0003 said: the kubeconfig is
the sign-in, and nothing else. People asked for their clusters on more
than one computer and in a browser, without giving a server their
credentials to read.

A browser cannot reach an API server by itself: no CORS, private CAs, no
client certificates from a page. Whatever reaches a cluster from a
browser holds the credential while it does.

## Decision

- **The account is optional** and adds to ADR 0003: a kubeconfig is
  still the sign-in to a cluster; the account only carries kubeconfigs.
- **Keys** (`crates/thatch-account`, `src/account/crypto.js`, one set of
  test vectors for both): Argon2id of the password gives a master key;
  HKDF gives an auth key, which proves the password to the server, and a
  wrap key, which seals a random vault key; the vault key seals each item
  with XChaCha20-Poly1305 and the item's id as associated data. The
  server stores an HMAC of the auth key and ciphertext.
- **A forgotten password** resets the account by mail, and the reset
  deletes what the account held. Nobody can bring it back.
- **The desktop** keeps the session token and the vault key in the
  system's keychain, never in a file and never in the window. The
  account's kubeconfigs are sources of kind `account`, also kept sealed
  in the local vault, so the app works offline and keeps them after a
  reset. It connects to API servers directly, as before.
- **The browser** (`npm run build:web`, `src/web/`): a worker derives
  and holds the keys, opens items and sends the server only the one
  context it opens. The page gets names and ids, never a key, a token or
  a kubeconfig, which is ADR 0002's rule as far as a browser allows. The
  server holds an open context's credentials in memory while it is used.
- **OIDC** (kubelogin's `get-token`) works in the browser too, with
  PKCE in a popup; its tokens stay in that browser, since a provider may
  bind them to a device.
- **Plugins** come to the browser from the marketplace; the server
  serves their files from checked packages in sandboxed frames, and
  grants stay per browser.
- **Phones**: the window has a phone layout, and the web version
  installs as an app.

## Consequences

- ADR 0001's "no server, no account, not a web app" holds for Thatch
  without an account. With one, there is a server, and whoever runs it is
  trusted by those who use the browser version.
- Exec plugins, `auth-provider`, files named in a kubeconfig, `proxy-url`,
  the Claude Agent and the updater are desktop only (`docs/web.md`).
- The window's source is built for two homes; tests and CI cover both
  builds.
- A company can run the server for itself; the desktop's server URL is a
  setting.
