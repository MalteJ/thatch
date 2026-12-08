// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A pod's log lines (ADR 0006): their timestamps, and their ANSI colours
// mapped to a few classes.

export const MAX_LINES = 10000;

// logRequest is the path and query of a container's log.
export function logRequest(ns, pod, { container, previous = false, follow = false, tailLines = 500 } = {}) {
  const query = { timestamps: 'true', tailLines: String(tailLines) };
  if (container) query.container = container;
  if (previous) query.previous = 'true';
  if (follow) query.follow = 'true';
  return { path: `/api/v1/namespaces/${encodeURIComponent(ns)}/pods/${encodeURIComponent(pod)}/log`, query };
}

// splitLine splits a line of a log with timestamps=true into its time and
// its text.
export function splitLine(line) {
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)) ?(.*)$/s.exec(line);
  return m ? { ts: m[1], text: m[2] } : { ts: '', text: line };
}

// eslint-disable-next-line no-control-regex
const ESC = /\x1b\[([0-9;]*)([A-Za-z])/g;

export const stripAnsi = (s) => s.replace(ESC, '');

const COLORS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];

// ansiSegments splits a text at its SGR sequences into [text, classes]
// segments: a colour (30–37, 90–97) and bold; other sequences are dropped.
export function ansiSegments(s) {
  if (!s.includes('\x1b[')) return [[s, '']];
  const out = [];
  let fg = '';
  let bold = false;
  let last = 0;
  const cls = () => [fg && 'ansi-' + fg, bold && 'ansi-bold'].filter(Boolean).join(' ');
  for (const m of s.matchAll(ESC)) {
    if (m.index > last) out.push([s.slice(last, m.index), cls()]);
    last = m.index + m[0].length;
    if (m[2] !== 'm') continue;
    const codes = m[1] === '' ? [0] : m[1].split(';').map(Number);
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i];
      if (c === 0) { fg = ''; bold = false; } else if (c === 1) bold = true;
      else if (c === 22) bold = false;
      else if (c === 39) fg = '';
      else if (c >= 30 && c <= 37) fg = COLORS[c - 30];
      else if (c >= 90 && c <= 97) fg = 'bright-' + COLORS[c - 90];
      else if (c === 38 || c === 48) i += codes[i + 1] === 5 ? 2 : 4; // 256 and true colours: skipped
    }
  }
  if (last < s.length) out.push([s.slice(last), cls()]);
  return out.filter(([t]) => t);
}

// containersOf are a pod's containers, init and ephemeral ones too, each
// with its kind and whether it restarted (so that it has a previous log).
export function containersOf(pod) {
  const spec = (pod && pod.spec) || {};
  const st = (pod && pod.status) || {};
  const statuses = [...(st.initContainerStatuses || []), ...(st.containerStatuses || []), ...(st.ephemeralContainerStatuses || [])];
  const restarts = (n) => ((statuses.find((s) => s.name === n) || {}).restartCount || 0);
  return [
    ...(spec.containers || []).map((c) => ({ name: c.name, kind: 'container' })),
    ...(spec.initContainers || []).map((c) => ({ name: c.name, kind: 'init' })),
    ...(spec.ephemeralContainers || []).map((c) => ({ name: c.name, kind: 'ephemeral' })),
  ].map((c) => ({ ...c, restarts: restarts(c.name) }));
}
