/**
 * Joins the cells to Solid. Each cell gets a version signal: reading the cell in
 * JSX, a memo or an effect's compute subscribes to it, and a change to the cell bumps it.
 *
 * Solid 2 applies signal writes at the next microtask, so a signal read right after
 * a write still returns the old value. Logic never reads these signals for a value;
 * it reads the cell, which is always current. The signal only says "look again".
 */
import { createSignal, runWithOwner, type Accessor } from 'solid-js';
import { trackReads, type Cell } from '../cell.ts';

const versions = new WeakMap<Cell<unknown>, Accessor<number>>();

trackReads((cell) => {
  let version = versions.get(cell);
  if (!version) {
    // Created outside whichever component happens to read the cell first, so it outlives it.
    const [read, write] = runWithOwner(null, () => createSignal(0));
    cell.watch(() => write((n) => n + 1));
    versions.set(cell, (version = read));
  }
  version();
});
