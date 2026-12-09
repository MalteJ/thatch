# Thatch

A desktop app for Kubernetes, for Windows and macOS. You give it a
kubeconfig, it connects to the clusters in it, and it shows every kind
the API server serves, custom resources as well as the built-in ones,
the way feos-admin shows a sandbox: a list with the columns its
definition names, and a page for each object with its conditions, its
events as a list and as a lifecycle timeline, its YAML, its children,
and for a pod its logs, a console and its files.

Thatch is the pirate Edward Thatch, Blackbeard; and thatch is what a
gardener rakes out of a lawn.

**Status:** preview. Code, releases and the site live at
[github.com/thatch2000/thatch](https://github.com/thatch2000/thatch). See the
decisions in [docs/adr](docs/adr) and what comes next in
[BACKLOG.md](BACKLOG.md).

## Install

Download the latest release from
[Releases](https://github.com/thatch2000/thatch/releases/latest). Thatch
updates itself from then on: it offers a new version when it starts.

- **Windows:** `Thatch_<version>_x64-setup.exe`. It installs for the
  current user, without admin rights. The installer is not code-signed
  yet, so SmartScreen may warn: choose *More info*, then *Run anyway*.
- **macOS:** `Thatch_<version>_universal.dmg`, for Apple silicon and
  Intel. Thatch is not notarized by Apple yet, so the first start says
  *"Thatch" Not Opened*. Choose *Done*, then open *System Settings →
  Privacy & Security*, scroll down to *"Thatch" was blocked* and choose
  *Open Anyway*. Or, in a terminal, after moving Thatch to Applications:

  ```sh
  xattr -dr com.apple.quarantine /Applications/Thatch.app
  ```

  This is needed once: updates that Thatch installs itself open
  without asking.

### An account, and Thatch in the browser

Since 0.5, a Thatch account, optional, keeps your kubeconfigs on the
Thatch server, sealed with a key from your password that the server
never sees. Sign in from the start view of the app to have them on every
computer. At [cloud.thatch2000.de](https://cloud.thatch2000.de) the same
Thatch runs in a browser and on phones, where it installs as an app.
There the server opens your clusters for you while you use them;
contexts that need an exec plugin open in the desktop app only. Forget
the password and the account can only be reset, empty: nobody can bring
its kubeconfigs back. See [ADR 0013](docs/adr/0013-an-account-and-thatch-in-the-browser.md)
and [docs/web.md](docs/web.md).

## The decisions

| ADR | What it decides |
|-----|-----------------|
| [0001](docs/adr/0001-what-we-build.md) | What we build: a desktop app for any Kubernetes cluster, and what it is not |
| [0002](docs/adr/0002-a-tauri-app-whose-window-holds-no-credential.md) | A Tauri app; the Rust backend talks to the clusters, the window holds no credential |
| [0003](docs/adr/0003-the-kubeconfig-is-the-sign-in.md) | The kubeconfig is the sign-in: its contexts, its exec plugins, RBAC decides |
| [0004](docs/adr/0004-what-a-kind-shows-comes-from-the-api-server.md) | What a kind shows comes from the API server: discovery, tables, schemas, conditions |
| [0005](docs/adr/0005-an-objects-life-on-a-timeline.md) | An object's life on a timeline, from its events and a profile of its kind |
| [0006](docs/adr/0006-into-a-pod-logs-a-console-and-its-files.md) | Into a pod: its logs, a console and its files |
| [0007](docs/adr/0007-a-change-is-shown-before-it-is-made.md) | A change is shown before it is made: dry run, diff, apply |
| [0008](docs/adr/0008-a-plugin-brings-an-applications-meaning.md) | A plugin brings an application's meaning: perspectives, pages, guided actions; FeOS is the first |
| [0009](docs/adr/0009-releases-and-updates.md) | Windows first; released on GitHub, updated by itself, a site on GitHub Pages |
| [0010](docs/adr/0010-plugins-are-found-in-a-marketplace.md) | Plugins are found in a marketplace: a catalogue on GitHub ([thatch-plugins](https://github.com/thatch2000/thatch-plugins)) |
| [0011](docs/adr/0011-a-plugin-can-bring-a-perspective-of-its-own.md) | A plugin can bring a perspective of its own |
| [0012](docs/adr/0012-claude-reaches-clusters-through-thatch-never-past-it.md) | Claude reaches clusters through Thatch, never past it |
| [0013](docs/adr/0013-an-account-and-thatch-in-the-browser.md) | An account, whose vault the server cannot read, and Thatch in the browser |

## Where it comes from

Thatch grows out of feos-admin (gardener-feos `admin/`,
`internal/admin/`), whose views were made for one kind, the sandbox.
What carries over:

- `admin/src/timeline.js`, `views/Timeline.jsx`: the timeline, its
  derivation from events, zoom and pan (ADR 0005).
- `admin/src/components.jsx`: `YamlView`, `Conditions`, `Tabs`, `KV`,
  `ArmButton`, `useCan`, `usePoll`, `PageHead`, the theme.
- `admin/src/format.js`: times, durations, quantities, YAML lines.
- `admin/src/styles.css`, `Icon.jsx`, the fonts.
- The way it works: the person's own rights and nothing more, namespaces
  listed when RBAC allows and typed in when not, actions hidden that
  an access review denies.

What does not: the Go backend and its session, sealing and allowlist.
On a desktop the person's credentials are on their own machine already
(ADR 0002, ADR 0003).

## Layout

```
thatch/
  package.json          react, vite, @tauri-apps/cli; npm run app:dev, app:build
  Cargo.toml            the Rust workspace
  src-tauri/            the Tauri app: windows, the commands, updates
    tauri.conf.json     the app; tauri.{windows,macos,linux}.conf.json
                        add each platform's bundle
    icons/              made by npm run icons from build/icon.svg
  crates/thatch-kube/   kubeconfigs, exec plugins, WSL, requests and
                        streams, without Tauri
  src/                  the window: React, from feos-admin
    transport.js        requests and streams, through Tauri or a kubectl proxy
    views/              the start window, a context's window, lists,
                        an object's page, the timeline, logs
    profiles/           timeline profiles of the built-in kinds
  build/                the mark, icon.svg, and its render at 1024 px
  scripts/icons.mjs     the app's icons from the mark
  docs/adr/             the decisions
  docs/site/            the site on GitHub Pages
  .github/workflows/    ci.yml, release.yml (tag → draft release), pages.yml
```

## Licence

Apache License 2.0, see [LICENSE](LICENSE). Copyright 2026 Malte Janduda.
