// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// For tests only, never the app's: the FeOS plugin's manifest, from its
// repository next to Thatch's (../thatch-plugin-feos) when it is there,
// or else from the copy beside this file.
import fs from 'node:fs';

const repo = new URL('../../../thatch-plugin-feos/thatch-plugin.json', import.meta.url);
const copy = new URL('./feos-plugin.json', import.meta.url);

export const FEOS_FROM = fs.existsSync(repo) ? 'repo' : 'fixture';
export const feosManifest = () => JSON.parse(fs.readFileSync(FEOS_FROM === 'repo' ? repo : copy, 'utf8'));

// installed is the manifest as thatch.plugins() gives it.
export const installed = (enabled = true, manifest = feosManifest()) => [{ id: manifest.id, version: manifest.version, enabled, manifest }];
