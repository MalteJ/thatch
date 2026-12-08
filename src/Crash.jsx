// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// Crash catches what a part of the window throws while it renders, so that
// one broken view shows its error instead of taking the whole window down.
// With onClose (a dialog), it offers to close that part; at the root, to
// try again or to reload the window.

import React from 'react';
import { Icon } from './Icon.jsx';

export class Crash extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error(`Thatch: ${this.props.where || 'the window'} failed to render`, error, info && info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { where = 'This part of the window', onClose } = this.props;
    const close = () => { this.setState({ error: null }); onClose(); };
    const box = (
      <div className="crash" role="alert">
        <h2><Icon name="alert" size={16} /> {where} stopped working</h2>
        <p>Thatch ran into an error it did not expect. Nothing was changed in the cluster.</p>
        <pre className="crash-error mono small">{String((error && error.message) || error)}</pre>
        {error && error.stack && (
          <details className="small muted"><summary>Details for a bug report</summary><pre className="mono">{error.stack}</pre></details>
        )}
        <div className="crash-actions">
          {onClose
            ? <button className="primary" onClick={close}><Icon name="x" size={13} /> Close</button>
            : <button className="primary" onClick={() => this.setState({ error: null })}>Try again</button>}
          <button onClick={() => location.reload()}>Reload the window</button>
        </div>
      </div>
    );
    return onClose ? <div className="dialog-back crash-back">{box}</div> : <div className="crash-page">{box}</div>;
  }
}
