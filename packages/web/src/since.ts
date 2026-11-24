import type { Status } from '@bxs/contract';

/**
 * Bookkeeping for the stream's `since=<epoch>.<seq>`: the last event applied.
 *
 * A first connection has applied nothing, but its snapshots are fetched after
 * `hello`, so they cover everything up to `hello.status.seq`; that is the baseline.
 * A resumed connection keeps its old position until replayed events (or `reset`)
 * move it, so a drop between `hello` and the replay loses nothing.
 */
export function createCursor() {
  let epoch = '';
  let since: string | null = null;
  return {
    /** What to pass when (re)connecting. null only before the first `hello`. */
    get since(): string | null {
      return since;
    },
    /** `resumed`: this connection was opened with a `since`. */
    hello(status: Status, resumed: boolean): void {
      epoch = status.epoch;
      if (!resumed) since = `${epoch}.${status.seq}`;
    },
    applied(seq: number): void {
      since = `${epoch}.${seq}`;
    },
  };
}
