// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// How the rest of the window reaches the Claude Agent panel (ADR 0012):
// a window event, so that a page's button, the command palette and the
// user menu need nothing but this file.

export const EVENT = 'thatch:claude';

// openClaude opens (or, with toggle, toggles) the panel; ask puts a
// question in it and sends it; setup opens "Hook up Claude".
export function openClaude({ ask = '', toggle = false, setup = false } = {}) {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { ask, toggle, setup } }));
}

export const askClaude = (text) => openClaude({ ask: text });

// The questions the window's buttons ask: plain words, with what the
// object is, so that Claude finds it with its tools.
const where = (kind, obj) => {
  const ns = obj && obj.metadata && obj.metadata.namespace;
  const name = obj && obj.metadata && obj.metadata.name;
  return `the ${kind.kind} ${ns ? `${ns}/` : ''}${name}${kind.group ? ` (${kind.group})` : ''}`;
};

export const questions = {
  about: (kind, obj) => `Tell me about ${where(kind, obj)}: what it is, its state, and anything that looks wrong.`,
  crash: (kind, obj) => `Why does ${where(kind, obj)} crash? Look at its containers' last runs, logs and events.`,
  explain: (what, why) => `Explain why this needs attention: ${what}${why ? ` (${why})` : ''}. What is going on, and what can I do?`,
};

// crashing says whether a pod's containers fail: waiting in a back-off or
// an error, or restarted after a failed run.
export function crashing(kind, obj) {
  if (!kind || kind.group !== '' || kind.kind !== 'Pod' || !obj || !obj.status) return false;
  if (obj.status.phase === 'Failed') return true;
  const all = [...(obj.status.initContainerStatuses || []), ...(obj.status.containerStatuses || [])];
  return all.some((c) => {
    const w = c.state && c.state.waiting;
    if (w && /BackOff|Err|Error|CreateContainer|Invalid/.test(w.reason || '')) return true;
    const t = c.lastState && c.lastState.terminated;
    return (c.restartCount || 0) > 0 && !!t && t.exitCode !== 0;
  });
}

// The object on screen, for the command palette's "Claude: Ask about …":
// the object page sets it while it shows one.
let subject = null;
export const setSubject = (s) => { subject = s; };
export const currentSubject = () => subject;
