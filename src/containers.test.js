// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import {
  containerState, digestOf, envFromOf, envOf, imageOf, initialising, mountsOf, parseImage, podContainers, podDots,
  portsOf, probesOf, resourcesOf, securityOf, shortDigest, templateOf, volumeOf,
} from './containers.js';

const T = '2026-12-08T10:00:00Z';
const ms = new Date(T).getTime();
const DIGEST = 'sha256:' + 'ab'.repeat(32);
const OTHER = 'sha256:' + 'cd'.repeat(32);

const running = (o = {}) => ({ name: 'app', ready: true, started: true, restartCount: 0, state: { running: { startedAt: T } }, ...o });
const waiting = (reason, message = '') => ({ name: 'app', ready: false, restartCount: 0, state: { waiting: { reason, message } } });
const terminated = (exitCode, reason) => ({ name: 'app', ready: false, restartCount: 0, state: { terminated: { exitCode, reason, finishedAt: T } } });

describe('a container\'s state', () => {
  it('is Running since it started, good when ready, warn when not', () => {
    expect(containerState(running())).toMatchObject({ word: 'Running', tone: 'good', since: ms, ready: true, started: true });
    expect(containerState(running({ ready: false }))).toMatchObject({ word: 'Running', tone: 'warn', ready: false });
  });

  it('is its waiting reason: on its way, or in trouble', () => {
    expect(containerState(waiting('ContainerCreating'))).toMatchObject({ word: 'ContainerCreating', tone: 'warn' });
    expect(containerState(waiting('PodInitializing'))).toMatchObject({ tone: 'warn' });
    const crash = containerState({ ...waiting('CrashLoopBackOff', 'back-off 5m0s restarting failed container'), restartCount: 7 });
    expect(crash).toMatchObject({ word: 'CrashLoopBackOff', tone: 'bad', crashLoop: true, restarts: 7, message: 'back-off 5m0s restarting failed container' });
    for (const r of ['ImagePullBackOff', 'ErrImagePull', 'CreateContainerConfigError', 'InvalidImageName']) {
      expect(containerState(waiting(r)).tone).toBe('bad');
    }
  });

  it('is Completed with exit 0, its reason and code else', () => {
    expect(containerState(terminated(0, 'Completed'))).toMatchObject({ word: 'Completed', tone: 'off', exitCode: 0, since: ms });
    expect(containerState(terminated(0))).toMatchObject({ word: 'Completed', tone: 'off' });
    expect(containerState(terminated(1, 'Error'))).toMatchObject({ word: 'Error', tone: 'bad', exitCode: 1 });
    expect(containerState(terminated(2))).toMatchObject({ word: 'Error', tone: 'bad', exitCode: 2 });
    expect(containerState(terminated(137, 'OOMKilled'))).toMatchObject({ word: 'OOMKilled', tone: 'bad', exitCode: 137, oom: true });
  });

  it('keeps the last run\'s end: an OOMKill shows even once it runs again', () => {
    const s = containerState(running({ restartCount: 3, lastState: { terminated: { exitCode: 137, reason: 'OOMKilled', finishedAt: T } } }));
    expect(s).toMatchObject({ word: 'Running', restarts: 3, oom: true, crashLoop: false });
    expect(s.last).toEqual({ reason: 'OOMKilled', exitCode: 137, at: ms, signal: null, oom: true });
    const crash = containerState({ ...waiting('CrashLoopBackOff'), restartCount: 4, lastState: { terminated: { exitCode: 1, reason: 'Error', finishedAt: T } } });
    expect(crash).toMatchObject({ crashLoop: true, oom: false, last: { reason: 'Error', exitCode: 1 } });
  });

  it('is Pending before the kubelet reports it', () => {
    expect(containerState(undefined)).toMatchObject({ word: 'Pending', tone: 'warn', restarts: 0, last: null });
  });
});

const pod = (spec, status = {}) => ({ metadata: { name: 'p', namespace: 'n' }, spec, status });

