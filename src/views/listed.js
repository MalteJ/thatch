// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// What the list on screen shows, for the command palette: its kind and its
// objects ({ name, ns, to }). The list sets it; the palette reads it.

let current = { kind: null, items: [] };

export function setListed(kind, items) {
  current = { kind, items };
}

export const listed = () => current;

// What the page on screen offers the palette besides: entries such as
// { id, label, hint, icon, run } (a pod's containers' logs). The page sets
// them; the palette reads them.
let commands = { label: '', items: [] };

export function setPageCommands(label, items) {
  commands = { label, items };
}

export const pageCommands = () => commands;
