// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The objects a declared list shows, kept current by a watch: whole
// objects (JSON), for the columns and rules a plugin declares, or the
// server's Table with each row's metadata, for a list of metadata only
// (Secrets: never their values).

import { useEffect, useState } from 'react';
import { aborted, kube, pathOf } from '../../kube.js';
import { applyEvent, rowUid } from '../../tables.js';

const uidOf = (o) => o.metadata.uid || `${o.metadata.namespace}/${o.metadata.name}`;

// useObjects lists a kind's objects in a namespace ('' for all), as JSON.
export function useObjects(kind, ns, { labelSelector, fieldSelector, enabled = true } = {}) {
  const [state, setState] = useState({ items: null, err: null, live: '' });
  const path = kind ? pathOf(kind, kind.namespaced ? ns : '') : '';
  useEffect(() => {
    if (!path || !enabled) return undefined;
    let alive = true;
    let stop = () => {};
    // A list no longer shown is not read to its end.
    const ctl = new AbortController();
    const by = new Map();
    const publish = () => alive && setState((s) => ({ ...s, items: [...by.values()], err: null }));
    const first = async () => {
      const items = await kube.list(path, { labelSelector, fieldSelector, signal: ctl.signal });
      by.clear();
      for (const o of items) by.set(uidOf(o), o);
      publish();
      return items.resourceVersion;
    };
    setState({ items: null, err: null, live: '' });
    first().then((rv) => {
      if (!alive) return;
      stop = kube.watch(path, (ev) => {
        if (!alive || !ev.object || !ev.object.metadata) return;
        if (ev.type === 'DELETED') by.delete(uidOf(ev.object)); else by.set(uidOf(ev.object), ev.object);
        publish();
      }, {
        resourceVersion: rv, relist: first, query: { labelSelector, fieldSelector },
        onState: (live) => alive && setState((s) => ({ ...s, live })),
      });
    }, (e) => alive && !aborted(e) && setState({ items: [], err: e, live: '' }));
    return () => { alive = false; ctl.abort(); stop(); };
  }, [path, labelSelector, fieldSelector, enabled]);
  return state;
}

// useTableRows lists a kind as the server's Table, each row with its
// object's metadata only.
export function useTableRows(kind, ns, { labelSelector, fieldSelector, enabled = true, includeObject = 'Metadata' } = {}) {
  const [state, setState] = useState({ table: null, rows: null, err: null, live: '' });
  const path = kind ? pathOf(kind, kind.namespaced ? ns : '') : '';
  useEffect(() => {
    if (!path || !enabled) return undefined;
    let alive = true;
    let stop = () => {};
    const ctl = new AbortController();
    const first = async () => {
      const t = await kube.table(path, { labelSelector, fieldSelector, includeObject, signal: ctl.signal });
      const seen = Date.now();
      (t.rows || []).forEach((r) => { r.seen = seen; });
      if (alive) setState((s) => ({ ...s, table: t, rows: t.rows || [], err: null }));
      return t.metadata && t.metadata.resourceVersion;
    };
    setState({ table: null, rows: null, err: null, live: '' });
    first().then((rv) => {
      if (!alive) return;
      stop = kube.watch(path, (ev) => {
        if (!alive || !ev.object) return;
        const row = ev.object.rows && ev.object.rows[0];
        if (row) row.seen = Date.now();
        setState((s) => (s.rows ? { ...s, rows: applyEvent(s.rows, ev) } : s));
      }, {
        resourceVersion: rv, table: true, relist: first, query: { labelSelector, fieldSelector, includeObject },
        onState: (live) => alive && setState((s) => ({ ...s, live })),
      });
    }, (e) => alive && !aborted(e) && setState({ table: null, rows: [], err: e, live: '' }));
    return () => { alive = false; ctl.abort(); stop(); };
  }, [path, labelSelector, fieldSelector, enabled, includeObject]);
  return state;
}

export { rowUid };
