// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useState } from 'react';
import { Icon } from '../Icon.jsx';
import { Ago, CopyBtn, Dot, Link, Phase } from '../components.jsx';
import { byResource } from '../kinds.js';
import { objectPath } from '../routes.js';
import {
  envFromOf, envOf, imageOf, mountsOf, podContainers, podDots, portsOf, probesOf, resourcesOf, securityOf, shortDigest, volumeOf,
} from '../containers.js';

// The containers of a pod, or of a workload's pod template (then without
// state), and a pod's volumes. They show what the pod (or template) says,
// and read nothing else: of a variable from a Secret only its reference.

const KIND_CHIP = { sidecar: 'sidecar', init: 'init', ephemeral: 'ephemeral' };

// ContainersCard is a pod's containers, by group, or a template's
// (template: true). onLogs(container, previous) opens a container's log.
export function ContainersCard({ pod, spec, template = false, now, onLogs, kinds, navigate, ns }) {
  const groups = podContainers(template ? spec : pod);
  const n = groups.reduce((s, g) => s + g.items.length, 0);
  const many = groups.length > 1;
  return (
    <section className="pane span2 ctrs">
      <div className="pane-toolbar">
        <h3>{template ? 'Pod template' : 'Containers'}</h3>
        <span className="count">{n}</span>
        {template && <span className="muted small">what each pod it makes runs</span>}
      </div>
      {groups.map((g) => (
        <div key={g.key} className="ctr-group">
          {many && <div className="ctr-group-head">{g.label}</div>}
          {g.items.map((c) => <Container key={c.name} c={c} now={now} onLogs={onLogs} kinds={kinds} navigate={navigate} ns={ns} />)}
        </div>
      ))}
    </section>
  );
}

// Container is one container: its state, its image, ports and resources,
// and on demand what it runs, its environment, mounts, probes and
// security.
function Container({ c, now, onLogs, kinds, navigate, ns }) {
  const [open, setOpen] = useState(false);
  const s = c.state;
  const status = c.status || {};
  const img = imageOf(c.spec, c.status);
  const ports = portsOf(c.spec);
  const res = resourcesOf(c.spec);
  const alarm = s && (s.oom || s.crashLoop || (s.last && s.last.exitCode));
  // a container that ran to its end: ready and started say nothing more
  const done = !!(status.state && status.state.terminated);
  return (
    <div className={'ctr' + (open ? ' open' : '')}>
      <div className="ctr-head">
        {s && <Phase phase={s.word + (s.exitCode != null && s.word !== 'Completed' && s.exitCode !== 0 ? ` (${s.exitCode})` : '')} tone={s.tone}
          title={s.message || (s.since ? `${s.word} since ${new Date(s.since).toLocaleString()}` : undefined)} />}
        <b className="ctr-name mono">{c.name}</b>
        {KIND_CHIP[c.kind] && <span className={'chip' + (c.kind === 'sidecar' ? ' role' : '')}>{KIND_CHIP[c.kind]}</span>}
        {s && s.since && s.word === 'Running' && <span className="muted small">since <Ago t={s.since} now={now} /></span>}
        {s && s.since && s.word !== 'Running' && <span className="muted small"><Ago t={s.since} now={now} /></span>}
        <span className="spacer" />
        {s && (
          <span className="ctr-flags small">
            {!done && <span className={s.ready ? 'ok' : 'muted'} title={s.ready ? 'Ready' : 'Not ready'}><Icon name={s.ready ? 'check' : 'x'} size={12} /> ready</span>}
            {!done && c.status && status.started !== undefined && (
              <span className={s.started ? 'ok' : 'muted'} title={s.started ? 'Started (its startup probe passed)' : 'Not started'}><Icon name={s.started ? 'check' : 'x'} size={12} /> started</span>
            )}
            <span className={s.restarts ? 'warn' : 'muted'} title="Restarts"><Icon name="refresh" size={12} /> {s.restarts}</span>
          </span>
        )}
        {onLogs && (
          <span className="ctr-logs">
            <button className="small" onClick={() => onLogs(c.name, false)} title={`The log of ${c.name}`}><Icon name="terminal" size={12} /> Logs</button>
            {s && s.restarts > 0 && <button className="small ghost" onClick={() => onLogs(c.name, true)} title="The log of its previous run">Previous</button>}
          </span>
        )}
      </div>

      {alarm && s.last && (
        <div className={'ctr-alarm' + (s.last.oom || s.crashLoop ? ' bad' : '')}>
          <Icon name="alert" size={13} />
          <span>Last run ended <b>{s.last.reason}</b>{s.last.exitCode != null && <> · exit {s.last.exitCode}</>}
            {s.last.at && <> · <Ago t={s.last.at} now={now} /></>}
            {s.last.oom && <> · it ran out of memory{memLimit(res) ? ` (limit ${memLimit(res)})` : ''}</>}</span>
        </div>
      )}
      {alarm && !s.last && s.crashLoop && <div className="ctr-alarm bad"><Icon name="alert" size={13} /><span>{s.message || 'It keeps crashing.'}</span></div>}

      <div className="ctr-facts">
        <div className="ctr-fact ctr-image">
          <span>Image</span>
          <b className="mono" title={img.full}>
            <span className="ctr-repo">{img.repo}</span>{img.tag && <span className="ctr-tag">:{img.tag}</span>}
            {img.digest && <span className="faint" title={img.digest}> @{shortDigest(img.digest)}</span>}
            <CopyBtn text={img.full} title="Copy the image" />
          </b>
          {img.running && <span className="small faint mono" title={`It runs ${img.running}`}>runs @{shortDigest(img.running)}</span>}
        </div>
        {ports.length > 0 && (
          <div className="ctr-fact"><span>Ports</span><b>{ports.map((p) => <span key={p.text} className="chip mono">{p.text}</span>)}</b></div>
        )}
        <div className="ctr-fact">
          <span>Resources <span className="faint">request / limit</span></span>
          <b className="ctr-res">
            {res.length ? res.map((r) => (
              <span key={r.name}><span className="muted">{r.name === 'memory' ? 'mem' : r.name}</span> {r.request || '—'} / {r.limit || '—'}</span>
            )) : <span className={c.kind === 'init' ? 'muted' : 'warn'} title="Without requests it gets what is left; without limits it may take all">none set</span>}
          </b>
        </div>
        <span className="spacer" />
        <button className="ghost small ctr-more" onClick={() => setOpen(!open)} aria-expanded={open}>
          <Icon name="chevronDown" size={13} className={open ? 'flip' : ''} /> {open ? 'Less' : 'Details'}
        </button>
      </div>

      {open && <Details spec={c.spec} kinds={kinds} navigate={navigate} ns={ns} />}
    </div>
  );
}