describe('a pod\'s containers', () => {
  const spec = {
    initContainers: [{ name: 'migrate', image: 'm' }, { name: 'proxy', image: 'x', restartPolicy: 'Always' }],
    containers: [{ name: 'app', image: 'a' }, { name: 'log', image: 'l' }],
  };

  it('come in groups: init (with sidecars), containers, ephemeral when there are any', () => {
    const p = pod({ ...spec, ephemeralContainers: [{ name: 'debugger', image: 'busybox' }] }, {
      initContainerStatuses: [{ ...terminated(0, 'Completed'), name: 'migrate' }, { ...running(), name: 'proxy' }],
      containerStatuses: [{ ...running(), name: 'app' }, { ...waiting('CrashLoopBackOff'), name: 'log' }],
      ephemeralContainerStatuses: [{ ...running(), name: 'debugger' }],
    });
    const g = podContainers(p);
    expect(g.map((x) => x.key)).toEqual(['init', 'containers', 'ephemeral']);
    expect(g[0].items.map((c) => [c.name, c.kind, c.state.word])).toEqual([['migrate', 'init', 'Completed'], ['proxy', 'sidecar', 'Running']]);
    expect(g[1].items.map((c) => [c.name, c.state.tone])).toEqual([['app', 'good'], ['log', 'bad']]);
    expect(g[2].items[0]).toMatchObject({ name: 'debugger', kind: 'ephemeral' });
    expect(podContainers(pod({ containers: [{ name: 'a' }] })).map((x) => x.key)).toEqual(['containers']);
  });

  it('of a template have no status', () => {
    const g = podContainers({ containers: [{ name: 'app', image: 'a' }] });
    expect(g[0].items[0]).toMatchObject({ name: 'app', status: null, state: null });
  });

  it('show their init containers in a list only while the pod initialises; sidecars always', () => {
    const starting = pod(spec, { initContainerStatuses: [{ ...running(), name: 'migrate' }], containerStatuses: [{ ...waiting('PodInitializing'), name: 'app' }] });
    expect(initialising(starting)).toBe(true);
    expect(podDots(starting).map((d) => d.name)).toEqual(['migrate', 'proxy', 'app', 'log']);
    const up = pod(spec, {
      initContainerStatuses: [{ ...terminated(0, 'Completed'), name: 'migrate' }, { ...running(), name: 'proxy' }],
      containerStatuses: [{ ...running(), name: 'app' }, { ...terminated(1, 'Error'), name: 'log', restartCount: 2 }],
    });
    expect(initialising(up)).toBe(false);
    expect(podDots(up)).toEqual([
      { name: 'proxy', kind: 'sidecar', tone: 'good', title: 'proxy (sidecar): Running' },
      { name: 'app', kind: 'container', tone: 'good', title: 'app: Running' },
      { name: 'log', kind: 'container', tone: 'bad', title: 'log: Error, exit 1, 2 restarts' },
    ]);
    expect(initialising(pod({ containers: [{ name: 'a' }] }))).toBe(false);
    expect(podDots(null)).toEqual([]);
  });
});

describe('an image', () => {
  it('splits into repository, tag and digest', () => {
    expect(parseImage('nginx')).toEqual({ repo: 'nginx', tag: '', digest: '' });
    expect(parseImage('nginx:1.27')).toEqual({ repo: 'nginx', tag: '1.27', digest: '' });
    expect(parseImage('localhost:5000/team/app')).toEqual({ repo: 'localhost:5000/team/app', tag: '', digest: '' });
    expect(parseImage(`ghcr.io/a/b:v1@${DIGEST}`)).toEqual({ repo: 'ghcr.io/a/b', tag: 'v1', digest: DIGEST });
    expect(parseImage(`registry:443/b@${DIGEST}`)).toEqual({ repo: 'registry:443/b', tag: '', digest: DIGEST });
  });

  it('shows the digest it runs when that is another', () => {
    expect(digestOf(`docker-pullable://ghcr.io/a/b@${OTHER}`)).toBe(OTHER);
    expect(digestOf('')).toBe('');
    expect(imageOf({ image: 'a:1' }, { imageID: `docker.io/library/a@${OTHER}` }).running).toBe(OTHER);
    expect(imageOf({ image: `a:1@${DIGEST}` }, { imageID: `a@${DIGEST}` }).running).toBe('');
    expect(shortDigest(DIGEST)).toBe('sha256:abababababab');
  });
});

