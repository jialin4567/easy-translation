import { describe, expect, it } from 'vitest';
import {
  BUILTIN_PROPER_NOUNS,
  getBuiltinProperNouns,
  getProperNounStats,
  PROPER_NOUN_BLACKLIST,
  PROPER_NOUN_LANGS,
} from '@/modules/cleaner/properNouns';

const SINGLE_WORD = /^[A-Za-z]+$/;

describe('properNouns - data integrity', () => {
  it('has zero duplicate canonical entries (case-insensitive)', () => {
    const seen = new Set<string>();
    for (const entry of BUILTIN_PROPER_NOUNS) {
      const key = entry.canonical.toLowerCase();
      expect(seen.has(key), `duplicate entry: ${entry.canonical}`).toBe(false);
      seen.add(key);
    }
  });

  it('keeps every single-word entry out of the ambiguity blacklist', () => {
    for (const entry of BUILTIN_PROPER_NOUNS) {
      if (!SINGLE_WORD.test(entry.canonical)) continue;
      expect(
        PROPER_NOUN_BLACKLIST.has(entry.canonical.toLowerCase()),
        `blacklisted single word in dictionary: ${entry.canonical}`,
      ).toBe(false);
    }
  });

  it('preserves the original core words', () => {
    const core = BUILTIN_PROPER_NOUNS.filter((entry) => entry.lang === 'core').map(
      (entry) => entry.canonical,
    );
    for (const word of [
      "I'm",
      'I',
      'OK',
      'TV',
      'NASA',
      '4K',
      'Monday',
      'January',
      'English',
      "Valentine's Day",
      'Mr.',
      'a.m.',
    ]) {
      expect(core).toContain(word);
    }
  });

  it('contains the representative multi-word names from all languages', () => {
    const canonicals = new Set(BUILTIN_PROPER_NOUNS.map((entry) => entry.canonical));
    for (const name of [
      'Central Park',
      'White House',
      'Mount Fuji',
      'Han River',
      'Jeju Island',
      'Studio Ghibli',
      'Min-jun',
    ]) {
      expect(canonicals.has(name), `missing ${name}`).toBe(true);
    }
  });

  it('exposes consistent stats and language filtering', () => {
    const stats = getProperNounStats();
    expect(stats.total).toBe(BUILTIN_PROPER_NOUNS.length);
    expect(stats.byLang.core + stats.byLang.en + stats.byLang.ja + stats.byLang.ko).toBe(
      stats.total,
    );
    expect(stats.blacklistCount).toBe(PROPER_NOUN_BLACKLIST.size);
    expect(stats.byLang.en).toBeGreaterThanOrEqual(200);
    expect(stats.byLang.ja).toBeGreaterThanOrEqual(100);
    expect(stats.byLang.ko).toBeGreaterThanOrEqual(80);

    expect(getBuiltinProperNouns(['core']).every((entry) => entry.lang === 'core')).toBe(true);
    expect(
      getBuiltinProperNouns(['core', 'ja']).some((entry) => entry.lang === 'ko'),
    ).toBe(false);
    expect(getBuiltinProperNouns(PROPER_NOUN_LANGS)).toHaveLength(stats.total);
  });
});
