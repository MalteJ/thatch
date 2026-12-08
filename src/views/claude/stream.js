// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The Claude Agent panel's model (ADR 0012): what the backend's session
// sends (crates/thatch-agent, AgentEvent), folded into a conversation.
//
// - `claude` events carry the CLI's stream-json messages as it sent them:
//   `system`/`init`, `stream_event` (text as it comes, with
//   --include-partial-messages), `assistant` (whole messages: text and
//   tool calls), `user` (tool results), `result` (a turn's end, with its
//   cost and tokens);
// - the session's own: `status`, `info`, `user` (what the person wrote),
//   `approval` and `resolved` (the cards), `audit`, `stderr`.

export const PREFIX = 'mcp__thatch__';

// toolLabel is a tool's name as the panel shows it: Thatch's own without
// the server's prefix.
export const toolLabel = (name) => (typeof name === 'string' && name.startsWith(PREFIX) ? name.slice(PREFIX.length) : String(name || '?'));

export function initial() {
  return {
    status: 'idle', // starting | ready | busy | stopped | error | idle
    message: '',
    info: null,
    init: null,
    items: [], // { kind: 'user' | 'text' | 'tool' | 'approval' | 'notice', … }
    pending: {}, // id → card
    resolved: {}, // id → outcome
    audit: [],
    stderr: [],
    cost: null, // total_cost_usd of the session so far
    usage: null, // the last turn's usage
    turns: 0,
  };
}

let seq = 0;
const key = () => `k${++seq}`;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && c.type === 'text' ? c.text : '')).join('');
}

// claudeMessage folds one of the CLI's messages in.
function claudeMessage(s, m) {
  if (!m || typeof m !== 'object') return s;
  if (m.type === 'system') {
    if (m.subtype === 'init') return { ...s, init: m };
    return s;
  }
  if (m.type === 'stream_event') {
    const e = m.event || {};
    // Only the main conversation's text streams into the panel.
    if (m.parent_tool_use_id) return s;
    if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') {
      const items = s.items.slice();
      const last = items[items.length - 1];
      if (last && last.kind === 'text' && last.streaming) items[items.length - 1] = { ...last, text: last.text + e.delta.text };
      else items.push({ kind: 'text', key: key(), text: e.delta.text, streaming: true });
      return { ...s, items };
    }
    return s;
  }
  if (m.type === 'assistant') {
    if (m.parent_tool_use_id) return s;
    // The whole message replaces what streamed of it.
    const items = s.items.filter((i) => !(i.kind === 'text' && i.streaming));
    const content = (m.message && m.message.content) || [];
    for (const c of content) {
      if (c.type === 'text' && c.text) items.push({ kind: 'text', key: key(), text: c.text, error: !!m.error });
      else if (c.type === 'tool_use') items.push({ kind: 'tool', key: c.id || key(), id: c.id, name: c.name, input: c.input || {}, done: false });
    }
    return { ...s, items };
  }
  if (m.type === 'user') {
    const content = (m.message && m.message.content) || [];
    if (!Array.isArray(content)) return s;
    let items = s.items;
    for (const c of content) {
      if (c.type !== 'tool_result') continue;
      items = items.map((i) => (i.kind === 'tool' && i.id === c.tool_use_id
        ? { ...i, done: true, result: textOf(c.content), isError: !!c.is_error } : i));
    }
    return { ...s, items };
  }
  if (m.type === 'result') {
    const items = s.items.filter((i) => !(i.kind === 'text' && i.streaming));
    if (m.is_error) {
      const why = m.result || (Array.isArray(m.errors) ? m.errors.join('; ') : '') || m.subtype || 'The turn failed.';
      items.push({ kind: 'notice', key: key(), tone: 'danger', text: why });
    }
    return {
      ...s,
      items,
      cost: typeof m.total_cost_usd === 'number' ? m.total_cost_usd : s.cost,
      usage: m.usage || s.usage,
      turns: s.turns + 1,
    };
  }
  return s;
}

// reduce folds one of the session's events into the model.
export function reduce(s, ev) {
  if (!ev || typeof ev !== 'object') return s;
  switch (ev.type) {
    case 'status': {
      const next = { ...s, status: ev.state, message: ev.message || '' };
      if (ev.state === 'error' && ev.message) next.items = [...s.items, { kind: 'notice', key: key(), tone: 'danger', text: ev.message }];
      if (ev.state === 'stopped' && ev.message) next.items = [...s.items, { kind: 'notice', key: key(), tone: 'muted', text: ev.message }];
      return next;
    }
    case 'info': return { ...s, info: ev.info };
    case 'claude': return claudeMessage(s, ev.message);
    case 'user': return { ...s, items: [...s.items, { kind: 'user', key: key(), text: ev.text }] };
    case 'approval': {
      const it = ev.item;
      const has = s.items.some((i) => i.kind === 'approval' && i.id === it.id);
      const resolved = { ...s.resolved };
      delete resolved[it.id];
      return {
        ...s,
        pending: { ...s.pending, [it.id]: it },
        resolved,
        items: has ? s.items : [...s.items, { kind: 'approval', key: `a-${it.id}`, id: it.id }],
      };
    }
    case 'resolved': {
      const pending = { ...s.pending };
      const card = pending[ev.id];
      delete pending[ev.id];
      return { ...s, pending, resolved: { ...s.resolved, [ev.id]: { outcome: ev.outcome, card: card || (s.resolved[ev.id] && s.resolved[ev.id].card) } } };
    }
    case 'audit': return { ...s, audit: [...s.audit.slice(-499), ev.entry] };
    case 'stderr': return { ...s, stderr: [...s.stderr.slice(-199), ev.text] };
    default: return s;
  }
}

// usageLine says what a session cost so far, if the stream said it.
export function usageLine(s) {
  const parts = [];
  if (typeof s.cost === 'number') parts.push(`$${s.cost.toFixed(s.cost < 1 ? 4 : 2)}`);
  if (s.usage) {
    const inTok = (s.usage.input_tokens || 0) + (s.usage.cache_read_input_tokens || 0) + (s.usage.cache_creation_input_tokens || 0);
    parts.push(`${fmtTokens(inTok)} in · ${fmtTokens(s.usage.output_tokens || 0)} out (last turn)`);
  }
  return parts.join(' · ');
}

export const fmtTokens = (n) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n));

// summary is a tool call's input in one line.
export function summary(name, input) {
  const i = input || {};
  const where = (o) => [o.namespace, o.name].filter(Boolean).join('/');
  switch (toolLabel(name)) {
    case 'list': return `${i.kind || ''}${i.namespace ? ' in ' + i.namespace : ''}${i.labelSelector ? ' ' + i.labelSelector : ''}`;
    case 'get': case 'timeline': case 'events': return [i.kind, where(i)].filter(Boolean).join(' ');
    case 'logs': return `${where({ namespace: i.namespace, name: i.pod })}${i.container ? ' · ' + i.container : ''}${i.previous ? ' · previous' : ''}`;
    case 'can_i': return `${i.verb || ''} ${i.kind || ''}${i.namespace ? ' in ' + i.namespace : ''}`;
    case 'propose_change': {
      const t = i.op === 'create' ? (i.object || {}) : (i.target || {});
      const m = i.op === 'create' ? (t.metadata || {}) : t;
      return `${i.op || ''} ${t.kind || ''} ${where(m)}`;
    }
    default: {
      const s = JSON.stringify(i);
      return s === '{}' ? '' : s.length > 80 ? s.slice(0, 79) + '…' : s;
    }
  }
}
