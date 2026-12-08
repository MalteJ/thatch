// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { callOf as callOfSpec, conditionLanes, eventTime, goDuration, lifeOf as lifeOfProfile, pack, span } from './timeline.js';
import { DEPLOYMENT, NODE, POD, profileFor } from './profiles/index.js';
import { active, load } from './plugins.js';
import { installed } from './test-fixtures/feos.js';

// feos-admin's tests, with the profile of its sandboxes, which the FeOS
// plugin brings, loaded as Thatch loads it.
const FEOS = active(load(installed()), ['sandbox.feos.neonephos.org']);
const SANDBOX = profileFor('sandbox.feos.neonephos.org', 'Sandbox', FEOS);
const lifeOf = (events) => lifeOfProfile(events, SANDBOX);
const callOf = (e) => callOfSpec(e, SANDBOX.calls);

let n = 0;
const ev = (reason, at, message = '', more = {}) => ({
  metadata: { uid: `u${++n}`, creationTimestamp: at }, reason, message, type: 'Normal',
  firstTimestamp: at, lastTimestamp: at, eventTime: at, count: 1, ...more,
});
const ms = (s) => new Date(s).getTime();

describe('the lifecycle time line of a sandbox', () => {
  it('takes an event at its time, not when it was written', () => {
    const e = ev('Pausing', '2026-12-03T15:01:48.368450Z');
    e.lastTimestamp = e.firstTimestamp = '2026-12-03T15:01:48Z';
    e.metadata.creationTimestamp = '2026-12-03T15:01:53Z';
    expect(eventTime(e)).toBe('2026-12-03T15:01:48.368450Z');
    expect(eventTime({ metadata: { creationTimestamp: '2026-12-03T15:01:53Z' } })).toBe('2026-12-03T15:01:53Z');
  });

  it('reads Go durations', () => {
    expect(goDuration('3s')).toBe(3000);
    expect(goDuration('131ms')).toBe(131);
    expect(goDuration('1m2.5s')).toBe(62500);
    expect(goDuration('2h0m0s')).toBe(7200e3);
    expect(goDuration('soon')).toBeNaN();
  });

  it('reads a call', () => {
    const c = callOf(ev('ToolCall', '2026-12-03T13:44:28Z', 'bash: ping -c 4 google.com → exit 0 in 3s, by system:serviceaccount:fechat:fechat'));
    expect(c).toMatchObject({ tool: 'bash', what: 'ping -c 4 google.com', outcome: 'ok', ms: 3000 });
    expect(callOf(ev('ToolCall', '2026-12-03T13:44:28Z', 'bash: false → exit 1 in 12ms')).outcome).toBe('exit');
    const f = callOf(ev('ToolCall', '2026-12-03T13:44:28Z', 'read: /nope → failed in 4ms: no such file, by x', { type: 'Warning' }));
    expect(f).toMatchObject({ tool: 'read', what: '/nope', outcome: 'failed', ms: 4 });
    expect(callOf(ev('ToolCall', '2026-12-03T13:44:28Z', 'process_stop → exit 0 in 131ms')).what).toBe('');
  });

  it('spans the phases from change to change, the last until now', () => {
    const l = lifeOf([
      ev('Running', '2026-12-03T13:34:51Z', 'Running: started in 1.9s'),
      ev('Pending', '2026-12-03T13:34:49Z'),
      ev('Paused', '2026-12-03T13:46:35Z'),
      ev('Hibernated', '2026-12-03T13:46:43Z'),
    ]);
    expect(l.phases.map((p) => [p.phase, p.start, p.end])).toEqual([
      ['Pending', ms('2026-12-03T13:34:49Z'), ms('2026-12-03T13:34:51Z')],
      ['Running', ms('2026-12-03T13:34:51Z'), ms('2026-12-03T13:46:35Z')],
      ['Paused', ms('2026-12-03T13:46:35Z'), ms('2026-12-03T13:46:43Z')],
      ['Hibernated', ms('2026-12-03T13:46:43Z'), null],
    ]);
  });

  it('takes a folded event for a change at its first and its last time', () => {
    const l = lifeOf([
      ev('Hibernated', '2026-12-03T13:51:42Z', 'Hibernated', { firstTimestamp: '2026-12-03T13:46:46Z', count: 2 }),
      ev('Pending', '2026-12-03T13:49:30Z'),
      ev('Running', '2026-12-03T13:49:31Z'),
    ]);
    expect(l.phases.map((p) => p.phase)).toEqual(['Hibernated', 'Pending', 'Running', 'Hibernated']);
  });

  it('spans a call back from its end, and marks the other events', () => {
    const l = lifeOf([
      ev('ToolCall', '2026-12-03T13:44:28Z', 'bash: sleep 3 → exit 0 in 3s'),
      ev('PauseFailed', '2026-12-03T13:46:43Z', 'busy', { type: 'Warning' }),
      ev('ToolCallsDropped', '2026-12-03T13:46:35Z', '3 calls not recorded', { type: 'Warning' }),
    ]);
    expect(l.calls[0]).toMatchObject({ start: ms('2026-12-03T13:44:25Z'), end: ms('2026-12-03T13:44:28Z') });
    expect(l.marks.map((m) => [m.ev.reason, m.end - m.start])).toEqual([['ToolCallsDropped', 0], ['PauseFailed', 0]]);
    expect(l.min).toBe(ms('2026-12-03T13:44:25Z'));
  });

  it('spans an operation from its event to the phase it ends in', () => {
    const l = lifeOf([
      ev('Running', '2026-12-03T13:44:33Z'),
      ev('Pausing', '2026-12-03T13:46:43.100Z', 'idle for 15s'),
      ev('Paused', '2026-12-03T13:46:43.150Z'),
      ev('Hibernating', '2026-12-03T13:46:43.300Z'),
      ev('Hibernated', '2026-12-03T13:46:46Z'),
      ev('Restoring', '2026-12-03T13:49:30Z'),
      ev('Failed', '2026-12-03T13:49:31Z', '', { type: 'Warning' }),
      ev('Resuming', '2026-12-03T13:55:00Z'),
    ]);
    expect(l.ops.map((o) => [o.op, o.end && o.end - o.start, o.ok])).toEqual([
      ['Pausing', 50, true], ['Hibernating', 2700, true], ['Restoring', 1000, false], ['Resuming', null, true],
    ]);
    expect(l.marks).toEqual([]);
    // a phase ends where the operation that leaves it begins
    expect(l.phases.map((p) => [p.phase, p.end && new Date(p.end).toISOString()])).toEqual([
      ['Running', '2026-12-03T13:46:43.100Z'], ['Paused', '2026-12-03T13:46:43.300Z'],
      ['Hibernated', '2026-12-03T13:49:30.000Z'], ['Failed', '2026-12-03T13:55:00.000Z'],
    ]);
  });

  it('packs what overlaps on rows of its own', () => {
    const { row, n: rows } = pack([
      { id: 'a', start: 0, end: 10 }, { id: 'b', start: 5, end: 8 }, { id: 'c', start: 10, end: 12 }, { id: 'd', start: 9, end: 9 },
    ]);
    expect([row.get('a'), row.get('b'), row.get('c'), row.get('d')]).toEqual([0, 1, 0, 1]);
    expect(rows).toBe(2);
  });

  it('says how long, briefly', () => {
    expect(span(450)).toBe('450ms');
    expect(span(8700)).toBe('8.7s');
    expect(span(704e3)).toBe('11m 44s');
    expect(span(3600e3)).toBe('1h');
  });
});

