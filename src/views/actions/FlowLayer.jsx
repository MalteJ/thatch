// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The action that runs (ADR 0008), above the page that started it: an
// action may delete the object whose page it began on, or take a row out
// of its list, and its flow goes on to follow it. ActionsBar starts one
// and keeps its object current while it shows the object; ContextApp
// draws FlowLayer once.

import React, { useSyncExternalStore } from 'react';
import { ActionFlow } from './ActionFlow.jsx';

let running = null; // { id, action, kind, obj, ns }
const listeners = new Set();
const emit = () => listeners.forEach((cb) => cb());
let nextId = 1;

// startFlow runs an action; it gives the flow's id.
export function startFlow({ action, kind, obj, ns }) {
  running = { id: nextId++, action, kind, obj, ns };
  emit();
  return running.id;
}

// updateFlow gives a running flow its object as it is now.
export function updateFlow(id, obj) {
  if (!running || running.id !== id || !obj || running.obj === obj) return;
  running = { ...running, obj };
  emit();
}

export const flowRunning = (id) => !!running && running.id === id;

// An action's finally steps may go on after its dialog closed: until they
// are done, its object is still in its hands.
const finishing = new Map(); // uid → count
export function trackFinally(uid, promise) {
  if (!uid) return promise;
  finishing.set(uid, (finishing.get(uid) || 0) + 1);
  emit();
  const end = () => {
    const n = (finishing.get(uid) || 1) - 1;
    if (n) finishing.set(uid, n); else finishing.delete(uid);
    emit();
  };
  promise.then(end, end);
  return promise;
}

const subscribe = (cb) => { listeners.add(cb); return () => listeners.delete(cb); };

// busyWith says whether an action runs on an object (its uid), in its
// dialog or in its finally steps.
export const busyWith = (uid) => !!uid && ((!!running && !!running.obj && running.obj.metadata.uid === uid) || finishing.has(uid));

export function useBusyWith(uid) {
  return useSyncExternalStore(subscribe, () => busyWith(uid));
}

export function FlowLayer() {
  const r = useSyncExternalStore(subscribe, () => running);
  if (!r) return null;
  return <ActionFlow key={r.id} action={r.action} kind={r.kind} obj={r.obj} ns={r.ns} onClose={() => { running = null; emit(); }} />;
}
