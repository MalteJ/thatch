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

const subscribe = (cb) => { listeners.add(cb); return () => listeners.delete(cb); };

export function FlowLayer() {
  const r = useSyncExternalStore(subscribe, () => running);
  if (!r) return null;
  return <ActionFlow key={r.id} action={r.action} kind={r.kind} obj={r.obj} ns={r.ns} onClose={() => { running = null; emit(); }} />;
}
