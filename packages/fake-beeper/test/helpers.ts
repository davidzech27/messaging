/** Shared helpers for the fake's own tests: the REAL SDK client, a raw WebSocket, the control API. */
import BeeperDesktop from '@beeper/desktop-api';
import { startFakeBeeper, type Call, type Config, type DomainEvent, type FakeBeeper, type InboundRequest, type SeedName, type ServerFrame, type StateDump } from '../src/index.ts';

export type Message = BeeperDesktop.Message;
export type Chat = BeeperDesktop.Chat;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(10);
  }
}

export interface Rig {
  fake: FakeBeeper;
  /** The official SDK client, no retries so failures surface at once. */
  client: BeeperDesktop;
  control: Control;
  ws(opts?: { token?: string; subscribe?: string[] | false }): Promise<WsClient>;
  stop(): Promise<void>;
}

export async function startRig(seed: SeedName = 'default'): Promise<Rig> {
  const fake = await startFakeBeeper({ port: 0, token: 'test-token', seed });
  const client = new BeeperDesktop({ baseURL: fake.url, accessToken: fake.token, maxRetries: 0, logLevel: 'off' });
  const sockets: WsClient[] = [];
  return {
    fake,
    client,
    control: new Control(fake.url),
    ws: async (opts) => {
      const ws = await WsClient.open(fake.url, opts?.token ?? fake.token, opts?.subscribe ?? ['*']);
      sockets.push(ws);
      return ws;
    },
    stop: async () => {
      for (const s of sockets) s.close();
      await fake.stop();
    },
  };
}

export class Control {
  constructor(private readonly base: string) {}

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.base}/__control${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    if (!res.ok) throw new Error(`control ${method} ${path} → ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  calls = async (): Promise<Call[]> => (await this.req<{ calls: Call[] }>('GET', '/calls')).calls;
  mutating = async (): Promise<Call[]> => (await this.req<{ calls: Call[] }>('GET', '/calls?mutating=1')).calls;
  clearCalls = () => this.req<object>('POST', '/calls/clear', {});
  reset = (seed?: SeedName) => this.req<object>('POST', '/reset', seed ? { seed } : {});
  inbound = (body: InboundRequest) => this.req<Message>('POST', '/inbound', body);
  config = (patch: Partial<Config>) => this.req<Config>('POST', '/config', patch);
  state = () => this.req<StateDump>('GET', '/state');
  disconnect = () => this.req<object>('POST', '/ws/disconnect', {});
}

export const isEvent = (f: ServerFrame): f is DomainEvent =>
  f.type === 'chat.upserted' || f.type === 'chat.deleted' || f.type === 'message.upserted' || f.type === 'message.deleted';

/** A raw WebSocket to `/v1/ws` that records every frame in arrival order. */
export class WsClient {
  readonly frames: ServerFrame[] = [];
  closed = false;
  private cursor = 0;

  private constructor(private readonly socket: WebSocket) {}

  static async open(base: string, token: string, subscribe: string[] | false): Promise<WsClient> {
    const socket = new WebSocket(`${base.replace(/^http/, 'ws')}/v1/ws`, { headers: { Authorization: `Bearer ${token}` } });
    const ws = new WsClient(socket);
    socket.onmessage = (ev) => ws.frames.push(JSON.parse(String(ev.data)) as ServerFrame);
    socket.onclose = () => {
      ws.closed = true;
    };
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error('WebSocket failed to open'));
    });
    await ws.take((f) => f.type === 'ready');
    if (subscribe) {
      ws.send({ type: 'subscriptions.set', requestID: 'sub', chatIDs: subscribe });
      await ws.take((f) => f.type === 'subscriptions.updated');
    }
    return ws;
  }

  send(frame: unknown): void {
    this.socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
  }

  /** The next not-yet-taken frame matching `pred`; frames before it are skipped. */
  async take<T extends ServerFrame = ServerFrame>(pred: (f: ServerFrame) => boolean, timeoutMs = 2000): Promise<T> {
    return waitFor('a matching WebSocket frame', () => {
      for (let i = this.cursor; i < this.frames.length; i++) {
        if (pred(this.frames[i]!)) {
          this.cursor = i + 1;
          return this.frames[i] as T;
        }
      }
      return null;
    }, timeoutMs);
  }

  /** The next domain event of that type (for that chat, if given). */
  event(type: DomainEvent['type'], chatID?: string, timeoutMs = 2000): Promise<DomainEvent> {
    return this.take<DomainEvent>((f) => f.type === type && (chatID === undefined || (f as DomainEvent).chatID === chatID), timeoutMs);
  }

  /** Domain events received so far (all of them, taken or not). */
  events(): DomainEvent[] {
    return this.frames.filter(isEvent);
  }

  close(): void {
    this.socket.close();
  }
}

/** Calls `fn`, expects it to reject, returns the error. */
export async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to fail, but it succeeded');
}
