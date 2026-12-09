// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// The server's HTTP API (thatch-backend docs/spec.md §3), as the browser
// calls it: same origin, the session cookie, and the header X-Thatch on
// every request (the server's CSRF check). Errors are
// { error, message }; ApiError carries both, and never a body that was
// sent.

export class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const WORDS = {
  0: 'The server cannot be reached.',
  401: 'You are not signed in.',
  403: 'This is not allowed.',
  404: 'Not found.',
  409: 'It changed elsewhere.',
  429: 'Too many attempts. Wait a moment and try again.',
};

// api makes one request to the server's API and returns its JSON (null for
// 204), or throws an ApiError.
export async function api(method, path, body, { signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body === undefined ? { 'X-Thatch': '1' } : { 'X-Thatch': '1', 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, 'network', WORDS[0]);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = null; }
  }
  if (res.ok) return data;
  const retry = Number(res.headers.get('Retry-After'));
  let message = (data && typeof data.message === 'string' && data.message) || WORDS[res.status] || `The server answered ${res.status}.`;
  if (res.status === 429 && Number.isFinite(retry) && retry > 0) message += ` (in ${retry < 120 ? `${retry} s` : `${Math.ceil(retry / 60)} min`})`;
  throw new ApiError(res.status, (data && data.error) || 'http', message, { data, retryAfter: Number.isFinite(retry) ? retry : null });
}
