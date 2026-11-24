import type { ErrorCode } from '@bxs/contract';

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  mode_locked: 409,
  unsupported: 422,
  internal: 500,
};

export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export const bad = (message: string) => new ApiError('bad_request', message);
export const notFound = (what: string) => new ApiError('not_found', `${what} not found`);

/** Beeper sends ISO strings; tolerate epoch seconds / milliseconds too. 0 = unparseable. */
export function parseTs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value !== 'string' || value === '') return 0;
  if (/^\d+(\.\d+)?$/.test(value)) return parseTs(Number(value));
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : 0;
}

const pad = (ts: number) => String(Math.max(0, Math.floor(ts))).padStart(14, '0');

/**
 * Our own thread order: timestamp first so that threads from different networks
 * interleave in a merged chat; Beeper's sortKey (format undocumented) only breaks ties.
 */
export function remoteSortKey(ts: number, beeperSortKey: unknown, id: string): string {
  let tie = typeof beeperSortKey === 'string' || typeof beeperSortKey === 'number' ? String(beeperSortKey) : '';
  if (/^\d+$/.test(tie)) tie = tie.padStart(24, '0');
  return `${pad(ts)}.${tie}.${id}`;
}

/** '~' sorts after digits and letters: an unsent message sits below network messages of the same ms. */
export function localSortKey(ts: number, clientId: string): string {
  return `${pad(ts)}.~${clientId}`;
}

export function singleLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Lowercase, strip diacritics: the same folding FTS5's unicode61 tokenizer applies. */
export function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase();
}

export function tokenize(text: string): string[] {
  return fold(text)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

export function parseJson<T>(text: string | null | undefined): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs `tasks` with at most `limit` in flight. Failures are swallowed: callers report through health. */
export async function pool<T>(items: T[], limit: number, task: (item: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      try {
        await task(item);
      } catch {
        /* reported by the caller's own error path */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/** A short stable token for a string, to version a url whose target may change. */
export function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** The host of an http(s) url without a leading www., or null if it is not one. */
export function webDomain(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}
