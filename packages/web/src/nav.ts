/** Which chat is focused, where in it focus is, and jumps. The thread follows the shown chat. */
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
  for (const state of [cursor, search, chats, paging]) state.watch(follow);
  focusedMessage.watch(() => {
    if (focusedMessage.get() !== null) noteVisit();
  });
  // Every action is a jump point, at the message it was done to, else wherever focus is.
  lastAction.watch(() => {
    const did = lastAction.get();
    if (!did || did.chatId !== focusedChatId()) return;
    noteVisit();
    visit ??= ROW;
    const at: Restore = did.messageId !== null ? { place: 'transcript', message: did.messageId, caret: null, reply: null } : whereFocusIs();
    jumps.push({ chatId: did.chatId, action: true, ...at });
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
// Two kinds of jump point:
//  - Every action (send, react, edit, delete, retry, unsend, open in Beeper) is one,
//    at the spot it happened. Several in one chat are several stops.
//  - Leaving a chat is one, at the place focus last rested in it, but only if the
//    user did something there: put focus in its message box or on a message, or
//    acted. A chat has at most one such resting place; merely moving focus from
//    message to message adds nothing, and walking past chats leaves no trail.
// Going back lands on the very message, or in the message box with its caret.
// (Threads inside a chat, when they exist, should get entries of the same kind.)

interface Location extends Restore {
  chatId: string;
  /** Something was done here, as opposed to focus merely resting here. */
  action: boolean;
}
const jumps = jumpList<Location>((incoming, existing) => {
  if (incoming.chatId !== existing.chatId) return null;
  if (incoming.place === existing.place && incoming.message === existing.message) {
    return { ...incoming, action: incoming.action || existing.action };
  }
  return !incoming.action && !existing.action ? incoming : null;
});
/** Where focus last was inside the focused chat, off its row. Null: nothing done here yet. */
let visit: Restore | null = null;
let jumping = false;

/** Called whenever focus may have settled somewhere inside the focused chat. */
function noteVisit(): void {
  const here = whereFocusIs();
  if (here.place !== 'row') visit = here;
}

/** The message box gained or lost the caret; on losing it, this is the last word on where the caret was. */
export function noteBox(el: HTMLTextAreaElement, chatId: string): void {
  // A box that belongs to a chat already left says nothing about this visit.
  if (chatId !== focusedChatId() || focusedMessage.get() !== null) return;
  visit = { place: 'box', message: null, caret: [el.selectionStart, el.selectionEnd], reply: replyTo.get() };
}

function leave(chatId: string): void {
  noteVisit();
  if (visit) jumps.push({ chatId, action: false, ...visit });
  visit = null;
}

function here(): Location | null {
  const chatId = focusedChatId();
  if (chatId === null) return null;
  noteVisit();
  return { chatId, action: false, ...(visit ?? whereFocusIs()) };
}

const ROW: Restore = { place: 'row', message: null, caret: null, reply: null };

function go(target: Location): void {
  if (!chats.get().has(target.chatId)) return;
  // A message that is gone (deleted, unsent) cannot take focus; its chat's message box stands in.
  const loaded = threads.get().get(target.chatId)?.messages;
  const gone = target.place === 'transcript' && loaded !== undefined && !shownMessages(loaded).some((m) => m.id === target.message);
  const to: Location = gone ? { ...target, place: 'box', message: null, caret: null } : target;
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
  if (search.get()) search.set(null);
  prompt.set(null);
  help.set(false);
  editing.set(null);
  const from = here();
  const to = delta < 0 ? jumps.back(from) : jumps.forward(from);
  if (to) go(to);
}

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
