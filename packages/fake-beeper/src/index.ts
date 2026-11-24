/**
 * fake-beeper: a stand-in for Beeper Desktop's local API. See docs/FAKE_BEEPER.md.
 *
 *   const fake = await startFakeBeeper({ port: 0, token: 'test-token', seed: 'default' });
 *   fake.url;   // 'http://127.0.0.1:<port>'
 *   fake.token;
 *   await fake.stop();
 */
import { FakeServer } from './server.ts';
import type { SeedName } from './types.ts';

export interface FakeBeeperOptions {
  /** 0 (the default) picks a free port. */
  port?: number;
  /** Bearer token the Beeper surface requires. Default 'test-token'. */
  token?: string;
  /** 'default' (rich, deterministic) or 'empty'. Default 'default'. */
  seed?: SeedName;
}

export interface FakeBeeper {
  /** 'http://127.0.0.1:<port>' */
  readonly url: string;
  readonly token: string;
  readonly port: number;
  /** Closes sockets, cancels timers, frees the port. Safe to call twice. */
  stop(): Promise<void>;
}

export async function startFakeBeeper(opts: FakeBeeperOptions = {}): Promise<FakeBeeper> {
  const token = opts.token ?? 'test-token';
  const server = new FakeServer(token, opts.seed ?? 'default');
  server.listen(opts.port ?? 0);
  return { url: server.url, token, port: server.port, stop: () => server.stop() };
}

export { SEED } from './seed.ts';
export { DEFAULT_CONFIG } from './types.ts';
export type { Call, Config, DomainEvent, DomainEventType, InboundRequest, SeedName, ServerFrame, StateDump } from './types.ts';