describe('the profiles', () => {
  it('finds a kind\'s profile by its group, the sandboxes\' only with the plugin', () => {
    expect(SANDBOX && SANDBOX.plugin).toBe('maltej.feos');
    expect(profileFor('', 'Pod')).toBe(POD);
    expect(profileFor('apps', 'Deployment')).toBe(DEPLOYMENT);
    expect(profileFor('sandbox.gardener.cloud', 'Sandbox', FEOS).kind).toBe('Sandbox');
    expect(profileFor('sandbox.feos.neonephos.org', 'Sandbox')).toBeNull();
    expect(profileFor('example.com', 'Pod')).toBeNull();
  });

  it('without the FeOS plugin, makes a sandbox\'s events marks, and its conditions lanes', () => {
    const events = [
      ev('Pending', '2026-12-08T10:00:00Z'), ev('Starting', '2026-12-08T10:00:01Z'), ev('Running', '2026-12-08T10:00:03Z'),
      ev('ToolCall', '2026-12-08T10:01:00Z', 'bash: ls → exit 0 in 12ms'),
      ev('Pausing', '2026-12-08T10:03:00Z'), ev('Paused', '2026-12-08T10:03:02Z'),
    ];
    const plain = lifeOfProfile(events, profileFor('sandbox.feos.neonephos.org', 'Sandbox'));
    expect(plain.phases).toEqual([]);
    expect(plain.ops).toEqual([]);
    expect(plain.calls || []).toEqual([]);
    expect(plain.marks.map((m) => m.ev.reason)).toEqual(['Pending', 'Starting', 'Running', 'ToolCall', 'Pausing', 'Paused']);
    expect(conditionLanes([
      { type: 'Ready', status: 'False', reason: 'Paused', lastTransitionTime: '2026-12-08T10:03:02Z' },
      { type: 'PortsServed', status: 'True', lastTransitionTime: '2026-12-08T10:00:03Z' },
    ]).map((c) => [c.type, c.status])).toEqual([['Ready', 'False'], ['PortsServed', 'True']]);

    // with it, the same events are phases, operations and a call
    const told = lifeOf(events);
    expect(told.phases.map((p) => p.phase)).toEqual(['Pending', 'Running', 'Paused']);
    expect(told.ops.map((o) => o.op)).toEqual(['Starting', 'Pausing']);
    expect(told.calls.map((c) => c.tool)).toEqual(['bash']);
  });

  it('marks every event of a kind without a profile', () => {
    const l = lifeOfProfile([
      ev('ReconciliationSucceeded', '2026-12-08T10:00:00Z'),
      ev('DependencyNotReady', '2026-12-08T10:01:00Z', '', { type: 'Warning' }),
    ], null);
    expect(l.phases).toEqual([]);
    expect(l.ops).toEqual([]);
    expect(l.marks.map((m) => [m.ev.reason, m.warn])).toEqual([['ReconciliationSucceeded', false], ['DependencyNotReady', true]]);
  });
});

