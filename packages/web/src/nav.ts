/** Which chat is focused, where in it focus is, and jumps. The thread follows the shown chat. */
import { jumpList } from './jumps.ts';
import { shown as shownMessages, threadMessages } from './model.ts';
import { splitOff } from './actions.ts';
import type { Restore } from './ui/state.ts';
import { api } from './api.ts';
import { applyChats, chats, paging, removeChat, threads } from './store.ts';
import { loadList, loadShown, loadThread, loadThreadUntil } from './sync.ts';
import {
  arrival,
  box,
  chatSearch,
  cursor,
  editing,
  editsShown,
  help,
  inbox,
  lastAction,
  pinned,
  merging,
  grouping,
  isDraftChat,
  madeChat,
  acted,
  info,
  infoFor,
  prompt,
  reacting,
  rememberTab,
  replyTo,
  revealBy,
  rowIds,
  say,
  search,
  focusedChatId,
  focusedMessage,
  shownChatId,
  platformsOf,
  tabsOf,
  threadRoot,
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
  const left = shown;
  shown = next;
  // A chat not made yet, left with nothing written in it, is gone. (After the message box has had its last word.)
  // One that is only something search found goes when search does: see closeSearch.
  if (isDraftChat(left)) setTimeout(() => {
    const draft = chats.get().get(left!);
    if (draft && draft.view === 'inbox' && !draft.draft && shownChatId() !== left) removeChat(left!);
  }, 0);
  focusedMessage.set(null);
  // A peek (`i` held) goes along with j/k to the next chat. An open card stays only
  // while it is the same person on screen (another of their platforms), or while
  // search is finding someone to merge them with (it shows whoever it is on).
  const held = info.get();
  if (held?.mode === 'peek' && next !== null) info.set({ ...held, chatId: next });
  else if (infoFor(next) === null && merging.get() === null) info.set(null);
  threadRoot.set(null);
  chatSearch.set(null);
  replyTo.set(null);
  editing.set(null);
  reacting.set(null);
  editsShown.set(null);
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
  // A draft chat was made by its first message: the chat takes its place, the caret still in the message box.
  madeChat.watch(() => {
    const made = madeChat.get();
    if (!made) return;
    if (focusedChatId() === made.from) {
      arrival.box = box.el !== null && document.activeElement === box.el;
      focusChat(made.to);
    }
    removeChat(made.from);
  });
  focusedMessage.watch(() => {
    // The choice of a reaction belongs to the message it was opened on.
    if (reacting.get() !== null && reacting.get() !== focusedMessage.get()) reacting.set(null);
    const on = focusedMessage.get();
    const chatId = focusedChatId();
    if (on !== null && chatId !== null) lastIn.set(chatId, on);
    if (on !== null) noteVisit();
  });
  // Every action is a jump point, at the message it was done to, else wherever focus is.
  lastAction.watch(() => {
    const did = lastAction.get();
    if (!did || did.chatId !== focusedChatId()) return;
    noteVisit();
    visit ??= ROW;
    const at: Restore =
      did.messageId !== null
        ? { place: 'transcript', message: did.messageId, thread: threadRoot.get(), caret: null, reply: null }
        : whereFocusIs();
    jumps.push({ chatId: did.chatId, fixed: true, ...at });
  });
}

// ───────────────────────────── Focus ─────────────────────────────

/** The message focus was last on in each chat, for as long as the page is open. */
const lastIn = new Map<string, string>();

/** Where stepping in among a chat's messages lands: the message focus was last on there, if it is still there and not unsent since; else null (the newest). */
export function lastMessageIn(chatId: string): string | null {
  const id = lastIn.get(chatId);
  if (id === undefined) return null;
  return shownMessages(threads.get().get(chatId)?.messages ?? []).some((m) => m.id === id && !m.deleted) ? id : null;
}

export function focusChat(chatId: string): void {
  const from = focusedChatId();
  if (from !== null && from !== chatId && !jumping) leave(from);
  const at = inbox().findIndex((c) => c.id === chatId);
  cursor.set({ id: chatId, index: at >= 0 ? at : cursor.get().index });
  // Whichever of a person's platforms is focused is the one their row shows from now on.
  rememberTab(chatId);
}

/**
 * Shift+H / Shift+L: to the previous or next platform of the person on screen
 * (their chats, the most recently active first), round and round. From among the
 * messages, focus stays among the messages, on the one it was last on there
 * (the newest, the first time); otherwise it is on the row.
 */
export function moveTab(delta: -1 | 1): void {
  const from = shownChatId();
  if (from === null || search.get() || chatSearch.get() || help.get()) return;
  const group = platformsOf(from);
  if (group.length < 2) return;
  const at = Math.max(0, group.findIndex((c) => c.id === from));
  showTab(group[(at + delta + group.length) % group.length]!.id);
}

