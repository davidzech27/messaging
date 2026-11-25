import { describe, expect, test } from 'bun:test';
import { fuzzyMatch, fuzzyQuery } from './src/fuzzy.ts';

const marked = (query: string, text: string, options?: { initials?: boolean }): string | null => {
  const m = fuzzyMatch(query, text, options);
  if (!m) return null;
  let out = '';
  let at = 0;
  for (const [start, end] of m.ranges) {
    out += `${text.slice(at, start)}[${text.slice(start, end)}]`;
    at = end;
  }
  return out + text.slice(at);
};
const score = (query: string, text: string): number => fuzzyMatch(query, text)?.score ?? 0;

describe('fuzzyMatch', () => {
  test('a word, the start of a word, the inside of a word', () => {
    expect(marked('harbor', 'Dinner at the harbor on Friday?')).toBe('Dinner at the [harbor] on Friday?');
    expect(marked('harb', 'Dinner at the harbor')).toBe('Dinner at the [harb]or');
    expect(marked('arbor', 'the harbor')).toBe('the h[arbor]');
  });
  test('better matches score higher', () => {
    expect(score('harbor', 'harbor')).toBeGreaterThan(score('harbor', 'harbormaster'));
    expect(score('harb', 'harbor')).toBeGreaterThan(score('arbo', 'harbor'));
    expect(score('arbor', 'harbor')).toBeGreaterThan(score('harbr', 'harbor'));
    expect(score('harbr', 'harbor')).toBeGreaterThan(score('hrb', 'harbor'));
  });
  test('every word of the query must match; order does not matter', () => {
    expect(marked('friday dinner', 'Dinner at the harbor on Friday?')).toBe('[Dinner] at the harbor on [Friday]?');
    expect(fuzzyMatch('dinner zzzz', 'Dinner at the harbor')).toBeNull();
  });
  test('case and accents do not count, and the marks land on the original text', () => {
    expect(marked('amelie', 'Hi Amélie!')).toBe('Hi [Amélie]!');
    expect(marked('AMÉLIE', 'hi amelie')).toBe('hi [amelie]');
    expect(marked('שלום', 'אמר שלום לכולם')).toBe('אמר [שלום] לכולם');
  });
  test('a typo: one edit from five letters, two from nine; the first letter has to be right', () => {
    expect(marked('dinnr', 'Dinner soon')).toBe('[Dinner] soon');
    expect(marked('dinenr', 'Dinner soon')).toBe('[Dinner] soon');
    expect(marked('lindqivst', 'Mara Lindqvist')).toBe('Mara [Lindqvist]');
    expect(fuzzyMatch('thme', 'the them then')).toBeNull();
    expect(fuzzyMatch('rinner', 'Dinner')).toBeNull();
    expect(fuzzyMatch('dxnnxr', 'Dinner')).toBeNull();
  });
  test('a typo in a word still being typed', () => {
    expect(marked('lindqiv', 'Mara Lindqvist')).toBe('Mara [Lindqvi]st');
  });
  test('letters in order within one word, from three letters', () => {
    expect(marked('mra', 'Mara')).toBe('[Mara]');
    expect(marked('lndqvst', 'Lindqvist')).toBe('[Lindqvist]');
    expect(fuzzyMatch('mr', 'Mara')).toBeNull();
    expect(fuzzyMatch('mra', 'Margherita with anchovies')).toBeNull();
  });
  test('one letter only starts words', () => {
    expect(marked('m', 'Tom Mara')).toBe('Tom [M]ara');
    expect(fuzzyMatch('o', 'Tom')).toBeNull();
  });
  test('initials, for names', () => {
    expect(marked('ml', 'Mara Lindqvist', { initials: true })).toBe('[M]ara [L]indqvist');
    expect(marked('f4', 'Flat 4B', { initials: true })).toBe('[F]lat [4]B');
    expect(fuzzyMatch('ml', 'Mara Lindqvist')).toBeNull();
    // A real word wins over initials.
    expect(marked('ma', 'Mara Anders', { initials: true })).toBe('[Ma]ra Anders');
  });
  test('a query with no letters or digits is looked for as it is', () => {
    expect(marked('👍', 'thumbs 👍 up')).toBe('thumbs [👍] up');
    expect(fuzzyMatch('%', 'fifty percent')).toBeNull();
    expect(fuzzyMatch('   ', 'anything')).toBeNull();
  });
  test('everywhere the best match occurs is marked, and lesser matches are not', () => {
    expect(marked('the', 'the cat and the hat, they say')).toBe('[the] cat and [the] hat, they say');
    expect(marked('th', 'the cat and that hat')).toBe('[th]e cat and [th]at hat');
  });
  test('overlapping marks merge', () => {
    expect(marked('harb harbor', 'the harbor')).toBe('the [harbor]');
  });
  test('a prepared query gives the same answer', () => {
    expect(fuzzyMatch(fuzzyQuery('  Dinnr  '), 'Dinner')).toEqual(fuzzyMatch('dinnr', 'Dinner'));
  });
});