describe('a pod\'s life', () => {
  const c = (name) => ({ involvedObject: { kind: 'Pod', fieldPath: `spec.containers{${name}}` } });
  it('reads the scheduler\'s and the kubelet\'s events', () => {
    const l = lifeOfProfile([
      ev('FailedScheduling', '2026-12-08T13:00:00Z', '0/3 nodes are available', { type: 'Warning' }),
      ev('Scheduled', '2026-12-08T13:00:10Z'),
      ev('Pulling', '2026-12-08T13:00:11Z', 'Pulling image "a"', c('a')),
      ev('Pulling', '2026-12-08T13:00:11.500Z', 'Pulling image "b"', c('b')),
      ev('Pulled', '2026-12-08T13:00:13Z', 'Successfully pulled image "b"', c('b')),
      ev('Pulled', '2026-12-08T13:00:14Z', 'Successfully pulled image "a"', c('a')),
      ev('Created', '2026-12-08T13:00:14.100Z', 'Container created', c('a')),
      ev('Started', '2026-12-08T13:00:14.200Z', 'Container started', c('a')),
      ev('Started', '2026-12-08T13:00:14.300Z', 'Container started', c('b')),
      ev('Unhealthy', '2026-12-08T13:00:20Z', 'Readiness probe failed', { type: 'Warning', ...c('a') }),
    ], POD);
    expect(l.phases.map((p) => [p.phase, p.end && new Date(p.end).toISOString()])).toEqual([
      ['Unschedulable', '2026-12-08T13:00:10.000Z'], ['Scheduled', '2026-12-08T13:00:14.200Z'], ['Running', null],
    ]);
    // each Pulling ends with its own container's Pulled
    expect(l.ops.map((o) => [o.op, o.end - o.start, o.ok])).toEqual([['Pulling', 3000, true], ['Pulling', 1500, true]]);
    // the Pulled that ended them are no marks
    expect(l.marks.map((m) => m.ev.reason)).toEqual(['Created', 'Unhealthy']);
  });

  it('ends Running where a container is killed, and the kill where it comes back', () => {
    const l = lifeOfProfile([
      ev('Started', '2026-12-08T13:00:00Z', '', c('a')),
      ev('Killing', '2026-12-08T13:05:00Z', 'Container a failed liveness probe, will be restarted', c('a')),
      ev('Pulled', '2026-12-08T13:05:30Z', 'Container image "a" already present on machine', c('a')),
      ev('Started', '2026-12-08T13:05:31Z', '', c('a')),
    ], POD);
    expect(l.ops.map((o) => [o.op, o.end - o.start, o.ok])).toEqual([['Killing', 30e3, true]]);
    expect(l.phases.map((p) => [p.phase, p.end && new Date(p.end).toISOString()])).toEqual([
      ['Running', '2026-12-08T13:05:00.000Z'], ['Running', null],
    ]);
  });

  it('takes a pull that fails for an operation that did not end well', () => {
    const l = lifeOfProfile([
      ev('Pulling', '2026-12-08T13:00:00Z', '', c('a')),
      ev('Failed', '2026-12-08T13:00:02Z', 'ErrImagePull', { type: 'Warning', ...c('a') }),
      ev('BackOff', '2026-12-08T13:00:03Z', 'Back-off pulling image', { type: 'Warning', ...c('a') }),
    ], POD);
    expect(l.ops.map((o) => [o.op, o.ok, o.endEv.reason])).toEqual([['Pulling', false, 'Failed']]);
    expect(l.phases.map((p) => p.phase)).toEqual(['BackOff']);
    expect(l.marks).toEqual([]);
  });
});

