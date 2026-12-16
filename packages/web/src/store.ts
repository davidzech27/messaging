/** Everything the UI knows about core's state. Incoming data enters only through apply*. */
import type { Chat, Message, Status } from '@bxs/contract';
import { cell } from './cell.ts';
import { compareMessages, inWindow, mergeChat, mergeMessages } from './model.ts';

export interface Thread {
  messages: readonly Message[];
  /** False until the first page has arrived. */
  ready: boolean;
  hasMore: boolean;
  /** An older page came back empty with hasMore: Beeper is unreachable. Do not auto-retry. */
  stalled: boolean;
}

/** How far the inbox has been paged in. */
export interface Paging {
  loaded: boolean;
  nextCursor: string | null;
  /** Last row of the last page while more remain; see listFor. */
  floor: Pick<Chat, 'lastActivity' | 'id'> | null;
}

const unpaged: Paging = { loaded: false, nextCursor: null, floor: null };

export const status = cell<Status | null>(null);
/** True while the event stream is down, i.e. core is not answering. */
export const coreDown = cell(false);
/** Every chat we hold, whatever its view: the inbox pages, plus chats reached through search. */
export const chats = cell<ReadonlyMap<string, Chat>>(new Map());
/** Threads stay here once fetched, so reopening is instant. */
export const threads = cell<ReadonlyMap<string, Thread>>(new Map());
export const paging = cell<Paging>(unpaged);

/** Status has no rev; its own `seq` orders copies from the same epoch. */
export function applyStatus(incoming: Status): void {
  const held = status.get();
  if (held && held.epoch === incoming.epoch && incoming.seq < held.seq) return;
  status.set(incoming);
}

// ───────────────────────────── Chats ─────────────────────────────

export function applyChats(incoming: readonly Chat[]): void {
  let next: Map<string, Chat> | null = null;
  for (const chat of incoming) {
    const held = (next ?? chats.get()).get(chat.id);
    const merged = mergeChat(held, chat);
    if (merged !== held) (next ??= new Map(chats.get())).set(chat.id, merged);
  }
  if (next) chats.set(next);
}

/** Local write that bypasses the rev rule: an optimistic copy or its rollback. */
export function putChat(chat: Chat): void {
  chats.set(new Map(chats.get()).set(chat.id, chat));
}

export function removeChat(chatId: string): void {
  const next = new Map(chats.get());
  if (next.delete(chatId)) chats.set(next);
}

// ───────────────────────────── Threads ─────────────────────────────

function setThread(chatId: string, thread: Thread): void {
  threads.set(new Map(threads.get()).set(chatId, thread));
}

/**
 * Starts holding a thread. Called before its first fetch is issued, so events that
 * arrive while the page is in flight are kept rather than dropped.
 */
export function holdThread(chatId: string): void {
  if (!threads.get().has(chatId)) setThread(chatId, { messages: [], ready: false, hasMore: false, stalled: false });
}

/** A thread held whole from the start, with nothing to fetch: that of a group just made, or not made yet. */
export function readyThread(chatId: string): void {
  if (!threads.get().has(chatId)) setThread(chatId, { messages: [], ready: true, hasMore: false, stalled: false });
}

/** Messages from an HTTP response. Threads we do not hold are ignored. */
export function applyMessages(chatId: string, incoming: readonly Message[], page?: Partial<Thread>): void {
  const held = threads.get().get(chatId);
  if (!held) return;
  const messages = mergeMessages(held.messages, incoming);
  if (messages !== held.messages || page) setThread(chatId, { ...held, ...page, messages });
}

/** A message from the event stream. */
export function applyEventMessage(message: Message): void {
  const held = threads.get().get(message.chatId);
  if (held && inWindow(held, message)) applyMessages(message.chatId, [message]);
}

export function getMessage(chatId: string, messageId: string): Message | undefined {
  return threads.get().get(chatId)?.messages.find((m) => m.id === messageId);
}

/** Local write that bypasses the rev rule: an optimistic row, an optimistic change, or a rollback. */
export function putMessage(message: Message): void {
  const held = threads.get().get(message.chatId);
  if (!held) return;
  const messages = [...held.messages.filter((m) => m.id !== message.id), message].sort(compareMessages);
  setThread(message.chatId, { ...held, messages });
}

export function dropMessage(chatId: string, messageId: string): void {
  const held = threads.get().get(chatId);
  if (held?.messages.some((m) => m.id === messageId)) {
    setThread(chatId, { ...held, messages: held.messages.filter((m) => m.id !== messageId) });
  }
}

/** `reset` event: nothing we hold can be trusted any more. */
export function dropEverything(): void {
  chats.set(new Map());
  threads.set(new Map());
  paging.set(unpaged);
}
