import { fileURLToPath } from 'node:url';
import BeeperDesktop, { APIError } from '@beeper/desktop-api';
import { type FetchLike, type Gate, isGateClosed } from '../gate.ts';
import type { Logger } from '../log.ts';
import { BeeperError, type BAccount, type BChat, type BeeperPort, type BMessage, type BPage, type BUser } from './port.ts';
import { openStream } from './stream.ts';

export interface SdkPortOptions {
  baseUrl: string;
  token: string;
  gate: Gate;
  log: Logger;
  /** Transport under the gate. Tests replace it; production uses global fetch. */
  fetch?: FetchLike;
}

function convert(err: unknown): BeeperError {
  if (isGateClosed(err)) return new BeeperError('gate', 'dry-run gate is closed');
  if (err instanceof APIError && typeof err.status === 'number') {
    const body = err.error as { message?: unknown; error?: { message?: unknown } } | undefined;
    const detail = typeof body?.message === 'string' ? body.message : typeof body?.error?.message === 'string' ? body.error.message : null;
    return new BeeperError('http', detail ?? `Beeper answered ${err.status}`, err.status);
  }
  const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
  const code = (cause as { code?: unknown } | null)?.code;
  const out = new BeeperError('transport', err instanceof Error ? err.message : String(err));
  out.refused = code === 'ConnectionRefused' || code === 'ECONNREFUSED';
  return out;
}

const page = <T>(p: { items?: T[]; hasMore?: boolean; oldestCursor?: string | null }): BPage<T> => ({
  items: Array.isArray(p.items) ? p.items : [],
  hasMore: p.hasMore === true,
  oldestCursor: p.oldestCursor || null,
});

/**
 * BeeperPort over the official SDK. The SDK's own retries are off: the outbox
 * alone decides whether anything is attempted twice. Every request goes through
 * gate.guard(), so no code path here can write while the gate is closed.
 */
export function sdkPort(options: SdkPortOptions): BeeperPort {
  const basePath = new URL(options.baseUrl).pathname.replace(/\/+$/, '');
  const client = new BeeperDesktop({
    baseURL: options.baseUrl,
    accessToken: options.token,
    maxRetries: 0,
    timeout: 20_000,
    logLevel: 'off',
    fetch: options.gate.guard(options.fetch ?? ((input, init) => fetch(input, init)), basePath),
  });

  const call = async <T>(fn: () => PromiseLike<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      throw convert(err);
    }
  };
  const orNull = async <T>(fn: () => PromiseLike<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      const e = convert(err);
      if (e.status === 404) return null;
      throw e;
    }
  };
  const older = (cursor: string | null) => (cursor ? { cursor, direction: 'before' } : {});

  return {
    version: () => call(async () => (await client.info.retrieve()).app?.version ?? null),
    selfIds: () =>
      call(async () => {
        const accounts = await client.accounts.list();
        return (Array.isArray(accounts) ? accounts : []).map((a) => a?.user?.id).filter((id): id is string => typeof id === 'string');
      }),

    listChats: (cursor, limit) => call(async () => page<BChat>(await client.chats.list({ limit, ...older(cursor) }))),
    getChat: (chatId) => orNull(() => client.chats.retrieve(chatId, { maxParticipantCount: 500 }) as PromiseLike<BChat>),
    listMessages: (chatId, cursor) => call(async () => page<BMessage>(await client.messages.list(chatId, older(cursor)))),
    getMessage: (chatId, messageId) => orNull(() => client.messages.retrieve(messageId, { chatID: chatId }) as PromiseLike<BMessage>),
    searchMessages: (query, limit) => call(async () => page<BMessage>(await client.messages.search({ query, limit })).items),
    listAccounts: () =>
      call(async () => {
        const accounts = (await client.accounts.list()) as unknown;
        return (Array.isArray(accounts) ? accounts : []).filter((a): a is BAccount => typeof (a as BAccount | null)?.accountID === 'string');
      }),
    searchContacts: (accountId, query) =>
      call(async () => {
        const found = (await client.accounts.contacts.search(accountId, { query })) as { items?: unknown };
        return (Array.isArray(found?.items) ? found.items : []).filter((u): u is BUser => typeof (u as BUser | null)?.id === 'string');
      }),

    createChat: (accountId, userIds) =>
      call(async () => {
        const chat = (await client.chats.create({ accountID: accountId, participantIDs: userIds, type: userIds.length === 1 ? 'single' : 'group' })) as unknown as BChat | null;
        if (!chat || typeof chat.id !== 'string') throw new BeeperError('http', 'Beeper did not say which chat it made', 502);
        return chat;
      }),
    sendMessage: (chatId, text, replyToId) =>
      call(() => client.messages.send(chatId, replyToId ? { text, replyToMessageID: replyToId } : { text })),
    editMessage: (chatId, messageId, text) =>
      call(async () => {
        const res = (await client.messages.update(messageId, { chatID: chatId, text })) as BMessage | null;
        return res && typeof res.id === 'string' && typeof res.chatID === 'string' ? res : null;
      }),
    deleteMessage: (chatId, messageId, forEveryone) => call(() => client.messages.delete(messageId, { chatID: chatId, forEveryone })),
    addReaction: (chatId, messageId, key) =>
      call(async () => void (await client.chats.messages.reactions.add(messageId, { chatID: chatId, reactionKey: key }))),
    removeReaction: (chatId, messageId, key) =>
      call(async () => void (await client.chats.messages.reactions.delete(key, { chatID: chatId, messageID: messageId }))),
    archiveChat: (chatId, archived) => call(() => client.chats.archive(chatId, { archived })),
    markRead: (chatId, through) => call(async () => asChat(await client.chats.markRead(chatId, through ? { messageID: through } : {}))),
    markUnread: (chatId) => call(async () => asChat(await client.chats.markUnread(chatId, {}))),
    updateChat: (chatId, patch) => call(async () => asChat(await client.chats.update(chatId, patch))),

    focus: (chatId) => call(async () => void (await client.focus(chatId ? { chatID: chatId } : {}))),
    serveAsset: (url, range) => call(() => client.assets.serve({ url }, range ? { headers: { Range: range } } : undefined)),
    downloadAsset: (url) =>
      call(async () => {
        const res = await client.assets.download({ url });
        if (!res?.srcURL) return null;
        return res.srcURL.startsWith('file:') ? fileURLToPath(res.srcURL) : res.srcURL;
      }),

    stream: (handlers) => openStream(options.baseUrl, options.token, handlers, options.log),
  };
}

/** Write endpoints answer with the chat; trust it only if it looks like one. */
function asChat(value: unknown): BChat | null {
  const chat = value as BChat | null;
  return chat && typeof chat === 'object' && typeof chat.id === 'string' && typeof chat.unreadCount === 'number' ? chat : null;
}
