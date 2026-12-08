// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A pod's containers as the window shows them: their state from the
// pod's status, their image, ports, resources, environment, mounts,
// probes and security, and the pod's volumes. Pure: it reads only the pod
// (or a pod template) it is given, and never fetches anything. In
// particular it never reads a Secret: of an environment variable that
// comes from one, it shows only the reference.

// The waiting reasons that mean a container is in trouble, not on its way.
const BAD_WAIT = new Set([
  'CrashLoopBackOff', 'ImagePullBackOff', 'ErrImagePull', 'ErrImageNeverPull', 'InvalidImageName',
  'CreateContainerConfigError', 'CreateContainerError', 'RunContainerError', 'PostStartHookError', 'PreStartHookError',
]);

// containerState is a container's state, from its status (an entry of
// status.containerStatuses, initContainerStatuses or
// ephemeralContainerStatuses; undefined before the kubelet reports it):
//
//   word      Running, the waiting reason (CrashLoopBackOff,
//             ContainerCreating …), the terminated reason (Completed,
//             Error, OOMKilled …), or Pending without a status
//   tone      good (running and ready), warn (on its way, or running but
//             not ready), bad (in trouble, or ended with an error), off
//             (completed)
//   since     when it entered that state (ms), if known
//   message   the kubelet's message, if any
//   exitCode  of a terminated container
//   ready, started, restarts
//   last      the previous run's end (lastState.terminated): reason,
//             exitCode, at (ms), oom
//   oom, crashLoop   what must show at a glance
export function containerState(status, { sidecar = false } = {}) {
  if (!status) return { word: 'Pending', tone: 'warn', since: null, message: '', exitCode: null, ready: false, started: false, restarts: 0, last: null, oom: false, crashLoop: false };
  const s = status.state || {};
  const t = (x) => (x ? new Date(x).getTime() : null);
  const lt = status.lastState && status.lastState.terminated;
  const last = lt ? { reason: lt.reason || (lt.exitCode ? 'Error' : 'Completed'), exitCode: lt.exitCode ?? null, at: t(lt.finishedAt), signal: lt.signal || null, oom: lt.reason === 'OOMKilled' } : null;
  const base = { ready: !!status.ready, started: status.started ?? !!s.running, restarts: status.restartCount || 0, last, message: '', exitCode: null };
  let out;
  if (s.running) {
    out = { ...base, word: 'Running', tone: status.ready ? 'good' : 'warn', since: t(s.running.startedAt) };
    if (!status.ready) out.message = sidecar ? 'Running, not ready yet' : 'Running, not ready';
  } else if (s.terminated) {
    const ok = s.terminated.exitCode === 0;
    out = { ...base, word: s.terminated.reason || (ok ? 'Completed' : 'Error'), tone: ok ? 'off' : 'bad', since: t(s.terminated.finishedAt),
      exitCode: s.terminated.exitCode ?? null, message: s.terminated.message || '' };
  } else if (s.waiting) {
    const r = s.waiting.reason || 'Waiting';
    out = { ...base, word: r, tone: BAD_WAIT.has(r) ? 'bad' : 'warn', since: null, message: s.waiting.message || '' };
  } else {
    out = { ...base, word: 'Pending', tone: 'warn', since: null };
  }
  out.crashLoop = out.word === 'CrashLoopBackOff';
  out.oom = out.word === 'OOMKilled' || !!(last && last.oom);
  return out;
}

const byName = (list) => new Map((list || []).map((s) => [s.name, s]));

