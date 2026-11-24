import { pathToFileURL } from 'node:url';
import type { BAttachment, BMessage } from '../beeper/port.ts';
import type { Core } from '../core.ts';
import type { ChatRow } from '../store.ts';
import { notFound, parseJson } from '../util.ts';

const BEEPER_SCHEMES = /^(mxc|localmxc|file):\/\//i;
/** Types a browser may render in place. Everything else is a download: an attachment must never run as a page of this origin. */
const INLINE = /^(image\/(png|jpeg|gif|webp|avif|bmp)|video\/[\w.+-]+|audio\/[\w.+-]+)$/;

/** The URL to hand to Beeper's asset endpoints, or an http(s) URL to fetch directly. */
function sourceOf(a: BAttachment): string | null {
  const candidates = [a.srcURL, a.id].filter((v): v is string => typeof v === 'string' && v !== '');
  const beeper = candidates.find((v) => BEEPER_SCHEMES.test(v));
  if (beeper) return beeper;
  const web = candidates.find((v) => /^https?:\/\//i.test(v));
  if (web) return web;
  // "Public URL or local file path": a bare path is served by Beeper as a file URL.
  const path = candidates.find((v) => v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v));
  return path ? pathToFileURL(path).href : null;
}

function headersFor(a: BAttachment, upstreamType: string | null): Headers {
  const upstream = (upstreamType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const declared = (a.mimeType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const mime = upstream && upstream !== 'application/octet-stream' ? upstream : declared;
  const inline = INLINE.test(mime);
  const name = (a.fileName ?? 'attachment').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'attachment';
  return new Headers({
    'Content-Type': inline ? mime : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"`,
    // Attachment ids are immutable, so the browser may keep them for good.
    'Cache-Control': 'private, max-age=31536000, immutable',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
    'Accept-Ranges': 'bytes',
  });
}

/** GET Attachment.url: proxies Beeper so the browser only ever talks to core. Reads are not gated. */
export async function serveAttachment(core: Core, chat: ChatRow, messageId: string, index: number, request: Request): Promise<Response> {
  const row = core.store.threadMessage(chat.id, messageId);
  const raw = parseJson<BMessage>(row?.raw);
  const attachment = raw?.isDeleted ? undefined : raw?.attachments?.[index];
  const source = attachment ? sourceOf(attachment) : null;
  if (!attachment || !source) throw notFound('attachment');
  const range = request.headers.get('range');

  let upstream: Response | null = null;
  try {
    upstream = BEEPER_SCHEMES.test(source)
      ? await core.port.serveAsset(source, range)
      : await fetch(source, { headers: range ? { Range: range } : undefined, redirect: 'follow' });
  } catch (err) {
    core.sync.failure(err);
  }
  if (upstream && (upstream.status === 200 || upstream.status === 206)) {
    const headers = headersFor(attachment, upstream.headers.get('content-type'));
    for (const name of ['content-length', 'content-range']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  }
  // Serving failed: have Beeper download the file to disk and stream that.
  if (BEEPER_SCHEMES.test(source) && !/^file:/i.test(source)) {
    const path = await core.port.downloadAsset(source).catch(() => null);
    const file = path ? Bun.file(path) : null;
    if (file && (await file.exists())) return new Response(file, { headers: headersFor(attachment, file.type) });
  }
  throw notFound('attachment');
}
