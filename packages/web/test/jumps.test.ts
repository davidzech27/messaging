import { describe, expect, test } from 'bun:test';
import { jumpList } from '../src/jumps.ts';

interface Place {
  chat: string;
  spot: string;
  /** A stop of its own (an action, or where a J/K leap began), as opposed to merely resting here. */
  fixed: boolean;
}
const rest = (chat: string, spot = 'row'): Place => ({ chat, spot, fixed: false });
const did = (chat: string, spot: string): Place => ({ chat, spot, fixed: true });

/** The app's rule: one entry per exact spot; per chat, one resting place inside it and one for its row. */
function absorb(incoming: Place, existing: Place): Place | null {
  if (incoming.chat !== existing.chat) return null;
  if (incoming.spot === existing.spot) return { ...incoming, fixed: incoming.fixed || existing.fixed };
  const bothResting = !incoming.fixed && !existing.fixed;
  return bothResting && (incoming.spot === 'row') === (existing.spot === 'row') ? incoming : null;
}
const list = () => jumpList<Place>(absorb);

describe('jumpList', () => {
  test('back from the newest end remembers here, so forward returns', () => {
    const j = list();
    j.push(rest('a', 'box'));
    expect(j.back(rest('b'))).toEqual(rest('a', 'box'));
    expect(j.forward(rest('a', 'box'))).toEqual(rest('b'));
    expect(j.forward(rest('b'))).toBeNull();
  });
  test('nothing to go back to', () => {
    const j = list();
    expect(j.back(rest('a'))).toBeNull();
    expect(j.forward(rest('a'))).toBeNull();
  });
  test('walks back through several, oldest last, then stops', () => {
    const j = list();
    j.push(rest('a'));
    j.push(rest('b'));
    expect(j.back(rest('c'))?.chat).toBe('b');
    expect(j.back(rest('b'))?.chat).toBe('a');
    expect(j.back(rest('a'))).toBeNull();
    expect(j.forward(rest('a'))?.chat).toBe('b');
    expect(j.forward(rest('b'))?.chat).toBe('c');
  });
  test('one resting place per chat: the newer replaces the older', () => {
    const j = list();
    j.push(rest('a', 'message 1'));
    j.push(rest('b'));
    j.push(rest('a', 'message 2'));
    expect(j.back(rest('c'))).toEqual(rest('a', 'message 2'));
    expect(j.back(rest('a', 'message 2'))?.chat).toBe('b');
    expect(j.back(rest('b'))).toBeNull();
  });
  test('every action is its own stop, in order, within one chat', () => {
    const j = list();
    j.push(did('a', 'message 1'));
    j.push(did('a', 'message 9'));
    j.push(did('a', 'box'));
    // Still in the box where the last action happened: no wasted stop.
    expect(j.back(rest('a', 'box'))).toEqual(did('a', 'message 9'));
    expect(j.back(rest('a', 'message 9'))).toEqual(did('a', 'message 1'));
    expect(j.back(rest('a', 'message 1'))).toBeNull();
    expect(j.forward(rest('a', 'message 1'))).toEqual(did('a', 'message 9'));
    expect(j.forward(rest('a', 'message 9'))).toEqual(did('a', 'box'));
  });
  test('acting twice in one spot is one stop, moved to the newest end', () => {
    const j = list();
    j.push(did('a', 'box'));
    j.push(did('a', 'message 3'));
    j.push(did('a', 'box'));
    expect(j.back(rest('b'))).toEqual(did('a', 'box'));
    expect(j.back(rest('a', 'box'))).toEqual(did('a', 'message 3'));
    expect(j.back(rest('a', 'message 3'))).toBeNull();
  });
  test('resting on messages between actions adds no stops', () => {
    const j = list();
    j.push(did('a', 'message 1'));
    // Wandered to message 5 without doing anything, then left the chat.
    j.push(rest('a', 'message 5'));
    j.push(rest('a', 'message 7'));
    expect(j.back(rest('b'))).toEqual(rest('a', 'message 7'));
    expect(j.back(rest('a', 'message 7'))).toEqual(did('a', 'message 1'));
  });
  test('leaving from a spot where something was done keeps it an action stop', () => {
    const j = list();
    j.push(did('a', 'message 1'));
    j.push(rest('a', 'message 1'));
    j.push(rest('a', 'message 4'));
    expect(j.back(rest('b'))).toEqual(rest('a', 'message 4'));
    expect(j.back(rest('a', 'message 4'))).toEqual(did('a', 'message 1'));
  });
  test('where you stand is kept current while moving through the list', () => {
    const j = list();
    j.push(rest('a'));
    j.push(rest('b', 'old'));
    expect(j.back(rest('c'))?.chat).toBe('b');
    expect(j.back(rest('b', 'new'))?.chat).toBe('a');
    expect(j.forward(rest('a'))).toEqual(rest('b', 'new'));
  });
  test('a new jump from the middle goes to the newest end', () => {
    const j = list();
    j.push(rest('a'));
    j.push(rest('b'));
    j.back(rest('c'));
    j.push(rest('b', 'left again'));
    expect(j.forward(rest('d'))).toBeNull();
    expect(j.back(rest('d'))).toEqual(rest('b', 'left again'));
  });
  test('Esc to the chat row, then back: the row is its own place, so the message is one step away', () => {
    const j = list();
    j.push(rest('a', 'message 4'));
    expect(j.back(rest('a', 'row'))).toEqual(rest('a', 'message 4'));
    expect(j.forward(rest('a', 'message 4'))).toEqual(rest('a', 'row'));
  });
  test('a J/K leap: back to where it began, forward to where it ended', () => {
    const j = list();
    j.push(did('a', 'message 9'));
    expect(j.back(rest('a', 'message 2'))).toEqual(did('a', 'message 9'));
    expect(j.forward(rest('a', 'message 9'))).toEqual(rest('a', 'message 2'));
  });
  test('several leaps in one chat are several stops', () => {
    const j = list();
    j.push(did('a', 'message 9'));
    j.push(did('a', 'message 5'));
    expect(j.back(rest('a', 'message 1'))).toEqual(did('a', 'message 5'));
    expect(j.back(rest('a', 'message 5'))).toEqual(did('a', 'message 9'));
  });
  test('with nowhere to stand, back still works and nothing is remembered', () => {
    const j = list();
    j.push(rest('a'));
    expect(j.back(null)?.chat).toBe('a');
    expect(j.forward(null)).toBeNull();
  });
});
