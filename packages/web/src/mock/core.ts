/**
 * An in-browser stand-in for core: the contract's observable behaviour over seeded,
 * fictional data. Dry by default; in "live" mode writes still go nowhere, they only
 * lose their localOnly flag and pass through `sending`. Like core, it never marks
 * anything read on its own: unread state changes only through PATCH and inbound messages.
 */
import { CONTRACT_VERSION, localMessageId, sameReaction } from '@bxs/contract';
import type {
  Chat,
  ChatPatch,
  ChatsPage,
  Contact,
  ContactsResponse,
  ErrorCode,
  Message,
  MessagesPage,
  Mode,
  Participant,
  SearchResponse,
  SendMessageRequest,
  ServerEvent,
  Settings,
  Status,
  View,
} from '@bxs/contract';
import { fuzzyMatch, fuzzyQuery } from '@bxs/contract';
import { compareChats, oneLine, peopleOf } from '../model.ts';
import { blank, viewOf, type SeededChat } from './seed.ts';

export interface Reply {
  status: number;
  body?: unknown;
}
export type Sink = (ev: ServerEvent) => void;

const VIEWS: readonly View[] = ['inbox', 'archive', 'low'];
const REPLAY_LIMIT = 2000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_UNDO_SEND_MS = 60_000;

const clone = <T>(value: T): T => structuredClone(value);
const ok = (body: unknown, status = 200): Reply => ({ status, body: clone(body) });
const fail = (status: number, code: ErrorCode, message: string): Reply => ({
  status,
  body: { error: { code, message } },
});
const notFound = fail(404, 'not_found', 'not found');

/** Words AND-ed, case-insensitive, the last one a prefix (CONTRACT §6). */
function matcher(q: string): (text: string) => boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  return (text) => {
    const have = text.toLowerCase().split(/[^\p{L}\p{N}]+/u);
    return words.every((w, i) => have.some((h) => (i === words.length - 1 ? h.startsWith(w) : h === w)));
  };
}

function intParam(url: URL, name: string, max: number, fallback: number): number | null {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= max ? n : null;
}

export class MockCore {
  private seq = 0;
  private readonly epoch = Math.random().toString(36).slice(2, 10);
  private mode: Mode = 'dry';
  private settings: Settings = { undoSendMs: 0 };
  private readonly chats = new Map<string, Chat>();
  private readonly people = new Map<string, Participant[]>();
  /** What each chat's person is known by naturally, for undoing a split. */
  private readonly known = new Map<string, string[]>();
  /** Per chat, sortKey ascending. */
  private readonly messages = new Map<string, Message[]>();
  private readonly sinks = new Set<Sink>();
  private readonly log: Array<Exclude<ServerEvent, { type: 'hello' }>> = [];
  /** seq just before the oldest event still in `log`. */
  private logFloor: number;
  /** State before the first dry-run change, for reset. */
  private readonly chatShadow = new Map<string, Chat>();
  private readonly messageShadow = new Map<string, Message>();
  /** Sends accepted in live mode that are waiting for the gate to open again. */
  private readonly held = new Set<Message>();
  private keyCounter = 0;

  constructor(seeded: SeededChat[]) {
    for (const { chat, participants, messages } of seeded) {
      this.people.set(chat.id, participants);
      this.known.set(chat.id, chat.identity);
      this.messages.set(chat.id, messages);
      for (const m of messages) m.rev = ++this.seq;
      this.chats.set(chat.id, { ...chat, rev: ++this.seq });
    }
    this.logFloor = this.seq;
  }

  // ───────────────────────────── Events ─────────────────────────────

  private emit(ev: Exclude<ServerEvent, { type: 'hello' }>): void {
    const frozen = clone(ev);
    this.log.push(frozen);
    if (this.log.length > REPLAY_LIMIT) this.logFloor = this.log.shift()!.seq;
    for (const sink of this.sinks) sink(frozen);
  }

