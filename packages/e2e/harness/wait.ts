/** Waiting without guessing: poll a condition, or retry a block of assertions, until a deadline. */

/** core is started with BXS_RECONCILE_MS=400 in every test. */
export const RECONCILE_MS = 400;

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Let `n` reconcile intervals pass. This is the ONE deliberate sleep in the
 * suite: it is how a test gives core the chance to do something it must NOT do
 * (send a dry-run write, clobber an overlay, grow a duplicate row).
 */
export const settle = (n = 3) => sleep(n * RECONCILE_MS + 150);

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

/** Poll `fn` until it returns something other than null/undefined/false. */
export async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false> | T | null | undefined | false, opts: WaitOptions = {}): Promise<T> {
  const { timeoutMs = 5000, intervalMs = 25 } = opts;
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v !== null && v !== undefined && v !== false) return v;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      const why = lastError === undefined ? '' : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`;
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${why}`);
    }
    await sleep(intervalMs);
  }
}

/**
 * Run a block of `expect`s repeatedly until it passes. On timeout the LAST
 * assertion failure is thrown, so the report shows observed vs expected.
 */
export async function eventually<T>(what: string, block: () => Promise<T> | T, opts: WaitOptions = {}): Promise<T> {
  const { timeoutMs = 5000, intervalMs = 25 } = opts;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await block();
    } catch (err) {
      if (Date.now() >= deadline) {
        if (err instanceof Error) err.message = `not true within ${timeoutMs} ms: ${what}\n${err.message}`;
        throw err;
      }
    }
    await sleep(intervalMs);
  }
}

export function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}
