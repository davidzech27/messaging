import { realpath } from 'node:fs/promises';
import { sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BAttachment, BChat, BMessage } from '../beeper/port.ts';
import type { Core } from '../core.ts';
import { avatarSource } from '../project/chat.ts';
import { parseRich } from '../project/rich.ts';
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

type Bytes = Uint8Array<ArrayBuffer>;

const PICTURE = /^image\/(png|jpeg|gif|webp|avif|bmp)$/;
/** No chat picture or link image is anywhere near this; a larger answer is not one. */
const PICTURE_MAX_BYTES = 32 * 1024 * 1024;

/**
 * The image type the bytes themselves declare, or null. Beeper Desktop serves assets with no
 * Content-Type at all and keeps them on disk without an extension, so the bytes are the only witness.
 */
export function sniffPicture(b: Uint8Array): string | null {
  const at = (offset: number, ...sig: number[]) => sig.every((v, i) => b[offset + i] === v);
  const ascii = (offset: number, text: string) => at(offset, ...[...text].map((c) => c.charCodeAt(0)));
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (at(0, 0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(4, 'ftyp') && (ascii(8, 'avif') || ascii(8, 'avis'))) return 'image/avif';
  if (ascii(0, 'BM') && b.length > 26) return 'image/bmp';
  return null;
}

/** A picture's bytes as a response: an image by its own bytes or nothing, cached for as long as its url lives. */
function pictureResponse(bytes: Bytes): Response | null {
  const mime = sniffPicture(bytes);
  if (!mime || !PICTURE.test(mime)) return null;
  return new Response(bytes, {
    headers: {
      'Content-Type': mime,
      'Content-Length': String(bytes.length),
      'Cache-Control': 'private, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
    },
  });
}

/** The whole body, or null when it is larger than a picture can be. */
async function pictureBytes(body: Response | Blob): Promise<Bytes | null> {
  const declared = body instanceof Response ? Number(body.headers.get('content-length') ?? 0) : body.size;
  if (declared > PICTURE_MAX_BYTES) return null;
  const bytes = new Uint8Array(await body.arrayBuffer());
  return bytes.length > PICTURE_MAX_BYTES ? null : bytes;
}

/** A file url read straight from disk, only when it really lies inside Beeper's own media folder. */
async function mediaFile(core: Core, fileUrl: string): Promise<Bytes | null> {
  try {
    const root = await realpath(core.options.config.beeperMediaDir);
    const path = await realpath(fileURLToPath(fileUrl));
    if (!path.startsWith(root + sep)) return null;
    return await pictureBytes(Bun.file(path));
  } catch {
    return null;
  }
}

/** A picture from wherever Beeper says it lives: an mxc or file url, a local path, a web url or a data url. */
async function servePicture(core: Core, source: string | null | undefined): Promise<Response> {
  if (!source) throw notFound('picture');
  const data = /^data:[^;,]*;base64,(.*)$/s.exec(source);
  if (data) {
    const response = pictureResponse(new Uint8Array(Buffer.from(data[1] ?? '', 'base64')));
    if (!response) throw notFound('picture');
    return response;
  }
  const resolved = sourceOf({ srcURL: source });
  if (!resolved) throw notFound('picture');
  let bytes: Bytes | null = null;
  try {
    const upstream = BEEPER_SCHEMES.test(resolved) ? await core.port.serveAsset(resolved, null) : await fetch(resolved, { redirect: 'follow' });
    if (upstream.status === 200) bytes = await pictureBytes(upstream);
    else await upstream.body?.cancel();
  } catch (err) {
    core.sync.failure(err);
  }
  // Beeper could not serve it; a file in its media folder can still be read straight from disk.
  if (!bytes && /^file:/i.test(resolved)) bytes = await mediaFile(core, resolved);
  const response = bytes ? pictureResponse(bytes) : null;
  if (!response) throw notFound('picture');
  return response;
}

/** GET Chat.avatar. */
export function serveAvatar(core: Core, chat: ChatRow): Promise<Response> {
  return servePicture(core, avatarSource(core.store, chat));
}

/** GET Reactor.avatar: the picture of one of the chat's people. */
export function serveParticipantAvatar(core: Core, chat: ChatRow, participantId: string): Promise<Response> {
  for (const source of core.store.sources(chat.id)) {
    const person = parseJson<BChat>(core.store.chat(source)?.raw)?.participants?.items?.find((p) => p.id === participantId);
    if (person?.imgURL) return servePicture(core, person.imgURL);
  }
  return servePicture(core, null);
}

/** GET LinkPreview.image. */
export function serveLinkImage(core: Core, chat: ChatRow, messageId: string, index: number): Promise<Response> {
  const raw = parseJson<BMessage>(core.store.threadMessage(chat.id, messageId)?.raw);
  return servePicture(core, raw?.isDeleted ? null : raw?.links?.[index]?.img);
}

/** GET RichRun.emoji: the picture of the n-th custom emoji in the message's text. */
export function serveEmojiImage(core: Core, chat: ChatRow, messageId: string, index: number): Promise<Response> {
  const raw = parseJson<BMessage>(core.store.threadMessage(chat.id, messageId)?.raw);
  return servePicture(core, raw?.isDeleted || !raw?.text ? null : parseRich(raw.text).emoji[index]);
}

/** GET Reaction.image: the picture of a custom emoji someone reacted with. */
export function serveReactionImage(core: Core, chat: ChatRow, messageId: string, key: string): Promise<Response> {
  const raw = parseJson<BMessage>(core.store.threadMessage(chat.id, messageId)?.raw);
  const reaction = raw?.isDeleted ? undefined : raw?.reactions?.find((r) => r.reactionKey === key && typeof r.imgURL === 'string' && r.imgURL !== '');
  return servePicture(core, reaction?.imgURL);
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