  /** Subscribes an event stream. Returns its unsubscribe. */
  connect(sink: Sink, since: string | null): () => void {
    sink({ type: 'hello', status: this.status() });
    if (since !== null) {
      const dot = since.lastIndexOf('.');
      const from = Number(since.slice(dot + 1));
      const covered = since.slice(0, dot) === this.epoch && from >= this.logFloor && from <= this.seq;
      if (covered) this.log.filter((ev) => ev.seq > from).forEach(sink);
      else sink({ type: 'reset', seq: this.seq });
    }
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  private commitChat(chat: Chat): void {
    chat.view = viewOf(chat);
    chat.rev = ++this.seq;
    this.emit({ type: 'chat.upserted', seq: chat.rev, chat });
  }

  private commitMessage(message: Message): void {
    message.rev = ++this.seq;
    this.emit({ type: 'message.upserted', seq: message.rev, message });
  }

  private commitStatus(): Status {
    this.seq++;
    const status = this.status();
    this.emit({ type: 'status', seq: status.seq, status });
    return status;
  }

  notice(text: string, level: 'error' | 'info'): void {
    this.emit({ type: 'notice', seq: ++this.seq, notice: { level, text, chatId: null, messageId: null } });
  }

  // ───────────────────────────── State ─────────────────────────────

  private status(): Status {
    const all = [...this.messages.values()].flat();
    return {
      contract: CONTRACT_VERSION,
      mode: this.mode,
      modeLocked: false,
      liveChats: null,
      beeper: { state: 'connected', live: true, version: 'mock', error: null },
      sync: { state: 'idle', lastReconcileAt: Date.now() },
      pending: {
        queued: all.filter((m) => m.delivery === 'queued' || m.delivery === 'sending').length,
        failed: all.filter((m) => m.delivery === 'failed').length,
      },
      dryRun: {
        messages: all.filter((m) => m.localOnly && !this.messageShadow.has(m.id)).length,
        changes: this.chatShadow.size + this.messageShadow.size,
      },
      settings: { ...this.settings },
      seq: this.seq,
      epoch: this.epoch,
    };
  }

  private sortKey(ts: number): string {
    return `${String(ts).padStart(15, '0')}.${String(++this.keyCounter).padStart(6, '0')}`;
  }

  /** Re-derives preview from the newest message that still shows something. */
  private refreshPreview(chat: Chat): void {
    const last = [...(this.messages.get(chat.id) ?? [])].reverse().find((m) => !m.deleted && m.kind !== 'notice');
    chat.preview = last
      ? {
          text: oneLine(last.text),
          media: last.text ? null : (last.attachments[0]?.kind ?? null),
          senderName: last.sender.name,
          isMe: last.sender.isMe,
          ts: last.ts,
        }
      : null;
  }

  /** In dry mode, remembers how a chat looked before its first local-only change. */
  private touchChat(chat: Chat): void {
    if (this.mode !== 'dry') return;
    if (!this.chatShadow.has(chat.id)) this.chatShadow.set(chat.id, clone(chat));
    chat.localOnly = true;
  }

  private touchMessage(message: Message): void {
    if (this.mode !== 'dry' || message.id.startsWith('local:')) return;
    if (!this.messageShadow.has(message.id)) this.messageShadow.set(message.id, clone(message));
    message.localOnly = true;
  }

  /** Simulates a message arriving from the other side. */
  inbound(chatId: string, text: string): void {
    const chat = this.chats.get(chatId);
    const from = this.people.get(chatId)?.find((p) => !p.isMe);
    if (!chat || !from) throw new Error(`mock: no such chat ${chatId}`);
    const ts = Date.now();
    const message: Message = {
      ...blank(chatId, ts, this.sortKey(ts)),
      id: `$in${this.seq}`,
      sender: { ...from },
      text,
    };
    this.messages.get(chatId)!.push(message);
    this.commitMessage(message);
    // An inbound message brings an archived chat back to the inbox (CONTRACT §5).
    Object.assign(chat, { unreadCount: chat.unreadCount + 1, unread: true, archived: false, lastActivity: ts });
    this.refreshPreview(chat);
    this.commitChat(chat);
  }

  // ───────────────────────────── HTTP ─────────────────────────────

  handle(method: string, url: URL, body: unknown, json: boolean): Reply {
    const [, , ...path] = url.pathname.split('/').map(decodeURIComponent);
    const [root, chatId, sub, messageId, leaf, key] = path;
    const obj = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
    if (method !== 'GET' && method !== 'DELETE' && (!json || !obj)) {
      return fail(400, 'bad_request', 'expected Content-Type: application/json and a JSON body');
    }
    const route = `${method} ${[root, chatId && ':chat', sub, messageId && ':message', leaf, key && ':key'].filter(Boolean).join('/')}`;

    switch (route) {
      case 'GET status':
        return ok(this.status());
      case 'PUT mode': {
        const mode = obj!.mode;
        if (mode !== 'dry' && mode !== 'live') return fail(400, 'bad_request', 'mode must be dry or live');
        return ok(this.setMode(mode));
      }
      case 'PATCH settings': {
        const ms = obj!.undoSendMs;
        if (ms !== undefined && !(typeof ms === 'number' && ms >= 0 && ms <= MAX_UNDO_SEND_MS)) {
          return fail(400, 'bad_request', 'undoSendMs must be 0 to 60000');
        }
        if (typeof ms === 'number') this.settings.undoSendMs = ms;
        return ok(this.commitStatus());
      }
      case 'GET labels': {
        const uses = new Map<string, number>();
        for (const c of this.chats.values()) for (const l of c.labels) uses.set(l, (uses.get(l) ?? 0) + 1);
        return ok({ labels: [...uses].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([l]) => l) });
      }
      case 'GET contacts':
        return ok(this.contacts(url.searchParams.get('q') ?? ''));
      case 'GET search':
        return ok(this.search(url.searchParams.get('q') ?? '', intParam(url, 'limit', 50, 20) ?? 20, url.searchParams.get('chat')));
    }
    // 'dry-run/reset' and 'chats' share the two-segment shape; tell them apart by root.
    if (root === 'dry-run') return method === 'POST' && chatId === 'reset' && !sub ? ok(this.reset()) : notFound;
    if (root !== 'chats') return notFound;
    if (route === 'GET chats') return this.listChats(url);
    if (route === 'POST chats') return this.newChat(obj!);

    const chat = this.chats.get(chatId ?? '');
    if (!chat) return notFound;
    switch (route) {
      case 'GET chats/:chat':
        return ok({
          ...chat,
          // As core does: a group's member leads to the one-to-one chat with them on this network. (Here they are told apart by name.)
          participants: (this.people.get(chat.id) ?? []).map((p) => ({
            ...p,
            chatId: p.isMe || chat.kind !== 'group' ? null : ([...this.chats.values()].find((c) => c.kind === 'dm' && c.title === p.name && c.network === chat.network)?.id ?? null),
          })),
        });
      case 'GET chats/:chat/person':
        return ok({ chats: peopleOf(this.chats.values()).get(chat.id) ?? [chat] });
      case 'PATCH chats/:chat':
        return this.patchChat(chat, obj as ChatPatch);
      case 'POST chats/:chat/open-in-beeper':
        return ok({ ok: true });
      case 'GET chats/:chat/messages':
        return this.listMessages(chat, url);
      case 'POST chats/:chat/messages':
        return this.send(chat, obj as unknown as SendMessageRequest);
    }

    const thread = this.messages.get(chat.id)!;
    const message = thread.find((m) => m.id === messageId);
    if (!message) return notFound;
    switch (route) {
      case 'PATCH chats/:chat/messages/:message':
        return this.edit(chat, message, obj!.text);
      case 'DELETE chats/:chat/messages/:message':
        return this.remove(chat, message);
      case 'POST chats/:chat/messages/:message/retry':
        if (message.delivery !== 'failed') return fail(409, 'conflict', 'only a failed message can be retried');
        this.touchMessage(message);
        Object.assign(message, { delivery: 'queued', error: null, sendAt: Date.now() });
        this.commitMessage(message);
        this.schedule(message);
        return ok(message);
      case 'PUT chats/:chat/messages/:message/reactions/:key':
      case 'DELETE chats/:chat/messages/:message/reactions/:key':
        return this.react(chat, message, key!, method === 'PUT');
    }
    return notFound;
  }

