const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function hostnameOf(value: string, withScheme: boolean): string | null {
  try {
    return new URL(withScheme ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * The Host check defeats DNS rebinding; the Origin check stops pages from other
 * sites from driving core through the user's browser. null = allowed.
 */
export function rejectReason(request: Request): string | null {
  const host = request.headers.get('host');
  if (!host || !LOOPBACK.has(hostnameOf(host, false) ?? '')) return 'Host not allowed';
  const origin = request.headers.get('origin');
  if (origin !== null && !LOOPBACK.has(hostnameOf(origin, true) ?? '')) return 'Origin not allowed';
  return null;
}
