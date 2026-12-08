// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { kube } from '../kube.js';

// What a context's window knows of its cluster, for every view: the
// context, the answer of connect(), the kinds of discovery, the namespace
// chosen ('' for all of them) and the rules review of it, and navigate.
export const ClusterCtx = createContext(null);
export const useCluster = () => useContext(ClusterCtx);

export const ALL = '';

// useHash is the window's route, in the hash, and a function to go to
// another.
export function useHash() {
  const [hash, setHash] = useState(() => location.hash || '#/');
  useEffect(() => {
    const on = () => setHash(location.hash || '#/');
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const navigate = useCallback((to, { replace = false } = {}) => {
    if (to === location.hash) return;
    if (replace) history.replaceState(null, '', to);
    else history.pushState(null, '', to);
    setHash(to);
    if (!replace) document.querySelector('.content')?.scrollTo(0, 0);
  }, []);
  return [hash, navigate];
}

// stored reads and writes a value of this context's in localStorage.
export function stored(context, key, fallback) {
  const k = `thatch:${context}:${key}`;
  return {
    get: () => {
      try {
        const v = localStorage.getItem(k);
        return v === null ? fallback : JSON.parse(v);
      } catch { return fallback; }
    },
    set: (v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* none */ } },
  };
}

// useNamespaces lists the cluster's namespaces when the person may, and
// else those they typed (kept for the context).
export function useNamespaces(context, contextNs) {
  const typed = stored(context, 'typed-namespaces', []);
  const [listed, setListed] = useState(null);
  const [canList, setCanList] = useState(null);
  const [extra, setExtra] = useState(typed.get);
  useEffect(() => {
    let alive = true;
    kube.list('/api/v1/namespaces').then((items) => {
      if (!alive) return;
      setListed(items.map((n) => n.metadata.name).sort());
      setCanList(true);
    }, (e) => {
      if (!alive) return;
      setCanList(e.status === 403 ? false : null);
      setListed([]);
    });
    return () => { alive = false; };
  }, []);
  const remember = useCallback((ns) => {
    if (!ns) return;
    setExtra((x) => {
      if (x.includes(ns)) return x;
      const next = [...x, ns].slice(-20);
      typed.set(next);
      return next;
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return useMemo(() => {
    const names = canList ? listed : [...new Set([contextNs, ...extra].filter(Boolean))];
    return { names: names || [], canList, remember };
  }, [canList, listed, contextNs, extra, remember]);
}

// pluralLabel is a kind's name for its list: Pods, NetworkPolicies,
// Endpoints.
export function pluralLabel(k) {
  const lower = k.kind.toLowerCase();
  if (k.resource === lower) return k.kind;
  if (k.resource === lower + 's') return k.kind + 's';
  if (k.resource === lower + 'es') return k.kind + 'es';
  if (k.resource.endsWith('ies') && k.kind.endsWith('y')) return k.kind.slice(0, -1) + 'ies';
  return k.kind;
}