  private setMode(mode: Mode): Status {
    this.mode = mode;
    if (mode === 'live') for (const m of this.held) this.schedule(m);
    return this.commitStatus();
  }

  private listChats(url: URL): Reply {
    const view = url.searchParams.get('view') as View;
    const limit = intParam(url, 'limit', 200, 50);
    if (!VIEWS.includes(view) || limit === null) return fail(400, 'bad_request', 'bad view or limit');
    const [activity, id] = (url.searchParams.get('cursor') ?? '').split('|');
    const after = id === undefined ? null : { lastActivity: Number(activity), id: decodeURIComponent(id) };
    const all = [...this.chats.values()]
      .filter((c) => c.view === view && (after === null || compareChats(c, after) > 0))
      .sort(compareChats);
    const items = all.slice(0, limit);
    const last = items[items.length - 1];
    const page: ChatsPage = {
      items,
      nextCursor: all.length > limit && last ? `${last.lastActivity ?? 0}|${encodeURIComponent(last.id)}` : null,
      seq: this.seq,
      people: this.alongside(items),
    };
    return ok(page);
  }

  private patchChat(chat: Chat, patch: ChatPatch): Reply {
    // The draft, and what the user keeps about a person, are local by nature and not gated; everything else is a dry-run change.
    const local = new Set(['draft', 'notes', 'labels', 'linkWith', 'split', 'primary']);
    if (Object.keys(patch).some((k) => !local.has(k))) this.touchChat(chat);
    if (patch.notes !== undefined) chat.notes = patch.notes;
    if (patch.primary !== undefined) chat.primary = patch.primary;
    if (patch.labels !== undefined) {
      if (patch.labels.some((l) => !/^[a-z0-9][a-z0-9-]{0,39}$/.test(l))) return fail(400, 'bad_request', 'labels must be lower-case single words');
      chat.labels = [...new Set(patch.labels)];
    }
    if (patch.split !== undefined) {
      // Alone: nothing it is known by is shared. Undone, what it is known by naturally comes back.
      chat.identity = patch.split ? [] : (this.known.get(chat.id) ?? []);
    }
    if (patch.linkWith !== undefined) {
      const other = this.chats.get(patch.linkWith);
      if (!other || other === chat || other.kind !== 'dm' || chat.kind !== 'dm') return fail(400, 'bad_request', 'linkWith must be another DM');
      const key = other.identity.find((k) => k.startsWith('link:')) ?? chat.identity.find((k) => k.startsWith('link:')) ?? `link:${chat.id}`;
      for (const c of [chat, other]) {
        c.identity = [...new Set([...(c.identity.length > 0 ? c.identity : (this.known.get(c.id) ?? [])), key])];
        if (c !== chat) this.commitChat(c);
      }
    }
    if (patch.archived !== undefined) chat.archived = patch.archived;
    if (patch.unread === true) chat.unread = true;
    if (patch.unread === false) Object.assign(chat, { unread: false, unreadCount: 0 });
    if (patch.pinned !== undefined) chat.pinned = patch.pinned;
    if (patch.muted !== undefined) chat.muted = patch.muted;
    if (patch.lowPriority !== undefined) chat.lowPriority = patch.lowPriority;
    if (patch.draft !== undefined) chat.draft = patch.draft || null;
    this.commitChat(chat);
    return ok(chat);
  }