describe('a node\'s life', () => {
  it('has Ready and NotReady for phases, and the kubelet starting until Ready', () => {
    const l = lifeOfProfile([
      ev('Starting', '2026-12-08T09:00:00Z', 'Starting kubelet.'),
      ev('NodeHasSufficientMemory', '2026-12-08T09:00:01Z'),
      ev('NodeReady', '2026-12-08T09:00:20Z'),
      ev('NodeNotReady', '2026-12-08T10:00:00Z', '', { type: 'Warning' }),
      ev('RegisteredNode', '2026-12-08T09:00:05Z'),
    ], NODE);
    expect(l.phases.map((p) => p.phase)).toEqual(['Ready', 'NotReady']);
    expect(l.ops.map((o) => [o.op, o.end - o.start, o.ok])).toEqual([['Starting', 20e3, true]]);
    expect(l.marks.map((m) => m.ev.reason)).toEqual(['NodeHasSufficientMemory', 'RegisteredNode']);
  });
});

describe('a deployment\'s life', () => {
  it('marks its rollouts, and lays out its conditions from their last transition', () => {
    const l = lifeOfProfile([ev('ScalingReplicaSet', '2026-12-08T09:00:00Z', 'Scaled up replica set web-1 from 0 to 2')], DEPLOYMENT);
    expect(l.marks.map((m) => m.ev.reason)).toEqual(['ScalingReplicaSet']);
    const lanes = conditionLanes([
      { type: 'Available', status: 'True', lastTransitionTime: '2026-12-08T09:00:30Z' },
      { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable' },
    ]);
    expect(lanes.map((c) => [c.type, c.status, c.start])).toEqual([['Available', 'True', ms('2026-12-08T09:00:30Z')]]);
  });
});
