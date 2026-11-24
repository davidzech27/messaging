import { describe, expect, test } from 'bun:test';
import { jumpList } from '../src/jumps.ts';

const loc = (chatId: string, at = '') => ({ chatId, at });

describe('jumpList', () => {
  test('back from the tip remembers here, so forward returns', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    j.push(loc('a', 'box'));
    expect(j.back(loc('b'))).toEqual(loc('a', 'box'));
    expect(j.forward(loc('a', 'box'))).toEqual(loc('b'));
    expect(j.forward(loc('b'))).toBeNull();
  });
  test('nothing to go back to', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    expect(j.back(loc('a'))).toBeNull();
    expect(j.forward(loc('a'))).toBeNull();
  });
  test('walks back through several, oldest last, then stops', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    j.push(loc('a'));
    j.push(loc('b'));
    expect(j.back(loc('c'))?.chatId).toBe('b');
    expect(j.back(loc('b'))?.chatId).toBe('a');
    expect(j.back(loc('a'))).toBeNull();
    expect(j.forward(loc('a'))?.chatId).toBe('b');
    expect(j.forward(loc('b'))?.chatId).toBe('c');
  });
  test('one entry per chat: the newer place replaces the older', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    j.push(loc('a', 'message 1'));
    j.push(loc('b'));
    j.push(loc('a', 'message 2'));
    expect(j.back(loc('c'))).toEqual(loc('a', 'message 2'));
    expect(j.back(loc('a', 'message 2'))?.chatId).toBe('b');
    expect(j.back(loc('b'))).toBeNull();
  });
  test('back from the tip in a chat that already has an entry does not revisit it', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    j.push(loc('a'));
    j.push(loc('b'));
    expect(j.back(loc('a', 'now'))?.chatId).toBe('b');
    expect(j.forward(loc('b'))).toEqual(loc('a', 'now'));
  });
  test('where you stand is kept current while moving through the list', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    j.push(loc('a'));
    j.push(loc('b', 'old'));
    expect(j.back(loc('c'))?.chatId).toBe('b');
    expect(j.back(loc('b', 'new'))?.chatId).toBe('a');
    expect(j.forward(loc('a'))).toEqual(loc('b', 'new'));
  });
  test('a new jump from the middle goes to the tip', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    j.push(loc('a'));
    j.push(loc('b'));
    j.back(loc('c'));
    j.push(loc('b', 'left again'));
    expect(j.forward(loc('d'))).toBeNull();
    expect(j.back(loc('d'))).toEqual(loc('b', 'left again'));
  });
  test('with nowhere to stand, back still works and nothing is remembered', () => {
    const j = jumpList<ReturnType<typeof loc>>();
    j.push(loc('a'));
    expect(j.back(null)?.chatId).toBe('a');
    expect(j.forward(null)).toBeNull();
  });
});
