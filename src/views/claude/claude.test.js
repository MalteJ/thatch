// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The Claude Agent panel (ADR 0012): its model of a session's stream, the
// approval cards, the questions the window's buttons ask, and the setup's
// note on API keys and subscriptions.

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../bridge.js', () => ({ thatch: { openExternal: () => {}, agent: {} } }));
vi.mock('../../kube.js', () => ({ kube: {}, pathOf: () => '' }));

const { initial, reduce, summary, toolLabel, usageLine } = await import('./stream.js');
const rec = await import('./recorded.js');
const { ApprovalCard, cardModel } = await import('./ApprovalCard.jsx');
const { SubscriptionNote, TERMS_QUOTE } = await import('./SetupDialog.jsx');
const { blocks } = await import('./Text.jsx');
const { crashing, questions } = await import('./dock.js');

const fold = (events, s = initial()) => events.reduce(reduce, s);

describe('the stream', () => {
  it('folds a recorded conversation into text, tool rows and a card', () => {
    const s = fold(rec.conversation());
    expect(s.status).toBe('busy');
    expect(s.init.apiKeySource).toBe('ANTHROPIC_API_KEY');
    expect(s.info.context).toBe('dev-cluster');
    const kinds = s.items.map((i) => i.kind);
    expect(kinds).toEqual(['user', 'text', 'tool', 'tool', 'tool', 'text', 'tool', 'approval']);
    // the whole message replaced what streamed of it
    expect(s.items[1]).toMatchObject({ text: 'Let me look at the pod and its last run.' });
    expect(s.items[1].streaming).toBeFalsy();
    const tools = s.items.filter((i) => i.kind === 'tool');
    expect(tools.slice(0, 3).every((t) => t.done && !t.isError)).toBe(true);
    expect(tools[0].result).toContain('OOMKilled');
    expect(tools[3].done).toBe(false); // propose_change waits for the person
    expect(Object.keys(s.pending)).toEqual(['c0ffee000001']);
    expect(s.audit).toHaveLength(3);
  });

  it('streams text before the whole message comes', () => {
    const s = fold(rec.conversation().slice(0, 7));
    const last = s.items[s.items.length - 1];
    expect(last).toMatchObject({ kind: 'text', streaming: true, text: 'Let me look at the pod ' });
    const s2 = reduce(s, rec.conversation()[7]);
    expect(s2.items[s2.items.length - 1].text).toBe('Let me look at the pod and its last run.');
  });

  it('resolves the card on Apply and keeps what it showed', () => {
    const s = fold(rec.afterApply('c0ffee000001'), fold(rec.conversation()));
    expect(s.pending).toEqual({});
    expect(s.resolved.c0ffee000001.outcome).toBe('applied');
    expect(s.resolved.c0ffee000001.card.data.name).toBe('web');
    const tool = s.items.find((i) => i.kind === 'tool' && i.id === 't4');
    expect(tool).toMatchObject({ done: true, isError: false });
    expect(s.status).toBe('ready');
    expect(s.cost).toBeCloseTo(0.0412);
    expect(usageLine(s)).toBe('$0.0412 · 18k in · 811 out (last turn)');
  });

  it('says a rejection as the tool\'s error', () => {
    const s = fold(rec.afterReject('c0ffee000001', 'not now'), fold(rec.conversation()));
    expect(s.resolved.c0ffee000001.outcome).toBe('rejected');
    const tool = s.items.find((i) => i.kind === 'tool' && i.id === 't4');
    expect(tool.isError).toBe(true);
    expect(tool.result).toContain('They said: not now');
  });

  it('a read-only context: no card, the refusal in the tool row', () => {
    const s = fold(rec.readOnly());
    expect(s.info.readOnly).toBe(true);
    expect(s.items.some((i) => i.kind === 'approval')).toBe(false);
    const tool = s.items.find((i) => i.kind === 'tool' && toolLabel(i.name) === 'propose_change');
    expect(tool.isError).toBe(true);
    expect(tool.result).toMatch(/read-only/);
  });

  it('an edited card replaces the one shown, in place', () => {
    const s = fold(rec.conversation());
    const edited = { ...rec.changeCard, data: { ...rec.changeCard.data, edited: true } };
    const s2 = reduce(s, { type: 'approval', item: edited });
    expect(s2.items.filter((i) => i.kind === 'approval')).toHaveLength(1);
    expect(s2.pending.c0ffee000001.data.edited).toBe(true);
  });

  it('a failed turn and an error status show as notices', () => {
    let s = reduce(initial(), { type: 'claude', message: { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Invalid API key'] } });
    expect(s.items[0]).toMatchObject({ kind: 'notice', tone: 'danger', text: 'Invalid API key' });
    s = reduce(s, { type: 'status', state: 'error', message: 'Claude signed in with a claude.ai login; Thatch stopped it.' });
    expect(s.status).toBe('error');
    expect(s.items[1].text).toMatch(/stopped it/);
  });

  it('ignores a subagent\'s messages and unknown events', () => {
    const s = fold([
      { type: 'claude', message: { type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'text', text: 'inner' }] } } },
      { type: 'claude', message: { type: 'stream_event', parent_tool_use_id: 'x', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'inner' } } } },
      { type: 'nonsense' }, null,
    ]);
    expect(s.items).toEqual([]);
  });

  it('names tools without the server\'s prefix and sums up their input', () => {
    expect(toolLabel('mcp__thatch__get')).toBe('get');
    expect(toolLabel('Skill')).toBe('Skill');
    expect(summary('mcp__thatch__get', { kind: 'Pod', name: 'web', namespace: 'shop' })).toBe('Pod shop/web');
    expect(summary('mcp__thatch__list', { kind: 'pods', namespace: 'shop' })).toBe('pods in shop');
    expect(summary('mcp__thatch__logs', { pod: 'web', namespace: 'shop', previous: true })).toBe('shop/web · previous');
    expect(summary('mcp__thatch__propose_change', { op: 'create', object: { kind: 'ConfigMap', metadata: { name: 'x', namespace: 'e' } } })).toBe('create ConfigMap e/x');
    expect(summary('mcp__thatch__who_am_i', {})).toBe('');
  });
});

