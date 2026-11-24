/** Which chat is focused, where in it focus is, and previews. The thread follows the shown chat. */
import { jumpList } from './jumps.ts';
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
  lastAction,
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
  focusedMessage.watch(() => {
    if (focusedMessage.get() !== null) noteVisit();
  });
  // An action counts as work done in the chat even if focus never left its row.
  lastAction.watch(() => {
    if (lastAction.get()?.chatId !== focusedChatId() || preview.get()) return;
    noteVisit();
    visit ??= ROW;
  });
}

// ───────────────────────────── Focus ─────────────────────────────

export function focusChat(chatId: string): void {
  const from = focusedChatId();
  if (from !== null && from !== chatId && !jumping) leave(from);
  const at = inbox().findIndex((c) => c.id === chatId);
  cursor.set({ id: chatId, index: at >= 0 ? at : cursor.get().index });
}

// ───────────────────────────── Jumps (Ctrl+O / Ctrl+I) ─────────────────────────────
// Leaving a chat is a jump only if the user did something in it: put focus in its
// message box or on one of its messages, or acted on it (sent, reacted, edited,
// deleted, retried, unsent, opened it in Beeper). Walking past chats in the list
// leaves no trail. What is remembered is the last such place, so going back lands on the
// very message, or in the message box with the caret where it was.
// (Threads inside a chat, when they exist, should get entries of the same kind.)

interface Location extends Restore {
  chatId: string;
}
const jumps = jumpList<Location>();
/** Where focus last was inside the focused chat, off its row. Null: nothing done here yet. */
let visit: Restore | null = null;
let jumping = false;

/** Called whenever focus may have settled somewhere inside the focused chat. */
function noteVisit(): void {
  if (preview.get()) return;
  const here = whereFocusIs();
  if (here.place !== 'row') visit = here;
}

/** The message box gained or lost the caret; on losing it, this is the last word on where the caret was. */
export function noteBox(el: HTMLTextAreaElement, chatId: string): void {
  // A box that belongs to a previewed chat, or to a chat already left, says nothing about this visit.
  if (preview.get() || chatId !== focusedChatId() || focusedMessage.get() !== null) return;
  visit = { place: 'box', message: null, caret: [el.selectionStart, el.selectionEnd], reply: replyTo.get() };
}

function leave(chatId: string): void {
  noteVisit();
  if (visit) jumps.push({ chatId, ...visit });
  visit = null;
}

function here(): Location | null {
  const chatId = focusedChatId();
  if (chatId === null) return null;
  noteVisit();
  return { chatId, ...(visit ?? whereFocusIs()) };
}

const ROW: Restore = { place: 'row', message: null, caret: null, reply: null };

function go(to: Location): void {
  if (!chats.get().has(to.chatId)) return;
  jumping = true;
  if (focusedChatId() !== to.chatId) {
    // The thread is rebuilt; its message box takes the caret as it appears.
    arrival.box = to.place === 'box';
    arrival.caret = to.caret;
    focusChat(to.chatId);
  } else if (to.place === 'box') {
    focusBox();
    if (to.caret) box.el?.setSelectionRange(to.caret[0], to.caret[1]);
  } else box.el?.blur();
  jumping = false;
  replyTo.set(to.reply);
  cameFrom = 'row';
  focusedMessage.set(to.place === 'transcript' ? to.message : null);
  visit = to.place === 'row' ? null : { place: to.place, message: to.message, caret: to.caret, reply: to.reply };
}

/** Ctrl+O (-1) and Ctrl+I (+1). */
export function jump(delta: -1 | 1): void {
  // A preview is let go first. The screen has not caught up yet, so where the user
  // "is" comes from what the preview was holding, not from the page.
  const held = preview.get()?.restore ?? null;
  endPreview();
  if (search.get()) search.set(null);
  prompt.set(null);
  help.set(false);
  editing.set(null);
  const chatId = focusedChatId();
  const from = held === null || chatId === null ? here() : { chatId, ...(held.place !== 'row' ? held : (visit ?? ROW)) };
  const to = delta < 0 ? jumps.back(from) : jumps.forward(from);
  if (to) go(to);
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
  if (!current) noteVisit();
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
  // The user is typing in its message box: that is already something done here.
  noteVisit();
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

/** Which place the transcript was entered from, so Esc can go back there. */
let cameFrom: 'row' | 'box' = 'box';
export function transcriptCameFrom(): 'row' | 'box' {
  return cameFrom;
}

/** Into the transcript, newest message focused. */
export function focusTranscript(from: 'row' | 'box'): void {
  cameFrom = from;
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
