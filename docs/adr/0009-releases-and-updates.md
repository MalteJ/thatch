# ADR 0009: Windows first; released on GitHub, updated by itself

**Status:** Proposed · **Date:** 2026-12-08

Thatch is first a Windows app, and macOS follows in the same release.
It is released on [github.com/thatch2000/thatch](https://github.com/thatch2000/thatch).

- **Windows.** An NSIS installer per user, with no administrator rights,
  made by Tauri's bundler.
- **macOS.** A dmg with a universal app, for Apple silicon and Intel,
  signed ad hoc until there is a Developer ID.
- **Releases.** A release is a tag, `v<version>`. GitHub Actions builds
  both into one draft release, and a person publishes it.
- **Updates.** Tauri's updater plugin, from the release's `latest.json`.
  Updates are signed with the project's own key, so they are verified
  while the builds are not signed for Windows or macOS.
- **GitHub Pages** serves the site, `docs/site/`, with the downloads.
- **Later.** Signing for Windows and macOS; Linux (AppImage, deb) from
  the same workflow.

## Context

The first people to use Thatch work on Windows. They reach clusters
with kubeconfigs that are often in WSL (ADR 0003), and they cannot
always install software as administrators. Some work on Macs.

Tauri 2 (ADR 0002) bundles an app on Windows as NSIS, which can
install per user, or as MSI, which installs per machine.
`tauri-apps/tauri-action` builds the bundles in GitHub Actions and
uploads them into the release of a tag.

Tauri's updater plugin reads a manifest, `latest.json`, with a version
and per platform a URL and a signature. It verifies the signature with
a public key built into the app: minisign, ed25519. The key is the
project's own, not an OS certificate.

Code signing is a separate matter:

- **Windows.** An unsigned installer is shown by SmartScreen as from an
  unknown publisher, and the person clicks "Run anyway".
  - The **SignPath Foundation** signs open-source projects for free.
  - **Azure Artifact Signing** costs a few euros a month.
- **macOS.** Without a Developer ID and notarization, Gatekeeper refuses
  to open a downloaded app until the person allows it.
  - On Apple silicon, code must be signed to run at all; an ad-hoc
    signature (`signingIdentity: "-"`) is enough. Without one, a
    downloaded app is "damaged" ([Tauri: ad-hoc
    signing](https://v2.tauri.app/distribute/sign/macos/#ad-hoc-signing)).
  - A Developer ID costs 99 dollars a year.

**Does the updater work for an app that is not signed?** Electron's
updater on macOS does not: Squirrel.Mac needs a signed app. Tauri's
does. Its macOS install, in `tauri-plugin-updater`'s `updater.rs`:

- checks the minisign signature;
- unpacks the `.app.tar.gz`;
- swaps it with the installed bundle, asking for an administrator only
  when the app's folder is not writable.

It checks no code signature. The app downloads the archive itself, so
the new bundle has no `com.apple.quarantine` attribute, and Gatekeeper
does not ask again. The same holds on Windows: the setup the updater
downloads has no mark of the web, so SmartScreen does not ask either.

The caveats:

- An ad-hoc signature changes with each build. Keychain items that the
  app made (ADR 0003's pasted kubeconfigs) may ask for the person's
  permission again after an update.
- An app started where it was downloaded, without being moved, runs
  from a read-only, translocated copy, which cannot be updated.

None of this has been tried on a Mac yet; the first release must.

## Decision

- **Windows: NSIS, per user.**
  - `src-tauri/tauri.windows.conf.json`: `targets: ["nsis"]`,
    `installMode: "currentUser"` into `%LOCALAPPDATA%\Thatch`, English
    and German by the system's language.
  - WebView2 comes with Windows 10 and 11. Where it is missing, the
    installer fetches it with Microsoft's bootstrapper.
  - `x64` first; `arm64` when there is a Windows on ARM machine to
    test on.
- **macOS: a universal dmg.**
  - `src-tauri/tauri.macos.conf.json`: `targets: ["app", "dmg"]`,
    macOS 11 or later, `signingIdentity: "-"`, with the hardened
    runtime that notarization will need.
  - One universal build, `--target universal-apple-darwin`, so that
    nobody picks the wrong one.
- **A release is a tag.**
  - `.github/workflows/release.yml` runs on a `v*` tag. It checks that
    the tag is `package.json`'s version and that the updater's key is
    set, and creates the draft release.
  - Then `tauri-action`, on `windows-latest` and `macos-latest`, uploads
    into that draft `Thatch_<version>_x64-setup.exe`,
    `Thatch_<version>_universal.dmg`, the updater's
    `.app.tar.gz`, their `.sig`s, and `latest.json`, into which each job
    merges its platforms. A last job checks that it has them all.
  - A person publishes the draft after a look at it. A draft is
    invisible to the updater, so nothing reaches anybody before then.
  - Versions are semver. A pre-release (`v0.3.0-beta.1`) is a
    pre-release on GitHub, and the updater does not take it.
- **The app updates itself.**
  - The endpoint is
    `https://github.com/thatch2000/thatch/releases/latest/download/latest.json`.
  - The private key is the GitHub secret `TAURI_SIGNING_PRIVATE_KEY`,
    with its password; the public key is in `tauri.conf.json`. Losing the
    private key means that installed apps can no longer be updated.
  - It checks at start and every four hours, downloads in the background,
    and shows `UpdateState` (`docs/bridge.md`): "Thatch 0.4.0 is ready.
    Restart now / Later", with a link to the release notes.
  - The person can turn the checks off. They are the app's only requests
    that do not go to a cluster.
- **GitHub Pages from `docs/site/`.**
  - A static page, made without a framework, deployed by
    `.github/workflows/pages.yml` on a push to `main`.
  - Its buttons point to the latest release's installer and dmg, read
    from the GitHub API. It says what SmartScreen and Gatekeeper will
    show.
  - Its address is `thatch2000.de`; it was `maltej.github.io/thatch`
    until the project moved to github.com/thatch2000, and that address
    sends visitors on.
- **Signing, later**, before the app is handed to people beyond the
  first testers.
  - Windows: the SignPath Foundation, with Apache-2.0 as the licence;
    Azure Artifact Signing is the fallback. Either is a
    `bundle.windows.signCommand`.
  - macOS: an Apple Developer ID, with notarization. Its secrets are in
    `release.yml` as comments.
- **Linux, later**, in the same matrix on `ubuntu-22.04`: an AppImage,
  which the updater updates, and a deb. `tauri.linux.conf.json` already
  names them.

## Consequences

- People on Windows install Thatch without an administrator. On both
  platforms they keep it current without doing anything, as long as
  they restart it now and then.
- The download is about 10 MB, and an update is the whole installer
  again: Tauri's updater has no differential downloads.
- An update cannot be forged by whoever can change a release's files
  without the key; the key is the one secret that matters.
- Until it is signed, the first install trains people to click past
  SmartScreen and Gatekeeper. That is acceptable for the first testers
  only. Updates do not ask again.
- Each release is only as tested as the machines it is tried on. CI
  compiles the app on Windows and macOS on each push, but does not
  start it.
