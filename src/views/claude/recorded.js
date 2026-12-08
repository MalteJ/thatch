// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Recorded sessions, as the backend sends them to the panel (AgentEvent,
// the CLI's stream-json inside): for the dev stand-in (devagent.js) and
// the panel's tests. Plain Kubernetes, so that they need no plugin.

const SID = '6f9619ff-8b86-d011-b42d-00cf4fc964ff';
const claude = (message) => ({ type: 'claude', message: { session_id: SID, ...message } });
const delta = (text) => claude({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const say = (text) => claude({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const use = (id, name, input) => claude({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id, name: `mcp__thatch__${name}`, input }] } });
const result = (id, text, isError = false) => claude({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], is_error: isError }] } });
const done = (cost, input, output) => claude({ type: 'result', subtype: 'success', is_error: false, total_cost_usd: cost, usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 0 }, num_turns: 3 });
const audit = (seq, tool, params, res, isError = false) => ({ type: 'audit', entry: { seq, at: '2026-12-08T10:00:0' + seq + 'Z', tool, params, result: res, isError, ms: 40 + seq * 7 } });

export const info = (over = {}) => ({
  sessionId: SID, context: 'dev-cluster', namespace: 'shop', readOnly: false, writes: true,
  credentials: { kind: 'apiKey' }, skills: [], plugins: [], builtin: [], terminal: false,
  tools: ['list_kinds', 'list', 'get', 'events', 'logs', 'timeline', 'who_am_i', 'can_i', 'propose_change', 'permission'],
  ...over,
});

const before = {
  apiVersion: 'apps/v1', kind: 'Deployment',
  metadata: { name: 'web', namespace: 'shop', resourceVersion: '48121', generation: 7, labels: { app: 'web' } },
  spec: { replicas: 2, selector: { matchLabels: { app: 'web' } },
    template: { metadata: { labels: { app: 'web' } }, spec: { containers: [{ name: 'app', image: 'registry.example/shop/web:1.8.2',
      resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { memory: '128Mi' } } }] } } },
};
const after = JSON.parse(JSON.stringify(before));
after.spec.template.spec.containers[0].resources = { requests: { cpu: '100m', memory: '256Mi' }, limits: { memory: '384Mi' } };
after.metadata.generation = 8;

export const changeCard = {
  id: 'c0ffee000001', kind: 'change', at: '2026-12-08T10:00:09Z',
  reason: 'The container is OOMKilled at its 128Mi limit about 40 s after start; its heap alone needs about 200Mi. Raise the request to 256Mi and the limit to 384Mi.',
  data: { op: 'patch', title: 'Change Deployment shop/web', group: 'apps', version: 'v1', kind: 'Deployment', plural: 'deployments', namespace: 'shop', name: 'web',
    body: { spec: { template: { spec: { containers: [{ name: 'app', resources: { requests: { memory: '256Mi' }, limits: { memory: '384Mi' } } }] } } } },
    before, after, finalizers: null, edited: false },
};