describe('what a container runs', () => {
  const c = {
    name: 'app',
    ports: [{ name: 'http', containerPort: 8080 }, { containerPort: 53, protocol: 'UDP', hostPort: 53 }],
    resources: { requests: { memory: '128Mi', cpu: '100m' }, limits: { memory: '256Mi', 'nvidia.com/gpu': '1' } },
    env: [
      { name: 'PLAIN', value: 'hello' },
      { name: 'EMPTY' },
      { name: 'TOKEN', valueFrom: { secretKeyRef: { name: 'api', key: 'token' } } },
      { name: 'MODE', valueFrom: { configMapKeyRef: { name: 'cfg', key: 'mode', optional: true } } },
      { name: 'NODE', valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } } },
      { name: 'MEM', valueFrom: { resourceFieldRef: { resource: 'limits.memory', divisor: '1Mi' } } },
    ],
    envFrom: [{ secretRef: { name: 'all-secrets' } }, { configMapRef: { name: 'settings' }, prefix: 'APP_' }],
    volumeMounts: [{ name: 'data', mountPath: '/data' }, { name: 'cfg', mountPath: '/etc/app', readOnly: true, subPath: 'app.yaml' }],
    livenessProbe: { httpGet: { path: '/healthz', port: 8080 }, periodSeconds: 5 },
    readinessProbe: { tcpSocket: { port: 'http' }, initialDelaySeconds: 3, failureThreshold: 1 },
    startupProbe: { exec: { command: ['cat', '/ready'] }, timeoutSeconds: 2 },
    securityContext: { runAsUser: 1000, readOnlyRootFilesystem: true, allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
  };

  it('ports, resources', () => {
    expect(portsOf(c).map((p) => p.text)).toEqual(['http 8080/TCP', '53/UDP (host 53)']);
    expect(resourcesOf(c)).toEqual([
      { name: 'cpu', request: '100m', limit: null },
      { name: 'memory', request: '128Mi', limit: '256Mi' },
      { name: 'nvidia.com/gpu', request: null, limit: '1' },
    ]);
    expect(resourcesOf({})).toEqual([]);
  });

  it('its environment: plain values, and only the reference of the rest', () => {
    const env = envOf(c);
    expect(env).toEqual([
      { name: 'PLAIN', value: 'hello' },
      { name: 'EMPTY', value: '' },
      { name: 'TOKEN', ref: { kind: 'secret', name: 'api', key: 'token', optional: false }, text: 'secretKeyRef: api/token' },
      { name: 'MODE', ref: { kind: 'configMap', name: 'cfg', key: 'mode', optional: true }, text: 'configMapKeyRef: cfg/mode' },
      { name: 'NODE', ref: { kind: 'field', path: 'spec.nodeName' }, text: 'fieldRef: spec.nodeName' },
      { name: 'MEM', ref: { kind: 'resource', resource: 'limits.memory' }, text: 'resourceFieldRef: limits.memory / 1Mi' },
    ]);
    // a variable from a Secret has no value at all
    expect(env[2]).not.toHaveProperty('value');
    expect(envFromOf(c)).toEqual([
      { kind: 'secret', name: 'all-secrets', prefix: '', optional: false },
      { kind: 'configMap', name: 'settings', prefix: 'APP_', optional: false },
    ]);
  });

  it('mounts, probes, security', () => {
    expect(mountsOf(c)).toEqual([
      { path: '/data', volume: 'data', sub: '', ro: false },
      { path: '/etc/app', volume: 'cfg', sub: 'app.yaml', ro: true },
    ]);
    expect(probesOf(c)).toEqual([
      { kind: 'startup', what: 'exec: cat /ready', how: 'every 10s, fails after 3, timeout 2s' },
      { kind: 'liveness', what: 'HTTP GET :8080/healthz', how: 'every 5s, fails after 3' },
      { kind: 'readiness', what: 'TCP :http', how: 'after 3s, every 10s, fails after 1' },
    ]);
    expect(securityOf(c).map((x) => x.text)).toEqual(['runAsUser 1000', 'read-only root', 'no privilege escalation', 'drops ALL']);
    expect(securityOf({ securityContext: { privileged: true } })).toEqual([{ text: 'privileged', warn: true }]);
    expect(securityOf({})).toEqual([]);
  });
});