  private listMessages(chat: Chat, url: URL): Reply {
    const limit = intParam(url, 'limit', 200, 50);
    if (limit === null) return fail(400, 'bad_request', 'bad limit');
    const before = url.searchParams.get('before');
    const older = this.messages.get(chat.id)!.filter((m) => before === null || m.sortKey < before);
    const page: MessagesPage = { items: older.slice(-limit), hasMore: older.length > limit, seq: this.seq };
    return ok(page);
  }

  /** People there is no chat with yet, by account (the network's name in lower case). Invented, like everyone here. */
  private readonly strangers: Contact[] = [
    { account: 'signal', id: '@zofia.kellerman:signal', name: 'Zofia Kellerman', network: 'Signal', handle: '+1 415 555 0142', chatId: null },
    { account: 'whatsapp', id: '@zofia.kellerman:whatsapp', name: 'Zofia Kellerman', network: 'WhatsApp', handle: '+1 415 555 0142', chatId: null },
    { account: 'telegram', id: '@tomas.quintana:telegram', name: 'Tomás Quintana', network: 'Telegram', handle: '@tomasq', chatId: null },
    { account: 'imessage', id: '@wren.adler:imessage', name: 'Wren Adler', network: 'iMessage', handle: 'wren@adler.example', chatId: null },
    { account: 'signal', id: '@wren.adler:signal', name: 'Wren Adler', network: 'Signal', handle: '+1 206 555 0188', chatId: null },
    { account: 'whatsapp', id: '@priyanka.nair:whatsapp', name: 'Priyanka Nair', network: 'WhatsApp', handle: '+44 20 7946 0321', chatId: null },
  ];

