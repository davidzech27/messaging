import { describe, expect, test } from 'bun:test';
import { createCursor } from '../src/since.ts';
import { status } from './fixtures.ts';

describe('SSE since', () => {
  test('nothing to pass before the first hello', () => {
    expect(createCursor().since).toBeNull();
  });
  test('a first hello sets the baseline: snapshots fetched after it cover everything up to its seq', () => {
    const cursor = createCursor();
    cursor.hello(status({ epoch: 'e1', seq: 41 }), false);
    expect(cursor.since).toBe('e1.41');
  });
  test('each applied event moves it', () => {
    const cursor = createCursor();
    cursor.hello(status({ epoch: 'e1', seq: 41 }), false);
    cursor.applied(42);
    cursor.applied(43);
    expect(cursor.since).toBe('e1.43');
  });
  test('a resumed hello does not move it: the replay has not been applied yet', () => {
    const cursor = createCursor();
    cursor.hello(status({ epoch: 'e1', seq: 41 }), false);
    cursor.applied(42);
    cursor.hello(status({ epoch: 'e1', seq: 50 }), true);
    expect(cursor.since).toBe('e1.42');
    cursor.applied(43);
    expect(cursor.since).toBe('e1.43');
  });
  test('after a restart the old position stands until reset arrives under the new epoch', () => {
    const cursor = createCursor();
    cursor.hello(status({ epoch: 'e1', seq: 41 }), false);
    cursor.applied(42);
    cursor.hello(status({ epoch: 'e2', seq: 7 }), true);
    expect(cursor.since).toBe('e1.42');
    cursor.applied(7);
    expect(cursor.since).toBe('e2.7');
  });
});
