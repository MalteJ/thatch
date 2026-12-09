# ADR 0003: The kubeconfig is the sign-in

**Status:** Proposed · **Date:** 2026-12-08 · Amended by ADR 0013

Thatch signs in with kubeconfigs and nothing else.

- **Where the kubeconfigs come from.** It reads the files `KUBECONFIG`
  names, or `~/.kube/config` when it names none. A person can add more
  by dropping a file on the window or picking it, and Thatch then
  remembers the file's path, not its contents. A kubeconfig pasted as
  text is kept in the app's data, encrypted with the system's keychain.
- **What a person picks.** They pick a context, and the window shows
  it, in place. The menu at the top right, headed by the context's name,
  switches to another context or back to the list. A person who wants
  several clusters side by side opens a context in a window of its own.
- **Exec plugins.** Thatch runs a context's exec plugin as kubectl
  would, in the environment of the person's login shell, and shows its
  prompts and errors.
- **Rights.** RBAC decides what a person sees. Thatch asks the API
  server what is allowed and hides what is not.

## Context

A kubeconfig is how people reach a cluster: a server, a CA, and a user
that is a client certificate, a token, or an exec plugin that gets a
token. Gardener's kubeconfigs use `gardenlogin`, and EKS's, GKE's and
AKS's use their CLIs; OIDC uses `kubelogin`. These files change. An exec
plugin caches its tokens, and a person switches contexts with
`kubectl config use-context` or another tool. Some people keep one
file, others one per cluster in `KUBECONFIG`.

On macOS and on some Linux desktops, an app started from the dock or
the menu does not get the `PATH` of the person's shell. Then
`gardenlogin` or `aws` is not found, which is a known pain in Lens and
others.

feos-admin signs in with a kubeconfig as well. It lists namespaces when
RBAC allows it and takes a typed namespace when not, and it hides the
actions an access review denies (`useCan`).

## Decision

- **Files are read where they are.**
  - `KUBECONFIG`, or `~/.kube/config`, is read at start, merged as
    kubectl merges it.
  - A file added by the person is kept as a path in the app's settings.
  - Thatch watches the files and reads them again when they change.
  - It does not write to them: switching contexts in Thatch does not
    change `current-context`.
- **Pasted kubeconfigs are encrypted.** A kubeconfig pasted as text, or
  a file a person asks to keep a copy of, is stored in the app's data
  directory, `kubeconfigs/<id>.enc`, encrypted (XChaCha20-Poly1305)
  with a random key kept in the system's keychain: the Windows
  Credential Manager, the macOS Keychain, or the Secret Service on
  Linux. Where none is available, Thatch says so and keeps the text
  only for the session.
- **A window shows one context at a time.**
  - The context's name heads the menu at the top right, which switches
    contexts; the identity the cluster sees is shown in the menu, not as
    the heading.
  - The context's namespace is the default.
  - Namespaces are listed when the person may list them; otherwise
    they are typed in and remembered for the context, as in feos-admin.
  - The context's name and its cluster's colour are in the title bar,
    so that a production cluster is never mistaken for another.
  - A context can be marked as read-only, and then the window offers no
    change at all.
- **Exec plugins run as kubectl runs them.**
  - Their environment is the person's login shell's. At start, Thatch
    reads it once from `$SHELL -ilc 'env -0'`, within five seconds, and
    on Windows from the user's environment.
  - A plugin that needs the person, such as a browser login or a
    device code, is shown its stderr in a dialog of the window.
  - `interactiveMode: Always` plugins are to be run with a terminal in
    the window. Until then, Thatch says that they need one, as kubectl
    does without a terminal.
- **On Windows**, the first platform (ADR 0009):
  - `%USERPROFILE%\.kube\config` is the default file.
  - Exec plugins are found on `PATH` with `PATHEXT`, so `gardenlogin`
    is `gardenlogin.exe`.
  - The environment is the user's, read from the registry, so that a
    `PATH` changed after login counts.
  - **Kubeconfigs in WSL.** Many people keep theirs in WSL, with exec
    plugins that are Linux binaries. Thatch finds the distributions'
    `~/.kube/config` under `\\wsl.localhost\`. It runs such a file's
    exec plugins with `wsl.exe -d <distribution> --exec sh -lc`, in the
    login shell of that distribution.
  - **Proxies.** A server is reached through the kubeconfig's
    `proxy-url`, or else through `HTTPS_PROXY` unless `NO_PROXY`
    exempts it, as kubectl does. The system's proxy settings (PAC,
    WPAD) are not read yet.
- **Rights decide, and are asked.**
  - At connect, a `SelfSubjectReview` says who the person is in this
    cluster: their user and groups.
  - For a namespace, a `SelfSubjectRulesReview` says what they may do.
  - Before an action, a `SelfSubjectAccessReview` asks whether it is
    allowed (`useCan`).
  - An action that is denied is not offered, and the reason is shown
    on hover.
- **What the window sees of a context**: its name, its cluster's server
  URL, its user's name and namespace, and whether it uses an exec
  plugin. It never sees a token, a key or a certificate.

## Consequences

- People use the kubeconfigs they already have, and a token that
  `gardenlogin` refreshes is refreshed for Thatch as well.
- A kubeconfig with a static token lies in a file as it did before
  Thatch. Thatch does not make that safer, and does not make it worse.
- Reading the login shell's environment takes a moment at start and
  runs the person's shell profile; a profile that prints or waits is
  given a time limit.
- Contexts for the same cluster with different users are different
  contexts in the switcher, which is what they are.
- On Windows, a kubeconfig in WSL works without copying it out, and its
  token cache stays in WSL. That needs WSL to be running, which
  `wsl.exe` takes care of, at the cost of a second or two for the
  first token.
