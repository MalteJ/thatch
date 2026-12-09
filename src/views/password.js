// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

// strength estimates a new password's strength in the client (thatch-backend
// docs/concept.md, Sign-up): roughly the bits a guesser must try, from its
// length and kinds of characters, less what makes it guessable: repeats,
// runs (abc, 123, qwerty), common words, the address's own parts. It is a
// hint for the person, not a rule; the rule is 12 characters at least.

export const MIN_LENGTH = 12;

const COMMON = ['password', 'passwort', 'qwerty', 'qwertz', 'azerty', 'letmein', 'welcome', 'admin', 'thatch', 'kubernetes', 'kubectl',
  'secret', 'dragon', 'monkey', 'master', 'login', 'iloveyou', 'sunshine', 'football', 'baseball', 'princess', 'summer', 'winter',
  'hallo', 'geheim', 'changeme', 'default', 'test', 'cluster'];
const RUNS = ['abcdefghijklmnopqrstuvwxyz', '01234567890', 'qwertyuiopasdfghjklzxcvbnm', 'qwertzuiopasdfghjklyxcvbnm', 'azertyuiopqsdfghjklmwxcvbn'];

const chars = (pw) => [...pw];

// guessable is the share of the password (0..1) made of repeats, runs,
// common words and the address's parts.
function guessable(pw, email) {
  const lower = pw.toLowerCase();
  const mark = new Array(chars(lower).length).fill(false);
  const s = chars(lower);
  const hit = (i, n) => { for (let j = i; j < i + n && j < mark.length; j++) mark[j] = true; };
  // the same character three times or more
  for (let i = 0; i + 2 < s.length; i++) if (s[i] === s[i + 1] && s[i] === s[i + 2]) hit(i, 3);
  // runs of four, forwards or backwards
  for (const run of RUNS) {
    const back = [...run].reverse().join('');
    for (let i = 0; i + 4 <= s.length; i++) {
      const w = s.slice(i, i + 4).join('');
      if (run.includes(w) || back.includes(w)) hit(i, 4);
    }
  }
  const words = [...COMMON];
  if (email) for (const part of String(email).toLowerCase().split(/[@._+-]/)) if (part.length >= 3) words.push(part);
  for (const w of words) {
    let i = lower.indexOf(w);
    while (i >= 0) { hit(chars(lower.slice(0, i)).length, chars(w).length); i = lower.indexOf(w, i + 1); }
  }
  // a whole that is one chunk said twice (abcabc)
  const half = s.length / 2;
  if (Number.isInteger(half) && half >= 3 && s.slice(0, half).join('') === s.slice(half).join('')) return 1;
  return mark.length ? mark.filter(Boolean).length / mark.length : 0;
}

// strength is { score: 0..4, label, bits }: 0 too short, 1 weak, 2 fair,
// 3 good, 4 strong.
export function strength(pw, email = '') {
  const p = String(pw || '');
  const n = chars(p).length;
  if (n < MIN_LENGTH) return { score: 0, label: n ? `${MIN_LENGTH - n} more character${MIN_LENGTH - n === 1 ? '' : 's'}` : '', bits: 0 };
  let pool = 0;
  if (/[a-z]/.test(p)) pool += 26;
  if (/[A-Z]/.test(p)) pool += 26;
  if (/[0-9]/.test(p)) pool += 10;
  if (/[^A-Za-z0-9 ]/.test(p)) pool += 33;
  else if (p.includes(' ')) pool += 1;
  if (/[^\x00-\x7f]/.test(p)) pool += 40;
  const distinct = new Set(chars(p)).size;
  const per = Math.log2(Math.max(pool, 2));
  // Characters that only make the password guessable count for a fifth.
  const g = guessable(p, email);
  let bits = Math.round(per * Math.min(n, distinct * 2) * (1 - 0.8 * g));
  // A passphrase of plain words is guessed word by word: some 15 bits each.
  const words = p.trim().split(/[ \-_.]+/);
  if (words.length > 1 && words.every((w) => /^[A-Za-z]+$/.test(w))) bits = Math.min(bits, words.length * 15);
  const score = bits < 45 ? 1 : bits < 60 ? 2 : bits < 80 ? 3 : 4;
  return { score, label: ['', 'weak', 'fair', 'good', 'strong'][score], bits };
}
