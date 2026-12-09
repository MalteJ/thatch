// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The perspectives of the window's plugins (ADR 0008): a section at the
// top of the sidebar for each, its entries in the plugin's order and
// words: a kind's list, a filtered list, or a page of the plugin's code.

import React, { useEffect, useState } from 'react';
import { Glyph, Icon } from '../../Icon.jsx';
import { Link } from '../../components.jsx';
import { kindKey } from '../../kinds.js';
import { listPath } from '../../routes.js';
import { DeclaredList } from './DeclaredList.jsx';
import { entryPath, parsePluginRoute } from '../routes.js';
import { Gloss, PluginView, usePluginHost } from './host.jsx';
import { Empty } from '../../components.jsx';

function useHashNow() {
  const [h, setH] = useState(() => location.hash);
  useEffect(() => {
    const on = () => setH(location.hash);
    window.addEventListener('hashchange', on);
    const t = setInterval(on, 400); // pushState does not fire hashchange
    return () => { window.removeEventListener('hashchange', on); clearInterval(t); };
  }, []);
  return h;
}

// Perspectives are the sidebar's sections of the plugins; current is the
// kind the window shows.
export function Perspectives({ current }) {
  const { d, navigate } = usePluginHost();
  const hash = useHashNow();
  if (!d.sections.length) return null;
  const route = parsePluginRoute(hash);
  const curKey = current ? kindKey(current) : '';
  return (
    <div className="perspectives">
      {d.sections.map((s) => (
        <div key={s.key} className="perspective">
          <div className="nav-label" title={`From the plugin ${s.plugin.name}`}><Glyph svg={s.plugin.icon} name={s.icon || 'plug'} size={12} /> {s.title}</div>
          {s.entries.map((e) => {
            const to = e.type === 'kind' ? listPath(e.kind) : entryPath(s.plugin.id, e.id);
            const on = route ? route.plugin === s.plugin.id && route.entry === e.id : e.type === 'kind' && curKey === kindKey(e.kind);
            return (
              <Link key={e.id} to={to} navigate={navigate} className={'nav-item kind' + (on ? ' on' : '')} title={e.description || ''}>
                {e.icon && <Icon name={e.icon} size={13} />}
                <span className="nav-text">{e.label}</span>
              </Link>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// EntryPage is a perspective's entry that has a route of its own: a
// filtered list, or a page of the plugin's code.
export function EntryPage({ pluginId, entryId }) {
  const { d, ns } = usePluginHost();
  const e = d.entry(pluginId, entryId);
  if (!e) return <Empty icon="plug" title="No such page">No active plugin has the page {pluginId}/{entryId} here.</Empty>;
  if (e.view) {
    return (
      <div className="page">
        <div className="page-head"><div className="page-title"><h1>{e.label}</h1></div>
          {e.description && <div className="page-sub muted"><Gloss text={e.description} /></div>}</div>
        <PluginView plugin={e.plugin} view={e.view} props={{ ns }} />
      </div>
    );
  }
  return <DeclaredList key={`${pluginId}/${entryId}@${ns}`} kind={e.kind} entry={e} />;
}

// usePluginRoute is the page of a plugin's route, or null.
export function pluginPageOf(hash) {
  const r = parsePluginRoute(hash);
  return r ? <EntryPage key={`${r.plugin}/${r.entry}`} pluginId={r.plugin} entryId={r.entry} /> : null;
}
