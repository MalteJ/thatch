// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// fuzzy matches a query against a text, as a command palette does: the
// query's characters in order, not necessarily side by side. A match
// scores higher where its characters follow one another, start words
// ("dep" in "Deployments", "rs" in "ReplicaSets"), and start the text;
// lower for gaps and for long texts. null when it does not match.
// hits are the indices of the matched characters, to mark them.

const SEP = /[\s\-_./:]/;

const startsWord = (text, i) => i === 0 || SEP.test(text[i - 1])
  || (/[a-z0-9]/.test(text[i - 1]) && /[A-Z]/.test(text[i]));

export function fuzzy(query, text) {
  const q = String(query || '').trim().toLowerCase().replace(/\s+/g, ' ');
  const t = String(text || '');
  if (!q) return { score: 0, hits: [] };
  const low = t.toLowerCase();

  // A plain substring is the best kind of match: take its best place.
  const at = low.indexOf(q);
  if (at >= 0) {
    let best = at;
    for (let i = at; i >= 0; i = low.indexOf(q, i + 1)) if (startsWord(t, i)) { best = i; break; }
    // inside a word, a substring is worth less than an acronym's word starts
    const score = (startsWord(t, best) ? 100 + (best === 0 ? 40 : 0) : 40) + q.length * 10 - t.length * 0.2;
    return { score, hits: Array.from({ length: q.length }, (_, k) => best + k) };
  }

  // Else the characters in order, preferring word starts.
  const hits = [];
  let score = 0;
  let from = 0;
  for (let k = 0; k < q.length; k++) {
    const c = q[k];
    if (c === ' ') continue;
    let i = -1;
    // a word start ahead, if there is one before the next plain match ends
    // the run; else the next plain match
    const next = low.indexOf(c, from);
    if (next < 0) return null;
    i = next;
    const prev = hits.length ? hits[hits.length - 1] : -2;
    if (i !== prev + 1) {
      for (let j = next; j < low.length; j++) if (low[j] === c && startsWord(t, j)) { i = j; break; }
    }
    if (i !== prev + 1 && hits.length) score -= Math.min(i - prev - 1, 10);
    score += i === prev + 1 ? 8 : startsWord(t, i) ? 10 : 1;
    if (i === 0) score += 8;
    hits.push(i);
    from = i + 1;
  }
  // every character at a word start: an acronym, as "rs" for ReplicaSets
  if (hits.length > 1 && hits.every((i) => startsWord(t, i))) score += 40;
  return { score: score - t.length * 0.2, hits };
}

// rank sorts items by their best match among keys(item), best first, and
// drops those that do not match. Each comes back as { item, score, hits,
// key } (hits are for the first key, the label, when it matched there).
export function rank(query, items, keys = (x) => [x.label]) {
  const out = [];
  for (const item of items) {
    const ks = keys(item).filter(Boolean);
    let best = null;
    ks.forEach((k, n) => {
      const m = fuzzy(query, k);
      if (m && (!best || m.score - n * 15 > best.score)) best = { item, score: m.score - n * 15, hits: n === 0 ? m.hits : [], key: n };
    });
    if (best) out.push(best);
  }
  return out.sort((a, b) => b.score - a.score);
}
