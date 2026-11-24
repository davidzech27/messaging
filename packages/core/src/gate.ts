import type { Database } from 'bun:sqlite';
import type { Mode } from '@bxs/contract';

/** Thrown by the guarded fetch. Nothing left the machine. */
export class GateClosedError extends Error {
  constructor(method: string, path: string) {
    super(`dry-run gate closed: refused ${method} ${path}`);
    this.name = 'GateClosedError';
  }
}

export function isGateClosed(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    if (e instanceof GateClosedError) return true;
  }
  return false;
}

/** Non-GET requests that are not writes to anyone's conversations. Exactly these two. */
const NEVER_GATED = new Set(['POST /v1/assets/download', 'POST /v1/focus']);

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * The single source of truth for "may a write leave this machine right now".
 * Reads the stored mode on every call; anything other than a readable 'live' is dry.
 */
export class Gate {
  constructor(
    private sql: Database,
    readonly locked: boolean,
  ) {}

  mode(): Mode {
    if (this.locked) return 'dry';
    try {
      const row = this.sql.query<{ value: string }, []>(`SELECT value FROM kv WHERE key = 'mode'`).get();
      return row?.value === 'live' ? 'live' : 'dry';
    } catch {
      return 'dry';
    }
  }

  isOpen(): boolean {
    return this.mode() === 'live';
  }

  setMode(mode: Mode): void {
    this.sql.query(`INSERT INTO kv (key, value) VALUES ('mode', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`).run(mode);
  }

  /**
   * Last line of defence, under the SDK: whatever the code above it believes, a
   * non-GET request is refused unless the gate is open at this instant.
   */
  guard(inner: FetchLike, basePath = ''): FetchLike {
    return async (input, init) => {
      const request = input instanceof Request ? input : null;
      const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') {
        const url = new URL(request ? request.url : String(input));
        const path = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : url.pathname;
        if (!NEVER_GATED.has(`${method} ${path}`) && !this.isOpen()) throw new GateClosedError(method, path);
      }
      return inner(input, init);
    };
  }
}