  /** The other person of a one-to-one chat, as a contact. */
  private contactOf(chat: Chat): Contact | null {
    const other = chat.kind === 'dm' ? (this.people.get(chat.id) ?? []).filter((p) => !p.isMe) : [];
    if (other.length !== 1) return null;
    return { account: chat.network.toLowerCase(), id: other[0]!.id, name: chat.title, network: chat.network, handle: chat.handle, chatId: chat.id };
  }

  /** Who a chat can be started with: those there is a chat with, then those there is none with. */
  private contacts(q: string): ContactsResponse {
    const words = q.trim().toLowerCase();
    if (words.length < 2) return { contacts: [] };
    const hit = (c: Contact): boolean => `${c.name} ${c.handle ?? ''}`.toLowerCase().includes(words);
    const held = [...this.chats.values()].sort(compareChats).flatMap((c) => this.contactOf(c) ?? []);
    const known = new Set(held.map((c) => `${c.account}\n${c.id}`));
    return { contacts: [...held, ...this.strangers.filter((c) => !known.has(`${c.account}\n${c.id}`))].filter(hit).slice(0, 24) };
  }

  /** A new chat with these people, made with its first message: one is a chat with them, more are a group. Live only, as in core. */
  private newChat(req: Record<string, unknown>): Reply {
    if (typeof req.clientId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(req.clientId)) return fail(400, 'bad_request', 'malformed clientId');
    const made = [...this.messages.entries()].find(([, thread]) => thread.some((m) => m.id === localMessageId(req.clientId as string)));
    if (made) return ok({ chat: { ...this.chats.get(made[0])!, participants: this.people.get(made[0])! }, message: made[1].find((m) => m.id === localMessageId(req.clientId as string))! });
    if (typeof req.text !== 'string' || req.text.trim() === '') return fail(400, 'bad_request', 'text must be 1 to 20000 characters');
    const asked = Array.isArray(req.with) ? (req.with as Array<{ chatId?: unknown; account?: unknown; id?: unknown } | null>) : [];
    if (asked.length === 0) return fail(400, 'bad_request', 'with must name one person or more');
    const members: Contact[] = [];
    for (const m of asked) {
      if (typeof m?.chatId === 'string') {
        const chat = this.chats.get(m.chatId);
        if (!chat) return notFound;
        const contact = this.contactOf(chat);
        if (!contact) return fail(422, 'unsupported', 'only a one-to-one chat stands for a person');
        members.push(contact);
      } else if (typeof m?.account === 'string' && typeof m.id === 'string') {
        const contact = [...[...this.chats.values()].flatMap((c) => this.contactOf(c) ?? []), ...this.strangers].find((c) => c.account === m.account && c.id === m.id);
        if (!contact) return fail(500, 'internal', 'Beeper did not make the chat: no such user');
        members.push(contact);
      } else return fail(400, 'bad_request', 'each of with is {chatId} or {account, id}');
    }
    if (new Set(members.map((c) => c.id)).size !== members.length) return fail(400, 'bad_request', 'nobody is in a chat twice');
    if (members.some((c) => c.account !== members[0]!.account)) return fail(422, 'unsupported', 'everyone in a chat is on one account');
    if (this.mode === 'dry') return fail(409, 'conflict', 'a new chat is made in live mode only: there is nothing to try it on in a dry run');
    // The chat there already is with the one person asked for is the one answered.
    const held = members.length === 1 && members[0]!.chatId !== null ? this.chats.get(members[0]!.chatId) : undefined;
    const group = members.length > 1;
    const id = held?.id ?? `!${group ? 'group' : 'new'}${++this.keyCounter}:mock.local`;
    if (!held) {
      const like = [...this.chats.values()].find((c) => c.network === members[0]!.network) ?? [...this.chats.values()][0]!;
      const avatarOf = (c: Contact): string | null => (c.chatId === null ? null : (this.chats.get(c.chatId)?.avatar ?? null));
      const first = (name: string): string => name.trim().split(/\s+/)[0] || name;
      const names = members.map((c) => first(c.name));
      const participants: Participant[] = [
        { ...this.people.get(like.id)!.find((p) => p.isMe)! },
        ...members.map((c) => ({ id: c.id, name: c.name, isMe: false, avatar: avatarOf(c), chatId: c.chatId })),
      ];
      const chat: Chat = {
        ...clone(like),
        id,
        rev: 0,
        title: group ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : members[0]!.name,
        network: members[0]!.network,
        kind: group ? 'group' : 'dm',
        avatar: null,
        faces: group ? members.slice(0, 2).map((c) => ({ name: c.name, avatar: avatarOf(c) })) : [],
        handle: group ? null : members[0]!.handle,
        identity: [],
        view: 'inbox',
        lastActivity: Date.now(),
        preview: null,
        unreadCount: 0,
        unread: false,
        archived: false,
        pinned: false,
        muted: false,
        lowPriority: false,
        draft: null,
        primary: false,
        notes: '',
        labels: [],
        participantCount: participants.length,
        participants: null,
        localOnly: false,
      };
      this.chats.set(id, chat);
      this.people.set(id, participants);
      this.messages.set(id, []);
    }
    const chat = this.chats.get(id)!;
    const sent = this.send(chat, { clientId: req.clientId, text: req.text });
    if (sent.status !== 201) {
      if (!held) {
        this.chats.delete(id);
        this.people.delete(id);
        this.messages.delete(id);
      }
      return sent;
    }
    return ok({ chat: { ...this.chats.get(id)!, participants: this.people.get(id)! }, message: sent.body }, 201);
  }

