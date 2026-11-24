/**
 * A reader for core's one SSE stream (GET /api/events). Parses `id:` / `data:`
 * frames and comment frames, checks every event against the contract, and lets
 * a test await "an event matching this predicate within N ms".
 */
import { routes, type Chat, type Message, type ServerEvent, type Status } from '@bxs/contract';
import { report, type ContractChecker } from './contract-check.ts';
import { waitFor } from './wait.ts';

export interface Frame {
  /** The frame's `id:` line, or null when it had none. */
  id: string | null;
  event: ServerEvent;
  /** Position in `frames`, i.e. arrival order. */
  index: number;
  /** Date.now() on arrival. */
  at: number;
}

export interface StreamOptions {
  /** Passed as `?since=`. */
  since?: string | null;
  /** Passed as the `Last-Event-ID` header instead. */
  lastEventId?: string;
  headers?: Record<string, string>;
}

type EventOf<T extends ServerEvent['type']> = Extract<ServerEvent, { type: T }>;

export class EventStream {
  readonly frames: Frame[] = [];
  /** Comment frames (heartbeats), with arrival time. */
  readonly comments: Array<{ text: string; at: number }> = [];
  closed = false;
  /** Set if the HTTP exchange itself failed or the stream broke. */
  failure: unknown = null;
  private readonly abort = new AbortController();

  private constructor(
    readonly status: number,
    readonly headers: Headers,
    private readonly check: ContractChecker,
  ) {}

  static async open(base: string, check: ContractChecker, opts: StreamOptions = {}): Promise<EventStream> {
    const headers: Record<string, string> = { accept: 'text/event-stream', ...opts.headers };
    if (opts.lastEventId !== undefined) headers['last-event-id'] = opts.lastEventId;
    const abort = new AbortController();
    const res = await fetch(base + routes.events(opts.since), { headers, signal: abort.signal });
    const stream = new EventStream(res.status, res.headers, check);
    stream.abort.signal.addEventListener('abort', () => abort.abort());
    for (const name of res.headers.keys()) {
      if (name.toLowerCase().startsWith('access-control-')) report(`GET /api/events: response carries ${name} (core must never send CORS headers)`);
    }
    if (res.status !== 200 || !res.body) {
      stream.closed = true;
      await res.body?.cancel().catch(() => {});
      return stream;
    }
    void stream.pump(res.body);
    return stream;
  }

  private async pump(body: ReadableStream<Uint8Array>): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for await (const chunk of body) {
        buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, '\n');
        let end: number;
        while ((end = buffer.indexOf('\n\n')) !== -1) {
          this.block(buffer.slice(0, end));
          buffer = buffer.slice(end + 2);
        }
      }
    } catch (err) {
      if (!this.abort.signal.aborted) this.failure = err;
    } finally {
      this.closed = true;
    }
  }

  private block(text: string): void {
    const at = Date.now();
    let id: string | null = null;
    const data: string[] = [];
    for (const line of text.split('\n')) {
      if (line.startsWith(':')) {
        this.comments.push({ text: line.slice(1).trim(), at });
        continue;
      }
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'id') id = value;
      else if (field === 'data') data.push(value);
      else if (field === 'event') report(`SSE: frame uses an "event:" field (${value}); the contract says none is used`);
    }
    if (data.length === 0) return;
    let event: ServerEvent;
    try {
      event = JSON.parse(data.join('\n')) as ServerEvent;
    } catch {
      report(`SSE: frame data is not JSON: ${data.join('\n').slice(0, 120)}`);
      return;
    }
    const index = this.frames.length;
    this.check.event(event, `SSE frame #${index} (${String(event?.type)})`);
    this.frames.push({ id, event, index, at });
  }

  /** Resolves with the Status of the `hello` frame, which must be the first frame. */
  async hello(timeoutMs = 5000): Promise<Status> {
    const first = await waitFor('the first SSE frame', () => this.frames[0], { timeoutMs });
    if (first.event.type !== 'hello') throw new Error(`first SSE frame is ${first.event.type}, expected hello`);
    return first.event.status;
  }

  /** Remember "now" in the stream; pass it as `since` to only look at later frames. */
  mark(): number {
    return this.frames.length;
  }

  /** The first frame at or after `since` whose event satisfies `pred`. */
  waitFor(what: string, pred: (event: ServerEvent, frame: Frame) => boolean, opts: { since?: number; timeoutMs?: number } = {}): Promise<Frame> {
    const { since = 0, timeoutMs = 5000 } = opts;
    return waitFor(`SSE event: ${what}`, () => this.frames.slice(since).find((f) => pred(f.event, f)), { timeoutMs, intervalMs: 10 });
  }

  /** message.upserted for that chat whose message satisfies `pred`. */
  async message(what: string, chatId: string, pred: (m: Message) => boolean, opts: { since?: number; timeoutMs?: number } = {}): Promise<Frame & { event: EventOf<'message.upserted'> }> {
    const frame = await this.waitFor(what, (e) => e.type === 'message.upserted' && e.message.chatId === chatId && pred(e.message), opts);
    return frame as Frame & { event: EventOf<'message.upserted'> };
  }

  /** chat.upserted for that chat whose chat satisfies `pred`. */
  async chat(what: string, chatId: string, pred: (c: Chat) => boolean, opts: { since?: number; timeoutMs?: number } = {}): Promise<Frame & { event: EventOf<'chat.upserted'> }> {
    const frame = await this.waitFor(what, (e) => e.type === 'chat.upserted' && e.chat.id === chatId && pred(e.chat), opts);
    return frame as Frame & { event: EventOf<'chat.upserted'> };
  }

  /** Every event of one type received at or after `since`. */
  ofType<T extends ServerEvent['type']>(type: T, since = 0): Array<EventOf<T>> {
    return this.frames
      .slice(since)
      .map((f) => f.event)
      .filter((e): e is EventOf<T> => e.type === type);
  }

  /** Frames whose event carries a `seq` (everything but hello). */
  sequenced(since = 0): Array<Frame & { event: Exclude<ServerEvent, { type: 'hello' }> }> {
    return this.frames.slice(since).filter((f): f is Frame & { event: Exclude<ServerEvent, { type: 'hello' }> } => f.event.type !== 'hello');
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
  }
}
