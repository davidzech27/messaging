import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

/** A directory given relative to where core was started or to the repository root (BXS_WEB_DIST, BXS_ICONS_DIR). */
export function locate(webDist: string): string | null {
  const candidates = isAbsolute(webDist)
    ? [webDist]
    : [resolve(process.cwd(), webDist), resolve(import.meta.dir, '../../../..', webDist)];
  for (const dir of candidates) {
    try {
      if (statSync(dir).isDirectory()) return dir;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

const text = (body: string, status: number) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** The built web app: files as they are, everything else falls back to index.html (client-side routing). */
export function serveStatic(webDist: string, pathname: string): Response {
  const root = locate(webDist);
  if (!root) {
    if (pathname === '/') return text(`bxs core is running, but the web UI is not built (no directory at ${webDist}).\n`, 200);
    return text('not found\n', 404);
  }
  let relative: string;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    return text('bad path\n', 400);
  }
  const file = resolve(join(root, relative));
  const inside = file === root || file.startsWith(root + sep);
  if (inside && !relative.includes('\0') && existsSync(file) && statSync(file).isFile()) {
    // Vite fingerprints everything under assets/, so those can be cached for good.
    const immutable = relative.startsWith('/assets/');
    return new Response(Bun.file(file), {
      headers: { 'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  const index = join(root, 'index.html');
  if (!existsSync(index)) return text('not found\n', 404);
  return new Response(Bun.file(index), {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' },
  });
}
