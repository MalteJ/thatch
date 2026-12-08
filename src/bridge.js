// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The window's bridge to the backend (docs/bridge.md, "The bridge"):
// tauri-bridge.js inside Tauri, devbridge.js in a browser on `npm run dev`.
// The rest of src/ imports thatch from here, never @tauri-apps/api.

const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const mod = inTauri ? await import('./tauri-bridge.js') : await import('./devbridge.js');

export const thatch = mod.thatch;

// platform and window() are known once this module has loaded.
await thatch.ready();

export const ready = () => thatch.ready();
