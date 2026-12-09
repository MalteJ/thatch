# ADR 0010: Plugins are found in a marketplace, a catalogue on GitHub

**Status:** Proposed · **Date:** 2026-12-08

Thatch's settings have a page **Plugins**, like VS Code's Extensions. On
it a person searches the marketplace, reads a plugin's description and
permissions, and installs, updates, disables or removes it. Thatch also
suggests a plugin when a cluster serves an API group the plugin
activates on (ADR 0008).

The marketplace is the repository
[github.com/thatch2000/thatch-plugins](https://github.com/thatch2000/thatch-plugins):

- **The catalogue** is one entry per plugin in it, added and changed by
  pull request and reviewed there.
- **The index.** Its GitHub Actions build the catalogue into one signed
  index and publish it on GitHub Pages.
- **The packages** stay in the plugins' own repositories, as release
  assets. The index pins each version by its hash.

## Context

VS Code's marketplace is a service with accounts, publishers,
verification and statistics. That is more than Thatch needs now, and
more than one person can run.

A catalogue in a Git repository is a known way to do it with no
server: Homebrew's taps, winget's manifests, Krew's index for kubectl
plugins. Pull requests are the review, the history is the audit, and
GitHub Pages serves the result. Krew, the closest relative, pins every
plugin's archive by its SHA-256 in the index.

A plugin acts in clusters with the person's rights. What protects the
person:

- the permissions they grant (ADR 0008);
- the review of the catalogue's pull requests;
- that what is installed is what was reviewed.

## Decision

### The catalogue (`thatch2000/thatch-plugins`)

- **`plugins/<publisher>.<name>.json`**, one file per plugin:
  - its id, name, publisher, description, homepage and repository;
  - its licence, its icon, and its activation groups;
  - its versions. Each version has:
    - the package's URL (a release asset of the plugin's repository);
    - its SHA-256;
    - the manifest's permissions as reviewed;
    - `engines.thatch`.
- **`publishers/<publisher>.json`**: the publisher's name, GitHub
  account, and the ed25519 public key it signs its packages with
  (minisign).
- **A pull request adds a plugin or a version.** Its CI checks it:
  - downloads the package and checks its hash and its publisher's
    signature;
  - validates its manifest against the schema;
  - compares the manifest's permissions with the entry;
  - lists what changed in the permissions since the last version, for
    the reviewer.

  A maintainer merges.
- **`index.json`** is built on every merge to `main`: all plugins with
  all their versions. It is signed with the marketplace's key
  (`index.json.minisig`) and published at
  `https://thatch2000.github.io/thatch-plugins/index.json`. The key's
  public half is built into Thatch. Thatch 0.4.2 and earlier read it at
  `https://maltej.github.io/thatch-plugins/index.json`, from before the
  project moved to github.com/thatch2000, and follow no redirect: there
  `MalteJ/maltej.github.io` mirrors it every hour.
- **Its site** shows the same catalogue as pages, one per plugin, for
  people who look before they install.

### In Thatch

- **Settings → Plugins:**
  - **Installed**: version, publisher, permissions granted, and the
    clusters it is active in. Each can be updated, turned off for a
    context or everywhere, or removed.
  - **Marketplace**: a search over the index by name, description and
    activation group. A plugin's page shows its description, versions,
    permissions, publisher and repository.
  - **Recommended for this cluster**: plugins whose activation groups
    the window's cluster serves.
- **Install.** Thatch:
  1. reads the index and checks its signature;
  2. downloads the package;
  3. checks its SHA-256 against the index and its signature against the
     publisher's key;
  4. shows its permissions, and installs it into the app's data
     directory when the person grants them.

  Nothing in a package runs before that.
- **Updates.**
  - Thatch reads the index at start and once a day, and updates plugins
    by itself when the new version needs no more permissions than the
    person granted. Otherwise it asks.
  - The person can pin a version.
  - A version removed from the index for a reason (`yanked`, with the
    reason) is turned off where it is installed, and the person is
    told.
- **From a file.** A `.thatch` file can be installed by hand, for a
  plugin under development or a private one, with the same permissions
  dialog and a note that nobody reviewed it. Organisations can name an
  index of their own in the settings, with its key, beside or instead
  of the public one.
- **The index is read without a cookie or an id.** Thatch sends nothing
  about the person or their clusters; suggestions are computed locally.

### The first entries

- **`maltej.feos`**: the FeOS plugin (ADR 0008), released from
  [thatch2000/thatch-plugin-feos](https://github.com/thatch2000/thatch-plugin-feos).
  Every plugin has a repository of its own, named `thatch-plugin-<name>`
  by convention.

## Consequences

- No server to run: the marketplace is a repository, its Actions, and
  Pages. It grows by pull request, with a review for every plugin and
  every version.
- A review of a version is the protection, together with the
  permissions. A popular plugin's new version waits for a merge, which
  is slower than VS Code's marketplace, and safer.
- Two keys matter and must be kept well:
  - the marketplace's, for the index;
  - each publisher's, for its packages.

  Losing the marketplace's key means a Thatch release with a new
  public key.
- Download counts and ratings are not available, since the packages
  are served by GitHub releases and Thatch sends nothing. That is
  intended.