/** To this platform of the person on screen. */
export function showTab(chatId: string): void {
  if (chatId === shownChatId()) return;
  const among = focusedMessage.get() !== null;
  closeChatSearch();
  focusChat(chatId);
  focusRow();
  const newest = among ? shownMessages(threads.get().get(chatId)?.messages ?? []).at(-1) : undefined;
  const to = among ? (lastMessageIn(chatId) ?? newest?.id) : undefined;
  if (to) focusMessage(to, 'series');
}

/** `n`: a new chat. Search finds who is in it, one after another ("New chat with…"): one person is a chat with them, more are a group. */
export function startGroup(): void {
  merging.set(null);
  grouping.set([]);
  openSearch();
}

/** `m`: merge the person on screen with another, whom search finds next ("Merge with…"). */
export function startMerge(chatId: string): void {
  if (chats.get().get(chatId)?.kind !== 'dm') return say('a group cannot be merged', true);
  merging.set(chatId);
  openSearch();
}

/**
 * `x`: one of the person's platforms (the one showing, unless the card's focus
 * is on another) is split off as a person of its own. Whoever is left stays on
 * screen, on another of their platforms if need be, and so does their card.
 */
export function splitPlatform(shownId: string, targetId: string = shownId): void {
  const target = chats.get().get(targetId);
  const group = tabsOf(shownId);
  if (target?.kind !== 'dm' || group.length < 2 || !group.some((c) => c.id === targetId)) return say('nothing to split off', true);
  // An action, at the chat split off: Ctrl+O goes back to it.
  acted(targetId);
  if (targetId === shownId) {
    const card = infoFor(shownId);
    const stay = group.find((c) => c.id !== shownId)!;
    showTab(stay.id);
    if (card) info.set({ ...card, chatId: stay.id });
  }
  void splitOff(target);
}

/**
 * From a group's member to the one-to-one chat with them. A leap: where it was
 * made from is a jump point.
 */
export async function openChatWith(person: { name: string; chatId: string | null }): Promise<void> {
  const from = focusedChatId();
  if (person.chatId === null) return say(`no chat with ${person.name}`, true);
  if (!chats.get().has(person.chatId)) {
    try {
      applyChats([await api.chat(person.chatId)]);
    } catch {
      return say(`can't reach the chat with ${person.name}`, true);
    }
    if (focusedChatId() !== from) return;
  }
  if (from !== null) jumps.push({ chatId: from, fixed: true, ...whereFocusIs() });
  focusChat(person.chatId);
  focusRow();
}

// ───────────────────────────── Jumps (Ctrl+O / Ctrl+I) ─────────────────────────────
// A jump point is somewhere the user acted, or somewhere they leapt from.
//  - Every action (send, react, edit, delete, retry, unsend, open in Beeper) is one,
//    at the spot it happened.
//  - A burst of J/K is one leap: the message it started from is one.
//  Those are fixed: each is a stop of its own, however many a chat has.
//  - Stepping back out to the chat row (Esc), and leaving a chat, record the place
//    focus was resting, if the user did anything in the chat. These are not fixed:
//    a chat keeps one resting place inside it, and one for its row.
//  - A thread is to its chat what a chat is to the list. Opening one (`l`) is a leap:
//    the message it was opened from is fixed. Stepping out with `h` records the place
//    left, as a resting place of that thread. Esc out of a thread goes back to the
//    message it was opened from and records nothing.
// Moving focus from message to message with j/k is never a jump, and walking past
// chats leaves no trail. Going back lands on the very message, in the thread it was
// in, or in the message box with its caret.

interface Location extends Restore {
  chatId: string;
  /** A stop of its own (an action, or where a J/K leap began), as opposed to where focus merely rested. */
  fixed: boolean;
}
const jumps = jumpList<Location>((incoming, existing) => {
  if (incoming.chatId !== existing.chatId) return null;
  if (incoming.place === existing.place && incoming.message === existing.message && incoming.thread === existing.thread) {
    return { ...incoming, fixed: incoming.fixed || existing.fixed };
  }
  // A chat keeps one resting place for its row, one for each thread, and one for the rest.
  const bothResting = !incoming.fixed && !existing.fixed;
  return bothResting && region(incoming) === region(existing) ? incoming : null;
});
function region(at: Restore): string {
  return at.place === 'row' ? 'row' : at.thread !== null ? `thread:${at.thread}` : 'chat';
}
/** The message the focused thread was opened from: where Esc goes back to. */
let threadOrigin: string | null = null;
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
  visit = { place: 'box', message: null, thread: threadRoot.get(), caret: [el.selectionStart, el.selectionEnd], reply: replyTo.get() };
}

