/** Moving the selection and the focus. The thread follows the selection. */
import { shown as shownMessages } from './model.ts';
import { chats, paging, threads } from './store.ts';
import { loadList, loadShown, loadThread } from './sync.ts';
import {
  box,
  cursor,
  editing,
  help,
  inbox,
  pinned,
  prompt,
  replyTo,
  rowIds,
  search,
  selectedChatId,
  selectedMessage,
  shownChatId,
} from './ui/state.ts';

const PREFETCH_REST_MS = 50;
const PREFETCH_REACH = 2;
const NEAR_END_ROWS = 10;

// ───────────────────────────── The thread follows ─────────────────────────────

let shown: string | null = null;
let prefetchTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Runs whenever the chat on screen may have changed. Fetches its thread at once
 * and, once the selection has rested, the two above and the two below.
 * Reading only: nothing here marks a chat read.
 */
function follow(): void {
  const next = shownChatId();
  if (next === shown) return;
  shown = next;
  selectedMessage.set(null);
  replyTo.set(null);
  editing.set(null);
  pinned.current = true;
  clearTimeout(prefetchTimer);
  if (next === null) return;
  loadShown(next);
  prefetchTimer = setTimeout(() => {
    const ids = rowIds();
    const at = ids.indexOf(next);
    for (const id of ids.slice(Math.max(0, at - PREFETCH_REACH), at + PREFETCH_REACH + 1)) loadThread(id);
  }, PREFETCH_REST_MS);
}

export function startFollowing(): void {
  for (const state of [cursor, search, chats, paging]) state.watch(follow);
}

// ───────────────────────────── Selection ─────────────────────────────

export function selectChat(chatId: string): void {
  const at = inbox().findIndex((c) => c.id === chatId);
  cursor.set({ id: chatId, index: at >= 0 ? at : cursor.get().index });
}

/** `j` / `k`: to the next or previous row. */
export function moveSelection(delta: 1 | -1): void {
  const items = inbox();
  const at = items.findIndex((c) => c.id === selectedChatId());
  // From a chat that is not in the list (reached by search), resume where the list was left.
  const to = at >= 0 ? at + delta : cursor.get().index + Math.min(delta, 0);
  const row = items[Math.max(0, Math.min(to, items.length - 1))];
  if (row) selectChat(row.id);
  if (to >= items.length - NEAR_END_ROWS) loadList(true);
}

// ───────────────────────────── Focus ─────────────────────────────
// Three places: the chat row (nothing has DOM focus), the message box (the textarea
// has it), and the transcript (a message is selected).

export function focusRow(): void {
  selectedMessage.set(null);
  box.el?.blur();
}

/** Returns false when this chat has no message box (it cannot be written to). */
export function focusBox(): boolean {
  selectedMessage.set(null);
  box.el?.focus({ preventScroll: true });
  return box.el !== null;
}

/** Into the transcript, newest message selected. */
export function focusTranscript(): void {
  const chatId = shownChatId();
  const messages = shownMessages((chatId !== null && threads.get().get(chatId)?.messages) || []);
  const newest = messages[messages.length - 1];
  if (!newest) return;
  selectedMessage.set(newest.id);
  box.el?.blur();
}

// ───────────────────────────── Search, help ─────────────────────────────

export function openSearch(): void {
  help.set(false);
  prompt.set(null);
  selectedMessage.set(null);
  if (!search.get()) search.set({ results: { chats: [], messages: [] }, at: 0 });
}

/** `keep`: the selected result becomes the selected chat. Otherwise the selection is as it was. */
export function closeSearch(keep: boolean): void {
  const chatId = shownChatId();
  if (keep && chatId !== null) selectChat(chatId);
  search.set(null);
}

export function toggleHelp(): void {
  help.set(!help.get());
}
