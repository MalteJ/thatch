// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// An action's guided flow (ADR 0008): its steps one after another, in a
// dialog. explain says what will happen; ask asks; check reviews access
// and preconditions and stops the flow with its reason when one fails;
// change goes through ADR 0007 (a dry run, the diff, the person's
// confirmation, the change with the resourceVersion read); follow watches
// the object until it is where the action takes it. Its finally steps put
// back what it changed for a while, however the flow ends (finally.js).

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { kube, pathOf } from '../../kube.js';
import { apiVersionOf, findKind, servedKind } from '../../kinds.js';
import { objectPath } from '../../routes.js';
import { dur } from '../../format.js';
import { Icon } from '../../Icon.jsx';
import { ArmButton, ErrBox, Link, useNow } from '../../components.jsx';
import { useCluster } from '../cluster.jsx';
import { renderText, renderValue } from '../../plugin-host/template.js';
import { holds } from '../../plugin-host/predicate.js';
import { get } from '../../plugin-host/jsonpath.js';
import { apply, changeOf, dryRun, followTimeout, plan, reviewsOf, seenAfter } from '../../plugin-host/changes.js';
import { runFinally } from '../../plugin-host/finally.js';
import { trackFinally } from './FlowLayer.jsx';
import { Gloss, logicConn, Markdownish } from '../../plugin-host/ui/host.jsx';
import { DiffView } from './DiffView.jsx';
import { initial, SchemaForm, validate } from './SchemaForm.jsx';
import { useAskSchema } from './askSchema.js';
import { derive } from '../../plugin-host/schemafrom.js';

const STEP_ICON = { explain: 'book', ask: 'file', check: 'shield', change: 'layers', follow: 'activity' };
const STEP_WORD = { explain: 'What happens', ask: 'Your answers', check: 'Checks', change: 'The change', follow: 'Following' };

// kindCtx is a kind as templates see it.
const kindCtx = (k) => (k ? { group: k.group, version: k.version, kind: k.kind, apiVersion: apiVersionOf(k), plural: k.resource, namespaced: k.namespaced } : null);

