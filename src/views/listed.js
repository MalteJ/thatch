// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// What the list on screen shows, for the command palette: its kind and its
// objects ({ name, ns, to }). The list sets it; the palette reads it.

let current = { kind: null, items: [] };

export function setListed(kind, items) {
  current = { kind, items };
}

export const listed = () => current;
