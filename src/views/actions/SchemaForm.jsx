// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The form of an action's ask step: its fields from a JSON Schema of an
// object (docs/plugin-manifest.schema.json). What it reads of a field's
// schema:
//
//   type string | integer | number | boolean, enum, default, title,
//   description, pattern, minLength, maxLength, minimum, maximum, the
//   object's required; and Thatch's own keys:
//   x-placeholder     the input's placeholder (else examples[0])
//   x-multiline       a text area
//   x-section         fields of one section are shown together
//   x-source          { group, kind, namespace? }: the names of a kind's
//                     objects in the namespace (the action's, or the one
//                     named), to choose from
//   x-mono            the input in a monospaced font

import React, { useEffect, useMemo, useState } from 'react';
import { kube, pathOf } from '../../kube.js';
import { Gloss } from '../../plugin-host/ui/host.jsx';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// initial is a form's first values: each field's default.
export function initial(schema, given = {}) {
  const out = {};
  for (const [k, f] of Object.entries((schema && schema.properties) || {})) {
    if (given[k] !== undefined) out[k] = given[k];
    else if (f.default !== undefined) out[k] = f.default;
    else if (f.type === 'boolean') out[k] = false;
    else out[k] = '';
  }
  return out;
}

// validate says what is wrong with a form's values: { field: words }.
export function validate(schema, values) {
  const errs = {};
  const req = new Set((schema && schema.required) || []);
  for (const [k, f] of Object.entries((schema && schema.properties) || {})) {
    const v = values[k];
    const blank = v === undefined || v === null || v === '';
    if (blank) { if (req.has(k)) errs[k] = 'needed'; continue; }
    if (f.type === 'integer' && !/^-?\d+$/.test(String(v))) errs[k] = 'a whole number';
    else if (f.type === 'number' && !Number.isFinite(Number(v))) errs[k] = 'a number';
    else if ((f.type === 'integer' || f.type === 'number') && f.minimum !== undefined && Number(v) < f.minimum) errs[k] = `at least ${f.minimum}`;
    else if ((f.type === 'integer' || f.type === 'number') && f.maximum !== undefined && Number(v) > f.maximum) errs[k] = `at most ${f.maximum}`;
    else if (typeof v === 'string' && f.minLength !== undefined && v.length < f.minLength) errs[k] = `at least ${f.minLength} characters`;
    else if (typeof v === 'string' && f.maxLength !== undefined && v.length > f.maxLength) errs[k] = `at most ${f.maxLength} characters`;
    else if (typeof v === 'string' && f.pattern) {
      let re = null;
      try { re = new RegExp(f.pattern); } catch { re = null; }
      if (re && !re.test(v)) errs[k] = f['x-patternWords'] || `does not match ${f.pattern}`;
    } else if (Array.isArray(f.enum) && !f.enum.includes(v)) errs[k] = 'not one of the choices';
  }
  return errs;
}

function useSource(src, ns) {
  const { kinds } = src || {};
  const [names, setNames] = useState(null);
  const key = src ? `${src.group}/${src.kind}@${ns}` : '';
  useEffect(() => {
    if (!src) return undefined;
    const k = (src.kinds || []).find((x) => x.group === (src.group || '') && x.kind === src.kind && !x.resource.includes('/'));
    if (!k) { setNames([]); return undefined; }
    let alive = true;
    kube.list(pathOf(k, k.namespaced ? ns : '')).then((items) => alive && setNames([...new Set(items.map((o) => o.metadata.name))].sort()), () => alive && setNames([]));
    return () => { alive = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return kinds === undefined ? null : names;
}

function Field({ name, f, value, set, err, required, ns, kinds }) {
  const src = isObj(f['x-source']) ? { ...f['x-source'], kinds } : null;
  const names = useSource(src, src && typeof src.namespace === 'string' ? src.namespace : ns);
  const label = f.title || name;
  const ph = f['x-placeholder'] || (Array.isArray(f.examples) ? String(f.examples[0]) : '');
  const mono = f['x-mono'] || f.type === 'integer' || f.type === 'number';
  let input;
  if (f.type === 'boolean') {
    input = <label className="check"><input type="checkbox" checked={!!value} onChange={(e) => set(e.target.checked)} /> <Gloss text={f.description || label} /></label>;
  } else if (Array.isArray(f.enum) || src) {
    const choices = Array.isArray(f.enum) ? f.enum : names || [];
    input = (
      <select className={mono ? 'mono' : ''} value={value ?? ''} onChange={(e) => set(e.target.value)} aria-label={label}>
        {(!required || value === '') && <option value="">{src && names === null ? 'reading…' : ph || '—'}</option>}
        {choices.map((c) => <option key={String(c)} value={c}>{String(c)}</option>)}
      </select>
    );
  } else if (f['x-multiline']) {
    input = <textarea className={mono ? 'mono' : ''} rows={3} value={value ?? ''} placeholder={ph} onChange={(e) => set(e.target.value)} aria-label={label} />;
  } else {
    input = <input className={mono ? 'mono' : ''} inputMode={f.type === 'integer' || f.type === 'number' ? 'numeric' : undefined}
      value={value ?? ''} placeholder={ph} onChange={(e) => set(e.target.value)} aria-label={label} />;
  }
  return (
    <label className={'field' + (f['x-wide'] || f['x-multiline'] ? ' span2' : '') + (err ? ' bad' : '')}>
      {f.type !== 'boolean' && <span>{label} {required && <em>needed</em>}</span>}
      {input}
      {err ? <small className="field-err">{label}: {err}</small> : f.type !== 'boolean' && f.description && <small><Gloss text={f.description} /></small>}
    </label>
  );
}

// SchemaForm is a form of a schema's properties, in sections.
export function SchemaForm({ schema, values, onChange, errors = {}, ns, kinds }) {
  const sections = useMemo(() => {
    const out = [];
    const by = new Map();
    for (const [k, f] of Object.entries((schema && schema.properties) || {})) {
      if (f['x-hidden']) continue;
      const s = f['x-section'] || '';
      if (!by.has(s)) { const sec = { title: s, fields: [] }; by.set(s, sec); out.push(sec); }
      by.get(s).fields.push([k, f]);
    }
    return out;
  }, [schema]);
  const req = new Set((schema && schema.required) || []);
  return (
    <div className="schema-form">
      {schema && schema.description && <p className="muted small"><Gloss text={schema.description} /></p>}
      {sections.map((s) => (
        <fieldset key={s.title || '_'} className="form-section">
          {s.title && <legend>{s.title}</legend>}
          <div className="form-row">
            {s.fields.map(([k, f]) => (
              <Field key={k} name={k} f={f} value={values[k]} required={req.has(k)} err={errors[k]} ns={ns} kinds={kinds}
                set={(v) => onChange({ ...values, [k]: v })} />
            ))}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
