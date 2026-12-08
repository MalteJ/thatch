// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React, { useEffect, useState } from 'react';
import { thatch } from './bridge.js';
import { UpdateNote } from './components.jsx';
import { Start } from './views/Start.jsx';
import { ContextApp } from './views/ContextApp.jsx';

// The window is the start window, which lists the kubeconfigs' contexts,
// or a context's window, connected to its cluster (docs/bridge.md).
export function App() {
  const [win, setWin] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    thatch.window().then(setWin, (e) => setErr(String(e && e.message || e)));
  }, []);
  if (err) return <div className="login"><p className="error">{err}</p></div>;
  if (!win) return null;
  return (
    <>
      {win.context ? <ContextApp context={win.context} /> : <Start />}
      <UpdateNote />
    </>
  );
}