  private send(chat: Chat, req: SendMessageRequest): Reply {
    if (typeof req.clientId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(req.clientId)) {
      return fail(400, 'bad_request', 'malformed clientId');
    }
    const thread = this.messages.get(chat.id)!;
    const existing = thread.find((m) => m.id === localMessageId(req.clientId));
    if (existing) return ok(existing);
    if (!chat.can.send) return fail(422, 'unsupported', `${chat.network} chat does not allow sending`);
    if (typeof req.text !== 'string' || req.text.trim() === '' || req.text.length > 20000) {
      return fail(400, 'bad_request', 'text must be 1 to 20000 characters');
    }
    const now = Date.now();
    const me = this.people.get(chat.id)!.find((p) => p.isMe)!;
    const target = thread.find((m) => m.id === req.replyToId);
    const message: Message = {
      ...blank(chat.id, now, this.sortKey(now)),
      id: localMessageId(req.clientId),
      sender: { ...me },
      text: req.text,
      replyToId: req.replyToId ?? null,
      replyToText: target ? oneLine(target.text).slice(0, 200) : null,
      delivery: 'queued',
      sendAt: req.sendAt ?? now + this.settings.undoSendMs,
      localOnly: this.mode === 'dry',
    };
    thread.push(message);
    this.commitMessage(message);
    chat.lastActivity = now;
    this.refreshPreview(chat);
    this.commitChat(chat);
    this.schedule(message);
    return ok(message, 201);
  }

