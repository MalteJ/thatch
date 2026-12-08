// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A plugin's skills for Claude (Thatch 0.4; ADR 0008, ADR 0012), checked
// as the backend checks them at install (crates/thatch-plugins, skills.rs;
// the shared testdata/skills.json): contributions.skills: [{ id, path }],
// each a folder skills/<name> with a SKILL.md whose YAML frontmatter has
// name and description, and reference files beside it. Text only (.md,
// .json, .yaml, .yml, UTF-8), nothing executable, at most 256 KB a skill
// and 1 MB a plugin. Optional: a plugin brings one when its objects are
// not general knowledge; its actions and flows reach Claude as tools.

export const MAX_SKILL = 256 * 1024;
export const MAX_SKILLS = 1024 * 1024;
export const EXTENSIONS = ['md', 'json', 'yaml', 'yml'];

const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

// declared are a manifest's skills: [{ id, path }].
export function declared(m) {
  const list = isObj(m) && isObj(m.contributions) && Array.isArray(m.contributions.skills) ? m.contributions.skills : [];
  return list.filter((s) => isObj(s) && typeof s.id === 'string' && typeof s.path === 'string').map((s) => ({ id: s.id, path: s.path.replace(/\/+$/, '') }));
}

// frontmatter reads a SKILL.md's name and description, or null.
export function frontmatter(text) {
  const lines = String(text).replace(/^﻿/, '').split(/\r?\n/);
  if (lines[0].trimEnd() !== '---') return null;
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---');
  const body = lines.slice(1, end < 0 ? undefined : end);
  const out = {};
  for (let i = 0; i < body.length;) {
    const l = body[i++];
    if (/^[ \t]/.test(l)) continue;
    const c = l.indexOf(':');
    if (c < 0) continue;
    const k = l.slice(0, c).trim();
    let v = l.slice(c + 1).trim();
    if (['>', '|', '>-', '|-'].includes(v)) {
      const parts = [];
      while (i < body.length && (/^[ \t]/.test(body[i]) || !body[i].trim())) parts.push(body[i++].trim());
      v = parts.join(' ').trim();
    } else if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === '\'' && v.endsWith('\'')))) v = v.slice(1, -1);
    if (k === 'name' || k === 'description') out[k] = v;
  }
  return out.name !== undefined && out.description !== undefined ? out : null;
}

const bytesOf = (f) => (f.bytes ? Uint8Array.from(f.bytes) : f.text !== undefined ? new TextEncoder().encode(f.text) : new Uint8Array(f.size || 0).fill(120));

function isText(b) {
  if (b.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(b); return true; } catch { return false; }
}

// problems are what is wrong with a package's skills: files are its files,
// { path, text | bytes | size, mode }.
export function problems(m, files) {
  const p = [];
  let total = 0;
  for (const { id, path: dir } of declared(m)) {
    const at = `the skill ${id}`;
    const prefix = `${dir}/`;
    const mine = files.filter((f) => f.path.startsWith(prefix)).map((f) => ({ ...f, rel: f.path.slice(prefix.length), data: bytesOf(f) }));
    let size = 0;
    for (const f of mine) {
      const dot = f.rel.lastIndexOf('.');
      const ext = dot < 0 ? '' : f.rel.slice(dot + 1).toLowerCase();
      if (!EXTENSIONS.includes(ext)) p.push(`${at}: ${f.rel} is not a text file a skill may have (.md, .json, .yaml)`);
      else if (f.mode != null && (f.mode & 0o111) !== 0) p.push(`${at}: ${f.rel} is executable`);
      else if (!isText(f.data)) p.push(`${at}: ${f.rel} is not UTF-8 text`);
      size += f.data.length;
    }
    if (size > MAX_SKILL) p.push(`${at} is larger than ${MAX_SKILL / 1024} KB`);
    total += size;
    const md = mine.find((f) => f.rel === 'SKILL.md');
    if (!md) { p.push(`${at} has no ${dir}/SKILL.md`); continue; }
    const fm = isText(md.data) ? frontmatter(new TextDecoder().decode(md.data)) : null;
    if (!fm) { p.push(`${at}: SKILL.md has no frontmatter with name and description`); continue; }
    if (!/^[a-z0-9-]{1,64}$/.test(fm.name)) p.push(`${at}: SKILL.md's name is not lower case letters, digits and -, at most 64`);
    if (!fm.description || [...fm.description].length > 1024) p.push(`${at}: SKILL.md's description is empty or longer than 1024 characters`);
  }
  if (total > MAX_SKILLS) p.push(`the skills are larger than ${MAX_SKILLS / 1024} KB together`);
  return p;
}
