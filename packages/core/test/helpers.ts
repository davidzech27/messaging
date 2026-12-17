import type { Chat, Message, ServerEvent } from '@bxs/contract';
import {
  BeeperError,
  type BAccount,
  type BChat,
  type BUser,
  type BChatPatch,
  type BeeperPort,
  type BMessage,
  type BPage,
  type BStreamEvent,
  type StreamHandlers,
} from '../src/beeper/port.ts';
import type { Config } from '../src/config.ts';
import { Core } from '../src/core.ts';
import type { SequencedEvent } from '../src/hub.ts';
import { Http } from '../src/http/server.ts';
import { silentLogger } from '../src/log.ts';

export const ME = '@me:test';
const BASE_TS = Date.UTC(2026, 0, 1);

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type Falsy = null | undefined | false;

/** Polls until `probe` (sync or async) yields something truthy. */
export async function waitFor<T>(what: string, probe: () => T | Falsy | Promise<T | Falsy>, timeoutMs = 2000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

export interface Write {
  name: string;
  chatId: string;
  args: unknown[];
}

/** An in-memory Beeper behind BeeperPort. Records every call; write calls separately. */
export class StubBeeper implements BeeperPort {
  chats = new Map<string, BChat>();
  threads = new Map<string, BMessage[]>();
  reads: string[] = [];
  writes: Write[] = [];
  handlers: StreamHandlers | null = null;

  down = false;
  dropEvents = false;
  echoMode: 'final-only' | 'pending-then-final' = 'final-only';
  eventBeforeResponse = false;
  sendDelayMs = 5;
  failSends: 'none' | 'retriable' | 'permanent' = 'none';
  /** Thrown by every non-send write when set. */
  failWrites: BeeperError | null = null;
  /** Thrown by sendMessage when set (cleared after `sendErrorTimes` throws). */
  sendError: BeeperError | null = null;
  pageSize = 20;
  /** Runs at the start of every write, before it is recorded. */
  onWrite: (name: string) => void = () => {};
  private nextId = 1000;
  private pending = new Map<string, BMessage>();

  // ── building the world ──

  addChat(id: string, extra: Partial<BChat> = {}): BChat {
    const chat: BChat = {
      id,
      title: id,
      network: 'TestNet',
      type: 'single',
      unreadCount: 0,
      isArchived: false,
      participants: { items: [{ id: ME, fullName: 'Me', isSelf: true }, { id: `@other:${id}`, fullName: `Other ${id}` }], total: 2, hasMore: false },
      lastActivity: new Date(BASE_TS).toISOString(),
      ...extra,
    };
    this.chats.set(id, chat);
    this.threads.set(id, []);
    return chat;
  }

  addMessage(chatId: string, text: string, extra: Partial<BMessage> = {}): BMessage {
    const thread = this.threads.get(chatId) as BMessage[];
    const n = this.nextId++;
    const ts = extra.timestamp ? Date.parse(extra.timestamp) : BASE_TS + n * 1000;
    const message: BMessage = {
      id: String(n),
      chatID: chatId,
      senderID: `@other:${chatId}`,
      senderName: `Other ${chatId}`,
      sortKey: String(n),
      timestamp: new Date(ts).toISOString(),
      isSender: false,
      text,
      type: 'TEXT',
      ...extra,
    };
    thread.push(message);
    const chat = this.chats.get(chatId) as BChat;
    chat.lastActivity = message.timestamp;
    return message;
  }

  /** Someone else writes: Beeper stores it, counts it unread, unarchives the chat and announces it. */
  inbound(chatId: string, text: string, ts = Date.now()): BMessage {
    const message = this.addMessage(chatId, text, { timestamp: new Date(ts).toISOString() });
    const chat = this.chats.get(chatId) as BChat;
    chat.unreadCount = (chat.unreadCount ?? 0) + 1;
    chat.isArchived = false;
    this.emit({ type: 'message.upserted', chatID: chatId, ids: [message.id], entries: [structuredClone(message)] });
    return message;
  }

  emit(event: BStreamEvent): void {
    if (!this.dropEvents && !this.down) this.handlers?.onEvent(event);
  }

  private check(name: string): void {
    this.reads.push(name);
    if (this.down) throw new BeeperError('http', 'stub is down', 503);
  }

  private write(name: string, chatId: string, ...args: unknown[]): void {
    this.onWrite(name);
    if (this.down) throw new BeeperError('http', 'stub is down', 503);
    this.writes.push({ name, chatId, args });
    if (name !== 'sendMessage' && this.failWrites) throw this.failWrites;
  }

  private chatOf(id: string): BChat {
    const chat = this.chats.get(id);
    if (!chat) throw new BeeperError('http', 'no such chat', 404);
    return chat;
  }

  private find(chatId: string, messageId: string): BMessage {
    const message = (this.threads.get(chatId) ?? []).find((m) => m.id === messageId);
    if (!message) throw new BeeperError('http', 'no such message', 404);
    return message;
  }

  private preview(chat: BChat): BMessage | undefined {
    const ids = chat.merge?.chatIDs ?? [chat.id];
    return ids
      .map((id) => (this.threads.get(id) ?? []).at(-1))
      .filter((m): m is BMessage => m !== undefined)
      .sort((a, b) => Date.parse(b.timestamp as string) - Date.parse(a.timestamp as string))[0];
  }

  /** The user's accounts, and who each finds for a query (matched on the name, any case). */
  accounts: BAccount[] = [];
  contacts = new Map<string, BUser[]>();
  async listAccounts() {
    this.check('listAccounts');
    return structuredClone(this.accounts);
  }
  async searchContacts(accountId: string, query: string) {
    this.check(`searchContacts ${accountId} ${query}`);
    return structuredClone((this.contacts.get(accountId) ?? []).filter((u) => `${u.fullName} ${u.username ?? ''}`.toLowerCase().includes(query.toLowerCase())));
  }

  // ── BeeperPort: reads ──

  async version() {
    this.check('version');
    return 'stub-1';
  }
  async selfIds() {
    this.check('selfIds');
    return [ME];
  }
  async listChats(cursor: string | null, limit: number): Promise<BPage<BChat>> {
    this.check('listChats');
    const all = [...this.chats.values()].sort((a, b) => Date.parse(b.lastActivity as string) - Date.parse(a.lastActivity as string));
    const from = cursor ? Number(cursor) : 0;
    const items = all.slice(from, from + limit).map((c) => structuredClone({ ...c, preview: this.preview(c) }));
    const more = from + limit < all.length;
    return { items, hasMore: more, oldestCursor: more ? String(from + limit) : null };
  }
  async getChat(chatId: string) {
    this.check('getChat');
    const chat = this.chats.get(chatId);
    return chat ? structuredClone(chat) : null;
  }
  async listMessages(chatId: string, cursor: string | null): Promise<BPage<BMessage>> {
    this.check('listMessages');
    const newestFirst = [...(this.threads.get(chatId) ?? [])].reverse();
    const from = cursor ? Number(cursor) : 0;
    const more = from + this.pageSize < newestFirst.length;
    return {
      items: structuredClone(newestFirst.slice(from, from + this.pageSize)),
      hasMore: more,
      oldestCursor: more ? String(from + this.pageSize) : null,
    };
  }
  async getMessage(chatId: string, messageId: string) {
    this.check('getMessage');
    const pending = this.pending.get(messageId);
    if (pending) return structuredClone(pending);
    const found = (this.threads.get(chatId) ?? []).find((m) => m.id === messageId);
    return found ? structuredClone(found) : null;
  }
  async searchMessages(query: string) {
    this.check('searchMessages');
    return structuredClone([...this.threads.values()].flat().filter((m) => (m.text ?? '').includes(query)));
  }

  // ── BeeperPort: writes ──

  /** Thrown by createChat when set. */
  createError: BeeperError | null = null;
  async createChat(accountId: string, userIds: string[]) {
    this.write('createChat', accountId, userIds);
    if (this.createError) throw this.createError;
    // A one-to-one chat Beeper already has is the one it answers with.
    const held = userIds.length === 1 && [...this.chats.values()].find((c) => c.accountID === accountId && c.type !== 'group' && c.participants?.items?.some((u) => u.id === userIds[0]));
    if (held) return structuredClone(held);
    const known = (id: string): BUser => (this.contacts.get(accountId) ?? []).find((u) => u.id === id) ?? { id };
    const me = this.accounts.find((a) => a.accountID === accountId)?.user ?? { id: ME, isSelf: true };
    const people = userIds.map(known);
    const id = `new-${this.nextId++}`;
    return structuredClone(
      this.addChat(id, {
        accountID: accountId,
        network: this.accounts.find((a) => a.accountID === accountId)?.network ?? 'TestNet',
        type: userIds.length === 1 ? 'single' : 'group',
        title: people.map((u) => u.fullName ?? u.id).join(', '),
        participants: { items: [me, ...people], total: people.length + 1, hasMore: false },
        lastActivity: new Date().toISOString(),
      }),
    );
  }

  async sendMessage(chatId: string, text: string, replyToId: string | null) {
    this.write('sendMessage', chatId, text, replyToId);
    if (this.sendError) throw this.sendError;
    const chat = this.chatOf(chatId);
    const target = chat.merge?.chatIDs?.[0] ?? chatId;
    const pendingId = `pending-${this.nextId++}`;
    const message: BMessage = {
      id: pendingId,
      chatID: target,
      senderID: ME,
      senderName: 'Me',
      sortKey: '',
      timestamp: new Date().toISOString(),
      isSender: true,
      text: asBeeperHolds(text),
      type: 'TEXT',
      sendStatus: { status: 'PENDING' },
    };
    if (replyToId) message.linkedMessageID = replyToId;
    this.pending.set(pendingId, message);
    if (this.echoMode === 'pending-then-final') {
      this.emit({ type: 'message.upserted', chatID: target, ids: [pendingId], entries: [structuredClone(message)] });
    }
    const fail = this.failSends;
    const finalize = () => {
      if (fail !== 'none') {
        message.sendStatus = { status: fail === 'retriable' ? 'FAIL_RETRIABLE' : 'FAIL_PERMANENT', message: 'network said no' };
        this.emit({ type: 'message.upserted', chatID: target, ids: [pendingId], entries: [structuredClone(message)] });
        return;
      }
      const n = this.nextId++;
      message.id = String(n);
      message.sortKey = String(n);
      message.timestamp = new Date().toISOString();
      message.sendStatus = { status: 'SUCCESS' };
      (this.threads.get(target) as BMessage[]).push(message);
      (this.chats.get(target) as BChat).lastActivity = message.timestamp;
      this.emit({ type: 'message.upserted', chatID: target, ids: [message.id], entries: [structuredClone(message)] });
    };
    if (this.eventBeforeResponse) {
      finalize();
      await sleep(5);
    } else setTimeout(finalize, this.sendDelayMs);
    return { chatID: target, pendingMessageID: pendingId };
  }
  async editMessage(chatId: string, messageId: string, text: string) {
    this.write('editMessage', chatId, messageId, text);
    const message = this.find(chatId, messageId);
    message.text = asBeeperHolds(text);
    message.editedTimestamp = new Date().toISOString();
    return structuredClone(message);
  }
  async deleteMessage(chatId: string, messageId: string, forEveryone: boolean) {
    this.write('deleteMessage', chatId, messageId, forEveryone);
    this.find(chatId, messageId).isDeleted = true;
  }
  async addReaction(chatId: string, messageId: string, key: string) {
    this.write('addReaction', chatId, messageId, key);
    const message = this.find(chatId, messageId);
    message.reactions = [...(message.reactions ?? []), { id: ME, participantID: ME, reactionKey: key }];
  }
  async removeReaction(chatId: string, messageId: string, key: string) {
    this.write('removeReaction', chatId, messageId, key);
    const message = this.find(chatId, messageId);
    message.reactions = (message.reactions ?? []).filter((r) => !(r.participantID === ME && r.reactionKey === key));
  }
  async archiveChat(chatId: string, archived: boolean) {
    this.write('archiveChat', chatId, archived);
    this.chatOf(chatId).isArchived = archived;
  }
  async markRead(chatId: string, through: string | null) {
    this.write('markRead', chatId, through);
    const chat = this.chatOf(chatId);
    chat.unreadCount = 0;
    chat.isMarkedUnread = false;
    return structuredClone(chat);
  }
  async markUnread(chatId: string) {
    this.write('markUnread', chatId);
    const chat = this.chatOf(chatId);
    chat.isMarkedUnread = true;
    return structuredClone(chat);
  }
  async updateChat(chatId: string, patch: BChatPatch) {
    this.write('updateChat', chatId, patch);
    return structuredClone(Object.assign(this.chatOf(chatId), patch));
  }

  // ── never gated ──

  async focus() {
    this.reads.push('focus');
  }
  async serveAsset() {
    this.reads.push('serveAsset');
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'text/html' } });
  }
  async downloadAsset() {
    return null;
  }
  stream(handlers: StreamHandlers) {
    this.handlers = handlers;
    queueMicrotask(() => handlers.onUp());
    return () => {
      this.handlers = null;
    };
  }
}