  /** queued → (sending →) sent, at sendAt, through the gate (CONTRACT §3). */
  private schedule(message: Message): void {
    const acceptedDry = message.localOnly;
    setTimeout(
      () => {
        if (message.delivery !== 'queued' || !this.messages.get(message.chatId)!.includes(message)) return;
        if (!acceptedDry && this.mode === 'dry') return void this.held.add(message);
        this.held.delete(message);
        Object.assign(message, { delivery: acceptedDry ? 'sent' : 'sending', sendAt: null });
        this.commitMessage(message);
        if (acceptedDry) return;
        setTimeout(() => {
          message.delivery = 'sent';
          this.commitMessage(message);
        }, 300);
      },
      Math.min(Math.max(0, (message.sendAt ?? 0) - Date.now()), MAX_TIMER_MS),
    );
  }

  private edit(chat: Chat, message: Message, text: unknown): Reply {
    if (!chat.can.edit || !message.sender.isMe) return fail(422, 'unsupported', 'this message cannot be edited');
    if (typeof text !== 'string' || text.trim() === '') return fail(400, 'bad_request', 'text must not be empty');
    this.touchMessage(message);
    if (message.delivery !== 'queued') {
      if (message.text !== text) message.history = [...message.history, message.text];
      message.edited = true;
    }
    message.text = text;
    message.rich = null;
    this.commitMessage(message);
    this.refreshPreview(chat);
    this.commitChat(chat);
    return ok(message);
  }

  private remove(chat: Chat, message: Message): Reply {
    if (message.delivery === 'sending') return fail(409, 'conflict', 'already on its way');
    if (message.delivery === 'queued' || message.delivery === 'failed') {
      const thread = this.messages.get(chat.id)!;
      thread.splice(thread.indexOf(message), 1);
      this.held.delete(message);
      this.emit({ type: 'message.removed', seq: ++this.seq, chatId: chat.id, messageId: message.id });
      this.refreshPreview(chat);
      this.commitChat(chat);
      return { status: 204 };
    }
    if (!chat.can.delete) return fail(422, 'unsupported', `${chat.network} chat does not allow deleting`);
    this.touchMessage(message);
    Object.assign(message, { deleted: true, edited: false, text: '', rich: null, attachments: [], links: [], reactions: [], history: [] });
    this.commitMessage(message);
    this.refreshPreview(chat);
    this.commitChat(chat);
    return ok(message);
  }

  private react(chat: Chat, message: Message, key: string, add: boolean): Reply {
    if (!chat.can.react) return fail(422, 'unsupported', `${chat.network} chat does not allow reactions`);
    const held = message.reactions.find((r) => sameReaction(r.key, key));
    if (add !== (held?.mine ?? false)) {
      this.touchMessage(message);
      const me = { name: this.people.get(chat.id)?.find((p) => p.isMe)?.name ?? 'You', avatar: null, isMe: true };
      if (held) Object.assign(held, { count: held.count + (add ? 1 : -1), mine: add, by: add ? [...held.by, me] : held.by.filter((p) => !p.isMe) });
      else message.reactions.push({ key, count: 1, mine: true, by: [me], image: null });
      message.reactions = message.reactions.filter((r) => r.count > 0);
      this.commitMessage(message);
    }
    return ok(message);
  }

  /**
   * As core, two searches never mixed. Without a chat: chats by who is in them, best first.
   * With one: its messages, word for word first (newest first), then near misses (best first).
   */
  /** The other chats of the same people as these (see Chat.identity), as core sends them. */
  private alongside(listed: readonly Chat[]): Chat[] {
    const groups = peopleOf(this.chats.values());
    const have = new Set(listed.map((c) => c.id));
    const out: Chat[] = [];
    for (const chat of listed) {
      for (const other of groups.get(chat.id) ?? []) {
        if (have.has(other.id)) continue;
        have.add(other.id);
        out.push(other);
      }
    }
    return out;
  }

