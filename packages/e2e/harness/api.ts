/**
 * Typed calls against core, built from the contract's `routes`. Every body that
 * comes back is run through the strict shape checker; every response is checked
 * for CORS headers (there must never be any).
 */
import {
  routes,
  type Chat,
  type ChatPatch,
  type ChatsPage,
  type ErrorCode,
  type Message,
  type MessagesPage,
  type Mode,
  type SearchResponse,
  type SendMessageRequest,
  type SettingsPatch,
  type Status,
  type View,
} from '@bxs/contract';
import { report, type ContractChecker } from './contract-check.ts';

export interface RawResponse {
  status: number;
  headers: Headers;
  text: string;
  /** Parsed body, or undefined when the body is empty or not JSON. */
  json: unknown;
}

export interface RawInit {
  /** Sent as JSON with `Content-Type: application/json`. */
  body?: unknown;
  /** Sent verbatim; set the content type yourself through `headers`. */
  rawBody?: string;
  headers?: Record<string, string>;
}

/** What a failed call looked like; `api.fail` returns this for negative-path tests. */
export interface Failure {
  status: number;
  code: ErrorCode | null;
  message: string | null;
}

export class ApiError extends Error {
  constructor(
    readonly call: string,
    readonly response: RawResponse,
  ) {
    super(`${call} → HTTP ${response.status} ${response.text.slice(0, 300)}`);
  }
}

export class Api {
  constructor(
    readonly base: string,
    private readonly check: ContractChecker,
  ) {}

