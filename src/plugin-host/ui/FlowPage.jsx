// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A flow's page (ADR 0011): its steps on the left with their progress,
// the step it is on on the right, and its end with the result. A run is
// kept per context (flows.js), so that a reload, a crash or closing the
// window does not lose it; a step that was running starts again, with its
// checks. Every change is an action's: a dry run, the diff, Apply.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { thatch } from '../../bridge.js';
import { kube, pathOf } from '../../kube.js';
import { objectPath } from '../../routes.js';
import { Icon } from '../../Icon.jsx';
import { Ago, CopyBtn, Empty, ErrBox, Link, useNow } from '../../components.jsx';
import { useCluster } from '../../views/cluster.jsx';
import { ActionFlow } from '../../views/actions/ActionFlow.jsx';
import { initial, SchemaForm, validate } from '../../views/actions/SchemaForm.jsx';
import { useAskSchema } from '../../views/actions/askSchema.js';
import { derive } from '../schemafrom.js';
import { advance, applied, back, ctxOf, kubeconfig, newRun, renderAnswers, resume, runStore, secretAnswers, skipFrom } from '../flows.js';
import { perspectivePath } from '../perspectives.js';
import { renderText } from '../template.js';
import { call } from '../relay.js';
import { Gloss, Markdownish, usePluginHost } from './host.jsx';
import { useQuery } from './queries.js';

const STEP_ICON = { ask: 'file', explain: 'book', action: 'layers', choose: 'list', flow: 'activity' };
const typeOf = (s) => (s.schemaFrom !== undefined ? 'ask' : ['ask', 'explain', 'action', 'choose', 'flow'].find((t) => s[t] !== undefined));
const text = (t, ctx) => { try { return renderText(t || '', ctx); } catch { return t || ''; } };

