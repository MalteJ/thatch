// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// `thatch.agent` inside Tauri (ADR 0012): src-tauri/src/agent.rs's
// commands. tauri-bridge.js hangs it on the bridge; the panel never
// imports @tauri-apps/api itself.

import { invoke, Channel } from '@tauri-apps/api/core';
import { open } from '@tauri-apps/plugin-dialog';

export const tauriAgent = {
  status: () => invoke('agent_status'),
  setKey: (key) => invoke('agent_set_key', { key: String(key || '') }),
  forgetKey: () => invoke('agent_forget_key'),
  setSettings: (patch) => invoke('agent_settings_set', { patch: patch || {} }),
  check: () => invoke('agent_check'),
  // start starts this window's session, or attaches to the one that runs;
  // onEvent gets what happened so far, then what comes.
  start: ({ namespace = null, resume = false } = {}, onEvent) => {
    const ch = new Channel();
    ch.onmessage = (e) => { try { onEvent(e); } catch (err) { console.error(err); } };
    return invoke('agent_start', { namespace, resume: !!resume, onEvent: ch });
  },
  send: (text) => invoke('agent_send', { text: String(text) }),
  decide: (id, decision) => invoke('agent_decide', { id, decision }),
  stop: () => invoke('agent_stop'),
  terminal: () => invoke('agent_terminal'),
  terminalRevoke: () => invoke('agent_terminal_revoke'),
  skills: () => invoke('agent_skills'),
  // exportSkills asks for a folder, then writes the skills into it.
  exportSkills: async () => {
    const dir = await open({ directory: true, multiple: false, title: 'Export the skills to a folder' });
    if (!dir) return null;
    return invoke('agent_skills_write', { dir: String(dir), install: false, confirmed: true });
  },
  installSkills: ({ confirmed }) => invoke('agent_skills_write', { dir: null, install: true, confirmed: !!confirmed }),
};