const memLimit = (res) => (res.find((r) => r.name === 'memory') || {}).limit;

// Details are what a container runs, its environment, mounts, probes and
// security.
function Details({ spec, kinds, navigate, ns }) {
  const env = envOf(spec);
  const envFrom = envFromOf(spec);
  const mounts = mountsOf(spec);
  const probes = probesOf(spec);
  const sec = securityOf(spec);
  const ref = (kind, name) => <RefLink resource={kind === 'secret' ? 'secrets' : 'configmaps'} name={name} kinds={kinds} navigate={navigate} ns={ns} />;
  return (
    <div className="ctr-details">
      {(spec.command || spec.args) && (
        <Part title="Runs">
          {spec.command && <div className="ctr-cmd"><span className="faint">command</span><code>{spec.command.map(quote).join(' ')}</code></div>}
          {spec.args && <div className="ctr-cmd"><span className="faint">args</span><code>{spec.args.map(quote).join(' ')}</code></div>}
        </Part>
      )}
      {(env.length > 0 || envFrom.length > 0) && (
        <Part title={`Environment${env.length ? ` (${env.length})` : ''}`}>
          {envFrom.length > 0 && (
            <div className="ctr-envfrom">
              {envFrom.map((e, i) => (
                <span key={i} className="chip">all of {e.kind === 'secret' ? 'Secret' : e.kind === 'configMap' ? 'ConfigMap' : e.kind}&nbsp;{ref(e.kind, e.name)}
                  {e.prefix && <>, as {e.prefix}…</>}{e.optional && ', if it exists'}</span>
              ))}
            </div>
          )}
          {env.length > 0 && (
            <table className="table compact ctr-env">
              <tbody>
                {env.map((e) => (
                  <tr key={e.name}>
                    <td className="mono">{e.name}</td>
                    <td className="mono wide">
                      {e.ref ? (
                        <span className="ctr-ref">
                          <Icon name={e.ref.kind === 'secret' ? 'lock' : e.ref.kind === 'configMap' ? 'file' : 'link'} size={12} />
                          <span>{e.ref.kind === 'secret' || e.ref.kind === 'configMap'
                            ? <>{e.ref.kind === 'secret' ? 'secretKeyRef' : 'configMapKeyRef'}: {ref(e.ref.kind, e.ref.name)}/{e.ref.key}{e.ref.optional && <span className="faint"> (optional)</span>}</>
                            : e.text}</span>
                        </span>
                      ) : e.value === '' ? <span className="faint">""</span> : <span className="break">{e.value}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Part>
      )}
      {mounts.length > 0 && (
        <Part title="Mounts">
          {mounts.map((m) => (
            <div key={m.path} className="ctr-mount">
              <span className="mono">{m.path}</span><span className="faint">←</span>
              <span className="mono">{m.volume}{m.sub && <span className="faint">/{m.sub}</span>}</span>
              {m.ro && <span className="chip">ro</span>}
            </div>
          ))}
        </Part>
      )}
      {probes.length > 0 && (
        <Part title="Probes">
          {probes.map((p) => (
            <div key={p.kind} className="ctr-probe"><span className="ctr-probe-kind">{p.kind}</span><span className="mono">{p.what}</span><span className="muted small">{p.how}</span></div>
          ))}
        </Part>
      )}
      {sec.length > 0 && (
        <Part title="Security">
          <div className="labels">{sec.map((x) => <span key={x.text} className={'chip' + (x.warn ? ' ro' : '')}>{x.text}</span>)}</div>
        </Part>
      )}
      {!spec.command && !spec.args && !env.length && !envFrom.length && !mounts.length && !probes.length && !sec.length && (
        <p className="muted small">It sets no command, environment, mounts, probes or security context.</p>
      )}
    </div>
  );
}

const quote = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);

function Part({ title, children }) {
  return <div className="ctr-part"><div className="ctr-part-title">{title}</div><div className="ctr-part-body">{children}</div></div>;
}

// RefLink links an object the pod refers to by name, in its namespace,
// when the cluster serves its kind. It only links: it reads nothing.
function RefLink({ resource, name, kinds, navigate, ns }) {
  const k = kinds && byResource(kinds, '', resource);
  if (!k || !navigate || !name) return <span className="mono">{name}</span>;
  return <Link to={objectPath(k, ns, name)} navigate={navigate} className="mono">{name}</Link>;
}

const TYPE_LABEL = { configMap: 'ConfigMap', secret: 'Secret', persistentVolumeClaim: 'PVC', emptyDir: 'emptyDir', projected: 'projected', hostPath: 'hostPath', downwardAPI: 'downward API' };

// VolumesCard is a pod's (or template's) volumes: name, type, and what
// they refer to, linked.
export function VolumesCard({ spec, kinds, navigate, ns }) {
  const vols = ((spec && spec.volumes) || []).map(volumeOf);
  if (!vols.length) return null;
  const used = new Map();
  for (const c of [...(spec.initContainers || []), ...(spec.containers || [])]) {
    for (const m of c.volumeMounts || []) used.set(m.name, [...(used.get(m.name) || []), `${c.name}:${m.mountPath}`]);
  }
  return (
    <section className="pane span2">
      <div className="pane-toolbar"><h3>Volumes</h3><span className="count">{vols.length}</span></div>
      <table className="table compact vols">
        <tbody>
          {vols.map((v) => (
            <tr key={v.name}>
              <td className="mono nowrap">{v.name}</td>
              <td className="nowrap"><span className="chip">{TYPE_LABEL[v.type] || v.type}</span></td>
              <td className="wide">
                {v.refs.map((r) => (
                  <span key={r.resource + r.name} className="vol-ref">
                    <Icon name={r.resource === 'secrets' ? 'lock' : r.resource === 'configmaps' ? 'file' : 'box'} size={12} />
                    <RefLink resource={r.resource} name={r.name} kinds={kinds} navigate={navigate} ns={ns} />
                  </span>
                ))}
                {v.detail && <span className="muted small mono">{v.detail}</span>}
              </td>
              <td className="muted small nowrap" title={(used.get(v.name) || []).join('\n')}>
                {(used.get(v.name) || []).length ? `in ${[...new Set(used.get(v.name).map((x) => x.split(':')[0]))].join(', ')}` : 'not mounted'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

// ContainerDots are a pod's containers as dots in its list row.
export function ContainerDots({ pod }) {
  const dots = podDots(pod);
  if (!dots.length) return <span className="faint">—</span>;
  return (
    <span className="ctr-dots" title={dots.map((d) => d.title).join('\n')}>
      {dots.map((d) => <Dot key={d.name} tone={d.tone} />)}
    </span>
  );
}
