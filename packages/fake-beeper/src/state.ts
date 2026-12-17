/**
 * The in-memory "Beeper": chats, messages and every operation the REST surface
 * and the control API perform on them. No HTTP in here; `server.ts` maps
 * requests onto these methods and turns `HttpError` into error responses.
 */
import { asHtml } from './html.ts';
import type { AssetRec, ChatRec, MsgRec, SeedData } from './seed.ts';
import type {
  BUser,
  BAccount,
  BChat,
  BChatListItem,
  BMessage,
  BReactionAddResponse,
  BReactionDeleteResponse,
  BSearchResponse,
  BSendResponse,
  BUpdateResponse,
  Config,
  DomainEventType,
  InboundRequest,
  Page,
  StateDump,
} from './types.ts';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const bad = (message: string) => new HttpError(400, 'INVALID_REQUEST', message);
const notFound = (what: string) => new HttpError(404, 'NOT_FOUND', `${what} not found`);

export type Emit = (type: DomainEventType, chatID: string, ids: string[], entries?: BMessage[]) => void;

/** Query string as received: repeated keys (`chatIDs=a&chatIDs=b`) keep every value. */
export type Query = URLSearchParams;

const MESSAGE_PAGE = 20;
const SEARCH_PAGE_MAX = 20;
const CHAT_LIST_DEFAULT = 25;
const CHAT_LIST_MAX = 200;

const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function dec<T>(cursor: string, check: (v: unknown) => v is T): T {
  try {
    const v: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (check(v)) return v;
  } catch {
    // fall through
  }
  throw bad('invalid cursor');
}

interface ChatCursor {
  t: number;
  id: string;
}
const isChatCursor = (v: unknown): v is ChatCursor =>
  typeof v === 'object' && v !== null && typeof (v as ChatCursor).t === 'number' && typeof (v as ChatCursor).id === 'string';

interface MsgCursor {
  k: string;
}
const isMsgCursor = (v: unknown): v is MsgCursor => typeof v === 'object' && v !== null && typeof (v as MsgCursor).k === 'string';

interface SearchCursor {
  t: number;
  c: string;
  m: string;
}
const isSearchCursor = (v: unknown): v is SearchCursor =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as SearchCursor).t === 'number' &&
  typeof (v as SearchCursor).c === 'string' &&
  typeof (v as SearchCursor).m === 'string';

function direction(q: Query): 'before' | 'after' {
  const d = q.get('direction');
  if (d === null || d === '' || d === 'before') return 'before';
  if (d === 'after') return 'after';
  throw bad("direction must be 'before' or 'after'");
}

function boolParam(q: Query, name: string, fallback: boolean): boolean {
  const v = q.get(name);
  if (v === null || v === '') return fallback;
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw bad(`${name} must be a boolean`);
}

function dateParam(q: Query, name: string): number | null {
  const v = q.get(name);
  if (v === null || v === '') return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw bad(`${name} must be an ISO 8601 datetime`);
  return t;
}

const words = (s: string | null) =>
  (s ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length > 0);

const byActivity = (a: ChatRec, b: ChatRec) => b.activityMs - a.activityMs || (a.chat.id < b.chat.id ? -1 : a.chat.id > b.chat.id ? 1 : 0);

export interface PendingSend {
  response: BSendResponse;
  /** True when the pending echo was already announced (echoMode 'pending-then-final'). */
  echoed: boolean;
  /** Confirm (or fail) the send. Idempotent. */
  finalize: () => void;
}

export class World {
  readonly accounts: BAccount[];
  private readonly chats = new Map<string, ChatRec>();
  private readonly assets = new Map<string, AssetRec>();
  /** `${chatID}\n${messageID}` → record. Sent messages are indexed under their pending AND final id. */
  private readonly index = new Map<string, MsgRec>();
  private nextMessageId = 900_000;
  private nextPending = 0;
  private nextAsset = 0;

  constructor(
    seed: SeedData,
    private readonly emit: Emit,
  ) {
    this.accounts = seed.accounts;
    for (const rec of seed.chats) {
      this.chats.set(rec.chat.id, rec);
      for (const m of rec.msgs) this.index.set(key(rec.chat.id, m.msg.id), m);
    }
    for (const a of seed.assets) this.assets.set(a.url, a);
  }

  // ───────────────────────── chats ─────────────────────────

  private rec(chatID: string): ChatRec {
    const rec = this.chats.get(chatID);
    if (!rec) throw notFound(`chat ${chatID}`);
    return rec;
  }

  private members(rec: ChatRec): ChatRec[] {
    return (rec.chat.merge?.chatIDs ?? []).map((id) => this.chats.get(id)).filter((r): r is ChatRec => r !== undefined);
  }

  private parent(rec: ChatRec): ChatRec | null {
    const id = rec.chat.mergedIntoChatID;
    return id ? (this.chats.get(id) ?? null) : null;
  }