function goDuration(s) {
  if (!s) return 120000;
  let ms = 0;
  for (const m of String(s).matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) ms += Number(m[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5 }[m[2]];
  return ms || 120000;
}

// ActionFlow runs an action on an object (or on none, for one that makes
// objects), in namespace ns. In a dialog; or, with embed ({ answers,
// onDone, onCancel }), as a step of a flow's page (ADR 0011): its answers
// filled from the flow, onApplied(result, answers) once its change is
// made, and onDone({ answers, result }) once it is done.
export function ActionFlow({ action, kind, obj, ns, onClose, embed = null }) {
  const { kinds, navigate } = useCluster();
  const steps = action.steps;
  const plugin = action.plugin;
  const [idx, setIdx] = useState(0);
  const [answers, setAnswers] = useState(() => (embed && embed.answers) || {});
  const [result, setResult] = useState(null); // the first change's answer: what follow watches
  const [change, setChange] = useState(null); // { generation, at } of it, for follow's afterChange
  const [stopped, setStopped] = useState(''); // why the flow stopped
  const [done, setDone] = useState(() => new Set());
  const [finished, setFinished] = useState(false); // the last step is done
  const where = (obj && obj.metadata.namespace) || ns || '';
  // object is the object as it is now; started, as it was when the action
  // began, for a step that puts back what an earlier one changed.
  const [started] = useState(() => obj || null);
  const ctx = useMemo(() => ({
    object: obj || null, started, answers, ns: where, kind: kindCtx(kind), result, change, now: new Date().toISOString(),
  }), [obj, started, answers, where, kind, result, change]);

  // finally: once a change was made, the flow's end runs the action's
  // finally steps, once, whether it is done, stopped or closed.
  const undoes = Array.isArray(action.finally) && action.finally.length > 0;
  const changed = useRef(false);
  const reached = useRef(true); // the last follow got where it went
  const fin = useRef(null);
  const ctxNow = useRef(ctx);
  ctxNow.current = ctx;
  const finish = useCallback(() => {
    if (!fin.current) {
      fin.current = undoes && changed.current
        ? trackFinally(started && started.metadata.uid, runFinally(plugin, action.finally, ctxNow.current, kinds))
        : Promise.resolve([]);
    }
    return fin.current;
  }, [undoes, plugin, action, kinds, started]);
  const close = useCallback(() => { finish(); if (embed) { if (embed.onCancel) embed.onCancel(); } else onClose(); }, [finish, onClose, embed]);
  // A flow that goes away otherwise (its window reloads) cannot: the
  // object's page says so then (a kind's notices).
  useEffect(() => () => { if (changed.current && !fin.current) finish(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (embed) return undefined;
    const esc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [close, embed]);

  const step = steps[idx];
  const next = useCallback(() => {
    setDone((d) => new Set(d).add(idx));
    if (idx + 1 < steps.length) setIdx(idx + 1); else setFinished(true);
  }, [idx, steps.length]);
  const changeSteps = steps.filter((s) => s.type === 'change');

  let body = null;
  if (finished) {
    body = <Finished action={action} obj={obj} finish={finish} close={close} reached={reached.current}
      onDone={embed ? () => embed.onDone({ answers, result }) : null} />;
  }
  else if (step.type === 'explain') body = <Explain step={step} ctx={ctx} next={next} />;
  else if (step.type === 'ask') body = <Ask key={idx} step={step} ctx={ctx} plugin={plugin} kinds={kinds} answers={answers} ns={where} next={(a) => { setAnswers(a); next(); }} back={idx > 0 ? () => setIdx(idx - 1) : null} />;
  else if (step.type === 'check') body = <Check key={idx} step={step} ctx={ctx} kinds={kinds} plugin={plugin} changeSteps={changeSteps} next={next} stop={setStopped} />;
  else if (step.type === 'change') body = <Change key={idx} step={step} ctx={ctx} kinds={kinds} plugin={plugin} danger={action.danger} onResult={(x) => { setResult(x); setChange(changeOf(x)); if (embed && embed.onApplied) embed.onApplied(x, answers); }} onChanged={() => { changed.current = true; }} next={next} stop={setStopped} />;
  else if (step.type === 'follow') body = <Follow key={idx} step={step} ctx={ctx} kinds={kinds} kind={kind} close={close} navigate={navigate} undoes={undoes && changed.current} next={embed || idx + 1 < steps.length || (undoes && changed.current) ? (s) => { reached.current = s !== 'timeout'; next(); } : null} />;

  const flow = (
    <div className="flow">
      <ol className="flow-steps">
        {steps.map((s, i) => (
          <li key={i} className={(i === idx && !finished ? 'on' : '') + (done.has(i) ? ' done' : '') + (stopped && i === idx ? ' stopped' : '')}>
            <span className="flow-mark">{done.has(i) ? <Icon name="check" size={12} /> : stopped && i === idx ? <Icon name="x" size={12} /> : <Icon name={STEP_ICON[s.type]} size={12} />}</span>
            {s.title || STEP_WORD[s.type]}
          </li>
        ))}
      </ol>
      <div className="flow-body">
        {stopped
          ? <>
            <div className="errbox" role="alert"><Icon name="alert" size={15} /><span><b>This cannot be done now.</b><br /><Gloss text={stopped} /></span></div>
            <div className="row flow-foot"><span className="spacer" /><button onClick={close}>{embed ? 'Back' : 'Close'}</button></div>
          </>
          : body}
      </div>
    </div>
  );
  if (embed) return <div className="flow-embedded" aria-label={action.title}>{flow}</div>;
  return (
    <div className="dialog-back" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="dialog action-dialog" role="dialog" aria-label={action.title}>
        <div className="dialog-head">
          <h2>{action.icon && <Icon name={action.icon} size={16} />} {action.title}</h2>
          {obj && <span className="mono small muted">{where && `${where} / `}{obj.metadata.name}</span>}
          <span className="spacer" />
          <span className="small muted" title={`Declared by the plugin ${plugin.name}`}><Icon name="plug" size={12} /> {plugin.name}</span>
          <button className="ghost icon-btn" onClick={close} title={undoes && changed.current ? 'Close: what it changed for a while is put back' : 'Close'}><Icon name="x" size={15} /></button>
        </div>
        {flow}
      </div>
    </div>
  );
}

// Finished: the last step is done; the finally steps run, and say what
// they did.
function Finished({ action, obj, finish, close, reached, onDone }) {
  const [res, setRes] = useState(null);
  useEffect(() => {
    let alive = true;
    finish().then((r) => alive && setRes(r));
    return () => { alive = false; };
  }, [finish]);
  const failed = res && res.some((r) => !r.ok);
  return (
    <>
      {action.finally && action.finally.length > 0 && (
        <ul className="checks-list">
          {!res && <li className="muted"><span className="spinner small" /> {action.finally.map((s) => s.title || 'Put back').join(', ')}…</li>}
          {res && res.filter((r) => !r.skipped).map((r, i) => (
            <li key={i} className={r.ok ? 'ok' : 'bad'}><Icon name={r.ok ? 'check' : 'x'} size={13} /> {r.title}{r.ok ? '' : `: ${r.error.message}`}</li>
          ))}
        </ul>
      )}
      {res && (failed
        ? <div className="errbox" role="alert"><Icon name="alert" size={15} /><span>{renderTitle(action, obj)} is done, but what it changed for a while is not all put back. The object's page says what is left.</span></div>
        : reached
          ? <p className="ok-text"><Icon name="check" size={14} /> Done: {renderTitle(action, obj)}.</p>
          : <p className="muted">It did not get there in time; what it changed for a while is put back.</p>)}
      <div className="row flow-foot"><span className="spacer" />
        {onDone
          ? <button className="primary" onClick={onDone} autoFocus disabled={!res}>Next <Icon name="arrowRight" size={13} /></button>
          : <button className="primary" onClick={close} autoFocus disabled={!res}>Close</button>}</div>
    </>
  );
}

function Explain({ step, ctx, next }) {
  let text = '';
  let err = '';
  try { text = renderText(step.text, ctx); } catch (e) { err = e.message; }
  return (
    <>
      <ErrBox err={err} />
      <Markdownish text={text} />
      <div className="row flow-foot"><span className="spacer" /><button className="primary" onClick={next} autoFocus>Next <Icon name="arrowRight" size={13} /></button></div>
    </>
  );
}

// sourced renders the namespace templates of a schema's x-source fields:
// { group, kind, namespace: '{{ object.metadata.name }}' }.
function sourced(schema, ctx) {
  if (!schema || typeof schema.properties !== 'object') return schema;
  const props = {};
  for (const [k, f] of Object.entries(schema.properties)) {
    const src = f && f['x-source'];
    props[k] = src && typeof src.namespace === 'string' ? { ...f, 'x-source': { ...src, namespace: renderText(src.namespace, ctx) } } : f;
  }
  return { ...schema, properties: props };
}

function Ask({ step, ctx, plugin, kinds, answers, ns, next, back }) {
  const dctx = useMemo(() => ({ ...ctx, answers }), [ctx, answers]);
  const made = useAskSchema(plugin, step.schema || null, step.schemaFrom || null, dctx, kinds);
  const schema = useMemo(() => (made.schema ? sourced(made.schema, ctx) : null), [made.schema]); // eslint-disable-line react-hooks/exhaustive-deps
  const err = made.err;
  const [values, setValues] = useState(null);
  const [errors, setErrors] = useState({});
  // Made anew with the form: hidden fields take their default, derived
  // ones are worked out from the values (schemafrom.js).
  useEffect(() => { setValues(schema ? derive(schema, initial(schema, answers), dctx) : null); }, [schema]); // eslint-disable-line react-hooks/exhaustive-deps
  const change = (v) => setValues(derive(schema, v, dctx));
  const submit = (e) => {
    e.preventDefault();
    const v = derive(schema, values, dctx);
    const errs = validate(schema, v);
    setErrors(errs);
    if (Object.keys(errs).length) return;
    next({ ...answers, ...v });
  };
  return (
    <form onSubmit={submit}>
      <ErrBox err={err} />
      {schema && values ? <SchemaForm schema={schema} values={values} onChange={change} errors={errors} ns={ns} kinds={kinds} />
        : !err && <p className="muted small"><span className="spinner small" /> The form is made…</p>}
      <div className="row flow-foot">
        {back && <button type="button" className="ghost" onClick={back}><Icon name="arrowLeft" size={13} /> Back</button>}
        <span className="spacer" />
        <button className="primary" disabled={!values}>Next <Icon name="arrowRight" size={13} /></button>
      </div>
    </form>
  );
}

// Check runs access reviews and predicates; the first that fails stops
// the flow, with what it says.
function Check({ step, ctx, kinds, plugin, changeSteps, next, stop }) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    let alive = true;
    const out = [];
    const add = (r) => { out.push(r); if (alive) setRows([...out]); };
    (async () => {
      let reviews = [];
      try {
        if (step.access === 'change') reviews = changeSteps.flatMap((s) => reviewsOf(plan(s, ctx, kinds)));
        else if (Array.isArray(step.access)) {
          reviews = step.access.map((a) => ({
            verb: a.verb, group: a.group || '', resource: a.resource, subresource: a.subresource || '',
            namespace: renderText(a.namespace === undefined ? '{{ ns }}' : a.namespace, ctx), name: renderText(a.name || '', ctx),
          }));
        }
      } catch (e) {
        add({ ok: false, text: e.message });
        stop(e.message);
        setBusy(false);
        return;
      }
      for (const r of reviews) {
        const words = `You may ${r.verb} ${r.resource}${r.name ? ' ' + r.name : ''}${r.namespace ? ' in ' + r.namespace : ''}`;
        let ok = false;
        try { ok = await kube.can(r.verb, r.resource, r.namespace, r.group, r.subresource || '', r.name); } catch { ok = false; }
        add({ ok, text: ok ? words : `Your user may not ${r.verb} ${r.resource}${r.name ? ' ' + r.name : ''}${r.namespace ? ' in ' + r.namespace : ''}.` });
        if (!ok) { stop(out[out.length - 1].text); setBusy(false); return; }
      }
      for (const p of step.predicates || []) {
        let target = ctx.object;
        try {
          if (p.get) {
            const g = p.get;
            const k = servedKind(kinds, g);
            if (!k) throw new Error(`the cluster serves no ${g.kind}`);
            target = await kube.get(pathOf(k, k.namespaced ? renderText(g.namespace || '{{ ns }}', ctx) : '', renderText(g.name, ctx)));
          }
        } catch (e) {
          target = null;
          if (e.status !== 404) { add({ ok: false, text: e.message }); stop(e.message); setBusy(false); return; }
        }
        const ok = holds(p, target);
        const msg = p.message ? renderText(p.message, { ...ctx, target }) : `${p.path || p.condition} is not as needed`;
        add({ ok, text: ok ? (p.okMessage ? renderText(p.okMessage, ctx) : `${msg.replace(/\.$/, '')}: no`) : msg });
        if (!ok) { stop(msg); setBusy(false); return; }
      }
      if (alive) setBusy(false);
    })();
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <ul className="checks-list">
        {rows.map((r, i) => <li key={i} className={r.ok ? 'ok' : 'bad'}><Icon name={r.ok ? 'check' : 'x'} size={13} /> <Gloss text={r.text} /></li>)}
        {busy && <li className="muted"><span className="spinner small" /> Checking…</li>}
      </ul>
      {!busy && rows.every((r) => r.ok) && <p className="muted small">{rows.length ? 'All checks passed.' : 'Nothing to check.'}</p>}
      <div className="row flow-foot"><span className="spacer" /><button className="primary" disabled={busy || rows.some((r) => !r.ok)} onClick={next}>Next <Icon name="arrowRight" size={13} /></button></div>
    </>
  );
}

// Change: a dry run of each object, its diff, and the change itself once
// the person confirms it.
function Change({ step, ctx, kinds, plugin, danger, onResult, onChanged, next, stop }) {
  const [prepared, setPrepared] = useState(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [applied, setApplied] = useState(null);
  const run = useCallback(async () => {
    setErr(''); setPrepared(null); setApplied(null);
    try {
      setPrepared(await dryRun(plugin, plan(step, ctx, kinds)));
    } catch (e) {
      setErr(e.message);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { run(); }, [run]);
  const failed = prepared && prepared.some((p) => p.error);
  const deletes = prepared && prepared.some((p) => p.op === 'delete');
  const go = async () => {
    setBusy(true);
    const r = await apply(plugin, prepared);
    setBusy(false);
    setApplied(r);
    if (r.some((x) => !x.error)) onChanged();
    const first = r.find((x) => x.result && x.op !== 'delete');
    if (first) onResult(first.result);
    else if (r[0] && r[0].op === 'delete') onResult(r[0].before);
    if (r.every((x) => !x.error)) next();
  };
  const conflict = applied && applied.some((a) => a.conflict);
  return (
    <>
      <p className="muted small">The server checked {prepared && prepared.length > 1 ? 'these changes' : 'this change'} with a dry run: it would be as shown, and nothing is changed until you apply it.</p>
      <ErrBox err={err} />
      {!prepared && !err && <p className="muted small"><span className="spinner small" /> The server checks the change (a dry run)…</p>}
      {prepared && prepared.map((p, i) => (
        <div key={i} className="change-item">
          {p.error
            ? <div className="errbox" role="alert"><Icon name="alert" size={15} /><span><b>{p.title}</b>: the server refuses it.<br />{p.error.message}</span></div>
            : <DiffView diff={p.diff} title={p.title} note={p.note || (p.op === 'delete' && p.finalizers.length ? `it stays until ${p.finalizers.join(', ')} let it go` : p.op === 'delete' ? 'it is gone at once' : '')} />}
        </div>
      ))}
      {applied && applied.filter((a) => a.error).map((a, i) => (
        <div key={i} className="errbox" role="alert"><Icon name="alert" size={15} />
          <span><b>{a.conflict ? `${a.title}: it changed meanwhile.` : `${a.title} failed.`}</b><br />{a.error.message}
            {a.conflict && <><br />Read it again to see the change on what it is now.</>}</span></div>
      ))}
      <div className="row flow-foot">
        {(failed || conflict) && <button className="ghost" onClick={run}><Icon name="refresh" size={13} /> Read again</button>}
        {failed && <button className="ghost" onClick={() => stop(prepared.find((p) => p.error).error.message)}>Stop</button>}
        <span className="spacer" />
        {prepared && !failed && !applied && (danger || deletes
          ? <ArmButton className="danger" armedText="Click again to apply" disabled={busy} onClick={go}><Icon name="trash" size={13} /> Apply</ArmButton>
          : <button className="primary" disabled={busy} onClick={go}><Icon name="check" size={13} /> {busy ? 'Applying…' : 'Apply'}</button>)}
      </div>
    </>
  );
}

// Follow watches the object until the step's predicate holds, it is
// gone, or the time is up; the values of its progress path are shown as
// they come, with when. One that is not the last step goes on with Next
// once it is done.
function Follow({ step, ctx, kinds, kind, close, navigate, next, undoes }) {
  const target = ctx.result || ctx.object;
  const k = target && target.apiVersion ? findKind(kinds, target.apiVersion, target.kind) : kind;
  const [marks, setMarks] = useState([]);
  const [state, setState] = useState('watching'); // watching | done | timeout | error
  const [err, setErr] = useState('');
  const began = useRef(Date.now());
  const now = useNow(state === 'watching' ? 1000 : 60000);
  const progress = step.progress || '.status.phase';
  // its timeout may be a template (Thatch 0.4.2); one that gives no
  // duration is the default
  const timeout = useMemo(() => followTimeout(step.timeout, ctx), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!k || !target) { setState('error'); setErr('There is no object to follow.'); return undefined; }
    const ns = target.metadata.namespace || '';
    const name = target.metadata.name;
    let stop = () => {};
    let alive = true;
    let last;
    const see = (o, gone) => {
      if (!alive) return;
      const v = gone ? 'gone' : get(o, progress);
      const t = Date.now();
      if (v !== undefined && v !== last) { last = v; setMarks((m) => [...m, { v: String(v), t }]); }
      // until, after the change when it says so; its templates read the
      // change (change.generation, change.at) and the flow
      const waits = step.afterChange || step.until;
      if ((step.gone && gone) || (!step.gone && !gone && waits && seenAfter(step.afterChange, o, ctx) && (!step.until || holds(step.until, o, ctx)))) {
        setState('done');
        stop();
      }
    };
    const timer = setTimeout(() => { if (alive) { setState((s) => (s === 'watching' ? 'timeout' : s)); stop(); } }, goDuration(timeout));
    kube.get(pathOf(k, ns, name)).then((o) => {
      see(o, false);
      if (!alive) return;
      stop = kube.watch(pathOf(k, ns), (ev) => {
        if (!ev.object || ev.object.metadata.name !== name) return;
        see(ev.object, ev.type === 'DELETED');
      }, { resourceVersion: o.metadata.resourceVersion, query: { fieldSelector: `metadata.name=${name}` } });
    }, (e) => { if (e.status === 404) see(null, true); else { setErr(e.message); setState('error'); } });
    return () => { alive = false; clearTimeout(timer); stop(); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const t0 = began.current;
  const doneAt = marks.length ? marks[marks.length - 1].t : now;
  const goal = step.title || (step.gone ? 'gone' : '');
  const to = k && target && !step.gone ? objectPath(k, target.metadata.namespace || '', target.metadata.name) : '';
  return (
    <>
      <ul className="follow-list">
        {marks.map((m, i) => (
          <li key={i} className={i === marks.length - 1 && state === 'done' ? 'ok' : ''}>
            <span className="mono">{m.v}</span>
            <span className="muted small">{i === 0 ? 'when the change was made' : `in ${(Math.max(0, m.t - t0) / 1000).toFixed(1)} s`}</span>
          </li>
        ))}
        {state === 'watching' && <li className="muted"><span className="spinner small" /> {marks.length ? `${marks[marks.length - 1].v} …` : 'Waiting…'} {dur(now - t0)}</li>}
      </ul>
      {state === 'done' && <p className="ok-text"><Icon name="check" size={14} /> Done{goal ? `: ${goal}` : ''}, in {((doneAt - t0) / 1000).toFixed(1)} s.</p>}
      {state === 'timeout' && <div className="errbox" role="status"><Icon name="alert" size={15} /><span>It is not there yet, after {timeout || '2m'}. It may still get there: its page shows where it is.</span></div>}
      <ErrBox err={err} />
      <div className="row flow-foot">
        <span className="spacer" />
        {to && !next && <Link to={to} navigate={(p) => { close(); navigate(p); }} className="button ghost">Open it</Link>}
        {undoes && state === 'watching' && <button className="ghost" onClick={close} title="Ends the action now: what it changed for a while is put back">Stop and put back</button>}
        {next
          ? <button className="primary" disabled={state === 'watching'} onClick={() => next(state)}>Next <Icon name="arrowRight" size={13} /></button>
          : <button className={state === 'watching' ? 'ghost' : 'primary'} onClick={close}>{state === 'watching' ? 'Close; it goes on' : 'Close'}</button>}
      </div>
    </>
  );
}

// renderTitle is an action's title for an object.
export const renderTitle = (a, obj) => {
  try { return String(renderValue(a.title, { object: obj })); } catch { return a.title; }
};