// podContainers are a pod's (or a pod template's: then without status)
// containers in their groups: init containers (sidecars among them: init
// containers with restartPolicy Always), containers, and ephemeral ones
// when there are any. Each is { name, kind (init, sidecar, container,
// ephemeral), spec, status, state }.
export function podContainers(podOrSpec) {
  const isPod = !!(podOrSpec && (podOrSpec.metadata || podOrSpec.status));
  const spec = (isPod ? podOrSpec.spec : podOrSpec) || {};
  const st = (isPod && podOrSpec.status) || {};
  const make = (list, statuses, kindOf) => {
    const by = byName(statuses);
    return (list || []).map((c) => {
      const kind = kindOf(c);
      const status = by.get(c.name);
      return { name: c.name, kind, spec: c, status: status || null, state: isPod ? containerState(status, { sidecar: kind === 'sidecar' }) : null };
    });
  };
  return [
    { key: 'init', label: 'Init containers', items: make(spec.initContainers, st.initContainerStatuses, (c) => (c.restartPolicy === 'Always' ? 'sidecar' : 'init')) },
    { key: 'containers', label: 'Containers', items: make(spec.containers, st.containerStatuses, () => 'container') },
    { key: 'ephemeral', label: 'Ephemeral', items: make(spec.ephemeralContainers, st.ephemeralContainerStatuses, () => 'ephemeral') },
  ].filter((g) => g.items.length);
}

// initialising is whether a pod still runs its init containers: one of
// them (sidecars aside) has not completed.
export function initialising(pod) {
  const g = podContainers(pod).find((x) => x.key === 'init');
  if (!g) return false;
  const done = (c) => !!(c.status && c.status.state && c.status.state.terminated && c.status.state.terminated.exitCode === 0);
  return g.items.some((c) => c.kind === 'init' && !done(c));
}

// podDots are the dots of a pod's row in a list: its sidecars and
// containers, and its init containers while it initialises. Each is
// { name, kind, tone, title }.
export function podDots(pod) {
  if (!pod || !pod.spec) return [];
  const init = initialising(pod);
  return podContainers(pod).filter((g) => g.key !== 'ephemeral')
    .flatMap((g) => g.items)
    .filter((c) => c.kind !== 'init' || init)
    .map((c) => ({ name: c.name, kind: c.kind, tone: c.state.tone, title: dotTitle(c) }));
}

function dotTitle(c) {
  const s = c.state;
  const bits = [s.word];
  if (s.exitCode != null && s.word !== 'Completed') bits.push(`exit ${s.exitCode}`);
  if (s.restarts) bits.push(`${s.restarts} restart${s.restarts === 1 ? '' : 's'}`);
  if (s.last && s.last.oom && s.word !== 'OOMKilled') bits.push('last: OOMKilled');
  return `${c.name}${c.kind === 'container' ? '' : ` (${c.kind})`}: ${bits.join(', ')}`;
}

// ------------------------------------------------------------------ image

// parseImage splits an image reference into its repository, tag and
// digest: ghcr.io/a/b:1.2@sha256:… → { repo: 'ghcr.io/a/b', tag: '1.2',
// digest: 'sha256:…' }. A registry's port is not a tag.
export function parseImage(image) {
  let rest = String(image || '');
  let digest = '';
  const at = rest.indexOf('@');
  if (at >= 0) { digest = rest.slice(at + 1); rest = rest.slice(0, at); }
  const slash = rest.lastIndexOf('/');
  const colon = rest.lastIndexOf(':');
  let tag = '';
  if (colon > slash) { tag = rest.slice(colon + 1); rest = rest.slice(0, colon); }
  return { repo: rest, tag, digest };
}

// digestOf is the digest in an imageID (docker-pullable://repo@sha256:…,
// or sha256:…), or ''.
export function digestOf(imageID) {
  const m = /sha256:[0-9a-f]{64}/.exec(String(imageID || ''));
  return m ? m[0] : '';
}

// shortDigest is a digest to read: sha256: and its first 12 characters.
export const shortDigest = (d) => (d ? d.replace(/^(sha256:)?([0-9a-f]{12})[0-9a-f]*$/, (_, p, h) => (p || '') + h) : '');

