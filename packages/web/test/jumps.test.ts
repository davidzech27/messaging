import { describe, expect, test } from 'bun:test';
import { jumpList } from '../src/jumps.ts';

interface Place {
  chat: string;
  spot: string;
  /** Something was done here (a send, a reaction), as opposed to merely resting here. */
  action: boolean;
}
const rest = (chat: string, spot = 'row'): Place => ({ chat, spot, action: false });
const did = (chat: string, spot: string): Place => ({ chat, spot, action: true });

/** The app's rule: one entry per exact spot, and one resting place per chat. */
function absorb(incoming: Place, existing: Place): Place | null {
  if (incoming.chat !== existing.chat) return null;
  if (incoming.spot === existing.spot) return { ...incoming, action: incoming.action || existing.action };
  return !incoming.action && !existing.action ? incoming : null;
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
  test('with nowhere to stand, back still works and nothing is remembered', () => {
    const j = list();
    j.push(rest('a'));
    expect(j.back(null)?.chat).toBe('a');
    expect(j.forward(null)).toBeNull();
  });
});
