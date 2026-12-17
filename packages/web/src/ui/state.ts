/** What is focused and what the status line says. Plain state; no framework, no network. */
import type { Chat, Message, SearchResponse, NewChatMember } from '@bxs/contract';
import { cell } from '../cell.ts';
import { hintsFor, listFor, peopleOf, personKey, platformRank } from '../model.ts';
import { chats, paging } from '../store.ts';

/** Ticks twice a minute so relative times stay true. */
export const now = cell(Date.now());
/** The key list, shown in place of the thread. */
export const help = cell(false);

// ───────────────────────────── People ─────────────────────────────
// A row is a person. Someone reached on several networks has a chat on each (a
// "platform"), and their row shows one of them at a time: the one last looked at,
// else the one most recently active.

let people: { of: ReadonlyMap<string, Chat>; by: Map<string, Chat[]> } | null = null;

/** The chats of this chat's person, the most recently active first. Just the chat itself for most. */
export function tabsOf(chatId: string): Chat[] {
  const all = chats.get();
  if (people?.of !== all) people = { of: all, by: peopleOf(all.values()) };
  return people.by.get(chatId) ?? [];
}

/**
 * The primary chat of this chat's person: the one whose name and picture stand
 * for them in the list. The one that was merged into, or that the user made so
 * since (`p`). For people nobody merged by hand, the platform highest in the
 * order of platforms (texting first: see platformRank), the most recently
 * active of two alike.
 */
export function primaryOf(chat: Chat): Chat {
  const group = tabsOf(chat.id);
  return group.find((c) => c.primary) ?? group.reduce<Chat | undefined>((best, c) => (best && platformRank(best.network) <= platformRank(c.network) ? best : c), undefined) ?? chat;
}

/**
 * A person's platforms in the order they are laid out (the bar, the card,
 * Shift+H/L): the primary one first, then the rest, the most recently active first.
 */
export function platformsOf(chatId: string): Chat[] {
  const group = tabsOf(chatId);
  if (group.length < 2) return group;
  const first = primaryOf(group[0]!);
  return [first, ...group.filter((c) => c !== first)];
}

/** The picture of this chat's person: their primary chat's, else that of any platform that has one. */
export function pictureOf(chat: Chat): string | null {
  return primaryOf(chat).avatar ?? tabsOf(chat.id).find((c) => c.avatar)?.avatar ?? chat.avatar;
}

/** What each of these rows adds to its name to be told from another of the same name (see hintsFor). */
export function rowHints(rows: readonly Chat[]): Map<string, { network: string; handle: string | null }> {
  return hintsFor(
    rows.map((row) => {
      const p = primaryOf(row);
      return { id: row.id, name: p.title, network: p.network, handle: p.handle };
    }),
  );
}

const TABS = 'bxs.tabs';
function heldTabs(): ReadonlyMap<string, string> {
  try {
    const held: unknown = JSON.parse(localStorage.getItem(TABS) ?? '{}');
    return new Map(Object.entries(held && typeof held === 'object' ? held : {}).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return new Map();
  }
}
/** Which platform each person was left on, by person (see personKey). */
const tabs = cell<ReadonlyMap<string, string>>(heldTabs());

/** This chat is now the one its person shows. Nothing to note for someone with one chat. */
export function rememberTab(chatId: string): void {
  const group = tabsOf(chatId);
  const key = personKey(group);
  if (group.length < 2 || tabs.get().get(key) === chatId) return;
  const next = new Map(tabs.get()).set(key, chatId);
  tabs.set(next);
  try {
    localStorage.setItem(TABS, JSON.stringify(Object.fromEntries(next)));
  } catch {
    // No storage: remembered until the page goes.
  }
}

/**
 * The card `i` lays over the thread: who the person (or group) on screen is,
 * and the labels and note kept about them. 'peek' while the key is held: shown,
 * and gone on release. 'open' once tapped: it stays, and takes the keys until it
 * is closed. For whichever of the person's chats is showing.
 */
export interface InfoCardState {
  chatId: string;
  mode: 'peek' | 'open';
}
export const info = cell<InfoCardState | null>(null);
/**
 * In an open card, the part focus is on: who it is (a person's platforms, a
 * group's people), the labels, or the note. It stays where it was left: the
 * card opens there the next time.
 */
export const infoAt = cell<'who' | 'labels' | 'notes'>('labels');
/** Within `who`, which platform or person. Past the end means the last. */
export const infoWho = cell(0);

/** The card, if it is for the person (or group) this chat belongs to. */
export function infoFor(chatId: string | null): InfoCardState | null {
  const c = info.get();
  if (c === null || chatId === null) return null;
  return c.chatId === chatId || tabsOf(chatId).some((t) => t.id === c.chatId) ? c : null;
}

/** The chat whose person is being merged with whoever search finds next. Null when search is just search. */
export const merging = cell<string | null>(null);

/**
 * The people chosen so far for a new chat, while search is finding more
 * ("New chat with…"): the chat each was found by, or for someone there is no
 * chat with yet, the draft that stands for them. Null when search is just search.
 */
export const grouping = cell<Chat[] | null>(null);

/**
 * A chat held here only, not made yet: it is made when its first message is
 * sent. While it is only something search found (nobody has chosen it), its
 * view is 'archive', which keeps it out of the list.
 */
export function isDraftChat(chatId: string | null | undefined): boolean {
  return chatId?.startsWith('draft:') === true;
}

/** Who is in each chat not made yet, as core is to be told. */
export const draftMembers = new Map<string, NewChatMember[]>();

/** A draft chat was made for real by its first message: `from` is the draft, `to` the chat. */
export const madeChat = cell<{ from: string; to: string } | null>(null);

/** The chat a person's row shows: the platform they were left on, else the most recently active. */
function showing(group: readonly Chat[]): Chat {
  const held = tabs.get().get(personKey(group));
  return group.find((c) => c.id === held) ?? group[0]!;
}

/** One row per person: at the place of their most recent chat, showing the platform they were left on. */
function perPerson(listed: readonly Chat[]): Chat[] {
  const seen = new Set<string>();
  const out: Chat[] = [];
  for (const chat of listed) {
    const group = tabsOf(chat.id);
    if (group.length < 2) {
      out.push(chat);
      continue;
    }
    const key = personKey(group);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(showing(group));
  }
  return out;
}

/** The list: the inbox, as far as it has been paged in, one row per person. */
export function inbox(): Chat[] {
  return perPerson(listFor(chats.get().values(), 'inbox', paging.get().floor));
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
  if (!s.results) return { chats: inbox(), messages: [], people: [] };
  // What was found, as it is held now, and one row per person here too.
  return { chats: perPerson(s.results.chats.map((hit) => chats.get().get(hit.id) ?? hit)), messages: s.results.messages, people: [] };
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
