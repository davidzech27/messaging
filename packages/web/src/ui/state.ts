/** What is focused and what the status line says. Plain state; no framework, no network. */
import type { Chat, Message, SearchResponse } from '@bxs/contract';
import { cell } from '../cell.ts';
import { listFor } from '../model.ts';
import { chats, paging } from '../store.ts';

/** Ticks twice a minute so relative times stay true. */
export const now = cell(Date.now());
/** The key list, shown in place of the thread. */
export const help = cell(false);

/** The list: the inbox, as far as it has been paged in. */
export function inbox(): Chat[] {
  return listFor(chats.get().values(), 'inbox', paging.get().floor);
}

// ───────────────────────────── Focus ─────────────────────────────

/**
 * The focused chat, and the row to fall back to if it goes away. Focusing is all
 * there is: the focused chat's thread is on screen. The chat need not be in the
 * list (search reaches every chat).
 */
export const cursor = cell<{ id: string | null; index: number }>({ id: null, index: 0 });

export function focusedChatId(): string | null {
  const { id, index } = cursor.get();
  if (id !== null && chats.get().has(id)) return id;
  const items = inbox();
  return items[Math.min(index, items.length - 1)]?.id ?? null;
}

export interface Search {
  /** What was found. Null while the bar is empty: the rows are then the list itself, in its own order. */
  results: SearchResponse | null;
  /** Index of the focused result: chats first, then message hits. -1: none, the focused chat stays shown. */
  at: number;
}
/** Non-null while search is open. Its results stand in for the list. */
export const search = cell<Search | null>(null);

/** The rows search shows. */
export function searchRows(s: Search): SearchResponse {
  return s.results ?? { chats: inbox(), messages: [] };
}

function resultChatId(s: Search): string | null {
  const { chats: found, messages } = searchRows(s);
  return found[s.at]?.id ?? messages[s.at - found.length]?.chat.id ?? null;
}

/** Search within the shown chat. Non-null while it is open. */
export interface ChatSearch {
  chatId: string;
  query: string;
  /** The messages found, oldest first, as a transcript reads. */
  hits: Message[];
  /** Index of the focused one. -1 while the field is being typed in: nothing found is focused until Enter. */
  at: number;
  /** Where focus was when the search was opened: where Esc returns to, and a jump point if a hit is chosen. */
  from: Restore;
}
export const chatSearch = cell<ChatSearch | null>(null);

// ───────────────────────────── Places ─────────────────────────────

/** A place focus can be inside a chat, precise enough to put it back exactly. */
export interface Restore {
  place: 'row' | 'box' | 'transcript';
  message: string | null;
  /** The thread that was focused (its first message's id), when focus was inside one. */
  thread: string | null;
  caret: [number, number] | null;
  reply: Message | null;
}
/** What the next message box to appear should do: take the caret, and where to put it. Set by a jump. */
export const arrival: { box: boolean; caret: [number, number] | null } = { box: false, caret: null };

/** The chat whose thread is on screen: the focused search result while searching, else the focused chat. */
export function shownChatId(): string | null {
  const s = search.get();
  return (s && resultChatId(s)) ?? focusedChatId();
}

/** Ids of the rows on screen, for finding the neighbours of the shown chat. */
export function rowIds(): string[] {
  const s = search.get();
  if (!s) return inbox().map((c) => c.id);
  const rows = searchRows(s);
  return [...rows.chats.map((c) => c.id), ...rows.messages.map((hit) => hit.chat.id)];
}

// ───────────────────────────── Thread ─────────────────────────────

/**
 * How the next focused message is brought into view: 'series' centres its whole
 * series (J/K and jumps), 'message' only keeps the message off the edges (j/k).
 */
export const revealBy: { current: 'message' | 'series' } = { current: 'message' };

/** The thread that is focused: everything outside it is blurred and j/k stay inside it. Its first message's id. */
export const threadRoot = cell<string | null>(null);
/** Whether each message shows its time in a column on the right (`t`). */
export const times = cell(false);

/** Non-null exactly while focus is in the transcript. */
export const focusedMessage = cell<string | null>(null);
export const replyTo = cell<Message | null>(null);
/** The message being edited in the message box. */
export const editing = cell<Message | null>(null);
/** The edited message whose earlier wordings are shown above it (`E`, or a click on Edited). */
export const editsShown = cell<string | null>(null);
/** The message a reaction is being chosen for (`+`): the choices are shown over it. */
export const reacting = cell<string | null>(null);
/** The message being unsent while Backspace is held on it: a ring fills beside it. */
export const unsending = cell<string | null>(null);

/** The message box, set while it is on screen, so keys and actions can reach it. */
export const box: { el: HTMLTextAreaElement | null } = { el: null };

/** True while the transcript should follow new messages: the user is at the bottom. */
export const pinned = { current: true };

/** Replaces the message box's text, as if typed. */
export function fill(el: HTMLTextAreaElement, text: string): void {
  el.value = text;
  el.setSelectionRange(text.length, text.length);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

// ───────────────────────────── Actions ─────────────────────────────

/**
 * The last thing the user did to a chat (sent, reacted, edited, deleted, retried,
 * unsent, opened in Beeper). Every action reports here: each one is a jump point.
 * `messageId` names the message acted on, when there is one. New actions must
 * call `acted` too.
 */
export const lastAction = cell<{ chatId: string; messageId: string | null; n: number } | null>(null);
export function acted(chatId: string, messageId: string | null = null): void {
  lastAction.set({ chatId, messageId, n: (lastAction.get()?.n ?? 0) + 1 });
}

// ───────────────────────────── Status line ─────────────────────────────

export interface Prompt {
  label: string;
  submit(text: string): void;
}
export const prompt = cell<Prompt | null>(null);

export const flash = cell<{ text: string; error: boolean } | null>(null);
let flashTimer: ReturnType<typeof setTimeout> | undefined;

/** Replaces the status line for a few seconds. */
export function say(text: string, error = false, ms = 5000): void {
  clearTimeout(flashTimer);
  flash.set({ text, error });
  flashTimer = setTimeout(() => flash.set(null), ms);
}

export function hush(): void {
  clearTimeout(flashTimer);
  flash.set(null);
}
