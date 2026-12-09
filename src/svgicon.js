// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A plugin's icons (Thatch 0.4.3): a manifest's `icon`, and a
// perspective's, is the name of one of Thatch's icons (Icon.jsx) or the
// path of an SVG of the plugin's package, whose text the backend reads
// (crates/thatch-plugins/src/icons.rs); a marketplace entry's `icon` is
// an SVG's text. An SVG is shown as an image (Glyph), never as part of the
// window's document: nothing in it runs, and nothing it names is loaded.

export const MAX_ICON = 64 * 1024;

// isSvgPath says whether an icon names a file of the package.
export const isSvgPath = (s) => typeof s === 'string' && s.length <= 256 && /^[A-Za-z0-9._/-]+\.svg$/.test(s)
  && !s.startsWith('/') && !s.split('/').some((p) => p === '..' || p === '');

// isSvg says whether a text is an SVG Thatch shows.
export const isSvg = (t) => typeof t === 'string' && t.length <= MAX_ICON && /<svg[\s>]/.test(t);

// svgUrl is an SVG's text as a data: URL for an <img>.
export const svgUrl = (t) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(t)}`;

// iconsOf are the SVGs of a plugin as the backend lists them: by path,
// the sound ones.
export function iconsOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([p, t]) => isSvgPath(p) && isSvg(t)));
}

// svgOf is the SVG an icon names, of a plugin's icons, or null.
export const svgOf = (icon, icons) => (isSvgPath(icon) && icons && isSvg(icons[icon]) ? icons[icon] : null);