export const testConfig = (extra: Partial<Config> = {}): Config => ({
  port: 0,
  dbPath: ':memory:',
  beeperBaseUrl: 'http://127.0.0.1:1',
  beeperToken: 'test',
  webDist: '/nonexistent-bxs-web-dist',
  iconsDir: '/nonexistent-bxs-icons',
  beeperMediaDir: '/nonexistent-bxs-media',
  forceDry: false,
  liveChats: null,
  reconcileMs: 3_600_000,
  sendExpiryMs: 600_000,
  logLevel: 'silent',
  ...extra,
});

/** Beeper Desktop hands text back as an HTML fragment: what was sent as `a & b` is held as `a &amp; b`. */
export const asBeeperHolds = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface Rig {
  core: Core;
  beeper: StubBeeper;
  http: Http;
  /** Shifts core's clock; time-based passes then run through core.outbox.tick(). */
  clock: { offset: number; now(): number };
  events: SequencedEvent[];
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any; headers: Headers }>;
  chats(view: 'inbox' | 'archive' | 'low'): Promise<Chat[]>;
  chat(id: string): Promise<Chat>;
  thread(chatId: string): Promise<Message[]>;
  send(chatId: string, text: string, extra?: Record<string, unknown>): Promise<Message>;
  /** Waits for the initial sync and for in-flight work to drain. */
  ready(): Promise<void>;
  live(): Promise<void>;
  stop(): void;
}

