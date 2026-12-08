// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import { Crash } from './Crash.jsx';
import { thatch } from './bridge.js';
import { initTheme } from './theme.js';
import './styles.css';

// The theme before the first render, and the native title bar with it.
initTheme(thatch.setTheme ? (t) => thatch.setTheme(t) : null);

createRoot(document.getElementById('root')).render(<Crash where="Thatch's window"><App /></Crash>);
