# ADR 0002: A Tauri app; the Rust backend talks to the clusters, the window holds no credential

**Status:** Proposed · **Date:** 2026-12-08 · Amended by ADR 0013

Thatch is a Tauri 2 app. Its window is a React app grown from
feos-admin's, rendered by the system's web view:

- WebView2 (Chromium) on Windows;
- WKWebView on macOS;
- WebKitGTK on Linux.

Its backend is Rust. It reads the kubeconfigs, holds the credentials,
and makes every request to an API server with kube-rs. The window asks
for objects through Tauri commands: one request with `kube_request`,
and a watch or a log that follows with `kube_stream` over a `Channel`.
Every command takes its context from the window that calls it. The
window runs with a strict content security policy and only the
capabilities it needs, and loads nothing but the app's own files.

## Context

The app must run on Windows first, then on macOS and Linux, from one
code base, and show what feos-admin shows. feos-admin's window is React.
Its code that matters, the timeline, the YAML view and the conditions,
is plain JavaScript and JSX.

The choices for a desktop app, at the end of 2026:

- **Electron.** Its own Chromium and Node, the same on each platform:
  - an installer of 80–100 MB, and a few hundred MB of memory;
  - `@kubernetes/client-node`, which falls short of kubectl in the
    rarer parts of a kubeconfig.
- **Tauri 2.** The system's web view and a Rust core:
  - an installer of 5–15 MB;
  - an updater of its own, with signed updates (ADR 0009);
  - mature, and released often.
  - In Rust, kube-rs is the best Kubernetes client outside Go: it
    supports exec plugins, OIDC, `proxy-url`, exec, attach and port
    forward over WebSockets.
  - The team writes Rust already, for FeOS.
- **Wails v3.** The same with Go, and client-go: exactly kubectl's
  kubeconfig handling. But it is beta, without an updater of its own.
- **Electrobun.** Bun and the system's web view. Young, and Windows
  11+ only.

Windows comes first, and its web view is WebView2, which is Chromium
and installed with Windows 10 and 11. The usual concern about Tauri,
three web engines, matters on macOS and on Linux, not where Thatch
starts.

Tauri's custom URI protocols answer with a whole body, not a stream.
Watches and logs that follow need streams. Tauri's `Channel` streams
from a command to the window, in order and fast.

A window that renders what clusters send, YAML, logs and messages
written by others, must not be able to read a credential, even if
something it renders turns out to be able to run code.

## Decision

- **Tauri 2.** The window is React and Vite, in JavaScript with JSX,
  as feos-admin's is, so that its code carries over unchanged. It is
  built for `es2022`, Chromium 120 and Safari 16.
- **The backend is the client.**
  - `src-tauri/` holds the Tauri app.
  - `crates/thatch-kube/` holds what it does with clusters, without
    Tauri, so that it can be tested on its own: kubeconfigs, exec
    plugins, WSL, the requests and streams.
  - kube-rs makes the requests, with rustls. Nothing of a credential
    leaves the backend.
- **Two commands carry the cluster's API**:
  - **`kube_request`** passes a request (method, path, query,
    `Accept`, `Content-Type` and body) to the window's context's server,
    and returns the status, the content type and the body as text.
  - **`kube_stream`** does the same for a watch or a log, and sends the
    body in chunks over a `Channel` until the server ends it or the
    window calls `kube_cancel`.
  - Paths must start with `/api`, `/apis`, `/openapi` or `/version`.
  - The window's code sees only `src/transport.js`, which in a plain
    browser (`npm run dev`) uses `fetch` on a `kubectl proxy` instead.
    The views are the same in both, and can be developed and tested in a
    browser.
- **A window is bound to one context at a time.**
  - The backend maps each window's label to its current context, or
    none. The main window switches in place; windows opened on request
    for a context are labelled `ctx-<n>`.
  - A command takes its context from the calling window's binding, never
    from its arguments.
  - A switch cancels the window's streams before the binding changes, so
    that nothing of one cluster reaches the window after it shows
    another.
  - A window without a context, the list of contexts, has no kube
    commands.
- **Streams in both directions** (exec, attach, port forward, ADR 0006)
  are WebSockets from the backend to the API server, with a `Channel`
  for what comes and a command for what goes.
- **The window is locked down.**
  - A content security policy in `tauri.conf.json`: `default-src
    'self'`, IPC only.
  - Capabilities grant the window only the commands and plugins it uses:
    the dialog to pick a kubeconfig, the opener for `https:` links, the
    updater, and process for the restart.
  - Navigation away from the app is refused, and links open in the
    system's browser.
- **Calls only for the person, and only what the window asks.** The
  backend does not decide what is allowed: the API server does, with
  the person's rights. It refuses only what the window has no business
  asking: another context, or a path outside the API.

## Consequences

- feos-admin's views move over. Its `fetch` calls become
  `transport.request` and `transport.stream`.
- Credentials live in one process, the one that loads no remote
  content. A flaw in rendering a cluster's data reaches the API with the
  person's rights while the window is open, but cannot carry a token or
  a key away.
- The app is small, and starts fast. On Windows, it uses the WebView2
  that Windows keeps current. The installer brings WebView2's
  bootstrapper for the rare Windows without it.
- macOS and Linux render with WebKit. The window's code avoids
  Chromium-only APIs, and the CI builds and starts the app on each
  platform.
- Building the app needs Rust, and on Linux the WebKitGTK development
  packages. `crates/thatch-kube` builds and tests without them.
