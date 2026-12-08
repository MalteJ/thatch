// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// DiffView shows a change's diff (plugin-host/diff.js): the object's YAML
// before and after, the lines taken out and put in, the rest folded.

import React, { useMemo, useState } from 'react';
import { hunks } from '../../plugin-host/diff.js';
import { Icon } from '../../Icon.jsx';

export function DiffView({ diff: d, title, note }) {
  const [all, setAll] = useState(false);
  const shown = useMemo(() => (all ? d.lines : hunks(d.lines, 3)), [d, all]);
  const folds = shown.some((l) => l.fold);
  return (
    <section className="pane diff-pane">
      <div className="pane-toolbar">
        {title && <span className="mono small strong">{title}</span>}
        <span className="diff-count"><span className="diff-add">+{d.added}</span> <span className="diff-del">−{d.removed}</span></span>
        {note && <span className="muted small">{note}</span>}
        <span className="spacer" />
        {(folds || all) && <button type="button" className="ghost small" onClick={() => setAll(!all)}>
          <Icon name={all ? 'chevronRight' : 'chevronDown'} size={13} /> {all ? 'Changes only' : 'Whole object'}</button>}
      </div>
      <div className="code diff" role="table" aria-label="The change, line by line">
        {shown.map((l, i) => (l.fold
          ? <div key={i} className="dl fold" role="row"><span className="dl-n" /><span className="dl-n" /><span className="dl-op" /><span className="dl-t muted">⋯ {l.fold} unchanged line{l.fold === 1 ? '' : 's'}</span></div>
          : (
            <div key={i} className={'dl' + (l.op === '+' ? ' add' : l.op === '-' ? ' del' : '')} role="row">
              <span className="dl-n">{l.a || ''}</span><span className="dl-n">{l.b || ''}</span>
              <span className="dl-op">{l.op === ' ' ? '' : l.op === '-' ? '−' : '+'}</span>
              <span className="dl-t">{l.text}</span>
            </div>
          )))}
        {!d.lines.length && <div className="dl"><span className="dl-t muted">Nothing.</span></div>}
      </div>
    </section>
  );
}
