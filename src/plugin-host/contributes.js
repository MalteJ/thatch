// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// perspectiveLine names a perspective and the entries of its sidebar, for
// the short summary of what a plugin brings (ADR 0011: a perspective's
// sidebar is a list of sections, each with items). It never throws on a
// manifest of another shape: the summary is shown before installing.
export const perspectiveLine = (s) => {
  const items = (Array.isArray(s && s.sidebar) ? s.sidebar : []).flatMap((sec) => (sec && Array.isArray(sec.items) ? sec.items : []));
  const labels = items.map((e) => e && e.label).filter(Boolean);
  const title = (s && (s.title || s.id)) || 'A perspective';
  return labels.length ? `${title}: ${labels.join(' · ')}` : title;
};
