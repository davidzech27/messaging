/** What is selected and what the status line says. Plain state; no framework, no network. */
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

// ───────────────────────────── Selection ─────────────────────────────

/**
 * The selected chat, and the row to fall back to if it goes away. Selecting is all
 * there is: the selected chat's thread is on screen. The chat need not be in the
 * list (search reaches every chat).
 */
export const cursor = cell<{ id: string | null; index: number }>({ id: null, index: 0 });

export function selectedChatId(): string | null {
  const { id, index } = cursor.get();
  if (id !== null && chats.get().has(id)) return id;
  const items = inbox();
  return items[Math.min(index, items.length - 1)]?.id ?? null;
}

export interface Search {
  results: SearchResponse;
  /** Index of the selected result: chats first, then message hits. */
  at: number;
}
/** Non-null while search is open. Its results stand in for the list. */
export const search = cell<Search | null>(null);

function resultChatId({ results, at }: Search): string | null {
  return results.chats[at]?.id ?? results.messages[at - results.chats.length]?.chat.id ?? null;
}

/** The chat whose thread is on screen: the selected search result while searching, else the selected chat. */
export function shownChatId(): string | null {
  const s = search.get();
  return (s && resultChatId(s)) ?? selectedChatId();
}

/** Ids of the rows on screen, for finding the neighbours of the shown chat. */
export function rowIds(): string[] {
  const s = search.get();
  if (!s) return inbox().map((c) => c.id);
  return [...s.results.chats.map((c) => c.id), ...s.results.messages.map((hit) => hit.chat.id)];
}

// ───────────────────────────── Thread ─────────────────────────────

/** Non-null exactly while focus is in the transcript. */
export const selectedMessage = cell<string | null>(null);
export const replyTo = cell<Message | null>(null);
/** The message being edited in the message box. */
export const editing = cell<Message | null>(null);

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
