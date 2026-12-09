# The bridge between the backend and the window

ADR 0002 decides the shape; this is the contract in detail.

- `src-tauri/` (Rust, Tauri 2) implements the backend side.
- `src/tauri-bridge.js` and `src/tauri-transport.js` implement the
  window's side on top of `@tauri-apps/api`.
- `src/devbridge.js` and the fetch transport fake both for a browser on
  `npm run dev`.

The rest of `src/` uses only `src/bridge.js` (`thatch`) and
`src/transport.js` (`request`, `stream`), never `@tauri-apps/api`
directly.

## Windows

- **One window by default.** The main window (label `main`) shows the
  list of contexts until the person opens one, and then shows that
  context, in place.
  - Opening another context, or going back to the list, switches the
    same window.
  - At each switch, the backend first cancels the window's streams
    (watches, logs, exec output) and drops its binding to the old
    context. Then the window reloads, into the new one.
- **More windows only when asked.** "Open in a new window" (an icon next
  to Open, or Ctrl/Cmd-click) opens a window with the label `ctx-<n>`
  for that context, or focuses it when one is open.
- **The backend keeps the map from window label to its current context**,
  or none. Every kube command takes the context from the calling window's
  current binding, never from an argument, so a window can reach its
  own cluster and no other. A window without a context has no kube
  commands.
  - From a switch until the window's new page asks `window_info`, kube
    commands are refused, so that a late write from the old page cannot
    reach the new cluster.
  - Each binding has a generation. A stream, or an exec plugin's output,
    delivers only while its window is in the generation it was started
    in.
  - `window_info` is a page's first call (`thatch.ready()`). It ends what
    the window's page before it started, also after a plain reload.
- **What a window may call** is set by its capability
  (`src-tauri/capabilities/`).
  - The main window may be either the list or a context, so it may call
    what both call.
  - A `ctx-<n>` window cannot add or remove kubeconfigs, nor install,
    remove, or turn plugins on or off: no `addKubeconfigFile`,
    `addKubeconfigText`, `removeSource`, `installPluginFile`,
    `marketplaceInspect`, `marketplaceInstall`, `removePlugin`,
    `setPluginEnabled`, and no file dialog. It may list the plugins and
    read the marketplace's index (`marketplaceIndex`).
  - Since 0.4, a `ctx-<n>` window may add what a plugin hands it and the
    person confirms there (`pluginAddKubeconfig`,
    `pluginAddLinkedContext`, `describePluginKubeconfig`): the dialog is
    in the window whose plugin asked. The backend checks the plugin's
    grant again; a linked context's source is that window's context.
- **Every window loads the same `index.html`.** The window asks
  `thatch.window()` which context it has, if any.
- **Routing** in the window uses the hash: `#/`,
  `#/kinds/<group>/<version>/<plural>`, and so on.

## The transport: `src/transport.js`

```js
// One request. The body is text: JSON as the server sent it.
request({ method = 'GET', path, query, headers, body, signal })
  -> Promise<{ status: number, contentType: string, text: string }>

// A streaming request: a watch, or a log that follows. onChunk gets the
// body as it comes, as text, in pieces that need not end at a line.
// Resolves when the server ends the body; aborting the signal ends it,
// and then it resolves too.
stream({ method = 'GET', path, query, headers, signal }, onChunk, onStart?)
  -> Promise<{ status: number, contentType: string }>
// onStart({ status, contentType }) is called once, before the first chunk,
// so that the caller can tell an error's body from data.
```

- `path` starts with `/api`, `/apis`, `/openapi` or `/version`. `query`
  is an object or a `URLSearchParams`. Only the headers `Accept` and
  `Content-Type` are passed on.
- **When the server cannot be reached**, or the exec plugin fails, the
  result has `status: 502` and `text` holds a `Status`
  (`{kind: 'Status', status: 'Failure', message, reason: 'ThatchConnect'}`).
- **Paths outside the allowlist** give `400` with a `Status`.
- **In a stream**, a status other than 2xx comes as its result. The body
  of an error goes to `onChunk` like any other body.
- **Outside Tauri** (dev in a browser), `transport.js` uses
  `fetch('/kube' + path)`, which Vite proxies to `kubectl proxy`.