// imageOf is a container's image as the window shows it: repo, tag, the
// digest it names, and the digest it runs when that is another (or when
// the image names none).
export function imageOf(spec, status) {
  const img = parseImage(spec && spec.image);
  const running = digestOf(status && status.imageID);
  return { ...img, full: (spec && spec.image) || '', running: running && running !== img.digest ? running : '' };
}

// ---------------------------------------------------------- what it runs

// portsOf are a container's ports: name, number, protocol, host port.
export const portsOf = (c) => ((c && c.ports) || []).map((p) => ({
  name: p.name || '', port: p.containerPort, protocol: p.protocol || 'TCP', host: p.hostPort || null,
  text: `${p.name ? p.name + ' ' : ''}${p.containerPort}/${p.protocol || 'TCP'}${p.hostPort ? ` (host ${p.hostPort})` : ''}`,
}));

// resourcesOf are a container's requests and limits, a row per resource
// (cpu and memory first): { name, request, limit }.
export function resourcesOf(c) {
  const r = (c && c.resources) || {};
  const req = r.requests || {};
  const lim = r.limits || {};
  const names = [...new Set([...Object.keys(req), ...Object.keys(lim)])];
  const order = (n) => (n === 'cpu' ? 0 : n === 'memory' ? 1 : 2);
  return names.sort((a, b) => order(a) - order(b) || a.localeCompare(b)).map((n) => ({ name: n, request: req[n] ?? null, limit: lim[n] ?? null }));
}

// envOf is a container's environment, in order: a plain variable with its
// value ({ name, value }), or one from elsewhere with only its reference
// ({ name, ref: { kind, name, key, … }, text }). Of a variable from a
// Secret it has the Secret's name and key, never a value: the pod does not
// hold one, and nothing here reads Secrets.
export function envOf(c) {
  return ((c && c.env) || []).map((e) => {
    const vf = e.valueFrom;
    if (!vf) return { name: e.name, value: e.value ?? '' };
    if (vf.secretKeyRef) return { name: e.name, ref: { kind: 'secret', name: vf.secretKeyRef.name || '', key: vf.secretKeyRef.key || '', optional: !!vf.secretKeyRef.optional }, text: `secretKeyRef: ${vf.secretKeyRef.name}/${vf.secretKeyRef.key}` };
    if (vf.configMapKeyRef) return { name: e.name, ref: { kind: 'configMap', name: vf.configMapKeyRef.name || '', key: vf.configMapKeyRef.key || '', optional: !!vf.configMapKeyRef.optional }, text: `configMapKeyRef: ${vf.configMapKeyRef.name}/${vf.configMapKeyRef.key}` };
    if (vf.fieldRef) return { name: e.name, ref: { kind: 'field', path: vf.fieldRef.fieldPath }, text: `fieldRef: ${vf.fieldRef.fieldPath}` };
    if (vf.resourceFieldRef) {
      const r = vf.resourceFieldRef;
      return { name: e.name, ref: { kind: 'resource', resource: r.resource }, text: `resourceFieldRef: ${r.resource}${r.containerName ? ` of ${r.containerName}` : ''}${r.divisor ? ` / ${r.divisor}` : ''}` };
    }
    const k = Object.keys(vf)[0] || 'valueFrom';
    const v = vf[k] || {};
    return { name: e.name, ref: { kind: k }, text: `${k}${v.name ? `: ${v.name}${v.key ? '/' + v.key : ''}` : ''}` };
  });
}

// envFromOf are a container's envFrom: whole ConfigMaps and Secrets, by
// name, with their prefix.
export const envFromOf = (c) => ((c && c.envFrom) || []).map((e) => {
  const kind = e.secretRef ? 'secret' : e.configMapRef ? 'configMap' : Object.keys(e).find((k) => k !== 'prefix') || '';
  const ref = e.secretRef || e.configMapRef || {};
  return { kind, name: ref.name || '', prefix: e.prefix || '', optional: !!ref.optional };
});

