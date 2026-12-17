import type { ChatsPage, View } from '@bxs/contract';
import type { BChat } from '../beeper/port.ts';
import type { Core } from '../core.ts';
import { readChat } from '../project/index.ts';
import type { ChatRow } from '../store.ts';
import { bad, errorText, notFound, parseJson, sleep } from '../util.ts';
import { serveAttachment, serveAvatar, serveEmojiImage, serveLinkImage, serveParticipantAvatar, serveReactionImage } from './assets.ts';
import { LocalIcons } from './icons.ts';
import { error, fromError, json } from './respond.ts';
import { rejectReason } from './security.ts';
import { EventStreams } from './sse.ts';
import { serveStatic } from './static.ts';

const VIEWS = new Set<View>(['inbox', 'archive', 'low']);
const FOCUS_WAIT_MS = 2000;

type Body = Record<string, unknown>;

function intParam(url: URL, name: string, fallback: number, max: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw bad(`${name} must be an integer from 1 to ${max}`);
  return n;
}

function encodeCursor(row: ChatRow): string {
  return Buffer.from(JSON.stringify([row.last_activity, row.id])).toString('base64url');
}

function decodeCursor(cursor: string): [number, string] {
  const value = parseJson<unknown>(Buffer.from(cursor, 'base64url').toString('utf8'));
  if (!Array.isArray(value) || typeof value[0] !== 'number' || typeof value[1] !== 'string') throw bad('invalid cursor');
  return [value[0], value[1]];
}

/** The whole HTTP surface of core as one function from Request to Response. */
export class Http {
  readonly streams: EventStreams;
  private icons: LocalIcons;

  constructor(
    private core: Core,
    private webDist: string,
    iconsDir: string | null = null,
  ) {
    this.streams = new EventStreams(core);
    this.icons = new LocalIcons(iconsDir);
  }

  handle = async (request: Request): Promise<Response> => {
    try {
      const refusal = rejectReason(request);
      if (refusal) return error('forbidden', refusal);
      const url = new URL(request.url);
      const method = request.method === 'HEAD' ? 'GET' : request.method;
      if (url.pathname !== '/api' && !url.pathname.startsWith('/api/')) {
        if (method !== 'GET') return error('not_found', 'not found');
        return serveStatic(this.webDist, url.pathname);
      }
      let body: Body = {};
      if (method !== 'GET' && method !== 'DELETE') {
        // A cross-site form cannot produce this content type without a preflight, and preflights never succeed here.
        const type = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
        if (type !== 'application/json') throw bad('Content-Type must be application/json');
        const parsed = parseJson<unknown>(await request.text());
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw bad('body must be a JSON object');
        body = parsed as Body;
      }
      let segments: string[];
      try {
        segments = url.pathname.split('/').slice(2).map(decodeURIComponent);
      } catch {
        throw bad('malformed path');
      }
      return await this.route(method, segments, url, body, request);
    } catch (err) {
      if (!(err instanceof Error && 'code' in err)) this.core.log.error('request failed:', errorText(err));
      return fromError(err);
    }
  };

  private chat(id: string): ChatRow {
    const row = this.core.store.listedChat(id);
    if (!row) throw notFound('chat');
    return row;
  }