describe('approval cards', () => {
  const html = (props) => renderToStaticMarkup(React.createElement(ApprovalCard, { decide: () => {}, ...props }));

  it('a change shows the dry run\'s diff, with Apply, Edit and Reject', () => {
    const m = cardModel(rec.changeCard);
    expect(m.title).toBe('Change Deployment shop/web');
    expect(m.diff.lines.some((l) => l.op === '+' && /384Mi/.test(l.text))).toBe(true);
    expect(m.diff.lines.some((l) => l.op === '-' && /128Mi/.test(l.text))).toBe(true);
    const h = html({ item: rec.changeCard });
    expect(h).toContain('Waits for you');
    expect(h).toContain('Apply');
    expect(h).toContain('Edit');
    expect(h).toContain('Reject');
    expect(h).toContain('OOMKilled at its 128Mi limit');
  });

  it('once answered, says how and offers nothing', () => {
    const h = html({ item: rec.changeCard, outcome: 'applied' });
    expect(h).toContain('Applied');
    expect(h).not.toContain('>Reject<');
    expect(h).not.toContain('Waits for you');
  });

  it('a delete asks twice and names the finalizers', () => {
    const item = { ...rec.changeCard, data: { ...rec.changeCard.data, op: 'delete', title: 'Delete Deployment shop/web', after: null, finalizers: ['example.com/hold'] } };
    const m = cardModel(item);
    expect(m.danger).toBe(true);
    expect(m.edit).toBe(false);
    expect(m.note).toContain('example.com/hold');
    expect(html({ item })).toContain('Delete');
  });

  it('a read-only window cannot apply', () => {
    expect(html({ item: rec.changeCard, readOnly: true })).toMatch(/<button class="primary" disabled="">/);
  });

  it('a plugin\'s action shows Claude\'s answers and is gone through in the window', () => {
    const item = { id: 'a1', kind: 'action', reason: 'It idles.', data: { plugin: 'example.app', pluginName: 'Example', id: 'pause', title: 'Pause', target: { kind: 'Thing', name: 't1', namespace: 'n' }, answers: { keep: true } } };
    expect(cardModel(item).title).toBe('Example: Pause on n/t1');
    const h = html({ item, runAction: () => {} });
    expect(h).toContain('keep');
    expect(h).toContain('Go through it');
  });

  it('a permission is allowed once or denied', () => {
    const item = { id: 'p1', kind: 'permission', reason: 'Claude asks to use WebFetch.', data: { tool: 'WebFetch', input: { url: 'https://kubernetes.io' } } };
    const h = html({ item });
    expect(h).toContain('Allow once');
    expect(h).toContain('Deny');
    expect(h).toContain('kubernetes.io');
  });
});

describe('the window\'s questions', () => {
  const pod = (statuses, phase = 'Running') => ({ metadata: { name: 'web-1', namespace: 'shop' }, status: { phase, containerStatuses: statuses } });
  const POD = { group: '', kind: 'Pod' };

  it('a pod crashes when a container backs off or failed and restarted', () => {
    expect(crashing(POD, pod([{ restartCount: 3, state: { waiting: { reason: 'CrashLoopBackOff' } } }]))).toBe(true);
    expect(crashing(POD, pod([{ restartCount: 1, state: { running: {} }, lastState: { terminated: { exitCode: 137, reason: 'OOMKilled' } } }]))).toBe(true);
    expect(crashing(POD, pod([{ restartCount: 0, state: { waiting: { reason: 'ImagePullBackOff' } } }]))).toBe(true);
    expect(crashing(POD, pod([{ restartCount: 0, state: { running: {} } }]))).toBe(false);
    expect(crashing(POD, pod([], 'Failed'))).toBe(true);
    expect(crashing({ group: 'apps', kind: 'Deployment' }, pod([], 'Failed'))).toBe(false);
  });

  it('names the object so that Claude can find it', () => {
    expect(questions.about({ group: 'apps', kind: 'Deployment' }, { metadata: { name: 'web', namespace: 'shop' } })).toContain('the Deployment shop/web (apps)');
    expect(questions.crash(POD, pod([]))).toContain('the Pod shop/web-1');
  });
});

describe('Hook up Claude', () => {
  it('says plainly: an API key or a cloud provider, not a claude.ai login', () => {
    const h = renderToStaticMarkup(React.createElement(SubscriptionNote));
    expect(TERMS_QUOTE).toBe('Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK.');
    expect(h).toContain(TERMS_QUOTE);
    expect(h).toContain('API key');
    expect(h).toContain('never with a claude.ai login');
  });
});

describe('Claude\'s text', () => {
  it('keeps code blocks apart from paragraphs', () => {
    expect(blocks('one\n\n```yaml\na: 1\n```\ntwo')).toEqual([{ text: 'one' }, { code: 'a: 1' }, { text: 'two' }]);
  });
});
