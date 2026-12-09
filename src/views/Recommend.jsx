// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Recommend is the one-time hint in a cluster's window that a plugin of
// the marketplace knows what the cluster serves (ADR 0010): the entry's
// own suggestion, or a plain one. It is worked out here, from discovery
// and the index; nothing about the cluster leaves the machine. Once the
// person answers it, for a plugin, it is not shown again, in any window.

import React, { useMemo, useState } from 'react';
import { recommended, suggestionOf } from '../marketplace.js';
import { Glyph, Icon } from '../Icon.jsx';
import { useMarketplace, usePlugins } from './Plugins.jsx';

const SEEN = 'thatch-recommend-seen';
const seen = () => { try { return new Set(JSON.parse(localStorage.getItem(SEEN)) || []); } catch { return new Set(); } };

export function Recommend({ groups }) {
  const market = useMarketplace();
  const plugins = usePlugins();
  const [done, setDone] = useState(seen);
  const recs = useMemo(() => (plugins ? recommended(market.index, groups, plugins).filter((e) => !done.has(e.id)) : []),
    [market.index, groups, plugins, done]);
  const e = recs[0];
  if (!e) return null;
  const answer = () => {
    const n = new Set(done).add(e.id);
    localStorage.setItem(SEEN, JSON.stringify([...n]));
    setDone(n);
  };
  return (
    <div className="recommend" role="status">
      <Glyph svg={e.icon} name="plug" size={e.icon ? 18 : 15} />
      <span className="recommend-text">{suggestionOf(e, groups)}</span>
      <button className="small primary" onClick={() => { answer(); window.dispatchEvent(new CustomEvent('thatch:plugins', { detail: { focus: e.id } })); }}>
        <Icon name="globe" size={12} /> Show {e.name}</button>
      <button className="small ghost" onClick={answer} title="Not again for this plugin">Not now</button>
    </div>
  );
}
