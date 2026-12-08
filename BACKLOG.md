# Backlog

## 0.1: a Windows app that shows a cluster

The first release that someone installs on Windows and uses.

- [ ] Scaffold:
  - Tauri 2, React and Vite;
  - `src-tauri/` and `crates/thatch-kube/` (Rust, kube-rs);
  - the locked-down window: CSP and capabilities (ADR 0002);
  - Vitest for the window's code.
- [ ] Kubeconfigs (ADR 0003):
  - `KUBECONFIG` and `%USERPROFILE%\.kube\config`;
  - adding a file by drag and drop or a picker;
  - the contexts in a picker;
  - one window per context.
- [ ] Exec plugins:
  - the user's environment;
  - a dialog for their stderr;
  - WSL's kubeconfigs, with plugins run through `wsl.exe`.
- [ ] `kube://` with `protocol.handle`: requests, and watches as
  streams.
- [ ] Discovery to the sidebar; server-side tables to lists, with
  watches (ADR 0004).
- [ ] An object's page:
  - Overview, with conditions;
  - Events with the timeline (ADR 0005), from feos-admin's code with
    profiles;
  - YAML;
  - Children.
- [ ] Profiles for Pod, Deployment, ReplicaSet and Node.
- [ ] Pod logs, followed (ADR 0006).
- [x] Releases (ADR 0009): `release.yml` on a tag, NSIS per user and a
  universal dmg, into one draft release with `latest.json`.
- [ ] The updater: the key (`npx tauri signer generate`), its public half
  in `tauri.conf.json`, the secret `TAURI_SIGNING_PRIVATE_KEY`; the
  plugin with its note.
- [ ] Try the first release and its update on Windows and on a Mac
  (unsigned, ad hoc).
- [x] GitHub Pages: `docs/site/` with the downloads, and `pages.yml`.
- [ ] Enable Pages, with GitHub Actions as its source.

## 0.2: into a pod, and changes

- [ ] Console over exec with xterm.js; a debug container where there is
  no shell.
- [ ] Files through exec: list, read, download, upload.
- [ ] Port forwards.
- [ ] Edit with a dry run and a diff; scale, restart, cordon; delete
  with what goes with it (ADR 0007).
- [ ] Who manages an object: Flux, Argo CD, field managers.
- [ ] Read-only contexts.

## 0.3: plugins, the marketplace, and FeOS

- [ ] The manifest's schema, the host's contributions: perspectives,
  kinds' pages and layouts, status rules, relations, glossary
  (ADR 0008).
- [ ] Guided actions: explain, ask, check, change (ADR 0007's dry run
  and diff), follow.
- [ ] Plugin code in a sandboxed frame; `@thatch/plugin-api` over
  `postMessage`; permissions enforced in the backend.
- [ ] Profiles from the annotation on a CustomResourceDefinition.
- [x] The marketplace (ADR 0010): `MalteJ/thatch-plugins` with its
  catalogue, its CI, and `index.json` on Pages.
- [x] Settings → Plugins: installed, marketplace, recommended for this
  cluster. Install with the package's SHA-256 checked against the index,
  updates (by themselves when they ask for no more than was granted), a
  permissions dialog, and a one-time hint in a cluster's window.
- [ ] The index signed: minisign (ed25519) over `index.json`, the
  catalogue's key built into Thatch, and the index refused when its
  signature does not verify; then each package signed by its publisher's
  key (`publishers/<id>.json`). Until then the index is read over HTTPS
  from GitHub Pages and says `signed: false`, and Thatch says so.
- [ ] The FeOS plugin, in `MalteJ/thatch-plugin-feos`: the perspective,
  sandboxes with the door, templates, tenants and credentials, with their
  guided actions. Published as `maltej.feos`.
- [ ] FeOS: native requests to pause, hibernate and wake a sandbox (for
  example an annotation `sandbox.feos.neonephos.org/request`), so that
  Thatch does not have to shorten its idle times for *Pause now* and
  *Hibernate now* and put them back after (the plugin's `finally`, with
  the note `thatch-plugin-feos.maltej.github.io/idle-before`). In
  gardener-feos.
- [ ] feos-admin takes the shared views from the plugin.

## Later

- Linux (AppImage, deb), from the release workflow.
- macOS signed with a Developer ID and notarized.
- winget.
- Windows on ARM.
- Metrics where the metrics API serves them.
- Events from elsewhere than the API server, for a longer timeline.
- From the Istio plugin, for 0.5:
  - follow steps over several objects, `follow: [{ target, until }, …]`:
    each watched, the step done when all are (a rollout of several
    Deployments), with the validators and ADR 0011;
  - route parameters for views, `/view/:name/:param` (a view of one
    service), given to the view as props, in perspectives.js's routes and
    the sidebar's links;
  - a view starts an action: `thatch.runAction(id, target)` in
    `@thatch/plugin-api`, which opens the action's dialog in the window
    as a click would (the person still applies; the action must be the
    plugin's own).
- A machine's console (from the IronCore plugin): `machines/exec`, a
  WebSocket with the subprotocol `v4.channel.k8s.io` (stdin, stdout and
  stderr; a resize on channel 4), given to a plugin's frame as a stream.
  It needs a permission of its own for subresources, `permissions.exec`
  (the group, kind and subresource), checked in the backend. FeOS's door
  would use the same.

## Open questions

- **Licence.** Apache-2.0, copyright Malte Janduda.
- **Signing.** Windows: SignPath Foundation (free for open source) or
  Azure Artifact Signing. macOS: an Apple Developer ID. Both are needed
  before 0.1 goes beyond the first testers.
- **The annotation's domain** for profiles (`thatch.dev/timeline` in
  ADR 0005). It needs a domain the project owns, or the GitHub
  address's (`maltej.github.io/thatch`) as a prefix.
- **An app ID and a domain**: `dev.thatch.app` only if the domain is
  available.
- **TypeScript or JavaScript.** feos-admin is JavaScript with JSX, and
  its code moves over as is. A plugin API is easier to keep stable with
  types; `.d.ts` files for `@thatch/ui` could give those without
  rewriting.
