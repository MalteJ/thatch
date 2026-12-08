// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The palette's arithmetic: the theme tokens as styles.css declares them,
// their contrast (WCAG 2), and the tints the window mixes from them. The
// tests hold the tokens to a contrast of 4.5:1 for text, in both themes.

// tokens reads the custom properties of a CSS block (`:root { … }` for
// dark, `:root[data-theme="light"] { … }` for light) from a stylesheet.
// The light theme inherits what it does not set. var() references to other
// tokens are resolved.
export function tokens(css, theme = 'dark') {
  const blocks = (sel) => {
    const out = {};
    const re = new RegExp(`${sel.replace(/[[\]"=]/g, '\\$&')}\\s*\\{([^}]*)\\}`, 'g');
    for (const m of css.matchAll(re)) {
      for (const d of m[1].matchAll(/--([\w-]+)\s*:\s*([^;]+);/g)) out[d[1]] = d[2].replace(/\/\*.*?\*\//g, '').trim();
    }
    return out;
  };
  const root = blocks(':root');
  const t = theme === 'light' ? { ...root, ...blocks(':root[data-theme="light"]') } : root;
  const resolve = (v, depth = 0) => {
    const m = /^var\(--([\w-]+)\)$/.exec(v || '');
    return m && depth < 8 ? resolve(t[m[1]], depth + 1) : v;
  };
  return Object.fromEntries(Object.keys(t).map((k) => [k, resolve(t[k])]));
}

// rgb is a #rrggbb (or #rgb) colour as [r, g, b], 0–255.
export function rgb(hex) {
  let h = String(hex).trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(h)) throw new Error(`not a colour: ${hex}`);
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

const hex = (c) => '#' + c.map((x) => Math.round(Math.max(0, Math.min(255, x))).toString(16).padStart(2, '0')).join('');

// luminance is a colour's relative luminance (WCAG 2).
export function luminance(c) {
  const [r, g, b] = rgb(c).map((x) => {
    const s = x / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// contrast is the contrast ratio of two colours, 1–21.
export function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// mix is `color-mix(in srgb, a share, b)`: share of a, the rest of b.
export function mix(a, b, share) {
  const [p, q] = [rgb(a), rgb(b)];
  return hex(p.map((x, i) => x * share + q[i] * (1 - share)));
}

// The text tokens, and the surfaces they are read on.
export const TEXT = ['text', 'muted', 'faint', 'accent', 'ok', 'warn', 'danger', 'sleep', 'os', 'net', 'sky', 'y-lit'];
export const SURFACES = ['chrome', 'bg0', 'panel', 'panel2'];
// The tones a pill shows, as text on a tint of itself (styles.css, .phase).
export const TONES = ['ok', 'warn', 'danger', 'sleep', 'accent'];
export const PILL_TINT = 0.14;

// failures are the pairs of a theme's tokens below a contrast: text on
// each surface, a tone on its pill, and the accent's ink on the accent.
export function failures(t, min = 4.5) {
  const out = [];
  const check = (fg, bg, what) => {
    const r = contrast(fg, bg);
    if (r < min) out.push(`${what}: ${r.toFixed(2)}`);
  };
  for (const f of TEXT) for (const s of SURFACES) check(t[f], t[s], `${f} on ${s}`);
  for (const tone of TONES) check(t[tone], mix(t[tone], t.panel, PILL_TINT), `${tone} on its pill`);
  check(t['accent-ink'], t.accent, 'accent-ink on accent');
  return out;
}