  /** One HTTP exchange, no expectations about the status. */
  async raw(method: string, path: string, init: RawInit = {}): Promise<RawResponse> {
    const headers: Record<string, string> = { ...init.headers };
    let body: string | undefined;
    if (init.rawBody !== undefined) body = init.rawBody;
    else if (init.body !== undefined) {
      body = JSON.stringify(init.body);
      headers['content-type'] ??= 'application/json';
    }
    const res = await fetch(this.base + path, { method, headers, ...(body === undefined ? {} : { body }), redirect: 'manual' });
    const text = await res.text();
    let json: unknown;
    try {
      json = text === '' ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    const where = `${method} ${path} → ${res.status}`;
    for (const name of res.headers.keys()) {
      if (name.toLowerCase().startsWith('access-control-')) report(`${where}: response carries ${name} (core must never send CORS headers)`);
    }
    if (path.startsWith('/api/') && (res.status < 200 || res.status >= 300) && method !== 'OPTIONS') this.check.error(json, where, res.status);
    return { status: res.status, headers: res.headers, text, json };
  }

  private async ok<T>(method: string, path: string, body: unknown, expected: number[], validate: (json: unknown, where: string) => void): Promise<{ status: number; body: T }> {
    const call = `${method} ${path}`;
    const res = await this.raw(method, path, body === undefined ? {} : { body });
    if (!expected.includes(res.status)) throw new ApiError(call, res);
    if (res.status !== 204) validate(res.json, call);
    return { status: res.status, body: res.json as T };
  }

  /** For negative paths: perform the call and describe how it failed. Throws if it succeeded. */
  async fail(method: string, path: string, init: RawInit = {}): Promise<Failure> {
    const res = await this.raw(method, path, init);
    if (res.status >= 200 && res.status < 300) throw new Error(`${method} ${path} was expected to fail but answered HTTP ${res.status} ${res.text.slice(0, 200)}`);
    const err = (res.json as { error?: { code?: ErrorCode; message?: string } } | undefined)?.error;
    return { status: res.status, code: err?.code ?? null, message: err?.message ?? null };
  }

  // ───────────── status, mode, settings ─────────────

  status = async (): Promise<Status> => (await this.ok<Status>('GET', routes.status(), undefined, [200], (j, w) => this.check.status(j, w))).body;
  setMode = async (mode: Mode): Promise<Status> => (await this.ok<Status>('PUT', routes.mode(), { mode }, [200], (j, w) => this.check.status(j, w))).body;
  settings = async (patch: SettingsPatch): Promise<Status> =>
    (await this.ok<Status>('PATCH', routes.settings(), patch, [200], (j, w) => this.check.status(j, w))).body;
  dryRunReset = async (): Promise<Status> => (await this.ok<Status>('POST', routes.dryRunReset(), {}, [200], (j, w) => this.check.status(j, w))).body;

  // ───────────── chats ─────────────

  chats = async (q: { view: View; limit?: number; cursor?: string | null }): Promise<ChatsPage> =>
    (await this.ok<ChatsPage>('GET', routes.chats(q), undefined, [200], (j, w) => this.check.chatsPage(j, w))).body;

  /** Every chat of a view, following `nextCursor` to the end. */
  async allChats(view: View, pageSize = 200): Promise<Chat[]> {
    const out: Chat[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 1000; guard++) {
      const page: ChatsPage = await this.chats({ view, limit: pageSize, cursor });
      out.push(...page.items);
      if (page.nextCursor === null) return out;
      cursor = page.nextCursor;
    }
    throw new Error(`GET chats?view=${view}: nextCursor never became null`);
  }

  chat = async (chatId: string): Promise<Chat> => (await this.ok<Chat>('GET', routes.chat(chatId), undefined, [200], (j, w) => this.check.chat(j, w, 'array'))).body;
  patchChat = async (chatId: string, patch: ChatPatch): Promise<Chat> =>
    (await this.ok<Chat>('PATCH', routes.chat(chatId), patch, [200], (j, w) => this.check.chat(j, w, 'either'))).body;
  openInBeeper = async (chatId: string): Promise<unknown> => (await this.ok<unknown>('POST', routes.openInBeeper(chatId), {}, [200], () => {})).body;

  // ───────────── messages ─────────────

  messages = async (chatId: string, q?: { before?: string | null; limit?: number }): Promise<MessagesPage> =>
    (await this.ok<MessagesPage>('GET', routes.messages(chatId, q), undefined, [200], (j, w) => this.check.messagesPage(j, w))).body;

  /**
   * The whole thread, oldest first, paging with `before` until `hasMore` is
   * false. Throws on an empty page that still claims more (only legal while
   * Beeper is unreachable).
   */
  async thread(chatId: string, pageSize = 50): Promise<Message[]> {
    let all: Message[] = [];
    let before: string | null = null;
    for (let guard = 0; guard < 1000; guard++) {
      const page: MessagesPage = await this.messages(chatId, { before, limit: pageSize });
      all = [...page.items, ...all];
      if (!page.hasMore) return all;
      if (page.items.length === 0) throw new Error(`GET messages(${chatId}, before=${before}): empty page with hasMore:true while Beeper is reachable`);
      before = page.items[0]!.sortKey;
    }
    throw new Error(`GET messages(${chatId}): hasMore never became false`);
  }

  /** Look a message up in the newest 200 of its thread. */
  async findMessage(chatId: string, messageId: string): Promise<Message | null> {
    const page = await this.messages(chatId, { limit: 200 });
    return page.items.find((m) => m.id === messageId) ?? null;
  }

  /** POST messages. `status` is 201 for a new message, 200 for a replayed clientId. */
  async send(chatId: string, req: SendMessageRequest): Promise<{ status: number; message: Message }> {
    const res = await this.ok<Message>('POST', routes.messages(chatId), req, [200, 201], (j, w) => this.check.message(j, w));
    return { status: res.status, message: res.body };
  }

  edit = async (chatId: string, messageId: string, text: string): Promise<Message> =>
    (await this.ok<Message>('PATCH', routes.message(chatId, messageId), { text }, [200], (j, w) => this.check.message(j, w))).body;

  /** DELETE message: the tombstone (200), or null when a queued/failed message was removed outright (204). */
  async del(chatId: string, messageId: string): Promise<Message | null> {
    const res = await this.ok<Message>('DELETE', routes.message(chatId, messageId), undefined, [200, 204], (j, w) => this.check.message(j, w));
    return res.status === 204 ? null : res.body;
  }

  retry = async (chatId: string, messageId: string): Promise<Message> =>
    (await this.ok<Message>('POST', routes.retry(chatId, messageId), {}, [200], (j, w) => this.check.message(j, w))).body;
  react = async (chatId: string, messageId: string, key: string): Promise<Message> =>
    (await this.ok<Message>('PUT', routes.reaction(chatId, messageId, key), {}, [200], (j, w) => this.check.message(j, w))).body;
  unreact = async (chatId: string, messageId: string, key: string): Promise<Message> =>
    (await this.ok<Message>('DELETE', routes.reaction(chatId, messageId, key), undefined, [200], (j, w) => this.check.message(j, w))).body;

  // ───────────── search ─────────────

  search = async (q: string, limit?: number, chatId?: string): Promise<SearchResponse> =>
    (await this.ok<SearchResponse>('GET', routes.search(q, limit, chatId), undefined, [200], (j, w) => this.check.search(j, w))).body;
}
