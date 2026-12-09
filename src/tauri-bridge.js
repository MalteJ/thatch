// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The bridge inside Tauri (docs/bridge.md, "The bridge"): src-tauri's
// commands, events and channels, and the dialog and opener plugins.
// bridge.js exports it as `thatch`; the rest of src/ never imports
// @tauri-apps/api itself.

import { invoke, Channel } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';
import { tauriAgent } from './views/claude/tauri-agent.js';

// unlistening turns a promise of an unlisten function into an unsubscribe
// function that works at once, even before the promise is settled.
function unlistening(promise) {
  let off = false;
  let un = null;
  promise.then((u) => (off ? u() : (un = u)), () => {});
  return () => {
    off = true;
    if (un) un();
  };
}

const safely = (cb, v) => {
  try {
    cb(v);
  } catch (e) {
    console.error(e);
  }
};

// on subscribes to an event the backend emits to every window.
const on = (event) => (cb) => unlistening(listen(event, (e) => safely(cb, e.payload)));

// The output of exec plugins comes over a channel this window gives the
// backend once: unlike an event, a channel reaches this window and no
// other.
const execListeners = new Set();
let execChannel = null;
function listenExec() {
  if (execChannel) return;
  execChannel = new Channel();
  execChannel.onmessage = (line) => execListeners.forEach((cb) => safely(cb, line));
  invoke('exec_output_listen', { onEvent: execChannel }).catch((e) => {
    execChannel = null;
    console.error('exec output', e);
  });
}

let info = null; // app_info: { platform, version }
let win = null; // window_info: { context, label }

