// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Claude's text as the panel shows it: paragraphs, lists, **bold**,
// *emphasis*, `code` and fenced code blocks. Text, never HTML: what a
// model writes may quote what a cluster holds.

import React from 'react';

function inline(s, k) {
  return s.split(/(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g).map((p, i) => {
    if (/^\*\*[^*]+\*\*$/.test(p)) return <b key={`${k}-${i}`}>{p.slice(2, -2)}</b>;
    if (/^\*[^*\s][^*]*\*$/.test(p)) return <em key={`${k}-${i}`}>{p.slice(1, -1)}</em>;
    if (/^`[^`]+`$/.test(p)) return <code key={`${k}-${i}`} className="mono">{p.slice(1, -1)}</code>;
    return p;
  });
}

// blocks splits a text into code blocks and the rest.
export function blocks(text) {
  const out = [];
  const parts = String(text || '').split(/^```[^\n]*\n?/m);
  parts.forEach((p, i) => {
    if (i % 2 === 1) out.push({ code: p.replace(/\n$/, '') });
    else p.split(/\n\s*\n/).filter((b) => b.trim()).forEach((b) => out.push({ text: b }));
  });
  return out;
}

export function Text({ text }) {
  return (
    <div className="claude-md">
      {blocks(text).map((b, i) => {
        if (b.code !== undefined) return <pre key={i} className="code claude-code">{b.code}</pre>;
        const lines = b.text.split('\n').filter((l) => l.trim());
        if (lines.length && lines.every((l) => /^\s*([-*]|\d+\.) /.test(l))) {
          const Tag = /^\s*\d+\./.test(lines[0]) ? 'ol' : 'ul';
          return <Tag key={i}>{lines.map((l, j) => <li key={j}>{inline(l.replace(/^\s*([-*]|\d+\.) /, ''), `${i}-${j}`)}</li>)}</Tag>;
        }
        if (/^#{1,4} /.test(lines[0] || '')) return <p key={i} className="strong">{inline(lines.join(' ').replace(/^#+ /, ''), i)}</p>;
        return <p key={i}>{inline(lines.join(' '), i)}</p>;
      })}
    </div>
  );
}