// conversation: a crash explained, read with tools, and a change proposed.
export function conversation(over = {}) {
  return [
    { type: 'status', state: 'starting', message: 'Starting Claude…' },
    { type: 'info', info: info(over) },
    claude({ type: 'system', subtype: 'init', apiKeySource: 'ANTHROPIC_API_KEY', model: 'claude-sonnet', tools: [], mcp_servers: [{ name: 'thatch', status: 'connected' }] }),
    { type: 'status', state: 'ready', message: '' },
    { type: 'user', text: 'Why does web-7d9f8 in shop keep crashing?' },
    { type: 'status', state: 'busy', message: '' },
    delta('Let me look at the pod '), delta('and its last run.'),
    say('Let me look at the pod and its last run.'),
    use('t1', 'get', { kind: 'Pod', name: 'web-7d9f8', namespace: 'shop', path: 'status.containerStatuses' }),
    audit(1, 'get', { kind: 'Pod', name: 'web-7d9f8', namespace: 'shop', path: 'status.containerStatuses' }, '[{"name":"app","restartCount":6,"lastState":{"terminated":{"reason":"OOMKilled","exitCode":137}}}]'),
    result('t1', '[\n  {\n    "name": "app",\n    "restartCount": 6,\n    "lastState": {"terminated": {"reason": "OOMKilled", "exitCode": 137}},\n    "state": {"waiting": {"reason": "CrashLoopBackOff"}}\n  }\n]'),
    use('t2', 'logs', { pod: 'web-7d9f8', namespace: 'shop', previous: true, tail: 50 }),
    audit(2, 'logs', { pod: 'web-7d9f8', namespace: 'shop', previous: true, tail: 50 }, 'listening on :8080 … loading catalog (182 MB)'),
    result('t2', 'listening on :8080\nloading catalog into memory\ncatalog: 182 MB, 41k items'),
    use('t3', 'timeline', { kind: 'Pod', name: 'web-7d9f8', namespace: 'shop' }),
    audit(3, 'timeline', { kind: 'Pod', name: 'web-7d9f8', namespace: 'shop' }, '2026-12-08T09:51:02Z  created by ReplicaSet web-7d9f8 …'),
    result('t3', '2026-12-08T09:51:02Z  created by ReplicaSet web-7d9f8\n2026-12-08T09:51:05Z  container app started\n2026-12-08T09:51:44Z  container app ended: OOMKilled (exit code 137)\nnow: phase Running; container app waits: CrashLoopBackOff; container app restarted 6 times'),
    say('**It runs out of memory.** The container `app` is OOMKilled (exit code 137) about 40 seconds after each start, right after it loads its 182 MB catalog into memory. Its limit is 128Mi, so it cannot fit.\n\nI propose raising its memory: request 256Mi, limit 384Mi. You will see the diff and decide.'),
    use('t4', 'propose_change', { op: 'patch', target: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'web', namespace: 'shop' }, patch: changeCard.data.body, reason: changeCard.reason }),
    { type: 'approval', item: changeCard },
  ];
}

// afterApply is what follows when the person applies the card.
export function afterApply(id) {
  return [
    { type: 'resolved', id, outcome: 'applied' },
    audit(4, 'propose_change', { op: 'patch', target: { kind: 'Deployment', name: 'web', namespace: 'shop' } }, 'The person applied it. Changed Deployment shop/web, now at resourceVersion 48160.'),
    result('t4', 'The person applied it. Changed Deployment shop/web, now at resourceVersion 48160.'),
    say('Applied. The Deployment rolls out new pods with 384Mi; the old ReplicaSet\'s crashing pod goes away with the rollout. Ask me again in a minute and I will check that the new pod stays Ready.'),
    done(0.0412, 18342, 811),
    { type: 'status', state: 'ready', message: '' },
  ];
}

export function afterReject(id, message) {
  return [
    { type: 'resolved', id, outcome: 'rejected' },
    result('t4', `The person rejected the change; nothing was changed.${message ? ' They said: ' + message : ''}`, true),
    say('Understood, nothing was changed. The pod will keep crashing until its memory fits its catalog.'),
    done(0.0398, 18011, 402),
    { type: 'status', state: 'ready', message: '' },
  ];
}

// readOnly: the same question in a context marked read-only.
export function readOnly(over = {}) {
  const base = conversation({ context: 'prod-eu', ...over, readOnly: true }).slice(0, -2);
  return [
    ...base,
    use('t4', 'propose_change', { op: 'patch', target: { kind: 'Deployment', name: 'web', namespace: 'shop' }, patch: changeCard.data.body, reason: changeCard.reason }),
    audit(4, 'propose_change', { op: 'patch', target: { kind: 'Deployment', name: 'web', namespace: 'shop' } }, 'This context is read-only in Thatch: no changes.', true),
    result('t4', 'This context is read-only in Thatch: no changes. Explain what you would change instead, and the person can make it elsewhere.', true),
    say('This context is read-only in Thatch, so I changed nothing. **What I would change:** in Deployment `shop/web`, container `app`, set `resources.requests.memory: 256Mi` and `resources.limits.memory: 384Mi`.'),
    done(0.0377, 17520, 356),
    { type: 'status', state: 'ready', message: '' },
  ];
}
