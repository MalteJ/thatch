// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The object page's ways into the Claude Agent (ADR 0012): "Ask Claude
// about this", and, for a pod whose containers fail, "Why does it crash?".

import React, { useEffect } from 'react';
import { thatch } from '../../bridge.js';
import { Icon } from '../../Icon.jsx';
import { askClaude, crashing, questions, setSubject } from './dock.js';

export function AskButtons({ kind, obj }) {
  const uid = obj && obj.metadata && obj.metadata.uid;
  useEffect(() => {
    if (!uid) return undefined;
    setSubject({ kind, obj });
    return () => setSubject(null);
  }, [uid]); // eslint-disable-line react-hooks/exhaustive-deps
  // The browser has no Claude Agent: it runs in the desktop app.
  if (!obj || thatch.web) return null;
  return (
    <>
      {crashing(kind, obj) && (
        <button className="small" onClick={() => askClaude(questions.crash(kind, obj))} title="Ask the Claude Agent">
          <Icon name="message" size={13} /> Why does it crash?
        </button>
      )}
      <button className="small ghost" onClick={() => askClaude(questions.about(kind, obj))} title="Ask the Claude Agent about this object">
        <Icon name="message" size={13} /> Ask Claude about this
      </button>
    </>
  );
}
