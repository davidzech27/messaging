/** Which chat is focused, where in it focus is, and previews. The thread follows the shown chat. */
import { shown as shownMessages } from './model.ts';
import type { Restore } from './ui/state.ts';
import { chats, paging, threads } from './store.ts';
import { loadList, loadShown, loadThread } from './sync.ts';
import {
  arrival,
  box,
  cursor,
  editing,
  help,
  inbox,
  pinned,
  preview,
  prompt,
  replyTo,
  rowIds,
  search,
  focusedChatId,
  focusedMessage,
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
 * and, once the focus has rested, the two above and the two below.
 * Reading only: nothing here marks a chat read.
 */
function follow(): void {
  const next = shownChatId();
  if (next === shown) return;
  shown = next;
  focusedMessage.set(null);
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
  for (const state of [cursor, search, preview, chats, paging]) state.watch(follow);
}

// ───────────────────────────── Focus ─────────────────────────────

export function focusChat(chatId: string): void {
  const at = inbox().findIndex((c) => c.id === chatId);
  cursor.set({ id: chatId, index: at >= 0 ? at : cursor.get().index });
}

// ───────────────────────────── Preview ─────────────────────────────
// Resting the pointer on another chat's row shows that chat with the caret in its
// message box. Typing (or clicking the row) focuses it for good; moving the pointer
// away puts everything back as it was. Previewing reads only: nothing is marked read.

function whereFocusIs(): Restore {
  const el = box.el;
  const inBox = el !== null && document.activeElement === el;
  const message = focusedMessage.get();
  return {
    place: message !== null ? 'transcript' : inBox ? 'box' : 'row',
    message,
    caret: inBox ? [el.selectionStart, el.selectionEnd] : null,
    reply: replyTo.get(),
  };
}

/** The pointer moved onto a chat's row. */
export function startPreview(chatId: string): void {
  if (search.get() || help.get() || prompt.get() || editing.get()) return;
  const current = preview.get();
  if (chatId === focusedChatId()) return endPreview();
  if (current?.chatId === chatId) return;
  const restore = current?.restore ?? whereFocusIs();
  arrival.box = true;
  arrival.caret = null;
  preview.set({ chatId, restore });
}

/** The pointer left: the focused chat is shown again and focus goes back where it was. */
export function endPreview(): void {
  const current = preview.get();
  if (!current) return;
  const { restore } = current;
  arrival.box = restore.place === 'box';
  arrival.caret = restore.caret;
  // Showing the focused chat again rebuilds its thread and clears thread state; then put it back.
  preview.set(null);
  replyTo.set(restore.reply);
  focusedMessage.set(restore.place === 'transcript' ? restore.message : null);
}

/** The previewed chat becomes the focused chat. Focus stays where it is: in its message box. */
export function keepPreview(): void {
  const current = preview.get();
  if (!current) return;
  arrival.box = false;
  arrival.caret = null;
  focusChat(current.chatId);
  preview.set(null);
}

/** `j` / `k`: to the next or previous row. */
export function moveFocus(delta: 1 | -1): void {
  const items = inbox();
  const at = items.findIndex((c) => c.id === focusedChatId());
  // From a chat that is not in the list (reached by search), resume where the list was left.
  const to = at >= 0 ? at + delta : cursor.get().index + Math.min(delta, 0);
  const row = items[Math.max(0, Math.min(to, items.length - 1))];
  if (row) focusChat(row.id);
  if (to >= items.length - NEAR_END_ROWS) loadList(true);
}

// ───────────────────────────── Focus ─────────────────────────────
// Three places: the chat row (nothing has DOM focus), the message box (the textarea
// has it), and the transcript (a message is focused).

export function focusRow(): void {
  focusedMessage.set(null);
  box.el?.blur();
}

/** Returns false when this chat has no message box (it cannot be written to). */
export function focusBox(): boolean {
  focusedMessage.set(null);
  box.el?.focus({ preventScroll: true });
  return box.el !== null;
}

/** Whether this chat can be written to. */
export function hasBox(): boolean {
  return box.el !== null;
}

/** Into the transcript, newest message focused. */
export function focusTranscript(): void {
  const chatId = shownChatId();
  const messages = shownMessages((chatId !== null && threads.get().get(chatId)?.messages) || []);
  const newest = messages[messages.length - 1];
  if (!newest) return;
  focusedMessage.set(newest.id);
  box.el?.blur();
}

// ───────────────────────────── Search, help ─────────────────────────────

export function openSearch(): void {
  endPreview();
  help.set(false);
  prompt.set(null);
  focusedMessage.set(null);
  if (!search.get()) search.set({ results: { chats: [], messages: [] }, at: 0 });
}

/** `keep`: the focused result becomes the focused chat. Otherwise the focus is as it was. */
export function closeSearch(keep: boolean): void {
  const chatId = shownChatId();
  if (keep && chatId !== null) focusChat(chatId);
  search.set(null);
}

export function toggleHelp(): void {
  help.set(!help.get());
}
