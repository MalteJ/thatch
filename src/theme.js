// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The theme: the person's choice, System, Light or Dark, kept in
// localStorage, which every window of the app shares. System follows the
// OS's prefers-color-scheme as it changes. The choice is applied as
// data-theme on <html> and as its color-scheme, and given to the backend
// (thatch.setTheme), so that the native title bar matches.

export const THEME_KEY = 'thatch-theme';
export const CHOICES = ['system', 'light', 'dark'];

const DARK = '(prefers-color-scheme: dark)';

// readChoice is the stored choice; System when there is none.
export function readChoice(storage = globalThis.localStorage) {
  try {
    const v = storage && storage.getItem(THEME_KEY);
    return CHOICES.includes(v) ? v : 'system';
  } catch {
    return 'system';
  }
}

// resolve is the theme a choice applies: light or dark.
export function resolve(choice, systemDark) {
  if (choice === 'light' || choice === 'dark') return choice;
  return systemDark ? 'dark' : 'light';
}

const systemDark = () => typeof matchMedia === 'function' && matchMedia(DARK).matches;

let native = null; // the backend's setTheme
let current = null; // the choice applied
const listeners = new Set();

// apply puts a choice into effect in this window.
function apply(choice) {
  const theme = resolve(choice, systemDark());
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute('content', theme);
  if (choice !== current) {
    current = choice;
    if (native) Promise.resolve().then(() => native(choice === 'system' ? null : choice)).catch(() => {});
  }
  listeners.forEach((cb) => cb(choice, theme));
}

// initTheme applies the stored choice before the first render, and
// follows the OS (for System) and the other windows (the storage event).
// setNative is the backend's setTheme, if any.
export function initTheme(setNative = null) {
  native = setNative;
  apply(readChoice());
  if (typeof matchMedia === 'function') {
    matchMedia(DARK).addEventListener('change', () => { if (current === 'system') apply('system'); });
  }
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY || e.key === null) apply(readChoice());
  });
}

// setChoice stores a choice and applies it.
export function setChoice(choice) {
  try { localStorage.setItem(THEME_KEY, choice); } catch { /* none */ }
  apply(choice);
}

// onTheme calls cb(choice, theme) when the theme changes; returns off().
export function onTheme(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export const currentChoice = () => current || readChoice();
export const currentTheme = () => document.documentElement.dataset.theme || resolve(currentChoice(), systemDark());
