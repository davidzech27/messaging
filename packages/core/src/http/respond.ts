import type { ErrorBody, ErrorCode } from '@bxs/contract';
import { ApiError } from '../util.ts';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };

/** No CORS headers, ever: other origins must not be able to read or drive core. */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

export function error(code: ErrorCode, message: string, status?: number): Response {
  const body: ErrorBody = { error: { code, message } };
  return json(body, status ?? new ApiError(code, message).status);
}

export function fromError(err: unknown): Response {
  if (err instanceof ApiError) return error(err.code, err.message, err.status);
  return error('internal', err instanceof Error ? err.message : 'internal error');
}