  private async route(method: string, seg: string[], url: URL, body: Body, request: Request): Promise<Response> {
    const { core } = this;
    const [a, chatId, c, messageId, e, f] = seg;
    const at = (n: number, ...shape: string[]) => seg.length === n && shape.every((s, i) => s === '*' || seg[i] === s);

    if (at(1, 'status') && method === 'GET') return json(core.status());
    if (at(1, 'mode') && method === 'PUT') return json(core.setMode(body));
    if (at(1, 'settings') && method === 'PATCH') return json(core.patchSettings(body));
    if (at(2, 'dry-run', 'reset') && method === 'POST') return json(core.resetDryRun());
    if (at(1, 'events') && method === 'GET') return this.streams.respond(request, url);
    if (at(1, 'labels') && method === 'GET') return json({ labels: core.triage.labels() });
    if (at(1, 'icons') && method === 'GET') return json(this.icons.list());
    if (at(3, 'icons', 'platforms', '*') && method === 'GET') return this.icons.platform(c!);
    if (at(3, 'icons', 'tapbacks', '*') && method === 'GET') return this.icons.tapback(c!);
    if (at(1, 'search') && method === 'GET') {
      const chat = url.searchParams.get('chat');
      // Within one chat: its list id, as everywhere. An unknown chat is a 404 like any other.
      const found = core.search.run(url.searchParams.get('q') ?? '', intParam(url, 'limit', 20, 50), chat ? this.chat(chat).id : null);
      // Whoever was found comes with their other chats.
      return json({ ...found, people: core.people.alongside(found.chats.map((c) => c.id)) });
    }
    if (at(1, 'contacts') && method === 'GET') return json({ contacts: await core.contacts.search(url.searchParams.get('q') ?? '') });
    if (a !== 'chats') throw notFound('route');
    if (at(1, 'chats') && method === 'GET') return json(this.listChats(url));
    if (at(1, 'chats') && method === 'POST') {
      const { created, ...made } = await core.newChats.make(body);
      return json(made, created ? 201 : 200);
    }
    if (chatId === undefined) throw notFound('route');

    if (seg.length === 2) {
      if (method === 'GET') return json(this.getChat(this.chat(chatId)));
      if (method === 'PATCH') {
        const row = this.chat(chatId);
        core.store.write((unit) => core.triage.patch(unit, row, body));
        return json(readChat(this.chat(chatId)));
      }
    }
    if (at(3, 'chats', '*', 'avatar') && method === 'GET') return serveAvatar(core, this.chat(chatId));
    if (at(3, 'chats', '*', 'person') && method === 'GET') {
      return json({ chats: core.people.of(this.chat(chatId).id).flatMap((id) => { const row = core.store.listedChat(id); return row ? [readChat(row)] : []; }) });
    }
    if (at(5, 'chats', '*', 'participants', '*', 'avatar') && method === 'GET') return serveParticipantAvatar(core, this.chat(chatId), messageId!);
    if (at(3, 'chats', '*', 'open-in-beeper') && method === 'POST') {
      const row = this.chat(chatId);
      // Never gated. {ok:true} means Beeper was asked, so this one does wait for Beeper, briefly.
      const asked = core.port.focus(row.id).then(
        () => true,
        (err) => (core.sync.failure(err), false),
      );
      if (!(await Promise.race([asked, sleep(FOCUS_WAIT_MS).then(() => false)]))) {
        return error('internal', 'Beeper Desktop did not respond');
      }
      return json({ ok: true });
    }
    if (c !== 'messages') throw notFound('route');
    if (seg.length === 3) {
      if (method === 'GET') {
        const limit = intParam(url, 'limit', 50, 200);
        return json(await core.threads.page(this.chat(chatId), url.searchParams.get('before') || null, limit));
      }
      if (method === 'POST') {
        const { message, created } = core.messages.send(this.chat(chatId), body as never);
        return json(message, created ? 201 : 200);
      }
    }
    if (messageId === undefined) throw notFound('route');
    if (seg.length === 4) {
      if (method === 'PATCH') return json(core.messages.edit(this.chat(chatId), messageId, body));
      if (method === 'DELETE') {
        const message = core.messages.remove(this.chat(chatId), messageId);
        return message ? json(message) : new Response(null, { status: 204 });
      }
    }
    if (seg.length === 5 && e === 'retry' && method === 'POST') return json(core.messages.retry(this.chat(chatId), messageId));
    if (seg.length === 6 && e === 'reactions' && f !== undefined && (method === 'PUT' || method === 'DELETE')) {
      return json(core.messages.react(this.chat(chatId), messageId, f, method === 'PUT'));
    }
    if (seg.length === 6 && e === 'reactions' && f !== undefined && method === 'GET') {
      return serveReactionImage(core, this.chat(chatId), messageId, f);
    }
    if (seg.length === 6 && e === 'attachments' && f !== undefined && method === 'GET' && /^\d{1,3}$/.test(f)) {
      return serveAttachment(core, this.chat(chatId), messageId, Number(f), request);
    }
    if (seg.length === 6 && e === 'emoji' && f !== undefined && method === 'GET' && /^\d{1,3}$/.test(f)) {
      return serveEmojiImage(core, this.chat(chatId), messageId, Number(f));
    }
    if (seg.length === 6 && e === 'links' && f !== undefined && method === 'GET' && /^\d{1,3}$/.test(f)) {
      return serveLinkImage(core, this.chat(chatId), messageId, Number(f));
    }
    throw notFound('route');
  }

  private listChats(url: URL): ChatsPage {
    const { store } = this.core;
    const view = url.searchParams.get('view') as View | null;
    if (!view || !VIEWS.has(view)) throw bad(`view must be one of ${[...VIEWS].join(', ')}`);
    const limit = intParam(url, 'limit', 50, 200);
    const cursor = url.searchParams.get('cursor');
    const [beforeActivity, afterId] = cursor ? decodeCursor(cursor) : [Number.MAX_SAFE_INTEGER, ''];
    const rows = store.sql
      .query<ChatRow, [string, number, string, number]>(
        `SELECT * FROM chats WHERE proj IS NOT NULL AND view = ?1
           AND (last_activity < ?2 OR (last_activity = ?2 AND id > ?3))
         ORDER BY last_activity DESC, id ASC LIMIT ?4`,
      )
      .all(view, beforeActivity, afterId, limit + 1);
    const page = rows.slice(0, limit);
    return {
      items: page.map(readChat),
      nextCursor: rows.length > limit ? encodeCursor(page[page.length - 1] as ChatRow) : null,
      seq: store.seq,
      people: this.core.people.alongside(page.map((row) => row.id)),
    };
  }

  /** Answers from the store at once; a longer participant list is fetched in the background for next time. */
  private getChat(row: ChatRow) {
    const { core } = this;
    if (parseJson<BChat>(row.raw)?.participants?.hasMore && core.sync.connected) {
      core.sync.refreshChat(row.id).catch(() => {});
    }
    return core.projector.chatWithParticipants(row);
  }
}
