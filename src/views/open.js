// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { thatch } from '../bridge.js';

// One window by default (docs/bridge.md, Windows): opening a context, or
// going back to the list, switches this window, which then reloads. A
// new window only when asked: the "new window" button, or Ctrl/Cmd-click.

// newWindowKey is whether a click asks for a new window.
export const newWindowKey = (e) => !!(e && (e.ctrlKey || e.metaKey));

// inPlace switches this window: it drops the hash first, so that the
// reload lands on the new view's first page and not on this one's route
// (each context remembers its own, views/ContextApp.jsx). If the switch
// fails, the hash comes back.
async function inPlace(fn) {
  const hash = location.hash;
  const bare = location.pathname + location.search;
  history.replaceState(null, '', bare);
  try {
    await fn();
  } catch (e) {
    history.replaceState(null, '', bare + hash);
    throw e;
  }
}

// openContext opens a context: in this window, or in a new one.
export function openContext(name, newWindow = false) {
  if (newWindow) return thatch.openContext(name, { newWindow: true });
  return inPlace(() => thatch.openContext(name));
}

// openStart goes back to the list of contexts.
export function openStart() {
  return inPlace(() => thatch.openStart());
}
