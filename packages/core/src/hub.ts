import type { ServerEvent } from '@bxs/contract';

export type SequencedEvent = Exclude<ServerEvent, { type: 'hello' }>;
type Listener = (event: SequencedEvent) => void;

/** In-memory fan-out of committed events with a replay ring. A new epoch per process. */
export class EventHub {
  readonly epoch = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  private ring: SequencedEvent[] = [];
  private listeners = new Set<Listener>();
  /** Events with seq <= this are gone (older epoch, or evicted). */
  private evictedThrough: number;
  private highest: number;

  constructor(
    startSeq: number,
    private capacity = 5000,
  ) {
    this.evictedThrough = startSeq;
    this.highest = startSeq;
  }

  publish(events: SequencedEvent[]): void {
    for (const event of events) {
      this.ring.push(event);
      this.highest = event.seq;
      if (this.ring.length > this.capacity) this.evictedThrough = (this.ring.shift() as SequencedEvent).seq;
    }
    for (const event of events) for (const listener of this.listeners) listener(event);
  }

  /** Events after `seq`, or null when they can no longer be replayed in full. */
  replayAfter(seq: number): SequencedEvent[] | null {
    if (!Number.isInteger(seq) || seq < this.evictedThrough || seq > this.highest) return null;
    return this.ring.filter((event) => event.seq > seq);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
