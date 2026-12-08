// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// A plugin's view may copy text (clipboard.writeText, Thatch 0.4): its
// frame is sandboxed and has no clipboard of its own, so the window writes
// it, only on a click or a key in that frame. A click in a frame is the
// window's user activation too (HTML's user activation: it is given to the
// frame's ancestors), and it focuses the frame's element in the window:
// the window takes both as the frame's click. A hidden frame (values,
// steps) cannot copy.

export const MAX_COPY = 1024 * 1024;

// mayCopy says why a frame may not copy now, or ''.
export function mayCopy({ frameEl, doc, activation }) {
  if (!frameEl || frameEl.getAttribute('aria-hidden') === 'true') return 'only a view of the plugin can copy';
  if (doc.activeElement !== frameEl) return 'it copies only on a click in its view';
  if (activation && !activation.isActive) return 'it copies only on a click in its view';
  return '';
}

// writeText writes a frame's text to the clipboard, or throws why not.
export async function writeText(frameWindow, text, win = window) {
  if (typeof text !== 'string') throw new Error('clipboard.writeText takes a text');
  if (text.length > MAX_COPY) throw new Error('the text is too long to copy');
  const doc = win.document;
  const frameEl = [...doc.querySelectorAll('iframe')].find((f) => f.contentWindow === frameWindow) || null;
  const why = mayCopy({ frameEl, doc, activation: win.navigator.userActivation });
  if (why) throw new Error(why);
  try {
    await win.navigator.clipboard.writeText(text);
  } catch {
    // WebKit without the async clipboard: the old way, still in the gesture
    const t = doc.createElement('textarea');
    t.value = text;
    t.setAttribute('readonly', '');
    Object.assign(t.style, { position: 'fixed', top: '-1000px', opacity: '0' });
    doc.body.appendChild(t);
    t.select();
    const ok = doc.execCommand && doc.execCommand('copy');
    t.remove();
    frameEl.focus();
    if (!ok) throw new Error('the clipboard cannot be written');
  }
  return true;
}