  /** Where a send (or a control inbound) addressed to `rec` actually lands. */
  private route(rec: ChatRec): ChatRec {
    if (!rec.chat.merge) return rec;
    const members = this.members(rec);
    const preferred = members.find((m) => m.chat.id === rec.chat.merge?.defaultChatID);
    const target = preferred ?? [...members].sort(byActivity)[0];
    if (!target) throw bad('merged chat has no members');
    return target;
  }

  private preview(rec: ChatRec): BMessage | undefined {
    const own = (r: ChatRec) => {
      for (let i = r.msgs.length - 1; i >= 0; i--) if (r.msgs[i]!.listed) return r.msgs[i]!.msg;
      return undefined;
    };
    if (!rec.chat.merge) return own(rec);
    return this.members(rec)
      .map(own)
      .filter((m): m is BMessage => m !== undefined)
      .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))[0];
  }

  private publicChat(rec: ChatRec, maxParticipants: number): BChat {
    const chat = structuredClone(rec.chat);
    if (chat.merge) chat.unreadCount = this.members(rec).reduce((n, m) => n + m.chat.unreadCount, 0);
    const all = chat.participants.items;
    const items = maxParticipants < 0 ? all : all.slice(0, maxParticipants);
    chat.participants = { items, total: all.length, hasMore: items.length < all.length };
    return chat;
  }

  private listItem(rec: ChatRec): BChatListItem {
    const item: BChatListItem = this.publicChat(rec, 20);
    const preview = this.preview(rec);
    if (preview) item.preview = structuredClone(preview);
    return item;
  }

  private touch(rec: ChatRec, ms: number): void {
    rec.activityMs = Math.max(rec.activityMs, ms);
    rec.chat.lastActivity = new Date(rec.activityMs).toISOString();
    const parent = this.parent(rec);
    if (parent) this.touch(parent, ms);
  }

  /** chat.upserted for the chat and, when it is a merged member, for the merged chat too. */
  private chatChanged(rec: ChatRec): void {
    this.emit('chat.upserted', rec.chat.id, [rec.chat.id]);
    const parent = this.parent(rec);
    if (parent) this.emit('chat.upserted', parent.chat.id, [parent.chat.id]);
  }

  // ───────────────────────── contacts, and starting a chat ─────────────────────────

  /** People on an account there is no chat with yet. Invented, like everyone here; the same two on every account. */
  private strangers(accountID: string): BUser[] {
    return [
      { id: `@zofia.kellerman:${accountID}`, fullName: 'Zofia Kellerman', username: 'zofia.kellerman', phoneNumber: '+14155550142', isSelf: false },
      { id: `@wren.adler:${accountID}`, fullName: 'Wren Adler', username: 'wren.adler', email: 'wren@adler.example', isSelf: false },
      { id: `@nobody.home:${accountID}`, fullName: 'Nobody Home', username: 'nobody.home', isSelf: false, cannotMessage: true },
    ];
  }

  /** Everyone an account knows: the people of its chats, then those there is no chat with. */
  private known(accountID: string): BUser[] {
    if (!this.accounts.some((a) => a.accountID === accountID)) throw notFound(`account ${accountID}`);
    const seen = new Map<string, BUser>();
    for (const rec of this.chats.values()) {
      if (rec.chat.accountID !== accountID) continue;
      for (const u of rec.chat.participants.items) if (!u.isSelf && !seen.has(u.id)) seen.set(u.id, u);
    }
    for (const u of this.strangers(accountID)) if (!seen.has(u.id)) seen.set(u.id, u);
    return [...seen.values()];
  }

  /** GET /accounts/{id}/contacts?query=: those the query is found in (name, username, phone number, email). */
  searchContacts(accountID: string, q: Query): { items: BUser[] } {
    const query = (q.get('query') ?? '').trim().toLowerCase();
    if (query === '') throw new HttpError(400, 'INVALID_REQUEST', 'query is required');
    const hit = (u: BUser): boolean => [u.fullName, u.username, u.phoneNumber, u.email].some((v) => typeof v === 'string' && v.toLowerCase().includes(query));
    return { items: structuredClone(this.known(accountID).filter(hit)) };
  }

  /** POST /chats: a one-to-one chat (the one there is, if there is one) or a group. */
  createChat(body: Record<string, unknown>): BChat & { chatID: string; status: 'existing' | 'created' } {
    const { accountID, participantIDs, type } = body;
    if (typeof accountID !== 'string' || !Array.isArray(participantIDs) || participantIDs.length === 0 || participantIDs.some((p) => typeof p !== 'string')) {
      throw new HttpError(400, 'INVALID_REQUEST', 'accountID and participantIDs are required');
    }
    if (type !== 'single' && type !== 'group') throw new HttpError(400, 'INVALID_REQUEST', 'type must be single or group');
    if (type === 'single' && participantIDs.length !== 1) throw new HttpError(400, 'INVALID_REQUEST', 'a single chat has one participant');
    const known = this.known(accountID);
    const people = (participantIDs as string[]).map((id) => {
      const user = known.find((u) => u.id === id);
      if (!user) throw notFound(`user ${id}`);
      if (user.cannotMessage) throw new HttpError(400, 'INVALID_REQUEST', `cannot message ${id}`);
      return user;
    });
    if (type === 'single') {
      for (const rec of this.chats.values()) {
        const c = rec.chat;
        if (c.accountID === accountID && c.type === 'single' && c.participants.items.some((u) => u.id === people[0]!.id)) {
          return { ...structuredClone(c), chatID: c.id, status: 'existing' };
        }
      }
    }
    const account = this.accounts.find((a) => a.accountID === accountID)!;
    const index = this.chats.size;
    const now = Date.now();
    const items = [...people.map((u) => structuredClone(u)), { ...structuredClone(account.user), isSelf: true }];
    const first = (u: BUser): string => (u.fullName ?? u.id).split(/\s+/)[0]!;
    const chat = {
      id: `!made-${index}:fake`,
      accountID,
      network: account.network,
      title: type === 'single' ? (people[0]!.fullName ?? people[0]!.id) : people.map(first).join(', '),
      type,
      unreadCount: 0,
      participants: { items, hasMore: false, total: items.length },
      isArchived: false,
      isMuted: false,
      isPinned: false,
      isLowPriority: false,
      isMarkedUnread: false,
      isReadOnly: false,
      localChatID: String(1000 + index),
      lastActivity: new Date(now).toISOString(),
      draft: null,
      reminder: null,
      snooze: null,
    } as BChat;
    const rec: ChatRec = { chat, activityMs: now, msgs: [], sortBase: (((index * 7919) % 883) + 101) * 1_000_000, sortNext: 1 };
    this.chats.set(chat.id, rec);
    this.emit('chat.upserted', chat.id, [chat.id]);
    return { ...structuredClone(chat), chatID: chat.id, status: 'created' };
  }

  listChats(q: Query): Page<BChatListItem> {
    let limit = CHAT_LIST_DEFAULT;
    const rawLimit = q.get('limit');
    if (rawLimit !== null && rawLimit !== '') {
      limit = Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > CHAT_LIST_MAX) throw bad(`limit must be an integer between 1 and ${CHAT_LIST_MAX}`);
    }
    const dir = direction(q);
    const accountIDs = q.getAll('accountIDs');
    let all = [...this.chats.values()].sort(byActivity);
    if (accountIDs.length) all = all.filter((r) => accountIDs.includes(r.chat.accountID));

    const cursor = q.get('cursor');
    let page: ChatRec[];
    let hasMore: boolean;
    if (!cursor) {
      page = all.slice(0, limit);
      hasMore = all.length > limit;
    } else {
      const c = dec(cursor, isChatCursor);
      const older = (r: ChatRec) => r.activityMs < c.t || (r.activityMs === c.t && r.chat.id > c.id);
      const newer = (r: ChatRec) => r.activityMs > c.t || (r.activityMs === c.t && r.chat.id < c.id);
      if (dir === 'before') {
        const rest = all.filter(older);
        page = rest.slice(0, limit);
        hasMore = rest.length > limit;
      } else {
        const rest = all.filter(newer);
        page = rest.slice(Math.max(0, rest.length - limit));
        hasMore = rest.length > limit;
      }
    }
    const cur = (r: ChatRec | undefined) => (r ? enc({ t: r.activityMs, id: r.chat.id } satisfies ChatCursor) : null);
    return { items: page.map((r) => this.listItem(r)), hasMore, oldestCursor: cur(page[page.length - 1]), newestCursor: cur(page[0]) };
  }

  getChat(chatID: string, q: Query): BChat {
    let max = 100;
    const raw = q.get('maxParticipantCount');
    if (raw !== null && raw !== '') {
      max = Number(raw);
      if (!Number.isInteger(max) || max < -1 || max > 500) throw bad('maxParticipantCount must be -1 or 0-500');
    }
    return this.publicChat(this.rec(chatID), max);
  }

  /** Apply `fn` to the chat and, for a merged chat, to every member. Emits chat.upserted for each. */
  private applyToChat(chatID: string, fn: (rec: ChatRec) => void): BChat {
    const rec = this.rec(chatID);
    for (const r of [rec, ...this.members(rec)]) fn(r);
    for (const r of this.members(rec)) this.emit('chat.upserted', r.chat.id, [r.chat.id]);
    this.chatChanged(rec);
    return this.publicChat(rec, 100);
  }

  patchChat(chatID: string, body: Record<string, unknown>): BChat {
    const flags = ['isArchived', 'isMuted', 'isPinned', 'isLowPriority'] as const;
    for (const f of flags) if (body[f] !== undefined && typeof body[f] !== 'boolean') throw bad(`${f} must be a boolean`);
    for (const f of ['title', 'description'] as const) {
      if (body[f] !== undefined && body[f] !== null && typeof body[f] !== 'string') throw bad(`${f} must be a string or null`);
    }
    const draft = body.draft;
    if (draft !== undefined && draft !== null && (typeof draft !== 'object' || typeof (draft as { text?: unknown }).text !== 'string')) {
      throw bad('draft must be {text} or null');
    }
    return this.applyToChat(chatID, (r) => {
      for (const f of flags) if (typeof body[f] === 'boolean') r.chat[f] = body[f];
      if (typeof body.title === 'string') r.chat.title = body.title;
      if (body.description !== undefined) r.chat.description = body.description as string | null;
      if (draft !== undefined) r.chat.draft = draft === null ? null : { text: (draft as { text: string }).text };
    });
  }

  archive(chatID: string, body: Record<string, unknown>): void {
    if (body.archived !== undefined && typeof body.archived !== 'boolean') throw bad('archived must be a boolean');
    const archived = body.archived !== false;
    this.applyToChat(chatID, (r) => {
      r.chat.isArchived = archived;
    });
  }

  markRead(chatID: string, body: Record<string, unknown>): BChat {
    if (body.messageID !== undefined && typeof body.messageID !== 'string') throw bad('messageID must be a string');
    return this.applyToChat(chatID, (r) => {
      r.chat.unreadCount = 0;
      r.chat.unreadMentionsCount = 0;
      r.chat.isMarkedUnread = false;
      for (const m of r.msgs) m.msg.isUnread = false;
      const last = r.msgs.filter((m) => m.listed).at(-1);
      if (last) r.chat.lastReadMessageSortKey = last.msg.sortKey;
    });
  }

  markUnread(chatID: string, body: Record<string, unknown>): BChat {
    if (body.messageID !== undefined && typeof body.messageID !== 'string') throw bad('messageID must be a string');
    return this.applyToChat(chatID, (r) => {
      r.chat.isMarkedUnread = true;
    });
  }

  setReminder(chatID: string, body: Record<string, unknown>): void {
    const reminder = body.reminder as { remindAt?: unknown; dismissOnIncomingMessage?: unknown } | undefined;
    if (!reminder || typeof reminder.remindAt !== 'string' || Number.isNaN(Date.parse(reminder.remindAt))) {
      throw bad('reminder.remindAt must be an ISO 8601 datetime');
    }
    this.applyToChat(chatID, (r) => {
      r.chat.reminder = { remindAt: reminder.remindAt as string, dismissOnIncomingMessage: reminder.dismissOnIncomingMessage === true };
    });
  }

  clearReminder(chatID: string): void {
    this.applyToChat(chatID, (r) => {
      r.chat.reminder = null;
    });
  }

  // ───────────────────────── messages ─────────────────────────

  private find(chatID: string, messageID: string): { rec: ChatRec; m: MsgRec } {
    const chat = this.rec(chatID);
    for (const rec of [chat, ...this.members(chat)]) {
      const m = this.index.get(key(rec.chat.id, messageID));
      if (m) return { rec, m };
    }
    throw notFound(`message ${messageID}`);
  }

  private nextSortKey(rec: ChatRec): string {
    return String(rec.sortBase + rec.sortNext++).padStart(12, '0');
  }

  private selfOf(rec: ChatRec): { id: string; name: string } {
    const me = rec.chat.participants.items.find((p) => p.isSelf);
    return { id: me?.id ?? '@self:unknown', name: me?.fullName ?? 'Me' };
  }

  listMessages(chatID: string, q: Query): Page<BMessage> {
    const rec = this.rec(chatID);
    const dir = direction(q);
    // A merged chat holds no messages of its own: this is simply empty.
    const all = rec.msgs.filter((m) => m.listed).map((m) => m.msg);
    const cursor = q.get('cursor');
    let page: BMessage[];
    let hasMore: boolean;
    if (!cursor) {
      page = all.slice(Math.max(0, all.length - MESSAGE_PAGE));
      hasMore = all.length > MESSAGE_PAGE;
    } else {
      const c = dec(cursor, isMsgCursor);
      if (dir === 'before') {
        const rest = all.filter((m) => m.sortKey < c.k);
        page = rest.slice(Math.max(0, rest.length - MESSAGE_PAGE));
        hasMore = rest.length > MESSAGE_PAGE;
      } else {
        const rest = all.filter((m) => m.sortKey > c.k);
        page = rest.slice(0, MESSAGE_PAGE);
        hasMore = rest.length > MESSAGE_PAGE;
      }
    }
    const cur = (m: BMessage | undefined) => (m ? enc({ k: m.sortKey } satisfies MsgCursor) : null);
    // Newest first within the page.
    return { items: structuredClone(page).reverse(), hasMore, oldestCursor: cur(page[0]), newestCursor: cur(page[page.length - 1]) };
  }

  getMessage(chatID: string, messageID: string): BMessage {
    return structuredClone(this.find(chatID, messageID).m.msg);
  }

  /**
   * Accept a send. The message exists at once under a pending id; `finalize`
   * turns it into the confirmed message (new id, new sortKey, network timestamp)
   * or, with `failSends`, into a failed one that keeps the pending id.
   */
  beginSend(chatID: string, body: Record<string, unknown>, cfg: Readonly<Config>): PendingSend {
    const target = this.route(this.rec(chatID));
    if (body.text !== undefined && typeof body.text !== 'string') throw bad('text must be a string');
    if (body.replyToMessageID !== undefined && typeof body.replyToMessageID !== 'string') throw bad('replyToMessageID must be a string');
    const text = typeof body.text === 'string' ? body.text : '';
    if (body.attachment !== undefined) throw bad('fake-beeper does not support sending attachments');
    if (text.trim() === '') throw bad('text must not be empty');
    if (target.chat.isReadOnly) throw new HttpError(403, 'FORBIDDEN', 'chat is read-only');

    const now = Date.now();
    const self = this.selfOf(target);
    const pendingId = `pending-${(++this.nextPending).toString(36)}-${now.toString(36)}`;
    const msg: BMessage = {
      id: pendingId,
      accountID: target.chat.accountID,
      chatID: target.chat.id,
      senderID: self.id,
      senderName: self.name,
      sortKey: this.nextSortKey(target),
      timestamp: new Date(now).toISOString(),
      isSender: true,
      isUnread: false,
      type: 'TEXT',
      text: asHtml(text),
      sendStatus: { status: 'PENDING', timestamp: new Date(now).toISOString() },
    };
    if (typeof body.replyToMessageID === 'string') msg.linkedMessageID = body.replyToMessageID;
    const echoed = cfg.echoMode === 'pending-then-final';
    const m: MsgRec = { msg, pendingId, listed: echoed };
    target.msgs.push(m);
    this.index.set(key(target.chat.id, pendingId), m);
    if (echoed) {
      this.touch(target, now);
      this.emit('message.upserted', target.chat.id, [pendingId], [structuredClone(msg)]);
      this.chatChanged(target);
    }

    const fail = cfg.failSends;
    let done = false;
    const finalize = () => {
      if (done) return;
      done = true;
      const at = Date.now();
      const ts = new Date(at).toISOString();
      if (fail !== 'none') {
        const wasListed = m.listed;
        m.listed = false;
        msg.sendStatus =
          fail === 'retriable'
            ? { status: 'FAIL_RETRIABLE', timestamp: ts, reason: 'NETWORK_ERROR', message: 'The network did not accept the message. Try again.' }
            : { status: 'FAIL_PERMANENT', timestamp: ts, reason: 'REJECTED', message: 'The network rejected the message.' };
        this.emit('message.upserted', target.chat.id, [pendingId], [structuredClone(msg)]);
        if (wasListed) this.chatChanged(target);
        return;
      }
      // The network confirmed: final id, final position, network timestamp.
      const at2 = Math.max(at, target.activityMs + 1);
      target.msgs.splice(target.msgs.indexOf(m), 1);
      msg.id = String(++this.nextMessageId);
      msg.sortKey = this.nextSortKey(target);
      msg.timestamp = new Date(at2).toISOString();
      msg.sendStatus = { status: 'SUCCESS', timestamp: ts };
      m.listed = true;
      target.msgs.push(m);
      this.index.set(key(target.chat.id, msg.id), m);
      this.touch(target, at2);
      this.emit('message.upserted', target.chat.id, [msg.id], [structuredClone(msg)]);
      this.chatChanged(target);
    };
    return { response: { chatID: target.chat.id, pendingMessageID: pendingId }, echoed, finalize };
  }

  editMessage(chatID: string, messageID: string, body: Record<string, unknown>): BUpdateResponse {
    const { rec, m } = this.find(chatID, messageID);
    if (typeof body.text !== 'string' || body.text.trim() === '') throw bad('text must be a non-empty string');
    if (!m.msg.isSender) throw new HttpError(403, 'FORBIDDEN', 'only your own messages can be edited');
    if (m.msg.isDeleted) throw bad('message is deleted');
    if (m.msg.attachments?.length) throw bad('messages with attachments cannot be edited');
    if (m.msg.sendStatus?.status !== 'SUCCESS') throw bad('message has not been sent');
    const level = rec.chat.capabilities?.edit;
    if (level !== undefined && level < 1) throw bad('this chat does not support editing');
    m.msg.text = asHtml(body.text);
    m.msg.editedTimestamp = new Date().toISOString();
    this.emit('message.upserted', rec.chat.id, [m.msg.id], [structuredClone(m.msg)]);
    if (rec.msgs.filter((x) => x.listed).at(-1) === m) this.chatChanged(rec);
    return { ...structuredClone(m.msg), messageID: m.msg.id, success: true };
  }

  deleteMessage(chatID: string, messageID: string, q: Query): void {
    const forEveryone = boolParam(q, 'forEveryone', false);
    const { rec, m } = this.find(chatID, messageID);
    if (m.msg.id !== messageID || (m.msg.sendStatus && m.msg.sendStatus.status !== 'SUCCESS')) {
      throw bad('pending message ids are not accepted: messages cannot be deleted while sending');
    }
    const level = rec.chat.capabilities?.delete;
    if (level !== undefined && level < 1) throw bad('this chat does not support deleting');
    const wasLast = rec.msgs.filter((x) => x.listed).at(-1) === m;
    if (forEveryone) {
      if (!m.msg.isSender) throw new HttpError(403, 'FORBIDDEN', 'only your own messages can be deleted for everyone');
      m.msg.isDeleted = true;
      delete m.msg.text;
      delete m.msg.attachments;
      delete m.msg.reactions;
      delete m.msg.links;
      this.emit('message.upserted', rec.chat.id, [m.msg.id], [structuredClone(m.msg)]);
    } else {
      rec.msgs.splice(rec.msgs.indexOf(m), 1);
      this.index.delete(key(rec.chat.id, m.msg.id));
      if (m.pendingId) this.index.delete(key(rec.chat.id, m.pendingId));
      this.emit('message.deleted', rec.chat.id, [m.msg.id]);
    }
    if (wasLast) this.chatChanged(rec);
  }

  addReaction(chatID: string, messageID: string, body: Record<string, unknown>): BReactionAddResponse {
    const { rec, m } = this.find(chatID, messageID);
    const reactionKey = body.reactionKey;
    if (typeof reactionKey !== 'string' || reactionKey === '') throw bad('reactionKey must be a non-empty string');
    if (body.transactionID !== undefined && typeof body.transactionID !== 'string') throw bad('transactionID must be a string');
    this.assertCanReact(rec, m);
    const me = this.selfOf(rec).id;
    const reactions = (m.msg.reactions ??= []);
    if (!reactions.some((r) => r.participantID === me && r.reactionKey === reactionKey)) {
      reactions.push({ id: `${me}${reactionKey}`, participantID: me, reactionKey, emoji: !/^[\w:-]+$/.test(reactionKey) });
      this.emit('message.upserted', rec.chat.id, [m.msg.id], [structuredClone(m.msg)]);
    }
    const transactionID = typeof body.transactionID === 'string' ? body.transactionID : `txn-${Date.now().toString(36)}`;
    return { chatID: rec.chat.id, messageID: m.msg.id, reactionKey, success: true, transactionID };
  }

  removeReaction(chatID: string, messageID: string, reactionKey: string): BReactionDeleteResponse {
    const { rec, m } = this.find(chatID, messageID);
    this.assertCanReact(rec, m);
    const me = this.selfOf(rec).id;
    const before = m.msg.reactions ?? [];
    const after = before.filter((r) => !(r.participantID === me && r.reactionKey === reactionKey));
    if (after.length !== before.length) {
      m.msg.reactions = after;
      this.emit('message.upserted', rec.chat.id, [m.msg.id], [structuredClone(m.msg)]);
    }
    return { chatID: rec.chat.id, messageID: m.msg.id, reactionKey, success: true };
  }

  private assertCanReact(rec: ChatRec, m: MsgRec): void {
    const level = rec.chat.capabilities?.reaction;
    if (level !== undefined && level < 1) throw bad('this chat does not support reactions');
    if (m.msg.isDeleted) throw bad('message is deleted');
  }

  // ───────────────────────── search ─────────────────────────

  private matchesChat(rec: ChatRec, terms: string[], scope: string | null): boolean {
    const title = `${rec.chat.title} ${rec.chat.network}`.toLowerCase();
    const people = rec.chat.participants.items.map((p) => `${p.fullName ?? ''} ${p.username ?? ''}`.toLowerCase()).join(' ');
    const hay = scope === 'titles' ? title : scope === 'participants' ? people : `${title} ${people}`;
    return terms.every((w) => hay.includes(w));
  }

  searchChats(q: Query): Page<BChat> {
    const limit = searchLimit(q, 50);
    const dir = direction(q);
    const scope = q.get('scope');
    if (scope !== null && scope !== 'titles' && scope !== 'participants') throw bad("scope must be 'titles' or 'participants'");
    const inbox = q.get('inbox');
    if (inbox !== null && !['primary', 'low-priority', 'archive'].includes(inbox)) throw bad('invalid inbox');
    const type = q.get('type');
    if (type !== null && !['single', 'group', 'any'].includes(type)) throw bad('invalid type');
    const terms = words(q.get('query'));
    const accountIDs = q.getAll('accountIDs');
    const includeMuted = boolParam(q, 'includeMuted', true);
    const unreadOnly = boolParam(q, 'unreadOnly', false);
    const after = dateParam(q, 'lastActivityAfter');
    const before = dateParam(q, 'lastActivityBefore');

    const all = [...this.chats.values()].sort(byActivity).filter((r) => {
      const c = r.chat;
      if (accountIDs.length && !accountIDs.includes(c.accountID)) return false;
      if (inbox === 'primary' && (c.isArchived || c.isLowPriority)) return false;
      if (inbox === 'low-priority' && (c.isArchived || !c.isLowPriority)) return false;
      if (inbox === 'archive' && !c.isArchived) return false;
      if (!includeMuted && c.isMuted) return false;
      if (unreadOnly && !(this.publicChat(r, 0).unreadCount > 0 || c.isMarkedUnread)) return false;
      if ((type === 'single' || type === 'group') && c.type !== type) return false;
      if (after !== null && !(r.activityMs > after)) return false;
      if (before !== null && !(r.activityMs < before)) return false;
      return this.matchesChat(r, terms, scope);
    });

    const cursor = q.get('cursor');
    let page: ChatRec[];
    let hasMore: boolean;
    if (!cursor) {
      page = all.slice(0, limit);
      hasMore = all.length > limit;
    } else {
      const c = dec(cursor, isChatCursor);
      if (dir === 'before') {
        const rest = all.filter((r) => r.activityMs < c.t || (r.activityMs === c.t && r.chat.id > c.id));
        page = rest.slice(0, limit);
        hasMore = rest.length > limit;
      } else {
        const rest = all.filter((r) => r.activityMs > c.t || (r.activityMs === c.t && r.chat.id < c.id));
        page = rest.slice(Math.max(0, rest.length - limit));
        hasMore = rest.length > limit;
      }
    }
    const cur = (r: ChatRec | undefined) => (r ? enc({ t: r.activityMs, id: r.chat.id } satisfies ChatCursor) : null);
    return { items: page.map((r) => this.publicChat(r, 20)), hasMore, oldestCursor: cur(page[page.length - 1]), newestCursor: cur(page[0]) };
  }

  searchMessages(q: Query): Page<BMessage> {
    const limit = searchLimit(q, SEARCH_PAGE_MAX);
    const dir = direction(q);
    const terms = words(q.get('query'));
    const accountIDs = q.getAll('accountIDs');
    const chatIDs = new Set<string>();
    for (const id of q.getAll('chatIDs')) {
      chatIDs.add(id);
      const rec = this.chats.get(id);
      if (rec) for (const m of this.members(rec)) chatIDs.add(m.chat.id);
    }
    const chatType = q.get('chatType');
    if (chatType !== null && chatType !== 'group' && chatType !== 'single') throw bad("chatType must be 'group' or 'single'");
    const excludeLow = boolParam(q, 'excludeLowPriority', true);
    const includeMuted = boolParam(q, 'includeMuted', true);
    const sender = q.get('sender');
    const after = dateParam(q, 'dateAfter');
    const before = dateParam(q, 'dateBefore');
    const media = q.getAll('mediaTypes');

    const hits: Array<{ t: number; msg: BMessage }> = [];
    for (const rec of this.chats.values()) {
      const c = rec.chat;
      if (chatIDs.size && !chatIDs.has(c.id)) continue;
      if (accountIDs.length && !accountIDs.includes(c.accountID)) continue;
      if (chatType && c.type !== chatType) continue;
      if (excludeLow && c.isLowPriority) continue;
      if (!includeMuted && c.isMuted) continue;
      for (const m of rec.msgs) {
        if (!m.listed || m.msg.isDeleted) continue;
        const msg = m.msg;
        const t = Date.parse(msg.timestamp);
        if (after !== null && !(t > after)) continue;
        if (before !== null && !(t < before)) continue;
        if (sender === 'me' && !msg.isSender) continue;
        if (sender === 'others' && msg.isSender) continue;
        if (sender && sender !== 'me' && sender !== 'others' && msg.senderID !== sender) continue;
        if (media.length && !matchesMedia(msg, media)) continue;
        const text = (msg.text ?? '').toLowerCase();
        if (!terms.every((w) => text.includes(w))) continue;
        hits.push({ t, msg });
      }
    }
    // Newest first; ties broken by chat then message id so paging is stable.
    const cmp = (a: SearchCursor, b: SearchCursor) => b.t - a.t || (a.c < b.c ? -1 : a.c > b.c ? 1 : 0) || (a.m < b.m ? -1 : a.m > b.m ? 1 : 0);
    const pos = (h: { t: number; msg: BMessage }): SearchCursor => ({ t: h.t, c: h.msg.chatID, m: h.msg.id });
    hits.sort((a, b) => cmp(pos(a), pos(b)));

    const cursor = q.get('cursor');
    let page: typeof hits;
    let hasMore: boolean;
    if (!cursor) {
      page = hits.slice(0, limit);
      hasMore = hits.length > limit;
    } else {
      const c = dec(cursor, isSearchCursor);
      if (dir === 'before') {
        const rest = hits.filter((h) => cmp(pos(h), c) > 0);
        page = rest.slice(0, limit);
        hasMore = rest.length > limit;
      } else {
        const rest = hits.filter((h) => cmp(pos(h), c) < 0);
        page = rest.slice(Math.max(0, rest.length - limit));
        hasMore = rest.length > limit;
      }
    }
    const cur = (h: (typeof hits)[number] | undefined) => (h ? enc(pos(h)) : null);
    return { items: page.map((h) => structuredClone(h.msg)), hasMore, oldestCursor: cur(page[page.length - 1]), newestCursor: cur(page[0]) };
  }

  search(q: Query): BSearchResponse {
    const query = q.get('query');
    if (query === null || query.trim() === '') throw bad('query is required');
    const terms = words(query);
    const sorted = [...this.chats.values()].sort(byActivity);
    const chats = sorted.filter((r) => this.matchesChat(r, terms, 'titles')).slice(0, 10);
    const inGroups = sorted.filter((r) => r.chat.type === 'group' && this.matchesChat(r, terms, 'participants')).slice(0, 10);
    const messages = this.searchMessages(new URLSearchParams({ query }));
    const referenced: BSearchResponse['results']['messages']['chats'] = {};
    for (const m of messages.items) {
      const rec = this.chats.get(m.chatID);
      if (rec) referenced[m.chatID] = this.publicChat(rec, 20);
    }
    return {
      results: {
        chats: chats.map((r) => this.publicChat(r, 20)),
        in_groups: inGroups.map((r) => this.publicChat(r, 20)),
        messages: { ...messages, chats: referenced },
      },
    };
  }

  // ───────────────────────── assets ─────────────────────────

  asset(url: string): AssetRec | undefined {
    return this.assets.get(url);
  }

  // ───────────────────────── control ─────────────────────────

  /** Someone else sends a message. */
  inbound(req: InboundRequest): BMessage {
    if (typeof req.chatID !== 'string') throw bad('chatID must be a string');
    if (typeof req.text !== 'string') throw bad('text must be a string');
    if (req.senderID !== undefined && typeof req.senderID !== 'string') throw bad('senderID must be a string');
    const target = this.route(this.rec(req.chatID));
    const others = target.chat.participants.items.filter((p) => !p.isSelf);
    const sender = req.senderID !== undefined ? (others.find((p) => p.id === req.senderID) ?? { id: req.senderID, fullName: req.senderID }) : others[0];
    if (!sender) throw bad('chat has nobody else in it; pass senderID');

    const now = Math.max(Date.now(), target.activityMs + 1);
    const msg: BMessage = {
      id: String(++this.nextMessageId),
      accountID: target.chat.accountID,
      chatID: target.chat.id,
      senderID: sender.id,
      senderName: sender.fullName ?? sender.id,
      sortKey: this.nextSortKey(target),
      timestamp: new Date(now).toISOString(),
      isSender: false,
      isUnread: true,
      type: 'TEXT',
    };
    if (req.text !== '') msg.text = asHtml(req.text);
    if (req.attachment) {
      const name = `inbound-${++this.nextAsset}`;
      const url = `mxc://fake/${name}`;
      const n = this.nextAsset;
      this.assets.set(url, { url, mime: 'image/png', fileName: `${name}.png`, color: [(n * 67) % 256, (n * 131) % 256, (n * 197) % 256] });
      msg.type = 'IMAGE';
      msg.attachments = [{ type: 'img', id: url, srcURL: url, mimeType: 'image/png', fileName: `${name}.png`, fileSize: 1024, size: { width: 320, height: 240 } }];
    }
    const m: MsgRec = { msg, pendingId: null, listed: true };
    target.msgs.push(m);
    this.index.set(key(target.chat.id, msg.id), m);
    target.chat.unreadCount += 1;
    // An inbound message brings an archived chat back.
    target.chat.isArchived = false;
    const parent = this.parent(target);
    if (parent) parent.chat.isArchived = false;
    this.touch(target, now);
    this.emit('message.upserted', target.chat.id, [msg.id], [structuredClone(msg)]);
    this.chatChanged(target);
    return structuredClone(msg);
  }

  dump(): StateDump {
    const recs = [...this.chats.values()].sort(byActivity);
    return {
      chats: recs.map((r) => {
        const item: BChatListItem = this.publicChat(r, -1);
        const preview = this.preview(r);
        if (preview) item.preview = structuredClone(preview);
        return item;
      }),
      messages: recs.flatMap((r) => r.msgs.map((m) => structuredClone(m.msg))),
    };
  }
}

function key(chatID: string, messageID: string): string {
  return `${chatID}\n${messageID}`;
}

function searchLimit(q: Query, max: number): number {
  const raw = q.get('limit');
  if (raw === null || raw === '') return Math.min(20, max);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw bad(`limit must be an integer between 1 and ${max}`);
  return n;
}

function matchesMedia(msg: BMessage, wanted: string[]): boolean {
  const kinds = new Set<string>();
  for (const a of msg.attachments ?? []) kinds.add(a.type === 'img' ? 'image' : a.type === 'video' ? 'video' : 'file');
  if (msg.links?.length) kinds.add('link');
  if (wanted.includes('any')) return kinds.size > 0;
  return wanted.some((w) => kinds.has(w));
}