// FlowPage is a flow's start (with the runs not finished) or a run.
export function FlowPage({ perspective, flow, runId }) {
  const { context, navigate, ns } = useCluster();
  const plugin = perspective.plugin;
  // Secret answers are not kept; a run read back asks for them again.
  const secret = useMemo(() => secretAnswers(plugin.manifest ? plugin.manifest.contributions : plugin.contributions), [plugin]);
  const store = useMemo(() => runStore(context, undefined, { secretOf: () => secret }), [context, secret]);
  const [run, setRunState] = useState(() => (runId ? resume(flow, store.get(runId)) : null));
  const setRun = useCallback((r) => { setRunState(r); store.put(r); }, [store]);
  const now = useNow(60000);
  const start = () => {
    const r = skipFrom(flow, newRun(plugin.id, flow), ns);
    store.put(r);
    navigate(perspectivePath(perspective.key, 'flow', flow.id, r.id));
  };
  if (runId && !run) {
    return <Empty icon="activity" title="This run is not kept here">It was started in another window's storage, or it was removed. <button className="linklike" onClick={start}>Start {flow.title} again</button></Empty>;
  }
  if (!run) {
    const open = store.open(plugin.id, flow.id);
    return (
      <div className="page flow-page">
        <div className="page-head"><div className="page-title"><h1>{flow.icon && <Icon name={flow.icon} size={20} />} {flow.title}</h1></div>
          {flow.description && <div className="page-sub muted"><Gloss text={flow.description} /></div>}</div>
        <section className="pane flow-intro">
          <ol className="flow-outline">
            {flow.steps.map((s, i) => <li key={s.id}><span className="flow-num">{i + 1}</span><span>{text(s.title, { flow: { answers: {} }, steps: {}, ns })}</span></li>)}
            <li><span className="flow-num"><Icon name="check" size={12} /></span><span>{text(flow.end.title, { flow: { answers: {} }, steps: {}, ns }).replace(/^\s+|\s+$/g, '') || 'Done'}</span></li>
          </ol>
          <p className="small muted">Every change is shown first: a dry run, the diff, then you apply it. You can leave and come back: the flow is kept in this window&apos;s storage for this context.</p>
          <div className="row"><span className="spacer" /><button className="primary" onClick={start}><Icon name="play" size={13} /> Start</button></div>
        </section>
        {open.length > 0 && (
          <section className="pane flow-open">
            <h2 className="small">Not finished</h2>
            <ul>
              {open.map((r) => (
                <li key={r.id}>
                  <Link to={perspectivePath(perspective.key, 'flow', flow.id, r.id)} navigate={navigate}>Resume: step {Math.min(r.at + 1, flow.steps.length)} of {flow.steps.length}</Link>
                  <span className="small muted"> · started <Ago t={r.started} now={now} /></span>
                  <button className="ghost small" onClick={() => { store.remove(r.id); setRunState(null); navigate(perspectivePath(perspective.key, 'flow', flow.id)); }}>Discard</button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    );
  }
  return (
    <div className="page flow-page">
      <div className="page-head">
        <div className="page-title"><h1>{flow.icon && <Icon name={flow.icon} size={20} />} {flow.title}</h1></div>
        <div className="page-sub muted">started <Ago t={run.started} now={now} />{run.ended ? ' · done' : ` · step ${Math.min(run.at + 1, flow.steps.length)} of ${flow.steps.length}`}</div>
      </div>
      <FlowRunner perspective={perspective} flow={flow} run={run} setRun={setRun} />
    </div>
  );
}

// FlowRunner shows a run: its steps and the one it is on, or its end.
// onEnd, for a sub-flow, is told when it ends instead of showing its end.
function FlowRunner({ perspective, flow, run, setRun, onEnd = null }) {
  const { ns } = useCluster();
  const ctx = ctxOf(run, ns);
  const step = flow.steps[run.at];
  useEffect(() => { if (onEnd && run.ended) onEnd(run); }, [run.ended]); // eslint-disable-line react-hooks/exhaustive-deps
  const go = (got) => setRun(advance(flow, run, got, ns));
  const prev = flow.steps.slice(0, run.at).reverse().find((s) => !(run.steps[s.id] && run.steps[s.id].skipped));
  const canBack = !run.ended && prev && ['ask', 'explain', 'choose'].includes(typeOf(prev));
  return (
    <div className={'flow flow-run' + (onEnd ? ' sub' : '')}>
      <ol className="flow-steps">
        {flow.steps.map((s, i) => {
          const st = run.steps[s.id];
          const cls = st && st.skipped ? 'skipped' : st && st.done ? 'done' : i === run.at ? 'on' : '';
          return (
            <li key={s.id} className={cls}>
              <span className="flow-mark">{st && st.done && !st.skipped ? <Icon name="check" size={12} /> : <Icon name={STEP_ICON[typeOf(s)] || 'dot'} size={12} />}</span>
              <span>{text(s.title, ctx)}{st && st.skipped && <span className="small muted"> · not needed</span>}</span>
            </li>
          );
        })}
        {!onEnd && <li className={run.ended ? 'on' : ''}><span className="flow-mark"><Icon name="check" size={12} /></span><span>Result</span></li>}
      </ol>
      <div className="flow-body">
        {run.asksAgain && !run.ended && <p className="small muted flow-again"><Icon name="lock" size={13} /> Secret answers are not kept in this window's storage: give them again from here.</p>}
        {run.ended
          ? (onEnd ? <p className="muted small"><span className="spinner small" /> …</p> : <FlowEnd perspective={perspective} flow={flow} run={run} />)
          : <StepBody key={`${run.id}/${run.at}`} perspective={perspective} flow={flow} step={step} run={run} setRun={setRun} ctx={ctx} go={go}
            back={canBack ? () => setRun(back(flow, run)) : null} />}
      </div>
    </div>
  );
}

function StepBody({ perspective, flow, step, run, setRun, ctx, go, back: goBack }) {
  const t = typeOf(step);
  const head = (
    <div className="flow-step-head">
      <h2>{text(step.title, ctx)}</h2>
      {step.description && <p className="muted small"><Gloss text={text(step.description, ctx)} /></p>}
    </div>
  );
  let body = null;
  if (t === 'explain') {
    body = (
      <>
        <div className="flow-explain"><Markdownish text={text(step.explain, ctx)} /></div>
        <Foot back={goBack}><button className="primary" onClick={() => go({})} autoFocus>Next <Icon name="arrowRight" size={13} /></button></Foot>
      </>
    );
  } else if (t === 'ask') body = <AskStep perspective={perspective} step={step} run={run} ctx={ctx} go={go} back={goBack} />;
  else if (t === 'choose') body = <ChooseStep perspective={perspective} step={step} ctx={ctx} go={go} back={goBack} />;
  else if (t === 'action') body = <ActionStep perspective={perspective} step={step} run={run} setRun={setRun} ctx={ctx} go={go} />;
  else if (t === 'flow') body = <SubFlow perspective={perspective} step={step} run={run} setRun={setRun} ctx={ctx} go={go} />;
  return <>{head}{body}</>;
}

const Foot = ({ back: goBack, children }) => (
  <div className="row flow-foot">
    {goBack && <button className="ghost" onClick={goBack}><Icon name="arrowLeft" size={13} /> Back</button>}
    <span className="spacer" />
    {children}
  </div>
);

function AskStep({ perspective, step, ctx, go, back: goBack }) {
  const { kinds, ns } = useCluster();
  const dctx = useMemo(() => ({ ...ctx, ns: ctx.ns || ns, answers: ctx.flow.answers }), [ctx, ns]);
  const { schema, err } = useAskSchema(perspective.plugin, step.ask || null, step.schemaFrom || null, dctx, kinds);
  const [values, setValues] = useState(null);
  const [errors, setErrors] = useState({});
  // Made anew with the form: hidden fields take their default, derived
  // ones are worked out from the values (schemafrom.js).
  useEffect(() => { setValues(schema ? derive(schema, initial(schema, ctx.flow.answers), dctx) : null); }, [schema]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = (e) => {
    e.preventDefault();
    const v = derive(schema, values, dctx);
    const errs = validate(schema, v);
    setErrors(errs);
    if (!Object.keys(errs).length) go({ answers: v });
  };
  return (
    <form onSubmit={submit}>
      <ErrBox err={err} />
      {schema && values ? <SchemaForm schema={schema} values={values} onChange={(v) => setValues(derive(schema, v, dctx))} errors={errors} ns={ns} kinds={kinds} />
        : !err && <p className="muted small"><span className="spinner small" /> The form is made…</p>}
      <Foot back={goBack}><button className="primary" type="submit" disabled={!values}>Next <Icon name="arrowRight" size={13} /></button></Foot>
    </form>
  );
}

// ChooseStep picks an object of a query, or a new one, by name.
function ChooseStep({ perspective, step, ctx, go, back: goBack }) {
  const { d } = usePluginHost();
  const { ns } = useCluster();
  const query = useMemo(() => {
    const q = step.choose.query;
    return { ...q, namespace: q.namespace ? text(q.namespace, ctx) : q.namespace };
  }, [step, ctx]); // eslint-disable-line react-hooks/exhaustive-deps
  const r = useQuery(perspective.plugin, query, d.served, ns);
  const [pick, setPick] = useState(step.choose.new ? '' : null);
  const [name, setName] = useState('');
  const [q, setQ] = useState('');
  const items = (r.items || []).filter((o) => !q || o.metadata.name.includes(q)).sort((a, b) => a.metadata.name.localeCompare(b.metadata.name));
  const nameOk = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name) && name.length <= 63;
  const taken = name && (r.items || []).some((o) => o.metadata.name === name);
  const next = () => {
    if (pick === '') go({ object: { kind: r.kind ? r.kind.kind : step.choose.query.kind, metadata: { name } }, new: true, answers: {} });
    else go({ object: (r.items || []).find((o) => o.metadata.uid === pick), answers: {} });
  };
  return (
    <>
      {step.choose.label && <p className="small">{step.choose.label}</p>}
      {r.refused && <p className="muted small"><Icon name="lock" size={12} /> The plugin may not list these: {r.refused}</p>}
      {r.err && <ErrBox err={r.err.status === 403 ? 'You may not list these; choose a new one, or ask for the right.' : r.err.message} />}
      <div className="choose">
        {step.choose.new && (
          <label className={'choose-item new' + (pick === '' ? ' on' : '')}>
            <input type="radio" name={`choose-${step.id}`} checked={pick === ''} onChange={() => setPick('')} />
            <span className="choose-text"><b>{step.choose.new}</b>
              {pick === '' && <input className="mono" autoFocus placeholder="name" value={name} onChange={(e) => setName(e.target.value.trim())} />}
              {pick === '' && name && !nameOk && <span className="small warn-text">lower case letters, digits and -, at most 63</span>}
              {pick === '' && taken && <span className="small warn-text">it exists: choose it below</span>}
            </span>
          </label>
        )}
        {(r.items || []).length > 8 && <label className="search"><Icon name="search" size={13} /><input placeholder="Filter…" value={q} onChange={(e) => setQ(e.target.value)} /></label>}
        <div className="choose-list">
          {r.items === null && !r.refused && <p className="muted small"><span className="spinner small" /> Reading…</p>}
          {items.map((o) => (
            <label key={o.metadata.uid} className={'choose-item' + (pick === o.metadata.uid ? ' on' : '')}>
              <input type="radio" name={`choose-${step.id}`} checked={pick === o.metadata.uid} onChange={() => setPick(o.metadata.uid)} />
              <span className="mono">{o.metadata.name}</span>
              {o.metadata.namespace && <span className="small muted mono">{o.metadata.namespace}</span>}
            </label>
          ))}
        </div>
      </div>
      <Foot back={goBack}>
        <button className="primary" disabled={pick === null || (pick === '' && (!nameOk || taken))} onClick={next}>Next <Icon name="arrowRight" size={13} /></button>
      </Foot>
    </>
  );
}

// ActionStep runs one of the plugin's actions, embedded: its target read
// first, its form filled from the flow. Once its change is made, the run
// notes it: after a reload the step offers to go on with what was made,
// instead of making it again.
function ActionStep({ perspective, step, run, setRun, ctx, go }) {
  const { d } = usePluginHost();
  const { ns, navigate } = useCluster();
  const runRef = useRef(run);
  runRef.current = run;
  const [kept] = useState(() => (run.steps[step.id] && run.steps[step.id].applied) || null);
  const action = d.action(perspective.plugin.id, step.action);
  const [target, setTarget] = useState(step.target ? undefined : null);
  const [err, setErr] = useState('');
  const kind = useMemo(() => {
    const t = step.target;
    if (t && t.kind) return d.served({ group: t.group || '', kind: t.kind });
    const k = action && action.kinds && action.kinds[0];
    return k ? d.served(k) : null;
  }, [step, action, d]);
  useEffect(() => {
    if (!step.target) return undefined;
    if (!kind) { setErr(`The cluster serves no ${step.target.kind}.`); return undefined; }
    let alive = true;
    const tns = kind.namespaced ? text(step.target.namespace || '{{ ns }}', ctx) : '';
    kube.get(pathOf(kind, tns, text(step.target.name, ctx))).then((o) => alive && setTarget(o), (e) => alive && setErr(e.message));
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const answers = useMemo(() => renderAnswers(step.answers, ctx), []); // eslint-disable-line react-hooks/exhaustive-deps
  const embed = useMemo(() => ({
    answers,
    onApplied: (o, a) => { if (o) setRun(applied(runRef.current, step.id, o, a)); },
    onDone: (r) => go({ answers: r.answers, object: r.result || target || null }),
  }), [answers, target]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!action) return <ErrBox err={`The plugin has no action ${step.action}.`} />;
  if (kept) {
    const k = kept.kind ? d.served({ group: String(kept.apiVersion || '').includes('/') ? kept.apiVersion.split('/')[0] : '', kind: kept.kind }) : null;
    return (
      <div className="flow-applied">
        <p className="ok-text"><Icon name="check" size={14} /> {action.title}: made before this page was left.</p>
        <p className="small">{kept.kind} {k ? <Link to={objectPath(k, kept.metadata.namespace || '', kept.metadata.name)} navigate={navigate} className="mono">{kept.metadata.name}</Link> : <span className="mono">{kept.metadata.name}</span>}
          {kept.metadata.namespace && <span className="muted"> in {kept.metadata.namespace}</span>}</p>
        <Foot><button className="primary" autoFocus onClick={() => go({ answers: run.steps[step.id].answers || {}, object: kept })}>Go on <Icon name="arrowRight" size={13} /></button></Foot>
      </div>
    );
  }
  if (err) return <ErrBox err={err} />;
  if (target === undefined) return <p className="muted small"><span className="spinner small" /> Reading what it acts on…</p>;
  const where = (target && target.metadata.namespace) || answers.namespace || ns;
  return <ActionFlow action={action} kind={kind} obj={target} ns={where} embed={embed} />;
}

// SubFlow runs another of the plugin's flows inside this one; its answers
// and objects are the step's.
function SubFlow({ perspective, step, run, setRun, ctx, go }) {
  const { ns } = useCluster();
  const sub = (perspective.plugin.flows || []).find((f) => f.id === step.flow);
  const child = (run.subs && run.subs[step.id]) || skipFrom(sub, { ...newRun(perspective.plugin.id, sub, { id: `${run.id}-${step.id}` }), answers: renderAnswers(step.answers, ctx) }, ns);
  if (!sub) return <ErrBox err={`The plugin has no flow ${step.flow}.`} />;
  const setChild = (c) => setRun({ ...run, subs: { ...(run.subs || {}), [step.id]: c } });
  const onEnd = (c) => {
    const objects = Object.values(c.steps).flatMap((s) => s.objects || []);
    const last = Object.values(c.steps).reverse().find((s) => s.object);
    go({ answers: c.answers, object: last ? last.object : null, objects });
  };
  return <FlowRunner perspective={perspective} flow={sub} run={child} setRun={setChild} onEnd={onEnd} />;
}

const LIFETIMES = [['1 hour', 3600], ['12 hours', 43200], ['1 day', 86400], ['7 days', 604800], ['30 days', 2592000], ['90 days', 7776000]];

// FlowEnd is a run's result: what was made, links to it, and what to
// take away.
function FlowEnd({ perspective, flow, run }) {
  const { d } = usePluginHost();
  const { navigate, ns } = useCluster();
  const ctx = ctxOf(run, ns);
  const end = flow.end;
  return (
    <div className="flow-end">
      <p className="flow-end-title ok-text"><Icon name="check" size={18} /> {text(end.title, ctx)}</p>
      {end.text && <div className="flow-explain"><Markdownish text={text(end.text, ctx)} /></div>}
      {(end.links || []).length > 0 && (
        <ul className="flow-links">
          {end.links.map((l, i) => {
            const k = d.served({ group: l.group || '', kind: l.kind });
            const name = text(l.name, ctx);
            if (!k || !name) return null;
            return <li key={i}><Link to={objectPath(k, k.namespaced ? text(l.namespace || '{{ ns }}', ctx) : '', name)} navigate={navigate}><Icon name="arrowRight" size={12} /> {text(l.label, ctx)}</Link></li>;
          })}
        </ul>
      )}
      {(end.results || []).map((r, i) => (r.type === 'kubeconfig'
        ? <KubeconfigResult key={i} plugin={perspective.plugin} r={r} ctx={ctx} />
        : (
          <div key={i} className="flow-result">
            <div className="row"><b className="small">{text(r.label, ctx)}</b><span className="spacer" /><CopyBtn text={text(r.value, ctx)} /></div>
            <pre className="code mono">{text(r.value, ctx)}</pre>
          </div>
        )))}
      <div className="row flow-foot">
        <span className="spacer" />
        <Link to={perspectivePath(perspective.key)} navigate={navigate} className="button">Back to {perspective.title}</Link>
        <Link to={perspectivePath(perspective.key, 'flow', flow.id)} navigate={navigate} className="button ghost">Start another</Link>
      </div>
    </div>
  );
}

// KubeconfigResult makes a kubeconfig for a service account, once asked:
// a token from the TokenRequest API (the plugin's permissions and the
// person's RBAC allowing), and the cluster's server and CA. It is shown
// here and never kept.
function KubeconfigResult({ plugin, r, ctx }) {
  const ns = text(r.serviceAccount.namespace, ctx);
  const name = text(r.serviceAccount.name, ctx);
  const max = Math.max(600, ...((plugin.permissions.serviceAccountTokens || []).filter((e) => sameAud(e.audiences, r.audiences)).map((e) => e.maxSeconds || 3600)));
  const [secs, setSecs] = useState(Math.min(r.expirationSeconds || 86400, max));
  const [cfg, setCfg] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const allowed = (plugin.permissions.serviceAccountTokens || []).some((e) => sameAud(e.audiences, r.audiences));
  const make = async () => {
    setBusy(true); setErr('');
    try {
      const spec = { expirationSeconds: secs };
      if (r.audiences && r.audiences.length) spec.audiences = r.audiences;
      const tr = await call(plugin, `/api/v1/namespaces/${encodeURIComponent(ns)}/serviceaccounts/${encodeURIComponent(name)}/token`, {
        method: 'POST', body: { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec },
      });
      const ep = thatch.clusterEndpoint ? await thatch.clusterEndpoint() : { server: '', caData: null, insecure: false };
      setCfg(kubeconfig({ server: ep.server, ca: ep.caData, insecure: ep.insecure, namespace: ns, name, token: tr.status.token }));
    } catch (e) { setErr(e.message); }
    setBusy(false);
  };
  return (
    <div className="flow-result">
      <div className="row"><b className="small">{text(r.label, ctx)}</b><span className="spacer" />{cfg && <CopyBtn text={cfg} title="Copy the kubeconfig" />}</div>
      {!cfg && (
        <div className="row kubeconfig-make">
          <span className="small muted">For <span className="mono">{name}</span> in <span className="mono">{ns}</span>, valid for</span>
          <select value={secs} onChange={(e) => setSecs(Number(e.target.value))}>
            {LIFETIMES.filter(([, s]) => s <= max).map(([l, s]) => <option key={s} value={s}>{l}</option>)}
          </select>
          <button className="primary" disabled={busy || !allowed} onClick={make} title={allowed ? '' : 'The plugin does not declare tokens for these audiences'}>
            <Icon name="key" size={13} /> {busy ? 'Making…' : 'Make the kubeconfig'}</button>
        </div>
      )}
      <ErrBox err={err} />
      {cfg && <pre className="code mono kubeconfig">{cfg}</pre>}
      <p className="small muted">The token is shown once and not kept by Thatch; it can be revoked only by deleting the service account. Or, with kubectl:
        <span className="mono"> kubectl -n {ns} create token {name} --duration={Math.round(secs / 3600)}h</span></p>
    </div>
  );
}

const sameAud = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());