export const thatch = {
  platform: 'windows',

  ready: async () => {
    if (!info || !win) {
      [info, win] = await Promise.all([invoke('app_info'), invoke('window_info')]);
      thatch.platform = info.platform;
      // window_info is the page's first call: the backend ends what the
      // page before it in this window started. A window with a context
      // listens before it connects, so that no line of an exec plugin is
      // missed.
      if (win.context) listenExec();
    }
  },

  version: async () => {
    await thatch.ready();
    return info.version;
  },

  openExternal: async (url) => {
    if (!/^https:\/\//i.test(String(url))) throw new Error(`Only https: links are opened: ${url}`);
    await openUrl(String(url));
  },

  window: async () => {
    await thatch.ready();
    return { ...win };
  },

  // In the main window, it switches back to the list and the page loads
  // again; a window opened on request closes.
  openStart: () => invoke('start_open'),

  // The backend turns this window's title bar, and makes the next windows
  // with the theme from the start.
  setTheme: (theme) => invoke('window_set_theme', { theme: theme === 'light' || theme === 'dark' ? theme : null }),

  // --- Contexts ------------------------------------------------------------

  contexts: () => invoke('contexts_list'),
  onContexts: on('contexts-changed'),

  // Without a path, a file dialog asks for one; when it is cancelled, the
  // state is as it was.
  addKubeconfigFile: async (path) => {
    let p = path;
    if (!p) {
      const picked = await open({ title: 'Add a kubeconfig', multiple: false, directory: false });
      if (!picked) return invoke('contexts_list');
      p = Array.isArray(picked) ? picked[0] : picked;
    }
    return invoke('contexts_add_file', { path: String(p) });
  },

  onFileDrop: (cb) =>
    unlistening(
      getCurrentWebview().onDragDropEvent((e) => {
        if (e.payload.type === 'drop' && e.payload.paths?.length) safely(cb, e.payload.paths);
      }),
    ),

  addKubeconfigText: (text, label) => invoke('contexts_add_text', { text: String(text ?? ''), label: label ?? null }),
  removeSource: (id) => invoke('contexts_remove_source', { id }),
  // A context a plugin hands the window (ADR 0011), after the person
  // confirmed it: the backend checks the plugin's grant again.
  describePluginKubeconfig: (text) => invoke('plugin_describe_kubeconfig', { text: String(text) }),
  pluginAddKubeconfig: (plugin, text, { name = '', session = true, ttl } = {}) =>
    invoke('plugin_add_kubeconfig', { plugin, text: String(text), name, session: !!session, ttl: ttl ?? null }),
  pluginAddLinkedContext: (plugin, { name, badge, path, body, kubeconfigPath, expiresPath }) =>
    invoke('plugin_add_linked_context', { plugin, name, badge: badge ?? null, path, body: body || {}, kubeconfigPath, expiresPath: expiresPath ?? null }),
  // The skills for Claude of the plugins that run in this window's context.
  pluginSkills: () => invoke('plugin_skills'),
  // The Claude Agent of this window (ADR 0012).
  agent: tauriAgent,
  setContextPrefs: (name, prefs) => invoke('contexts_set_prefs', { name, prefs: prefs || {} }),
  // Without newWindow, this window switches to the context and its page
  // loads again; with it, the context opens in a window of its own.
  openContext: async (name, { newWindow = false } = {}) => {
    await invoke('contexts_open', { name, newWindow: !!newWindow });
  },

  // --- The window's cluster -------------------------------------------------

  connect: () => invoke('cluster_connect'),
  // clusterEndpoint is the window's cluster's { server, caData, insecure }:
  // for a kubeconfig a flow makes for a service account (ADR 0011).
  clusterEndpoint: () => invoke('cluster_endpoint'),

  onExecOutput: (cb) => {
    execListeners.add(cb);
    listenExec();
    return () => execListeners.delete(cb);
  },

  // --- Plugins (ADR 0008): installed, listed, granted, turned on and off.
  // Their code runs only in frames of their own, once granted. -------------

  plugins: () => invoke('plugins_list'),
  onPlugins: on('plugins-changed'),

  // inspectPluginFile reads a package's manifest without installing it,
  // for the permissions dialog. Without a path, a file dialog asks for
  // one; when it is cancelled, it gives null.
  inspectPluginFile: async (path) => {
    let p = path;
    if (!p) {
      const picked = await open({
        title: 'Install a plugin',
        multiple: false,
        directory: false,
        filters: [{ name: 'Thatch plugin', extensions: ['thatch', 'json'] }],
      });
      if (!picked) return null;
      p = Array.isArray(picked) ? picked[0] : picked;
    }
    return invoke('plugins_inspect_file', { path: String(p) });
  },
  // grantPlugin grants an installed plugin what its manifest declares.
  grantPlugin: (id) => invoke('plugins_grant', { id }),

  // Without a path, a file dialog asks for a .thatch package or a
  // thatch-plugin.json; when it is cancelled, the plugins are as they were.
  // With { grant: true }, what it declares is granted as it is installed.
  installPluginFile: async (path, { grant = false } = {}) => {
    let p = path;
    if (!p) {
      const picked = await open({
        title: 'Install a plugin',
        multiple: false,
        directory: false,
        filters: [{ name: 'Thatch plugin', extensions: ['thatch', 'json'] }],
      });
      if (!picked) return invoke('plugins_list');
      p = Array.isArray(picked) ? picked[0] : picked;
    }
    return invoke('plugins_install_file', { path: String(p), grant });
  },
  removePlugin: (id) => invoke('plugins_remove', { id }),
  setPluginEnabled: (id, on) => invoke('plugins_set_enabled', { id, on: !!on }),

  // --- The marketplace (ADR 0010): its index, read by the backend, and
  // its packages, downloaded and checked against the index's SHA-256
  // there. ---------------------------------------------------------------

  // marketplaceIndex is { index, fetchedAt, error }: the index the backend
  // keeps, read anew with { refresh: true } (or when it is a day old).
  marketplaceIndex: ({ refresh = false } = {}) => invoke('marketplace_index', { refresh: !!refresh }),
  // marketplaceInspect downloads a version's package, checks it, and reads
  // its manifest for the permissions dialog, without installing it.
  marketplaceInspect: (id, version) => invoke('marketplace_inspect', { id, version }),
  // With { grant: true }, what it declares is granted as it is installed.
  marketplaceInstall: (id, version, { grant = false } = {}) => invoke('marketplace_install', { id, version, grant: !!grant }),
  onMarketplace: on('marketplace-changed'),

  // --- Updates --------------------------------------------------------------

  update: {
    state: () => invoke('update_state'),
    onState: on('update-changed'),
    check: () => invoke('update_check'),
    restart: () => invoke('update_restart'),
    setAuto: (on) => invoke('update_set_auto', { on: !!on }),
  },

  // --- The Thatch account (thatch-backend docs/spec.md §8): the backend
  // derives the keys, keeps the session and the vault key in the keychain,
  // and syncs. A password goes to it once; no key or token comes back. ----

  account: {
    status: () => accountCall('account_status'),
    onStatus: on('account-changed'),
    signUp: (email, password) => accountCall('account_sign_up', { email: String(email ?? ''), password: String(password ?? '') }),
    signIn: (email, password) => accountCall('account_sign_in', { email: String(email ?? ''), password: String(password ?? '') }),
    signOut: () => accountCall('account_sign_out'),
    unlock: (password) => accountCall('account_unlock', { password: String(password ?? '') }),
    changePassword: (oldPw, newPw) => accountCall('account_change_password', { oldPassword: String(oldPw ?? ''), newPassword: String(newPw ?? '') }),
    requestReset: (email) => accountCall('account_request_reset', { email: String(email ?? '') }),
    // The mails' links open in the browser, which confirms them.
    confirmReset: async () => { throw new Error('A reset is confirmed in the browser, from the link in its mail.'); },
    confirmSignup: async () => { throw new Error('An address is confirmed in the browser, from the link in its mail.'); },
    sync: () => accountCall('account_sync'),
    sessions: () => accountCall('account_sessions'),
    endSession: (id) => accountCall('account_end_session', { id: String(id) }),
    deleteAccount: (password) => accountCall('account_delete', { password: String(password ?? '') }),
    setServer: (url) => accountCall('account_set_server', { url: String(url ?? '') }),
    // upload puts a file or pasted source into the account; a pasted one
    // moves there.
    upload: (sourceId) => accountCall('account_upload', { sourceId: String(sourceId) }),
  },
};

// accountCall rejects with an Error whose message is the backend's, for
// the person (spec §8: "throws with a message").
function accountCall(cmd, args) {
  return invoke(cmd, args).catch((e) => {
    throw e instanceof Error ? e : new Error(String(e));
  });
}