// mountsOf are a container's volume mounts: path ← volume, read-only.
export const mountsOf = (c) => ((c && c.volumeMounts) || []).map((m) => ({
  path: m.mountPath, volume: m.name, sub: m.subPath || m.subPathExpr || '', ro: !!m.readOnly,
}));

// probesOf are a container's probes: kind (startup, liveness, readiness),
// what it asks (HTTP GET :8080/healthz, TCP :5432, gRPC :9090, exec …),
// and how often.
export function probesOf(c) {
  return ['startup', 'liveness', 'readiness'].map((kind) => {
    const p = c && c[kind + 'Probe'];
    if (!p) return null;
    let what = '?';
    if (p.httpGet) what = `HTTP${p.httpGet.scheme === 'HTTPS' ? 'S' : ''} GET :${p.httpGet.port}${p.httpGet.path || '/'}`;
    else if (p.tcpSocket) what = `TCP :${p.tcpSocket.port}`;
    else if (p.grpc) what = `gRPC :${p.grpc.port}${p.grpc.service ? ' ' + p.grpc.service : ''}`;
    else if (p.exec) what = `exec: ${(p.exec.command || []).join(' ')}`;
    const how = [`every ${p.periodSeconds || 10}s`, `fails after ${p.failureThreshold || 3}`];
    if (p.initialDelaySeconds) how.unshift(`after ${p.initialDelaySeconds}s`);
    if (p.timeoutSeconds && p.timeoutSeconds !== 1) how.push(`timeout ${p.timeoutSeconds}s`);
    return { kind, what, how: how.join(', ') };
  }).filter(Boolean);
}

// securityOf is a container's securityContext in short, what is set:
// runAsUser 1000, non-root, privileged, read-only root, capabilities.
export function securityOf(c) {
  const s = (c && c.securityContext) || {};
  const out = [];
  if (s.privileged) out.push({ text: 'privileged', warn: true });
  if (s.runAsUser != null) out.push({ text: `runAsUser ${s.runAsUser}`, warn: s.runAsUser === 0 });
  if (s.runAsGroup != null) out.push({ text: `runAsGroup ${s.runAsGroup}` });
  if (s.runAsNonRoot) out.push({ text: 'non-root' });
  if (s.readOnlyRootFilesystem) out.push({ text: 'read-only root' });
  if (s.allowPrivilegeEscalation === false) out.push({ text: 'no privilege escalation' });
  if (s.allowPrivilegeEscalation === true) out.push({ text: 'privilege escalation', warn: true });
  const caps = s.capabilities || {};
  if (caps.add && caps.add.length) out.push({ text: `adds ${caps.add.join(', ')}`, warn: true });
  if (caps.drop && caps.drop.length) out.push({ text: `drops ${caps.drop.join(', ')}` });
  if (s.seccompProfile && s.seccompProfile.type) out.push({ text: `seccomp ${s.seccompProfile.type}` });
  return out;
}

// ---------------------------------------------------------------- volumes

const KNOWN = ['configMap', 'secret', 'persistentVolumeClaim', 'emptyDir', 'projected', 'hostPath', 'downwardAPI', 'ephemeral', 'csi', 'nfs', 'image'];

