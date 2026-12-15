/** Keeps the store in step with core: snapshot loads and the event stream. */
import type { Status } from '@bxs/contract';
import { api } from './api.ts';
import { oldestKey } from './model.ts';
import {
  applyChats,
  applyEventMessage,
  applyMessages,
  applyStatus,
  chats,
  coreDown,
  dropEverything,
  dropMessage,
  holdThread,
  paging,
  removeChat,
  threads,
} from './store.ts';
import { openStream, type SequencedEvent } from './stream.ts';
import { say, shownChatId } from './ui/state.ts';

/** Bumped on `reset`; a response to a request issued before it is stale and ignored. */
let generation = 0;
const inFlight = new Set<string>();

/**
 * One load at a time per key. Failures are silent: while core is unreachable the
 * status line says `offline`, and the next `hello` loads whatever is still missing.
 * Reading never marks anything read (CONTRACT §5), so loads are free to run ahead.
 * Nothing in this file issues a write.
 */
async function load<T>(key: string, fetch: () => Promise<T>, apply: (result: T) => void): Promise<void> {
  if (inFlight.has(key)) return;
  inFlight.add(key);
  const issued = generation;
  try {
    const result = await fetch();
    if (issued === generation) apply(result);
  } catch {
    // unreachable or aborted; see above
  } finally {
    inFlight.delete(key);
  }
}

/** First page of the inbox, or with `more` the next one. No-op when there is nothing to fetch. */
export function loadList(more = false): void {
  const page = paging.get();
  if (more ? !page.nextCursor : page.loaded) return;
  void load(
    'list',
    () => api.chats('inbox', more ? page.nextCursor : null),
    (res) => {
      // A page comes with the other chats of the people on it, wherever those are in the list.
      applyChats([...res.items, ...res.people]);
      const last = res.items[res.items.length - 1];
      paging.set({
        loaded: true,
        nextCursor: res.nextCursor,
        floor: res.nextCursor && last ? { lastActivity: last.lastActivity, id: last.id } : null,
      });
    },
  );
}

/**
 * Newest page of a thread, or with `older` the page before what is held.
 * `auto` loads (scrolling) stop once a page came back empty with more to come.
 */
export function loadThread(chatId: string, older = false, auto = false, signal?: AbortSignal): void {
  const held = threads.get().get(chatId);
  if (older ? !held?.ready || !held.hasMore || (auto && held.stalled) : held?.ready) return;
  holdThread(chatId);
  const before = older && held ? oldestKey(held.messages) : null;
  void load(
    `thread ${chatId}`,
    () => api.messages(chatId, before, signal),
    (res) =>
      applyMessages(chatId, res.items, {
        ready: true,
        hasMore: res.hasMore,
        stalled: res.hasMore && res.items.length === 0,
      }),
  );
}

/**
 * Pages back through a thread until it holds `messageId` (a search hit from long ago).
 * False if it never turns up: the history ran out, or `pages` were not enough.
 */
export async function loadThreadUntil(chatId: string, messageId: string, pages = 60): Promise<boolean> {
  const issued = generation;
  for (let page = 0; page <= pages; page++) {
    const held = threads.get().get(chatId);
    if (held?.messages.some((m) => m.id === messageId)) return true;
    if (held?.ready && !held.hasMore) return false;
    holdThread(chatId);
    const before = held?.ready ? oldestKey(held.messages) : null;
    try {
      const res = await api.messages(chatId, before);
      if (issued !== generation) return false;
      applyMessages(chatId, res.items, { ready: true, hasMore: res.hasMore, stalled: res.hasMore && res.items.length === 0 });
      if (res.items.length === 0) return false;
    } catch {
      return false;
    }
  }
  return false;
}

/** Makes sure we hold a chat (one reached through a message hit, or after a reset). */
function loadChat(chatId: string): void {
  if (!chats.get().has(chatId)) void load(`chat ${chatId}`, () => api.chat(chatId), (chat) => applyChats([chat]));
}

/**
 * A group's members come only with the chat itself, not with the list: asked
 * for when the group is shown, until they are held.
 */
function loadMembers(chatId: string): void {
  const chat = chats.get().get(chatId);
  if (chat?.kind === 'group' && chat.participants === null) void load(`chat ${chatId}`, () => api.chat(chatId), (whole) => applyChats([whole]));
}

let showing: { chatId: string; fetch: AbortController } | null = null;

/**
 * Fetches the thread now on screen, at once, and gives up on the one that was:
 * moving quickly down the list must not queue a fetch per row passed.
 */
export function loadShown(chatId: string): void {
  if (showing?.chatId !== chatId) {
    showing?.fetch.abort();
    showing = { chatId, fetch: new AbortController() };
  }
  loadChat(chatId);
  loadMembers(chatId);
  loadThread(chatId, false, false, showing.fetch.signal);
}

function loadOnScreen(): void {
  loadList();
  const chatId = shownChatId();
  if (chatId !== null) loadShown(chatId);
}

function onHello(status: Status, fresh: boolean): void {
  coreDown.set(false);
  applyStatus(status);
  if (fresh) void load('status', api.status, applyStatus);
  loadOnScreen();
}

function onEvent(ev: SequencedEvent): void {
  switch (ev.type) {
    case 'chat.upserted': {
      // A chat seen for the first time may be someone already known on another network: ask core for the rest of them.
      const fresh = !chats.get().has(ev.chat.id) && ev.chat.identity.length > 0;
      applyChats([ev.chat]);
      if (fresh) api.person(ev.chat.id).then((person) => applyChats(person.chats), () => {});
      return;
    }
    case 'chat.removed':
      return removeChat(ev.chatId);
    case 'message.upserted':
      return applyEventMessage(ev.message);
    case 'message.removed':
      return dropMessage(ev.chatId, ev.messageId);
    case 'status':
      return applyStatus(ev.status);
    case 'notice':
      return say(ev.notice.text, ev.notice.level === 'error');
    case 'reset':
      generation++;
      inFlight.clear();
      dropEverything();
      return loadOnScreen();
  }
}

export function startSync(): void {
  openStream({ hello: onHello, event: onEvent, down: () => coreDown.set(true) });
}