const rigs: Rig[] = [];
export function stopAll(): void {
  for (const rig of rigs.splice(0)) rig.stop();
}

export interface RigOptions {
  config?: Partial<Config>;
  undoSendMs?: number;
  seed?: (beeper: StubBeeper) => void;
  start?: boolean;
}

export async function makeRig(options: RigOptions = {}): Promise<Rig> {
  const beeper = new StubBeeper();
  if (options.seed) options.seed(beeper);
  else {
    beeper.addChat('a');
    beeper.addMessage('a', 'hello from a');
    beeper.addChat('b');
    beeper.addMessage('b', 'hello from b');
  }
  const clock = { offset: 0, now: () => Date.now() + clock.offset };
  const config = testConfig(options.config);
  const core = new Core({ config, port: beeper, clock, log: silentLogger, retryBaseMs: 10 });
  const http = new Http(core, config.webDist, config.iconsDir);
  const events: SequencedEvent[] = [];
  core.store.events.subscribe((e) => events.push(e));

  const call: Rig['call'] = async (method, path, body, headers = {}) => {
    const init: RequestInit = { method, headers: { host: '127.0.0.1:4747', ...headers } };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      (init.headers as Record<string, string>)['content-type'] ??= 'application/json';
    }
    const res = await http.handle(new Request(`http://127.0.0.1:4747${path}`, init));
    const text = res.status === 204 ? '' : await res.text();
    let parsed: unknown = text;
    try {
      parsed = text === '' ? null : JSON.parse(text);
    } catch {
      /* not JSON: keep the text */
    }
    return { status: res.status, body: parsed, headers: res.headers };
  };
  const enc = encodeURIComponent;
  const rig: Rig = {
    core,
    beeper,
    http,
    clock,
    events,
    call,
    chats: async (view) => (await call('GET', `/api/chats?view=${view}&limit=200`)).body.items,
    chat: async (id) => (await call('GET', `/api/chats/${enc(id)}`)).body,
    thread: async (chatId) => (await call('GET', `/api/chats/${enc(chatId)}/messages`)).body.items,
    send: async (chatId, text, extra = {}) =>
      (await call('POST', `/api/chats/${enc(chatId)}/messages`, { clientId: crypto.randomUUID(), text, ...extra })).body,
    ready: async () => {
      await waitFor('initial sync', () => core.sync.sync.state === 'idle' && core.sync.sync.lastReconcileAt !== null);
      await sleep(10);
    },
    live: async () => {
      await call('PUT', '/api/mode', { mode: 'live' });
    },
    stop: () => core.stop(),
  };
  rigs.push(rig);
  if (options.start !== false) {
    core.start();
    await rig.ready();
  }
  await call('PATCH', '/api/settings', { undoSendMs: options.undoSendMs ?? 0 });
  return rig;
}

export const ofType = <T extends ServerEvent['type']>(events: SequencedEvent[], type: T) =>
  events.filter((e): e is Extract<SequencedEvent, { type: T }> => e.type === type);

export const msgPath = (chatId: string, messageId: string) => `/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`;