describe('a pod\'s volumes', () => {
  it('have a type, a detail and the objects they refer to', () => {
    expect(volumeOf({ name: 'c', configMap: { name: 'cfg' } })).toEqual({ name: 'c', type: 'configMap', detail: '', refs: [{ resource: 'configmaps', name: 'cfg' }] });
    expect(volumeOf({ name: 's', secret: { secretName: 'tls' } }).refs).toEqual([{ resource: 'secrets', name: 'tls' }]);
    expect(volumeOf({ name: 'd', persistentVolumeClaim: { claimName: 'data' } }).refs).toEqual([{ resource: 'persistentvolumeclaims', name: 'data' }]);
    expect(volumeOf({ name: 't', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } })).toMatchObject({ type: 'emptyDir', detail: 'in memory, up to 64Mi', refs: [] });
    expect(volumeOf({ name: 'h', hostPath: { path: '/var/run', type: 'Directory' } }).detail).toBe('/var/run (Directory)');
    const proj = volumeOf({ name: 'kube-api-access', projected: { sources: [{ serviceAccountToken: { path: 'token' } }, { configMap: { name: 'kube-root-ca.crt' } }, { downwardAPI: {} }] } });
    expect(proj).toEqual({ name: 'kube-api-access', type: 'projected', detail: 'service account token, downward API', refs: [{ resource: 'configmaps', name: 'kube-root-ca.crt' }] });
    expect(volumeOf({ name: 'x', gitRepo: { repository: 'r' } }).type).toBe('gitRepo');
  });
});

describe('a workload\'s pod template', () => {
  it('is spec.template.spec, or a CronJob\'s job template\'s', () => {
    const t = { containers: [{ name: 'a' }] };
    expect(templateOf({ spec: { template: { spec: t } } })).toBe(t);
    expect(templateOf({ spec: { jobTemplate: { spec: { template: { spec: t } } } } })).toBe(t);
    expect(templateOf({ spec: { replicas: 1 } })).toBeNull();
    expect(templateOf({})).toBeNull();
  });
});

describe('the containers\' code', () => {
  it('never reads a Secret: it fetches nothing', () => {
    for (const f of ['./containers.js', './views/Containers.jsx']) {
      const src = fs.readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src, f).not.toMatch(/\bkube\.|from '\.\.?\/kube\.js'|fetch\(|useObject\(|\/secrets\//);
    }
  });
});

describe('a pod\'s containers on the timeline', () => {
  const A = '2026-12-08T10:00:00Z';
  const B = '2026-12-08T10:05:00Z';
  const C = '2026-12-08T10:06:00Z';
  const at = (x) => new Date(x).getTime();
  it('are lanes of their runs: the last one, then the state they are in', async () => {
    const { containerLanes } = await import('./containers.js');
    const p = pod({ initContainers: [{ name: 'init' }], containers: [{ name: 'app' }, { name: 'crash' }, { name: 'new' }] }, {
      initContainerStatuses: [{ name: 'init', state: { terminated: { exitCode: 0, reason: 'Completed', startedAt: A, finishedAt: A } } }],
      containerStatuses: [
        { name: 'app', ready: true, restartCount: 1, state: { running: { startedAt: C } },
          lastState: { terminated: { exitCode: 137, reason: 'OOMKilled', startedAt: A, finishedAt: B } } },
        { name: 'crash', ready: false, restartCount: 5, state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off' } },
          lastState: { terminated: { exitCode: 1, reason: 'Error', startedAt: A, finishedAt: B } } },
        { name: 'new', ready: false, state: { waiting: { reason: 'ContainerCreating' } } },
      ],
    });
    expect(containerLanes(p)).toEqual([
      { id: 'ctr:init', label: 'init', kind: 'init', bars: [{ start: at(A), end: at(A), tone: 'off', text: 'Completed', detail: '' }] },
      { id: 'ctr:app', label: 'app', kind: 'container', bars: [
        { start: at(A), end: at(B), tone: 'bad', text: 'OOMKilled (137)', detail: 'the previous run' },
        { start: at(C), end: null, tone: 'good', text: 'Running', detail: '' },
      ] },
      { id: 'ctr:crash', label: 'crash', kind: 'container', bars: [
        { start: at(A), end: at(B), tone: 'bad', text: 'Error (1)', detail: 'the previous run' },
        { start: at(B), end: null, tone: 'bad', text: 'CrashLoopBackOff', detail: 'back-off' },
      ] },
    ]);
  });
});