  private search(q: string, limit: number, chatId: string | null): SearchResponse {
    const found = this.find(q, limit, chatId);
    return { ...found, people: this.alongside(found.chats) };
  }

  private find(q: string, limit: number, chatId: string | null): Omit<SearchResponse, 'people'> {
    if (chatId === null) {
      const words = q.trim().split(/\s+/).filter(Boolean);
      const labels = words.filter((w) => /^label:./i.test(w)).map((w) => w.slice(6).toLowerCase());
      const name = words.filter((w) => !/^label:/i.test(w)).join(' ');
      if (name === '' && labels.length === 0) return { chats: [], messages: [] };
      const labelled = [...this.chats.values()].sort(compareChats).filter((c) => labels.every((l) => c.labels.includes(l)));
      if (name === '') return { chats: labelled.slice(0, limit), messages: [] };
      const query = fuzzyQuery(name);
      const rest = (c: Chat): string => [...(this.people.get(c.id) ?? []).map((p) => p.name), c.handle ?? ''].join(' ');
      const found: { chat: Chat; score: number }[] = [];
      for (const chat of labelled) {
        const inTitle = fuzzyMatch(query, chat.title, { initials: true });
        const match = inTitle ?? fuzzyMatch(query, `${chat.title} ${rest(chat)}`);
        if (match) found.push({ chat, score: inTitle ? match.score * 2 + (match.ranges[0]?.[0] === 0 ? 15 : 0) : match.score });
      }
      found.sort((a, b) => b.score - a.score);
      return { chats: found.slice(0, limit).map((c) => c.chat), messages: [] };
    }
    const chat = this.chats.get(chatId);
    if (!chat || q.trim() === '') return { chats: [], messages: [] };
    const query = fuzzyQuery(q);
    const exact = matcher(q.trim());
    const found: { message: Message; exact: boolean; score: number }[] = [];
    for (const message of this.messages.get(chatId) ?? []) {
      if (message.deleted) continue;
      const match = fuzzyMatch(query, message.text);
      if (match) found.push({ message, exact: exact(message.text), score: match.score });
    }
    found.sort((a, b) => Number(b.exact) - Number(a.exact) || (a.exact ? 0 : b.score - a.score) || b.message.ts - a.message.ts);
    const ref = { id: chat.id, title: chat.title, network: chat.network };
    return { chats: [], messages: found.slice(0, limit).map(({ message }) => ({ message, chat: ref })) };
  }

  /** Dry-run reset: local-only messages vanish, local-only changes revert. */
  private reset(): Status {
    const touched = new Set<Chat>();
    for (const [chatId, thread] of this.messages) {
      for (const m of thread.filter((x) => x.localOnly && !this.messageShadow.has(x.id))) {
        thread.splice(thread.indexOf(m), 1);
        this.emit({ type: 'message.removed', seq: ++this.seq, chatId, messageId: m.id });
        touched.add(this.chats.get(chatId)!);
      }
    }
    for (const before of this.messageShadow.values()) {
      const message = this.messages.get(before.chatId)!.find((m) => m.id === before.id);
      if (!message) continue;
      Object.assign(message, before);
      this.commitMessage(message);
      touched.add(this.chats.get(before.chatId)!);
    }
    for (const before of this.chatShadow.values()) {
      const chat = this.chats.get(before.id)!;
      const { archived, unread, unreadCount, pinned, muted, lowPriority } = before;
      Object.assign(chat, { archived, unread, unreadCount, pinned, muted, lowPriority });
      chat.localOnly = false;
      touched.add(chat);
    }
    this.messageShadow.clear();
    this.chatShadow.clear();
    for (const chat of touched) {
      const thread = this.messages.get(chat.id)!;
      chat.lastActivity = thread[thread.length - 1]?.ts ?? chat.lastActivity;
      this.refreshPreview(chat);
      this.commitChat(chat);
    }
    return this.commitStatus();
  }
}