// volumeOf is a pod's volume: its type, a detail, and the objects it
// refers to ({ resource, name }: configmaps, secrets,
// persistentvolumeclaims), to link them.
export function volumeOf(v) {
  const type = KNOWN.find((k) => v[k]) || Object.keys(v).find((k) => k !== 'name') || '?';
  const x = v[type] || {};
  const refs = [];
  let detail = '';
  switch (type) {
    case 'configMap': refs.push({ resource: 'configmaps', name: x.name }); break;
    case 'secret': refs.push({ resource: 'secrets', name: x.secretName }); break;
    case 'persistentVolumeClaim': refs.push({ resource: 'persistentvolumeclaims', name: x.claimName }); if (x.readOnly) detail = 'read-only'; break;
    case 'emptyDir': detail = [x.medium === 'Memory' ? 'in memory' : '', x.sizeLimit ? `up to ${x.sizeLimit}` : ''].filter(Boolean).join(', '); break;
    case 'hostPath': detail = `${x.path}${x.type ? ` (${x.type})` : ''}`; break;
    case 'projected':
      for (const s of x.sources || []) {
        if (s.configMap) refs.push({ resource: 'configmaps', name: s.configMap.name });
        else if (s.secret) refs.push({ resource: 'secrets', name: s.secret.name });
      }
      detail = (x.sources || []).map((s) => (s.serviceAccountToken ? 'service account token' : s.downwardAPI ? 'downward API'
        : s.clusterTrustBundle ? 'trust bundle' : s.configMap || s.secret ? '' : Object.keys(s)[0])).filter(Boolean).join(', ');
      break;
    case 'csi': detail = x.driver || ''; break;
    case 'nfs': detail = `${x.server}:${x.path}`; break;
    case 'ephemeral': detail = 'a claim of its own'; break;
    case 'image': detail = x.reference || ''; break;
    default: break;
  }
  return { name: v.name, type, detail, refs: refs.filter((r) => r.name) };
}

// templateOf is the pod spec of a workload's template: spec.template.spec
// (Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs and the like)
// or spec.jobTemplate.spec.template.spec (CronJobs). null when it has none.
export function templateOf(obj) {
  const s = obj && obj.spec;
  const t = (s && s.template && s.template.spec) || (s && s.jobTemplate && s.jobTemplate.spec && s.jobTemplate.spec.template && s.jobTemplate.spec.template.spec);
  return t && Array.isArray(t.containers) ? t : null;
}

// ---------------------------------------------------------------- lanes

// containerLanes are a pod's containers as lanes of the timeline: each
// with its bars, oldest first: the previous run (lastState.terminated),
// then the state it is in. What the status does not date (a container
// that waits, without a previous run) has no bar. Each lane is { id,
// label, bars: [{ start, end (null: still), tone, text, detail }] }.
export function containerLanes(pod) {
  const t = (x) => (x ? new Date(x).getTime() : NaN);
  const ended = (x) => ({ tone: x.exitCode === 0 ? 'off' : 'bad', text: `${x.reason || (x.exitCode === 0 ? 'Completed' : 'Error')}${x.exitCode ? ` (${x.exitCode})` : ''}` });
  return podContainers(pod).flatMap((g) => g.items).filter((c) => c.status).map((c) => {
    const st = c.status;
    const s = st.state || {};
    const bars = [];
    const lt = st.lastState && st.lastState.terminated;
    if (lt && Number.isFinite(t(lt.startedAt)) && Number.isFinite(t(lt.finishedAt))) {
      bars.push({ start: t(lt.startedAt), end: t(lt.finishedAt), ...ended(lt), detail: lt.message || 'the previous run' });
    }
    if (s.running && Number.isFinite(t(s.running.startedAt))) {
      bars.push({ start: t(s.running.startedAt), end: null, tone: c.state.tone, text: st.ready ? 'Running' : 'Running, not ready', detail: '' });
    } else if (s.terminated && Number.isFinite(t(s.terminated.startedAt))) {
      bars.push({ start: t(s.terminated.startedAt), end: Number.isFinite(t(s.terminated.finishedAt)) ? t(s.terminated.finishedAt) : null, ...ended(s.terminated), detail: s.terminated.message || '' });
    } else if (s.waiting && lt && Number.isFinite(t(lt.finishedAt))) {
      bars.push({ start: t(lt.finishedAt), end: null, tone: c.state.tone, text: s.waiting.reason || 'Waiting', detail: s.waiting.message || '' });
    }
    return { id: 'ctr:' + c.name, label: c.name, kind: c.kind, bars };
  }).filter((l) => l.bars.length);
}
