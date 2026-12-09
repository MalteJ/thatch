// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A context's places in this browser (views/cluster.jsx, stored, and the
// flows' runs): its namespaces, the routes last seen, the open groups,
// under localStorage keys thatch:<context>:<key>. They name the account's
// contexts and the objects looked at, which are otherwise kept only
// sealed: they go when the account does, at a sign-out, a session that
// ended, a reset or a deletion, and when another account signs in.

const PREFIX = 'thatch:';

// leaving says whether a status of the account, after the one before,
// means this browser no longer holds the account it held.
export function leaving(before, now) {
  if (!now) return false;
  if (now.state === 'signedOut') return true;
  return !!(before && before.email && now.email && before.email !== now.email);
}

// forgetPlaces deletes every context's places in storage.
export function forgetPlaces(storage = globalThis.localStorage) {
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(PREFIX)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch { /* no storage */ }
}
