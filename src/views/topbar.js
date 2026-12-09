// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The top bar shows what fits its own width: the sidebar and the Claude
// panel take theirs from the window's, and the namespace, a perspective's
// label and the context's name are as long as they are. So the bar tries
// its fits, the fullest first, and keeps the first whose parts lie side by
// side within it (ContextApp.jsx, useTopbarFit; styles.css, the top bar):
//   ''          all of it
//   'narrow'    no perspective's label at the namespace, no shortcut at
//               search, and search may be narrower
//   'tight'     search as a button beside the cluster, the namespace in
//               the rest
//   'tight tiny'  the cluster as its letter alone, as on a phone
export const FITS = ['', 'narrow', 'tight', 'tight tiny'];
export const FIT_CLASSES = ['narrow', 'tight', 'tiny'];

// sideBySide says whether the parts' boxes, in their order, lie inside the
// bar's and not over one another, nor any part's content out of its box
// (spills: a button's icons stay as wide as they are when the box is
// squeezed); a part not shown (no width) is left out.
export function sideBySide(bar, parts) {
  let at = bar.left;
  for (const p of parts) {
    if (!p || !p.width) continue;
    if (p.spills || p.left < at - 0.5 || p.right > bar.right + 0.5) return false;
    at = p.right;
  }
  return true;
}

// boxOf is an element's box for sideBySide.
export function boxOf(el) {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, width: r.width, spills: el.scrollWidth > el.clientWidth + 1 };
}

// fitOf is the first fit that tryFit, laying the bar out so, says fits;
// the last when none does.
export function fitOf(tryFit) {
  for (const f of FITS) if (tryFit(f)) return f;
  return FITS[FITS.length - 1];
}
