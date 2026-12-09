// SPDX-FileCopyrightText: Malte Janduda
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { strength } from './password.js';

describe('strength', () => {
  it('asks for 12 characters first', () => {
    expect(strength('').score).toBe(0);
    expect(strength('short').label).toBe('7 more characters');
    expect(strength('elevenchars').label).toBe('1 more character');
  });
  it('calls repeats, runs, common words and the address weak', () => {
    expect(strength('aaaaaaaaaaaa').score).toBe(1);
    expect(strength('abcdefghijkl').score).toBe(1);
    expect(strength('password1234').score).toBe(1);
    expect(strength('qwertyuiop12').score).toBe(1);
    expect(strength('malte.janduda1', 'malte.janduda@example.org').score).toBeLessThanOrEqual(1);
    expect(strength('horsehorse12horsehorse12').score).toBeLessThanOrEqual(2);
  });
  it('calls long mixed passwords strong', () => {
    expect(strength('correct horse battery staple').score).toBeGreaterThanOrEqual(3);
    expect(strength('V8#kq!Lz2@pW9xR4').score).toBe(4);
  });
  it('counts characters, not UTF-16 units', () => {
    expect(strength('ä'.repeat(11)).score).toBe(0);
    expect(strength('ünïcödé-pässwörd').score).toBeGreaterThanOrEqual(2);
  });
});

describe('passphrases', () => {
  it('counts plain words, not their letters', () => {
    expect(strength('orange tractor').score).toBe(1);
    expect(strength('correct horse battery staple').score).toBe(3);
    expect(strength('correct horse battery staple sunny lake').score).toBe(4);
  });
});
