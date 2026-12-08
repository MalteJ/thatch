// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// An ask step's form can come from the cluster (Thatch 0.4): its schema
// (the step's schema, or a flow step's ask) with fields whose choices are
// read from an object or a query, by JSONPath, and then, if it names one,
// a step of the plugin's code that gets the object or the list and gives
// the schema.
//
//   "schemaFrom": "codeStep"                    the plugin's code (as before)
//   "schemaFrom": {
//     "get":   { group, kind, namespace?, name }      one object (templates), or
//     "query": { group, kind, namespace?, labelSelector?, where? }   a list
//     "fields": {
//       "kubernetesVersion": { "items": ".spec.kubernetes.versions[*]", "value": ".version",
//                              "label": "{{ item.version }} ({{ item.classification }})",
//                              "where": { "path": ".classification", "notEquals": "deprecated" },
//                              "default": "first" },
//       "machineType": { "enum": ".spec.machineTypes[*].name" }
//     },
//     "function": "codeStep"                     optional: gets ctx.source, ctx.schema
//   }
//
// A field's choices become its enum and enumLabels; a field the schema
// does not have is made, a text. For a query, the paths read each object.
//
// Hidden fields (x-hidden) never keep an answer: each time the form is
// made they take their default again, and a field with x-derive (a
// template over answers, object, ns) is worked out anew from the form's
// values whenever they change, so going Back and changing an answer does
// not leave a stale one behind.

import { all, get, shape } from './jsonpath.js';
import { holds, problems as predicateProblems } from './predicate.js';
import { renderValue } from './template.js';

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string';

// sourceProblems says what is wrong with an object schemaFrom; as the
// backend's validate.rs (source_problems).
export function sourceProblems(s, at) {
  const p = [];
  if (!isObj(s)) return [`${at} is not a name nor a source`];
  const ref = s.get !== undefined ? s.get : s.query;
  const way = s.get !== undefined ? 'get' : 'query';
  if ((s.get === undefined) === (s.query === undefined)) p.push(`${at} has not one of get and query`);
  else if (!isObj(ref) || !isStr(ref.kind) || !ref.kind || (ref.group !== undefined && !isStr(ref.group))) p.push(`${at}.${way} is not { group, kind, … }`);
  else if (way === 'get' && !isStr(ref.name)) p.push(`${at}.get has no name`);
  else if (way === 'query' && ref.where !== undefined) p.push(...predicateProblems(ref.where, `${at}.query.where`));
  if (s.function !== undefined && !isStr(s.function)) p.push(`${at}.function is not a name`);
  if (s.fields !== undefined && !isObj(s.fields)) p.push(`${at}.fields is not an object`);
  for (const [k, f] of Object.entries(isObj(s.fields) ? s.fields : {})) {
    const fat = `${at}.fields.${k}`;
    if (!isObj(f) || (f.enum === undefined) === (f.items === undefined)) { p.push(`${fat} has not one of enum and items`); continue; }
    for (const key of ['enum', 'items', 'value']) if (f[key] !== undefined && !shape(f[key])) p.push(`${fat}.${key} is not a JSONPath`);
    if (f.where !== undefined) p.push(...predicateProblems(f.where, `${fat}.where`));
    if (f.label !== undefined && !isStr(f.label)) p.push(`${fat}.label is not a template`);
    if (f.default !== undefined && !['first', 'last'].includes(f.default) && !isStr(f.default)) p.push(`${fat}.default is not first, last or a template`);
  }
  return p;
}

// choicesOf reads a field's choices from the source (an object, or the
// objects of a query): [{ value, label }], without repeats.
export function choicesOf(f, objects, ctx = {}) {
  const out = [];
  const seen = new Set();
  for (const o of objects) {
    let items;
    try { items = all(o, f.enum || f.items); } catch { items = []; }
    for (const it of items) {
      if (f.where && !holds(f.where, it)) continue;
      const value = f.enum ? it : f.value ? get(it, f.value) : it;
      if (value == null || typeof value === 'object' || seen.has(value)) continue;
      seen.add(value);
      const label = f.label ? String(renderValue(f.label, { ...ctx, item: it, object: o })) : String(value);
      out.push({ value, label });
    }
  }
  return out;
}

// applySource sets the fields' choices from the source into a schema.
export function applySource(schema, spec, source, ctx = {}) {
  const objects = Array.isArray(source) ? source : source ? [source] : [];
  const props = { ...((schema && schema.properties) || {}) };
  for (const [k, f] of Object.entries((spec && spec.fields) || {})) {
    const cs = choicesOf(f, objects, ctx);
    const base = props[k] || { type: 'string', title: k };
    const next = { ...base, enum: cs.map((c) => c.value) };
    if (cs.some((c) => c.label !== String(c.value))) next.enumLabels = cs.map((c) => c.label);
    else delete next.enumLabels;
    if (cs.length && (f.default !== undefined || !cs.some((c) => c.value === base.default))) {
      const d = f.default === 'last' ? cs[cs.length - 1].value
        : f.default === undefined || f.default === 'first' ? cs[0].value : renderValue(f.default, ctx);
      next.default = cs.some((c) => c.value === d) ? d : cs[0].value;
    }
    props[k] = next;
  }
  return { type: 'object', ...(schema || {}), properties: props };
}

// choices are a field's choices for the form: [{ value, label }], from its
// enum with enumLabels (a list beside it, or an object by value), or its
// oneOf/anyOf of { const, title }.
export function choices(f) {
  const alt = f.oneOf || f.anyOf;
  if (Array.isArray(alt) && alt.every((x) => isObj(x) && x.const !== undefined)) {
    return alt.map((x) => ({ value: x.const, label: x.title !== undefined ? String(x.title) : String(x.const) }));
  }
  if (!Array.isArray(f.enum)) return null;
  const labels = f.enumLabels || f['x-enumLabels'];
  return f.enum.map((v, i) => ({
    value: v,
    label: Array.isArray(labels) && labels[i] !== undefined ? String(labels[i]) : isObj(labels) && labels[String(v)] !== undefined ? String(labels[String(v)]) : String(v),
  }));
}

// derive works out the form's x-derive fields from its values: answers
// are the step's answers before it with the form's values over them.
export function derive(schema, values, ctx = {}) {
  const props = (schema && schema.properties) || {};
  const out = { ...values };
  for (const [k, f] of Object.entries(props)) {
    if (!isObj(f) || f['x-derive'] === undefined) continue;
    const answers = { ...(ctx.answers || {}), ...out };
    try {
      const v = renderValue(f['x-derive'], { ...ctx, answers, flow: { ...(ctx.flow || {}), answers } });
      out[k] = v === undefined || v === null ? '' : v;
    } catch {
      out[k] = '';
    }
  }
  return out;
}
