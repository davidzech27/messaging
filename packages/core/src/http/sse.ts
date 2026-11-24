import type { ServerEvent } from '@bxs/contract';
import type { Core } from '../core.ts';

const HEARTBEAT_MS = 10_000;
/** A client this far behind is cut loose; it reconnects with `since` and replays. */
const MAX_BACKLOG = 5000;

function parseSince(value: string, epoch: string): number | null {
  const dot = value.lastIndexOf('.');
  if (dot <= 0 || value.slice(0, dot) !== epoch) return null;
  const digits = value.slice(dot + 1);
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

export class EventStreams {
  private open = new Set<() => void>();

  constructor(private core: Core) {}

  closeAll(): void {
    for (const close of [...this.open]) close();
  }

  /** hello, then either the missed events or a reset, then live events. All frames carry `id: <epoch>.<seq>`. */
  respond(request: Request, url: URL): Response {
    const hub = this.core.store.events;
    const since = url.searchParams.get('since') ?? request.headers.get('last-event-id');
    const encoder = new TextEncoder();
    let close = () => {};
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        const write = (text: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(text));
            if ((controller.desiredSize ?? 0) < -MAX_BACKLOG) close();
          } catch {
            close();
          }
        };
        const frame = (seq: number, event: ServerEvent) => write(`id: ${hub.epoch}.${seq}\ndata: ${JSON.stringify(event)}\n\n`);

        // Nothing below awaits, so no event can fall between the hello snapshot and the subscription.
        const status = this.core.status();
        frame(status.seq, { type: 'hello', status });
        if (since) {
          const from = parseSince(since, hub.epoch);
          const missed = from === null ? null : hub.replayAfter(from);
          if (missed) for (const event of missed) frame(event.seq, event);
          else frame(status.seq, { type: 'reset', seq: status.seq });
        }
        const unsubscribe = hub.subscribe((event) => frame(event.seq, event));
        const heartbeat = setInterval(() => write(': hb\n\n'), HEARTBEAT_MS);
        close = () => {
          if (closed) return;
          closed = true;
          unsubscribe();
          clearInterval(heartbeat);
          this.open.delete(close);
          try {
            controller.close();
          } catch {
            /* already closed by the client */
          }
        };
        this.open.add(close);
        request.signal.addEventListener('abort', close);
      },
      cancel: () => close(),
    });
    return new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' },
    });
  }
}
