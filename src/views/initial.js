// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// initial is a context's letter for its avatar: the first letter of its
// last part (gke_project_zone_prod → P, garden-dev--shoot-a → S).
export function initial(name) {
  const parts = String(name || '').split(/[_/:@.]|--/).filter((x) => /[a-z0-9]/i.test(x));
  const last = parts.length ? parts[parts.length - 1] : String(name || '?');
  const m = /[a-z0-9]/i.exec(last);
  return m ? m[0].toUpperCase() : '?';
}