- **Inside Tauri** it uses `src/tauri-transport.js`:
  - `request` is `invoke('kube_request', { req: { method, path, query, headers, body } })`
    and returns `{ status, contentType, text }`.
  - `stream` is `invoke('kube_stream', { req: {…}, onEvent: channel })`
    with a `Channel`. The channel's messages are:
    - `{ event: 'start', status, contentType }`
    - `{ event: 'chunk', text }`
    - `{ event: 'end' }`
    - `{ event: 'error', message }`

    The invoke returns a stream `id`. `signal` aborting calls
    `invoke('kube_cancel', { id })`. The promise resolves on `end`, and
    on `error` after `start`. It rejects on `error` before `start`.
- **For a plugin** (`req.plugin`: its id), `request` and `stream` are
  `invoke('plugin_kube_request', { plugin, req })` and
  `invoke('plugin_kube_stream', { plugin, req, onEvent })`, with the same
  answers. The backend holds the request to what the plugin declares and
  the person granted (ADR 0008): one beyond them, or of a plugin that is
  not installed, turned on, valid and granted, answers `403` with a
  `Status` whose message says why. `kube_cancel` ends such a stream too.
  The window checks the same rules first (`src/plugin-host/relay.js`).

## The bridge: `thatch` from `src/bridge.js`

`bridge.js` exports `thatch`: `src/tauri-bridge.js`'s inside Tauri
(`'__TAURI_INTERNALS__' in window`), `src/devbridge.js`'s outside. All
calls return promises, and `on…` registrations return an unsubscribe
function.

