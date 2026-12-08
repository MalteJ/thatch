// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Thatch's core knows Kubernetes' own kinds only; what an application's
// kinds mean comes from its plugin (ADR 0008). This guards it: no code in
// src/ names one application, here FeOS, whose plugin is the first. Tests,
// their fixtures and the dev bridge (which names the dev cluster's
// context) may.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));
const WORDS = /sandbox|feos|ToolCall|hibernat/i;
// The web's own: an iframe's sandbox attribute.
const WEB = /setAttribute\('sandbox', /g;

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) return d.name === 'test-fixtures' ? [] : files(p);
    return /\.(js|jsx)$/.test(d.name) && !/\.test\.jsx?$/.test(d.name) && d.name !== 'devbridge.js' ? [p] : [];
  });
}

// code is a file without its comments (// … and /* … */), its strings and
// template literals kept: a word in a string is code.
export function code(text) {
  let out = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (c === '"' || c === '\'' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1); i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      out += text.slice(i, j < 0 ? text.length : j + 2).replace(/[^\n]/g, ''); i = j < 0 ? text.length : j + 2;
    } else { out += c; i++; }
  }
  return out;
}

describe('the core is generic', () => {
  it('strips comments and keeps strings', () => {
    expect(code('a // sandbox\nb /* feos */ c')).toBe('a \nb  c');
    expect(code("x = 'http://feos' // y")).toBe("x = 'http://feos' ");
  });

  it('names no application in its code', () => {
    const found = [];
    for (const f of files(SRC)) {
      code(fs.readFileSync(f, 'utf8')).split('\n').forEach((line, i) => {
        if (WORDS.test(line.replace(WEB, ''))) found.push(`${path.relative(SRC, f)}:${i + 1}: ${line.trim()}`);
      });
    }
    expect(found).toEqual([]);
  });
});
