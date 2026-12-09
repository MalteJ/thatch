// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The window in the browser: the same App as the desktop's, behind the
// account, which signs in, unlocks, and answers the mails' links.

import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../App.jsx';
import { Crash } from '../Crash.jsx';
import { onTheme, initTheme } from '../theme.js';
import { AccountGate } from '../views/Account.jsx';
import '../styles.css';

const THEME_COLOR = { dark: '#0b0d11', light: '#f4f5f7' };

// themeColor gives the browser's bar (and the installed app's) the
// window's chrome colour.
function themeColor(theme) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', THEME_COLOR[theme] || THEME_COLOR.dark);
}

export function start() {
  onTheme((_, theme) => themeColor(theme));
  initTheme(null);
  themeColor(document.documentElement.dataset.theme);
  createRoot(document.getElementById('root')).render(
    <Crash where="Thatch's window"><AccountGate><App /></AccountGate></Crash>,
  );
}