function leave(chatId: string): void {
  noteVisit();
  if (visit) jumps.push({ chatId, fixed: false, ...visit });
  visit = null;
}

/** Where the user is right now. On the chat row, that is the row: a place of its own. */
function here(): Location | null {
  const chatId = focusedChatId();
  return chatId === null ? null : { chatId, fixed: false, ...whereFocusIs() };
}

/** Esc out of the message box or the transcript: the place left is remembered, so Ctrl+O returns to it. */
export function backToRow(): void {
  const chatId = focusedChatId();
  noteVisit();
  if (chatId !== null && visit) jumps.push({ chatId, fixed: false, ...visit });
  focusRow();
}

/** A burst of J/K is starting from a focused message: that message is a jump point. */
export function leapFrom(): void {
  const chatId = focusedChatId();
  const from = whereFocusIs();
  if (chatId !== null && from.place === 'transcript') jumps.push({ chatId, fixed: true, ...from });
}

const ROW: Restore = { place: 'row', message: null, thread: null, caret: null, reply: null };

// ───────────────────────────── Threads ─────────────────────────────

/** `l` on a message that is part of a thread: the thread takes over the pane, focus stays on the message. */
export function enterThread(root: string): void {
  const chatId = focusedChatId();
  const from = whereFocusIs();
  if (chatId !== null && from.place === 'transcript') jumps.push({ chatId, fixed: true, ...from });
  threadOrigin = from.message;
  threadRoot.set(root);
  noteVisit();
}

/** `h`: out of the thread, still on the same message. The place left is one to jump back to. */
export function leaveThread(): void {
  const chatId = focusedChatId();
  const from = whereFocusIs();
  if (chatId !== null && from.thread !== null) jumps.push({ chatId, fixed: false, ...from });
  revealBy.current = 'series';
  threadRoot.set(null);
  noteVisit();
}

/**
 * Esc in the message box while a thread is focused: one level out, onto the
 * thread's messages (the one being replied to, else its newest). Not a jump.
 * False when no thread is focused.
 */
export function boxToThread(replyingTo: string | null): boolean {
  const chatId = focusedChatId();
  const loaded = chatId === null ? undefined : threads.get().get(chatId)?.messages;
  const list = loaded ? threadMessages(shownMessages(loaded), threadRoot.get()) : null;
  const from = replyingTo ?? repliedFrom;
  repliedFrom = null;
  if (!list) return false;
  focusMessage((list.find((m) => m.id === from) ?? list[list.length - 1]!).id, 'message');
  return true;
}

/** The message `r` was pressed on, when that meant replying to its thread: where Esc in the message box goes back to. */
let repliedFrom: string | null = null;

/**
 * `r` on a message that is part of a thread: the reply is to the thread, not to
 * that one message. The thread opens (as `l` would open it) and the caret goes to
 * the message box, which answers the thread while it is focused.
 */
export function replyInThread(root: string, from: string): void {
  if (threadRoot.get() !== root) enterThread(root);
  replyTo.set(null);
  repliedFrom = from;
  focusBox();
}

/** Esc: out of the thread, back on the message it was opened from. Not a jump. */
export function closeThread(): void {
  const chatId = focusedChatId();
  const loaded = chatId === null ? undefined : threads.get().get(chatId)?.messages;
  revealBy.current = 'series';
  threadRoot.set(null);
  if (threadOrigin !== null && loaded && shownMessages(loaded).some((m) => m.id === threadOrigin)) focusedMessage.set(threadOrigin);
  noteVisit();
}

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
  revealBy.current = 'series';
  threadRoot.set(to.place === 'row' ? null : to.thread);
  threadOrigin = to.thread !== null ? to.message : null;
  focusedMessage.set(to.place === 'transcript' ? to.message : null);
  visit = to.place === 'row' ? null : { place: to.place, message: to.message, thread: to.thread, caret: to.caret, reply: to.reply };
}

/** Ctrl+O (-1) and Ctrl+I (+1). */
export function jump(delta: -1 | 1): void {
  if (search.get()) search.set(null);
  // A merge that was looking for its other half is called off, and the card is put away: it would keep the keys.
  merging.set(null);
  grouping.set(null);
  info.set(null);
  chatSearch.set(null);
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
  const place = message !== null ? 'transcript' : inBox ? 'box' : 'row';
  return {
    place,
    message,
    thread: place === 'row' ? null : threadRoot.get(),
    caret: inBox ? [el.selectionStart, el.selectionEnd] : null,
    reply: replyTo.get(),
  };
}

