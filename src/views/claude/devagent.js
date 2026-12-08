// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// `thatch.agent` for a browser on `npm run dev` (devbridge.js): no
// backend, no `claude`; it plays recorded sessions (recorded.js), so that
// the panel can be developed, tested and photographed.
//
//   ?claude=setup     not hooked up yet: the setup dialog's first state
//   ?claude=missing   the CLI is not installed
//   ?claude=readonly  the session of a read-only context
//   ?claude=fast      the recorded session without its pauses
//   otherwise         a session with a conversation and a card to answer

import * as rec from './recorded.js';

const params = new URLSearchParams(location.search);
const mode = params.get('claude') || '';
const later = (ms) => new Promise((r) => setTimeout(r, ms));

let settings = { mode: mode === 'setup' || mode === 'missing' ? null : 'apiKey', provider: null, model: null, contexts: {}, sessions: {} };
let hasKey = settings.mode === 'apiKey';
let sink = null;
let history = [];
let running = false;

const emit = (e) => { history.push(e); if (sink) sink(e); };

async function play(events) {
  for (const e of events) {
    if (mode !== 'fast') await later(e.type === 'claude' && e.message.type === 'stream_event' ? 60 : 140);
    emit(e);
  }
}

// makeDevAgent is the stand-in for the dev bridge's one context.
export const makeDevAgent = (context) => ({
  status: async () => ({
    claude: mode === 'missing' ? null : { path: '/home/you/.local/bin/claude', version: '2.1.337 (Claude Code)', error: null },
    missing: mode === 'missing' ? 'Thatch cannot find the Claude Code CLI (claude) on the PATH of your login shell, nor in ~/.local/bin. Install it (https://code.claude.com/docs/en/setup), then try again.' : null,
    installUrl: 'https://code.claude.com/docs/en/setup',
    mode: settings.mode,
    hasKey,
    cloud: null,
    encryption: true,
    settings,
    builtinChoices: ['WebFetch', 'WebSearch'],
    context: { name: context, readOnly: mode === 'readonly', choice: settings.contexts[context] || { writes: true, builtin: [] } },
  }),
  setKey: async (key) => {
    if (String(key).trim().length < 20) throw new Error('This does not look like an API key.');
    hasKey = true;
    settings = { ...settings, mode: 'apiKey' };
  },
  forgetKey: async () => { hasKey = false; settings = { ...settings, mode: null }; },
  setSettings: async (patch) => {
    settings = { ...settings, ...(patch.mode !== undefined ? { mode: patch.mode || null } : {}), ...(patch.model !== undefined ? { model: patch.model || null } : {}) };
    if (patch.context && patch.choice) settings = { ...settings, contexts: { ...settings.contexts, [patch.context]: patch.choice } };
    return settings;
  },
  check: async () => { await later(400); return hasKey ? { ok: true, message: 'The API key works.' } : { ok: false, message: 'No API key is kept.' }; },
  start: async (_opts, onEvent) => {
    if (!settings.mode) throw new Error('Claude is not hooked up yet: open Hook up Claude.');
    sink = onEvent;
    if (running) {
      history.forEach((e) => onEvent(e));
      return rec.info({ context, readOnly: mode === 'readonly' });
    }
    running = true;
    history = [];
    const events = mode === 'readonly' ? rec.readOnly({ context }) : rec.conversation({ context });
    // The first events at once, the conversation as it would come.
    emit(events[0]);
    emit(events[1]);
    play(events.slice(2));
    return events[1].info;
  },
  send: async (text) => {
    emit({ type: 'user', text });
    emit({ type: 'status', state: 'busy', message: '' });
    await later(500);
    emit({ type: 'claude', message: { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'This dev window plays a recorded session; there is no Claude behind it.' }] } } });
    emit({ type: 'status', state: 'ready', message: '' });
  },
  decide: async (id, d) => {
    if (d.decision === 'apply') return play(rec.afterApply(id));
    if (d.decision === 'reject') return play(rec.afterReject(id, d.message));
    if (d.decision === 'edit') {
      const card = rec.changeCard;
      const after = JSON.parse(JSON.stringify(card.data.after));
      emit({ type: 'approval', item: { ...card, data: { ...card.data, body: d.body, after, edited: true } } });
    }
    return undefined;
  },
  stop: async () => { running = false; emit({ type: 'status', state: 'stopped', message: 'Stopped. It can be resumed.' }); },
  terminal: async () => {
    const name = `thatch-${context.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
    return { url: 'http://127.0.0.1:41873/mcp', token: 'dev-token', name,
      command: `claude mcp add --transport http ${name} http://127.0.0.1:41873/mcp --header "Authorization: Bearer dev-token"` };
  },
  terminalRevoke: async () => {},
  skills: async () => ({ root: '/home/you/.claude/skills', files: [] }),
  exportSkills: async () => null,
  installSkills: async () => [],
});
