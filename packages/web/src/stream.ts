import { routes } from '@bxs/contract';
import type { ServerEvent, Status } from '@bxs/contract';
import { createCursor } from './since.ts';

export type SequencedEvent = Exclude<ServerEvent, { type: 'hello' }>;

export interface StreamHandlers {
  /** `fresh`: a first connection, nothing will be replayed. Fetch snapshots now. */
  hello(status: Status, fresh: boolean): void;
  event(ev: SequencedEvent): void;
  down(): void;
}

const BACKOFF_MS = [250, 500, 1000, 2000, 5000];

/** CONTRACT §2 stream lifecycle. Runs for the life of the page. */
export function openStream(handlers: StreamHandlers): void {
  const cursor = createCursor();
  let attempt = 0;

  const connect = (): void => {
    const resumed = cursor.since !== null;
    const es = new EventSource(routes.events(cursor.since));
    es.onmessage = (frame: MessageEvent<string>) => {
      const ev = JSON.parse(frame.data) as ServerEvent;
      if (ev.type === 'hello') {
        attempt = 0;
        cursor.hello(ev.status, resumed);
        handlers.hello(ev.status, !resumed);
      } else {
        handlers.event(ev);
        cursor.applied(ev.seq);
      }
    };
    // EventSource would retry on its own, but with a stale URL; reconnect with our `since`.
    es.onerror = () => {
      es.close();
      handlers.down();
      setTimeout(connect, BACKOFF_MS[Math.min(attempt++, BACKOFF_MS.length - 1)]);
    };
  };
  connect();
}