/**
 * `gg` / `G` on the chat row: to the first or the last chat of the list. A leap,
 * as in vim: the row left is a jump point.
 */
export function leapToRow(end: -1 | 1): void {
  const items = inbox();
  const to = end < 0 ? items[0] : items.at(-1);
  const from = focusedChatId();
  if (end > 0) loadList(true);
  if (!to || to.id === from) return;
  if (from !== null) jumps.push({ chatId: from, fixed: true, ...ROW });
  focusChat(to.id);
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
// has it), and the transcript (a message is focused). Inside the last two, a thread
// may be focused: then only its messages are in play.

export function focusRow(): void {
  focusedMessage.set(null);
  threadRoot.set(null);
  box.el?.blur();
}

/** Returns false when this chat has no message box (it cannot be written to). */
export function focusBox(): boolean {
  focusedMessage.set(null);
  box.el?.focus({ preventScroll: true });
  return box.el !== null;
}

/** Into the transcript, on this message. `by` says how it is brought into view. */
export function focusMessage(id: string, by: 'message' | 'series'): void {
  revealBy.current = by;
  focusedMessage.set(id);
  box.el?.blur();
}

// ───────────────────────────── Search, help ─────────────────────────────

/** Opens on the list as it is: same rows, same order, the focused chat still the focused one. Typing replaces them. */
export function openSearch(): void {
  help.set(false);
  prompt.set(null);
  chatSearch.set(null);
  focusedMessage.set(null);
  if (!search.get()) search.set({ results: null, at: inbox().findIndex((c) => c.id === focusedChatId()) });
}

/** `keep`: the focused result becomes the focused chat. Otherwise the focus is as it was. */
export function closeSearch(keep: boolean): void {
  const chatId = shownChatId();
  if (keep && chatId !== null) focusChat(chatId);
  search.set(null);
  merging.set(null);
  grouping.set(null);
  // People search found whom nobody chose are no chats at all.
  for (const c of chats.get().values()) if (isDraftChat(c.id) && c.view === 'archive') removeChat(c.id);
}

// ───────────────────────────── Search within the chat ─────────────────────────────

export function openChatSearch(): void {
  const chatId = shownChatId();
  if (chatId === null || search.get() || help.get() || chatSearch.get()) return;
  info.set(null);
  prompt.set(null);
  chatSearch.set({ chatId, query: '', hits: [], at: -1, from: whereFocusIs() });
}

/** Esc: closed, and focus is where it was. */
export function closeChatSearch(): void {
  const s = chatSearch.get();
  if (!s) return;
  chatSearch.set(null);
  if (s.from.place === 'box') {
    arrival.caret = s.from.caret;
    focusBox();
  }
}

/**
 * Enter in the field, or a click on something found: the focus moves onto what
 * was found, on this one, else on the newest. The field keeps what was typed.
 */
export function focusChatHit(id?: string): void {
  const s = chatSearch.get();
  if (!s || s.hits.length === 0) return;
  const at = id === undefined ? s.hits.length - 1 : s.hits.findIndex((m) => m.id === id);
  if (at < 0) return;
  revealBy.current = 'message';
  chatSearch.set({ ...s, at });
  document.querySelector<HTMLInputElement>('.seek')?.blur();
}

/** From one found message to another. */
export function moveChatHit(to: number, by: 'message' | 'series'): void {
  const s = chatSearch.get();
  if (!s || !s.hits[to]) return;
  revealBy.current = by;
  chatSearch.set({ ...s, at: to });
}

/** Esc, or `/`, among what was found: back to the field, and nothing is focused again. */
export function backToChatField(): void {
  const s = chatSearch.get();
  if (!s) return;
  chatSearch.set({ ...s, at: -1 });
  document.querySelector<HTMLInputElement>('.seek')?.focus();
}

/**
 * Enter on a found message: to it, where it stands in the transcript (paging back to it
 * if it is from long ago). A leap, so where the search was opened from is a jump point.
 */
export async function chooseChatHit(): Promise<void> {
  const s = chatSearch.get();
  const hit = s?.hits[s.at];
  if (!s || !hit) return;
  chatSearch.set(null);
  jumps.push({ chatId: s.chatId, fixed: true, ...s.from });
  threadRoot.set(null);
  // Found on another of the person's platforms: that is where it is, so that is where to go.
  if (hit.chatId !== s.chatId) {
    focusChat(hit.chatId);
    focusRow();
  }
  const reached = await loadThreadUntil(hit.chatId, hit.id);
  if (shownChatId() !== hit.chatId) return;
  if (reached) focusMessage(hit.id, 'series');
  else say("can't reach that message", true);
}

export function toggleHelp(): void {
  help.set(!help.get());
}