| Call | Backend | Returns |
|------|---------|---------|
| `platform` | `invoke('app_info')` once | `'windows' \| 'macos' \| 'linux'` (a string, set before first use: `bridge.js` awaits `ready()`) |
| `ready()` | | resolves when `platform` and `window()` are known |
| `version()` | `app_info` | `'0.1.0'` |
| `openExternal(url)` | opener plugin | opens an `https:` URL in the system's browser |
| `window()` | `invoke('window_info')` | `{ context: string \| null, label }` |
| `contexts()` | `invoke('contexts_list')` | `ContextsState` |
| `onContexts(cb)` | event `contexts-changed` | `cb(ContextsState)` when a kubeconfig changes, one is added or one is removed |
| `addKubeconfigFile(path?)` | dialog plugin, then `invoke('contexts_add_file', { path })` | `ContextsState`. Without a path, a file dialog opens. A path that is already there is not added twice |
| `pathForFile(file)` | | dropping is done with Tauri's drag-drop event instead: `onFileDrop(cb)` |
| `onFileDrop(cb)` | `getCurrentWebview().onDragDropEvent` | `cb([paths])` when files are dropped on the window |
| `addKubeconfigText(text, label)` | `invoke('contexts_add_text', { text, label })` | `ContextsState`. The text is kept encrypted (ADR 0003). If it is not a kubeconfig, it is rejected with a message |
| `removeSource(id)` | `invoke('contexts_remove_source', { id })` | `ContextsState`. Only sources of the kind `file`, `pasted`, `linked` and `account` can be removed; removing a linked context drops its recipe and the credentials in memory; removing an `account:<id>` deletes the item in the account (here at once, on the server with the next sync, on every device after theirs) |
| `describePluginKubeconfig(text)` | `invoke('plugin_describe_kubeconfig', { text })` | `{ contexts: [{ name, renamedFrom, cluster, server, user, namespace, insecure }], tokenExpiresAt, problem }` of a kubeconfig a plugin hands the window, for its dialog: no secret comes back. `problem`: why a plugin may not add it (an exec or auth-provider user, a file it names); `renamedFrom`: its name is taken, so it gets `name (2)`; `tokenExpiresAt`: a bearer token's JWT `exp` (seconds), else `null` |
| `pluginAddKubeconfig(plugin, text, { name, session, ttl })` | `invoke('plugin_add_kubeconfig', …)` | `{ state: ContextsState, contexts: [names] }`. Only for a plugin granted `kubeconfigs: { add: true }` (checked again), with a kubeconfig without exec or files. `session: true`: kept in memory only, and gone after `ttl` seconds (at most 30 days); else kept encrypted as a pasted source. Either source carries its `plugin` |
| `pluginAddLinkedContext(plugin, { name, badge, path, body, kubeconfigPath, expiresPath })` | `invoke('plugin_add_linked_context', …)` | `{ state, name, existed }`. A linked context: its source is the calling window's context; the backend keeps only the recipe, a POST of `body` to `path` (an object's subresource, within one of the grant's `contexts.link` patterns, checked again), and reads the kubeconfig at `kubeconfigPath` of the answer (base64 or plain) when it needs one: when the context is first used, shortly before the credentials end (`expiresPath`, else the token's `exp`, else 10 minutes), and on a 401. It is held in memory only. Its name is `<source> › <name> (<badge>)`; one with the same source and path `existed` |
| `pluginSkills()` | `invoke('plugin_skills')` | `[{ plugin, id, name, description, dir, files: [{ path, text }] }]`: 0.4, the skills for Claude of the plugins that run in this window's context (turned on, valid, granted, activated by the cluster's API groups, read from `/apis`); `dir` is the skill's folder in `plugins/<id>/skills/`, to read only; `SKILL.md` comes first. The Claude agent calls the same function in the backend (`plugin_host::skills_of_window`) |
| `setContextPrefs(name, { readOnly?, color? })` | `invoke('contexts_set_prefs', { name, prefs })` | `ContextsState` |
| `openContext(name, { newWindow }?)` | `invoke('contexts_open', { name, newWindow })` | `undefined`. Without `newWindow`, this window switches to the context (its streams are cancelled first, then it reloads). With `newWindow: true`, it opens or focuses a window of its own for that context |
| `openStart()` | `invoke('start_open')` | `undefined`. This window switches back to the list of contexts: its streams are cancelled, its context dropped, and it reloads. In a `ctx-<n>` window opened on request, it closes that window instead and focuses `main` |
| `plugins()` | `invoke('plugins_list')` | `[{ id, version, enabled, manifest, problems, granted, pending, icons }]`: the plugins installed in the app's data directory (`plugins/<id>/`), each with its parsed `thatch-plugin.json` (ADR 0008); `problems`: what is wrong with its manifest (`docs/plugin-manifest.schema.json`); `granted`: the permissions the person granted it, or `null`; `pending`: what it declares beyond them, in words; `icons`: the text of the SVGs its manifest names as icons (its `icon`, its perspectives'), by path, those of at most 64 KB that are SVGs (`crates/thatch-plugins/src/icons.rs`), which the window shows only as images |
| `onPlugins(cb)` | event `plugins-changed` | `cb(plugins)` when one is installed, removed, enabled or disabled |
| `inspectPluginFile(path?)` | dialog plugin, then `invoke('plugins_inspect_file', { path })` | `{ path, id, version, manifest, problems, installed, granted }` of a package, read without installing it, for the permissions dialog: `installed` is the version installed, or `null`; `granted`, what is granted to that id. `null` when the dialog is cancelled |
| `installPluginFile(path?, { grant? })` | dialog plugin, then `invoke('plugins_install_file', { path, grant })` | the plugins. Takes a `.thatch` package (a zip with `thatch-plugin.json` at its root) or a `thatch-plugin.json` file. Rejects a manifest that does not parse or lacks `id`/`version`. With `grant: true`, what the manifest declares is granted as it is installed |
| `grantPlugin(id)` | `invoke('plugins_grant', { id })` | the plugins. Grants an installed plugin what its manifest declares; refuses one with problems. Grants are kept in `<app data>/plugin-grants.json` |
| `removePlugin(id)` | `invoke('plugins_remove', { id })` | the plugins |
| `setPluginEnabled(id, on)` | `invoke('plugins_set_enabled', { id, on })` | the plugins |
| `marketplaceIndex({ refresh? })` | `invoke('marketplace_index', { refresh })` | `{ index, fetchedAt, error }`: the marketplace's index as the backend checked it (entries and versions that are not sound left out), or `null`; `fetchedAt`, when it was read (RFC 3339) or `null`; `error`, why it could not be read now, and then `index` is the one read before. Read anew with `refresh: true`, at the first call of a run, or when it is a day old |
| `onMarketplace(cb)` | event `marketplace-changed` | `cb({ index, fetchedAt, error })` when the backend read the index, at the start and once a day, and after it updated plugins |
| `marketplaceInspect(id, version)` | `invoke('marketplace_inspect', { id, version })` | `{ path, id, version, manifest, problems, installed, granted, sha256 }`, as `inspectPluginFile`'s, of the package the index names for that version, downloaded and checked against its SHA-256, without installing it. Only in `main` |
| `marketplaceInstall(id, version, { grant? })` | `invoke('marketplace_install', { id, version, grant })` | the plugins. Installs that version's package, checked against the index's SHA-256 again; with `grant: true`, what it declares is granted. Only in `main` |
| `setTheme(theme)` | `invoke('window_set_theme', { theme })` | `undefined`: `'light'`, `'dark'`, or `null` to follow the system. The window's native title bar and frame match the theme the window applies. The backend keeps the theme, and makes every new window with it, so that its title bar matches from the first paint |
| `connect()` | `invoke('cluster_connect')` | see below |
| `clusterEndpoint()` | `invoke('cluster_endpoint')` | `{ server, caData, insecure }` of the window's context's cluster: its server, its certificate authority as base64 PEM (from `certificate-authority-data`, or the file `certificate-authority` names) or `null`, and whether TLS is not verified. Nothing of the user: a flow's kubeconfig for a service account (ADR 0011) is made of it and a token from a TokenRequest |
| `onExecOutput(cb)` | `invoke('exec_output_listen', { onEvent: channel })` once per window, with a `Channel`: an event emitted to one window also reaches listeners in others | `cb({ text })` for each line an exec plugin writes to stderr while it runs for this window |
| `agent.status()` | `invoke('agent_status')` | `{ claude: { path, version, error } \| null, missing, installUrl, mode: 'apiKey' \| 'cloud' \| null, hasKey, cloud: { provider, label } \| null, encryption, settings, builtinChoices, context: { name, readOnly, choice: { writes, builtin } } \| null }`: "Hook up Claude" (ADR 0012). `cloud`: a provider the login shell's environment sets up; `context`, the window's |
| `agent.setKey(key)` / `agent.forgetKey()` | `invoke('agent_set_key', { key })`, `invoke('agent_forget_key')` | `undefined`. The Anthropic API key is sealed in the vault (the OS keychain) and never comes back to a window |
| `agent.setSettings(patch)` | `invoke('agent_settings_set', { patch })` | the settings. `patch`: `{ mode?, provider?, model?, context?, choice?: { writes, builtin } }`, kept in `<app data>/claude/settings.json` |
| `agent.check()` | `invoke('agent_check')` | `{ ok, message }`: the key against Anthropic's Models API, or the CLI's `auth status` with the cloud provider |
| `agent.start({ namespace, resume }, onEvent)` | `invoke('agent_start', { namespace, resume, onEvent: channel })` | the session's info `{ sessionId, context, namespace, readOnly, writes, credentials, skills, plugins, tools, builtin, terminal }`. Starts the window's Claude session, or attaches to the one that runs and plays its history again. `onEvent` gets `AgentEvent`s: `{ type: 'status', state, message }`, `{ type: 'info', info }`, `{ type: 'claude', message }` (the CLI's stream-json), `{ type: 'user', text }`, `{ type: 'approval', item: { id, kind: 'change' \| 'action' \| 'flow' \| 'permission', reason, data, at } }`, `{ type: 'resolved', id, outcome }`, `{ type: 'audit', entry }`, `{ type: 'stderr', text }` |
| `agent.send(text)` | `invoke('agent_send', { text })` | `undefined`: the person's turn |
| `agent.decide(id, decision)` | `invoke('agent_decide', { id, decision })` | `undefined`. `decision`: `{ decision: 'apply' }`, `{ decision: 'edit', body }`, `{ decision: 'reject', message }`, `{ decision: 'done', result }` (an action gone through), `{ decision: 'allow', updatedInput? }` (a permission) |
| `agent.stop()` | `invoke('agent_stop')` | `undefined`: ends the CLI's process tree |
| `agent.terminal()` / `agent.terminalRevoke()` | `invoke('agent_terminal')`, `invoke('agent_terminal_revoke')` | `{ url, token, name, command }`: a token for the person's own Claude Code, and the `claude mcp add` command with it; revoked with the session or on request |
| `agent.skills()` | `invoke('agent_skills')` | `{ root, files: [{ path, exists }] }`: what installing the window's plugins' skills into `~/.claude/skills/thatch-<name>/` would write |
| `agent.exportSkills()` / `agent.installSkills({ confirmed })` | `invoke('agent_skills_write', { install, confirmed })` | the paths written (`exportSkills`: `null` when the folder dialog, which the backend opens, was cancelled). Nothing is written without `confirmed: true` |
| `update.state()` | `invoke('update_state')` | `UpdateState` |
| `update.onState(cb)` | event `update-changed` | `cb(UpdateState)` |
| `update.check()` | `invoke('update_check')` | `UpdateState` |
| `update.restart()` | `invoke('update_restart')` | installs a downloaded update and restarts |
| `update.setAuto(on)` | `invoke('update_set_auto', { on })` | `UpdateState`, with the checks turned on or off |
| `account.status()` | `invoke('account_status')` | `AccountStatus` (below). Also in a `ctx-<n>` window; every other `account.*` call only in `main` |
| `account.onStatus(cb)` | event `account-changed` | `cb(AccountStatus)` when it changes: a sign-in or out, a sync's start and end, an error |
| `account.signUp(email, password)` | `invoke('account_sign_up', { email, password })` | `undefined`. Makes the account (new salt and vault key, the keys the password gives); the server mails a link to confirm the address, which opens in the browser |
| `account.signIn(email, password)` | `invoke('account_sign_in', { email, password })` | `AccountStatus`, after the first sync. Signs in as a `desktop` client, device: this computer's name; the session's token and the vault key go to the OS keychain, never to a file or a window. Refused without a keychain, or while signed in |
| `account.unlock(password)` | `invoke('account_unlock', { password })` | `AccountStatus`: `locked` (the keychain has the session but not the vault key) → `ready`, by signing in anew; the old session ends |
| `account.signOut()` | `invoke('account_sign_out')` | `AccountStatus`. Ends the session, forgets the token and the vault key, and hides the account's kubeconfigs; their sealed copies stay (see below) |
| `account.changePassword(old, new)` | `invoke('account_change_password', { oldPassword, newPassword })` | `undefined`. The vault key is sealed with the new password's keys; this session stays, every other ends |
| `account.requestReset(email)` | `invoke('account_request_reset', { email })` | `undefined`; the reset's link opens in the browser. `confirmReset` and `confirmSignup` are not offered on the desktop: they reject with a message |
| `account.sync()` | `invoke('account_sync')` | `AccountStatus`; an error is in its `error` |
| `account.sessions()` / `account.endSession(id)` | `invoke('account_sessions')`, `invoke('account_end_session', { id })` | `[{ id, client, device, createdAt, lastUsedAt, expiresAt, current }]`, as the server lists them; ending this computer's own signs it out |
| `account.deleteAccount(password)` | `invoke('account_delete', { password })` | `undefined`. The server deletes everything; the kubeconfigs stay on this computer as pasted ones |
| `account.setServer(url)` | `invoke('account_set_server', { url })` | `AccountStatus`. https, or http on `localhost`/`127.0.0.1`; only while signed out, and not when `THATCH_ACCOUNT_URL` sets it. Kept in `<app data>/account.json` |
| `account.upload(sourceId)` | `invoke('account_upload', { sourceId })` | `AccountStatus`, after a sync. Puts a `file` (`env`, `default`) or `pasted` source into the account, with its contexts' preferences: a pasted one moves there; a file stays where it lies and is read there (its contexts' names win over the account's copy on this computer). Refused for a kubeconfig that names files (a CA, a certificate, a token file), which would not work elsewhere |

`connect({ onBusy })`, only in a context's window, returns one of the
below. In the browser, a 429 is asked again as its Retry-After says
(web/connect.js), and `onBusy(n)` hears of attempt `n`; the desktop takes
no argument.

- `{ ok: true, server, version, user: { username, groups }, namespace }`.
  `version` is `/version`'s `gitVersion`. `user` comes from a
  `SelfSubjectReview`, or `{ username: null, groups: [] }` when the
  cluster does not serve one.
- `{ ok: false, error, kind }`, where `kind` is `'unreachable'`,
  `'unauthorized'`, `'exec'` or `'config'`; in the browser also
  `'busy'`, when the Thatch server still answered 429 with one of its
  limits on what runs at once ("At most N …"), and `'limited'` for any
  other 429 (the API server's own, or the server's limit on attempts to
  open a context). The desktop gives neither.

```ts
type ContextsState = {
  contexts: Array<{
    name: string;          // unique over all sources; a duplicate in a later source is left out
    cluster: string;
    server: string;        // https://…
    user: string;          // the kubeconfig's user entry's name
    namespace: string | null;
    exec: boolean;         // its user has an exec plugin
    execCommand: string | null; // e.g. 'gardenlogin', 'kubectl-oidc_login'
    source: string;        // the id of its source
    linked: { id: string; from: string; plugin: string; badge: string | null } | null;
                           // 0.4: a linked context, whose credentials come through the context from
    readOnly: boolean;     // the person's preference
    color: string | null;  // a CSS colour, the person's preference
  }>;
  current: string | null;  // current-context of the first source that has one
  sources: Array<{
    id: string;            // 'env:<path>' | 'default:<path>' | 'file:<path>' | 'pasted:<uuid>' | 'wsl:<distro>' | 'linked:<uuid>' | 'account:<itemId>'
    kind: 'env' | 'default' | 'file' | 'pasted' | 'wsl' | 'linked' | 'account';
    path: string | null;   // the file read; null for pasted
    label: string;         // for the person: the file's path, the label given, 'WSL: Ubuntu'
    error: string | null;  // why it could not be read
    contexts: number;
    plugin?: string;       // 0.4: the plugin that handed it (pasted, linked)
    session?: boolean;     // 0.4: kept for this session only
    expiresAt?: number;    // 0.4: when a session's source goes (seconds)
  }>;
  encryption: boolean;     // pasted kubeconfigs are kept encrypted (the OS keychain); false: only for the session
};

type UpdateState = {
  status: 'disabled' | 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'ready' | 'error' | 'unsupported';
  auto: boolean;           // the checks are on
  version?: string;        // the update's
  notes?: string;          // its release notes
  percent?: number;        // while downloading
  error?: string;
  url?: string;            // the release's page, for builds that cannot install it themselves
};
```

`unsupported` is the status of a build that cannot update itself, such
as a development run (`tauri dev`). `url` then links to the release,
when one is known.

## The account

The Thatch account (thatch-backend `docs/spec.md` §8) on the desktop is
`src-tauri/src/account.rs`, with the server's client in
`crates/thatch-account` (`client.rs`).

```ts
type AccountStatus = {
  server: string;          // https://cloud.thatch2000.de, the one chosen, or THATCH_ACCOUNT_URL
  email: string | null;    // null when signed out
  state: 'signedOut' | 'locked' | 'ready' | 'offline'; // 'offline': the browser's only
  syncing: boolean;
  lastSync: string | null; // RFC 3339
  error: string | null;    // for the person: the last sync's or the keychain's
  notice: string | null;   // what the person should know that is not an error: on the
                           // desktop, kubeconfigs kept here as pasted ones; in the
                           // browser, why it signed out (reason)
  reason?: 'ended' | 'expired' | 'deleted' | 'reset' | 'pending' | null; // the browser's only
  items: number;           // kubeconfigs in the account
  canChangeServer: boolean; // false while signed in, or when THATCH_ACCOUNT_URL sets the server
};
```

The window shows `notice` beside the status, and on the browser's
sign-in page. The browser's states and reasons, and its
`account.retry()`, are in `docs/web.md` ("The session in the browser").

- **The account's kubeconfigs** are sources of the kind `account`, id
  `account:<itemId>`, label the item's label, after the pasted ones.
  Each item (its JSON, with the kubeconfig and the contexts'
  preferences) is also kept sealed in the local vault by its id, so that
  it works offline and its exec plugins run as any kubeconfig's. Changing
  a preference of an account's context writes it into the item.
- **Sync**: at sign-in, at the start, every five minutes, after a change
  here, and on request. It reads `/v1/vault?since=` and then writes what
  changed here. When an item changed here and there, both are kept: the
  server's as the item, this computer's as a new item
  `<label> (conflict copy)`; the same content here and there is no
  conflict. A change wins over a deletion. The conflict copy is in
  `account.json` before the item's copy here is overwritten, so a sync
  that stops half-way loses nothing. A problem with one item (it cannot
  be opened, say an item of a newer Thatch, or its copy here cannot be
  read) is in `error`, does not stop the others, and the revision read up
  to stays below it, so that each sync tries it again. A write whose
  answer did not come may have been done: the digest of its blob is kept,
  and the server having that blob is this computer's write, not a
  conflict (a deletion before the next sync deletes it there too). The
  first sync after the start, and one a day, read the whole vault
  (`since` 0), as does a sync that finds the account's revision below its
  own: a vault the server restored from a backup is read again then. An
  item there at a lower revision than this computer saw is kept as a
  change here would be (a conflict copy if it differs).
- **`account.json`** in the app's data directory: the server, the
  account, the revision, and per item its label, revision, and the
  digest of a write whose answer has not come. No secret.
- **Signing out**, and a session the server ended (401: a password
  changed or a reset elsewhere, the session ended), hide the account's
  kubeconfigs; their sealed copies stay, and come back at the next
  sign-in to the same account. What the account does not have at all
  then (it was reset) becomes pasted kubeconfigs, with a `notice`, and
  `upload` puts them into the account again. Signing in to another
  account, or deleting the account, also turns the copies into pasted
  kubeconfigs: this computer never loses a kubeconfig the account cannot
  give back.

## Marketplace

The marketplace's index is read by the backend, never by the window
(`src-tauri/src/marketplace.rs`, checks in
`crates/thatch-plugins/src/market.rs`): from
`https://thatch2000.github.io/thatch-plugins/index.json`, or
`THATCH_MARKETPLACE_URL` (https, or http on `127.0.0.1`/`localhost`). It
is read at the start, once a day and on `refresh`, with the ETag of the
one kept in `<app data>/marketplace/`, without cookies and with the
User-Agent `Thatch`; at most 5 MB. The index is not signed yet. A
package is downloaded only from the URL its version has in the index,
which must be a release asset,
`https://github.com/<owner>/<repo>/releases/download/<tag>/<file>`;
redirects are followed, at most 5, only to
`objects.githubusercontent.com` or `release-assets.githubusercontent.com`.
It is kept in `<app data>/marketplace/packages/<id>-<version>.thatch` only
when its SHA-256 is the index's, and its manifest is that id and version.
Once a day the backend updates an installed plugin by itself when the
index has a newer released version that takes this Thatch, whose
manifest is sound and declares nothing beyond what was granted; the
grant stays. Any other update waits for the person: the window offers it
with `marketplaceInspect` and `marketplaceInstall`. Then
`plugins-changed` and `marketplace-changed` are emitted.

In the browser (`src/web/webbridge.js`, `src/web/plugins.js`; `docs/web.md`,
"Plugins") the Thatch server reads the index and fetches, checks and
unpacks the packages, with the same rules (thatch-backend `src/plugins.rs`,
spec §12); the window gets the index from `GET /v1/plugins/index` and a
version's manifest from `GET /v1/plugins/<id>/<version>`. What is
installed, turned on and granted is kept in the browser (IndexedDB
`thatch-plugins`), not in the account. `marketplaceInspect` answers the
same shape (its `path` is `marketplace:<id>@<version>`); `inspectPluginFile` and
`installPluginFile` reject (a package from a file is the desktop's);
`pluginSkills()` is `[]`. The window updates an installed plugin by
itself, under the desktop's rule, when it reads a newer index.

## Plugin frames

A plugin's code runs in sandboxed iframes (`sandbox="allow-scripts"`:
an opaque origin; ADR 0008), never in a window itself. The backend
serves them with the custom protocol `thatch-plugin`, at
`thatch-plugin://localhost/…` on Linux and macOS and
`http://thatch-plugin.localhost/…` on Windows
(`crates/thatch-plugins`, `protocol.rs`):

| Path | What |
|------|------|
| `/_host/plugin-api.js` | `@thatch/plugin-api`, the frame's end of the RPC (`crates/thatch-plugins/frame/`) |
| `/_host/frame.css` | the frame's base styles, on the window's theme variables |
| `/<id>/.thatch-frame.html` | a frame's page: it loads the API, which imports the plugin's `main` |
| `/<id>/<file>` | the plugin's files, as installed |

Each answer has a strict content security policy: scripts and styles
only from `/_host/` and the plugin's own directory, `connect-src 'none'`
(no network), no frames, forms or base. A plugin's files are served
only while it is installed, turned on, valid and granted; else `403`.
In dev, Vite serves the same paths at the page's origin from the
directories `THATCH_DEV_PLUGINS` names (`vite.config.js`).

In the browser the Thatch server serves them at the app's own origin,
under `/plugin-frame/` (thatch-backend `src/plugins.rs`), with the
version in the path:

| Path | What |
|------|------|
| `/plugin-frame/_host/plugin-api.js`, `frame.css` | the web build's copies of `crates/thatch-plugins/frame/` (`vite.config.js`, `webFrame`) |
| `/plugin-frame/<id>/<version>/.thatch-frame.html` | a frame's page; an import map sends `/_host/…` to `/plugin-frame/_host/…` |
| `/plugin-frame/<id>/<version>/<file>` | the plugin's files, unpacked from the package the index pins |

The CSP is the desktop's, with `frame-ancestors` the app's origin; its
`sandbox allow-scripts` makes the origin opaque even when the page is
opened by itself, so the session's cookie never reaches a frame's
requests and `connect-src 'none'` forbids them anyway. Only an id and
version of the current index are served; the server never sees a grant,
so the window's relay is the only check of it there.

A frame reaches the window only with `postMessage`, the RPC that
`src/plugin-host/frames.js` describes; its requests go through
`src/plugin-host/relay.js` and then the backend, both of which check the
plugin's permissions.

Since 0.4 a frame may also call (`@thatch/plugin-api`):

| Call | What |
|------|------|
| `thatch.addKubeconfig(text, { name, ttl? })` | asks the person, in a dialog of the window: "The plugin … wants to add a kubeconfig for the cluster … (server, user, valid until)": Add for this session, Keep it, or Cancel; then offers Open and Open in a new window. Answers `{ added, contexts, kept: 'session' \| 'kept' }` or `{ added: false }`. Needs `permissions.kubeconfigs: { add: true }` |
| `thatch.addLinkedContext({ name, badge?, request: { method: 'POST', path, body }, kubeconfigPath, expiresPath? })` | asks the person once, with source (this window's context), target and role, then keeps the recipe (`pluginAddLinkedContext`). One there already is offered to open instead. Answers `{ added, existed, name, opened? }`. Needs a pattern of `permissions.contexts.link` (`*` is one path segment) that the path matches |
| `thatch.clipboard.writeText(text)` | copies a text (at most 1 MB), only while the frame is the window's focused element and the window has the person's activation from a click in it | Tauri's IPC is not open to a frame
(`src-tauri/src/plugin_host.rs`): its init scripts, with
`__TAURI_INTERNALS__` and the invoke key, run only in the main frame;
every document of the protocol is sandboxed by its CSP (`sandbox
allow-scripts`), so its origin is opaque even outside a sandboxed iframe,
and Tauri refuses an invoke with `Origin: null`; its `connect-src 'none'`
blocks `ipc:` besides; the app's commands refuse an invoke whose `Origin`
or `Referer` is `thatch-plugin://…`, `http(s)://thatch-plugin.localhost`
or `null`. On Linux, WebKitGTK gives the `ipc` script message handler to
every frame, and Tauri sees the page's URL for its messages, not the
frame's; so the handler is unregistered: Tauri's scripts invoke over the
`ipc` protocol, and the handler was only their fallback.

