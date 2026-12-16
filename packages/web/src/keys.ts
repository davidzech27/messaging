/**
 * Keys for the chat row and the transcript (DESIGN.md "Keys"). The message box,
 * the search input and the status-line prompt handle their own.
 */
import type { Chat, Message } from '@bxs/contract';
import { openInBeeper, remove, retry, makePrimary, toggleUnread } from './actions.ts';
import { safeHref, shown, spanText, threadMessages, threadsOf, toRuns } from './model.ts';
import {
  backToChatField,
  backToRow,
  chooseChatHit,
  closeSearch,
  closeThread,
  enterThread,
  focusBox,
  focusMessage,
  lastMessageIn,
  focusRow,
  jump,
  leapFrom,
  leaveThread,
  moveChatHit,
  moveFocus,
  closeChatSearch,
  openChatSearch,
  openSearch,
  replyInThread,
  toggleHelp,
  moveTab,
  leapToRow,
  splitPlatform,
  startGroup,
  startMerge,
} from './nav.ts';
import { chats, getMessage, threads } from './store.ts';
import { loadThread } from './sync.ts';
import { isComposing } from './ui/dom.ts';
import { reactionBlur, reactionDown, reactionKey, reactionUp } from './ui/Reactions.tsx';
import {
  chatSearch,
  editing,
  editsShown,
  focusedMessage,
  help,
  reacting,
  replyTo,
  say,
  search,
  shownChatId,
  threadRoot,
  times,
  unsending,
  type ChatSearch,
  info,
  infoFor,
} from './ui/state.ts';
import { cardKey } from './ui/InfoCard.tsx';

/** How long Backspace is held before a message is unsent. The ring beside the bubble fills over this time. */
export const UNSEND_HOLD_MS = 1000;
/** `t` held at least this long is a peek: the times go away again on release. Shorter is a tap: they stay. */
const PEEK_MS = 200;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
/**
 * Where the last J/K landed. Another J/K from that same message continues the
 * burst; anything else in between ends it, and the next J/K is a new leap.
 */
let burst: string | null = null;

/** `g` went down and waits for its second (`gg`). Any other key lets it go. */
let gPending = false;

/** Runs out when Backspace has been held long enough. */
let unsendTimer: ReturnType<typeof setTimeout> | undefined;

/** When `t` went down and turned the times on; null when it is not down, or turned them off. */
let timesDown: number | null = null;

function timesKey(repeat: boolean): void {
  if (repeat) return;
  timesDown = times.get() ? null : performance.now();
  times.set(!times.get());
}

/** When `i` went down and showed the card; null when it is not down, or put the card away. */
let infoHeld: number | null = null;

/**
 * `i`: the person's labels and notes, laid over the thread. Down shows them as
 * a glance; let go quickly (a tap) and they stay, taking the keys; held longer
 * (a peek) and they go on release. Down again on an open card puts it away.
 */
function infoDown(chatId: string, repeat: boolean): void {
  if (repeat) return;
  if (infoFor(chatId)?.mode === 'open') {
    infoHeld = null;
    info.set(null);
    return;
  }
  infoHeld = performance.now();
  info.set({ chatId, mode: 'peek' });
}

function infoUp(): void {
  if (infoHeld === null) return;
  const held = performance.now() - infoHeld >= PEEK_MS;
  infoHeld = null;
  const c = info.get();
  if (c === null) return;
  // Peeking may have moved on to another chat meanwhile (j/k with `i` held): the card went with it.
  if (held) info.set(null);
  else info.set({ ...c, chatId: shownChatId() ?? c.chatId, mode: 'open' });
}

/** Backspace came up, or anything else happened, before the ring filled: nothing is unsent. */
function letGo(): void {
  clearTimeout(unsendTimer);
  if (unsending.get() !== null) unsending.set(null);
}

function onKeyUp(e: KeyboardEvent): void {
  if (e.key === 'Backspace') letGo();
  if (e.key.toLowerCase() === 'f') reactionUp();
  if (e.key.toLowerCase() === 'i') infoUp();
  if (e.key.toLowerCase() !== 't' || timesDown === null) return;
  if (performance.now() - timesDown >= PEEK_MS) times.set(false);
  timesDown = null;
}

/** The window lost the keyboard mid-press: the key-up will never come, so a peek ends here. */
function onBlur(): void {
  letGo();
  reactionBlur();
  if (infoHeld !== null && info.get()?.mode === 'peek') info.set(null);
  infoHeld = null;
  if (timesDown !== null) times.set(false);
  timesDown = null;
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

function onKeyDown(e: KeyboardEvent): void {
  if (isComposing(e) || MODIFIERS.has(e.key)) return;
  if (e.key !== 'J' && e.key !== 'K') burst = null;
  if (e.key !== 'g') gPending = false;
  // Held Backspace repeats; any other key while it is held calls the unsend off.
  if (e.key === 'Backspace' && e.repeat && unsending.get() !== null) return void e.preventDefault();
  if (e.key !== 'Backspace') letGo();
  if (e.key.toLowerCase() === 'k' && (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    openSearch();
    return;
  }
  // Cmd+F searches the chat's messages from anywhere (Cmd+K, above, finds a chat), in place of the browser's own find.
  if (e.key.toLowerCase() === 'f' && (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    openChatSearch();
    return;
  }
  if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 't' && !search.get() && !((chatSearch.get()?.at ?? 0) < 0) && !help.get()) {
    e.preventDefault();
    timesKey(e.repeat);
  } else if (e.key === 'i' && !search.get() && !chatSearch.get() && !help.get() && reacting.get() === null && shownChatId() !== null) {
    e.preventDefault();
    infoDown(shownChatId()!, e.repeat);
  } else if (dispatch(e.key)) e.preventDefault();
}

function dispatch(key: string): boolean {
  // A reaction is being chosen: its choices take the keys, wherever the caret has got to.
  if (reacting.get() !== null) return reactionKey(key);
  if (search.get()) {
    // The search input lost focus: Esc still closes, anything else goes back to typing.
    if (key === 'Escape') closeSearch(false);
    else document.querySelector<HTMLInputElement>('.search')?.focus();
    return key === 'Escape';
  }
  const seeking = chatSearch.get();
  if (seeking && seeking.at >= 0) return hitsKey(key, seeking);
  if (seeking) {
    // Likewise for search within the chat, while nothing it found is focused.
    if (key === 'Escape') closeChatSearch();
    else document.querySelector<HTMLInputElement>('.seek')?.focus();
    return key === 'Escape';
  }
  if (help.get()) {
    if (key !== '?' && key !== 'Escape') return false;
    toggleHelp();
    return true;
  }
  // A person's platforms, from the row or from among the messages.
  if (key === 'H' || key === 'L') {
    moveTab(key === 'H' ? -1 : 1);
    return true;
  }
  const chatId = shownChatId();
  const chat = chatId === null ? undefined : chats.get().get(chatId);
  // The card, tapped on, takes the keys until it is put away. A peek takes none.
  if (chat && infoFor(chat.id)?.mode === 'open') return cardKey(key, chat.id);
  // Who the person is, from the row or from among the messages (and in the card: cardKey).
  if (chat && (key === 'm' || key === 'x' || key === 'p')) {
    if (key === 'm') startMerge(chat.id);
    else if (key === 'x') splitPlatform(chat.id);
    else makePrimary(chat);
    return true;
  }
  // A new group: search finds who is in it.
  if (key === 'n') {
    startGroup();
    return true;
  }
  // To the very top or bottom, as in vim: of the messages when among them, else of the chats.
  if (key === 'G') {
    toEdge(chat, 1);
    return true;
  }
  if (key === 'g') {
    if (gPending) toEdge(chat, -1);
    gPending = !gPending;
    return true;
  }
  return chat && focusedMessage.get() !== null ? transcriptKey(key, chat) : rowKey(key, chat);
}

/**
 * `gg` (-1) and `G` (1). Among the messages: the oldest held or the newest (in a
 * thread, its first or last), asking for older ones at the top. On the chat row:
 * the first or the last chat. A leap either way: where it began is a jump point.
 */
function toEdge(chat: Chat | undefined, end: -1 | 1): void {
  if (!chat || focusedMessage.get() === null) return leapToRow(end);
  const all = shown(threads.get().get(chat.id)?.messages ?? []);
  const inThread = threadMessages(all, threadRoot.get());
  const messages = inThread ?? all;
  const to = end < 0 ? messages[0] : messages.at(-1);
  if (to && to.id !== focusedMessage.get()) {
    leapFrom();
    focusMessage(to.id, 'series');
  }
  if (end < 0 && !inThread) loadThread(chat.id, true, false);
}

function rowKey(key: string, chat: Chat | undefined): boolean {
  switch (key) {
    case 'j':
    case 'ArrowDown':
      moveFocus(1);
      return true;
    case 'k':
    case 'ArrowUp':
      moveFocus(-1);
      return true;
    case 'J':
    case 'K':
      if (chat) seriesKey(key, chat, shown(threads.get().get(chat.id)?.messages ?? []), -1);
      return true;
    case 'l':
      // One step in: the message focus was last on here, else the newest.
      if (chat) {
        const back = lastMessageIn(chat.id);
        if (back !== null) focusMessage(back, 'series');
        else seriesKey('J', chat, shown(threads.get().get(chat.id)?.messages ?? []), -1);
      }
      return true;
    case 'r':
      // The only way from the chat row to the message box.
      focusBox();
      return true;
    case 'u':
      if (chat) toggleUnread(chat);
      return true;
    case '/':
      // On the chat row: find a chat. (With a message focused, `/` searches this chat instead.)
      openSearch();
      return true;
    case 'o':
      if (chat) openInBeeper(chat);
      return true;
    case '?':
      toggleHelp();
      return true;
  }
  return false;
}

/**
 * J and K move by series: a run of consecutive messages from one sender.
 * K goes to the top of the series, then to the top of the one above.
 * J goes to the bottom of the series, then to the bottom of the one below.
 * From the chat row (`at` is -1), K enters at the top of the newest series and J at the newest message.
 */
function seriesKey(key: 'J' | 'K', chat: Chat, messages: readonly Message[], at: number): void {
  if (messages.length === 0) return;
  const to = seriesTarget(key, chat, messages, at);
  const from = messages[at]?.id ?? null;
  // The first J/K of a burst is the leap; the message it starts from is somewhere to jump back to.
  if (from !== null && burst !== from) leapFrom();
  burst = messages[to]!.id;
  focusMessage(burst, 'series');
  // Fetch ahead of the focus; at the very top, ask again even if the last try came back empty.
  if (to < 6) loadThread(chat.id, true, to > 0);
}

/** Where J or K goes from the message at `at` (-1: from outside the messages). `messages` is not empty. */
function seriesTarget(key: 'J' | 'K', chat: Chat, messages: readonly Message[], at: number): number {
  let start = 0;
  const bounds = toRuns(messages, chat.kind === 'group').map((run) => {
    const b = { first: start, last: start + run.messages.length - 1 };
    start = b.last + 1;
    return b;
  });
  const i = at < 0 ? bounds.length - 1 : bounds.findIndex((b) => at >= b.first && at <= b.last);
  const here = bounds[i]!;
  if (at < 0) return key === 'K' ? here.first : here.last;
  if (key === 'K') return at > here.first ? here.first : (bounds[i - 1]?.first ?? at);
  return at < here.last ? here.last : (bounds[i + 1]?.last ?? at);
}

/**
 * Search within the chat, once Enter has moved the focus onto what it found: the
 * found messages are walked as messages are anywhere. Enter goes to the focused
 * one where it stands in the transcript; Esc and `/` go back to the field.
 */
function hitsKey(key: string, s: ChatSearch): boolean {
  const chat = chats.get().get(s.chatId);
  switch (key) {
    case 'k':
    case 'ArrowUp':
      moveChatHit(s.at - 1, 'message');
      return true;
    case 'j':
    case 'ArrowDown':
      moveChatHit(s.at + 1, 'message');
      return true;
    case 'J':
    case 'K':
      if (chat) moveChatHit(seriesTarget(key, chat, s.hits, s.at), 'series');
      return true;
    case 'Enter':
      void chooseChatHit();
      return true;
    case 'Escape':
    case '/':
      backToChatField();
      return true;
  }
  return false;
}

function transcriptKey(key: string, chat: Chat): boolean {
  const all = shown(threads.get().get(chat.id)?.messages ?? []);
  // With a thread focused, only its messages are in play.
  let inThread = threadMessages(all, threadRoot.get());
  if (inThread && !inThread.some((m) => m.id === focusedMessage.get())) {
    threadRoot.set(null);
    inThread = null;
  }
  const messages = inThread ?? all;
  const at = messages.findIndex((m) => m.id === focusedMessage.get());
  const message = messages[at];
  // The focused message is gone (cancelled, or reset away): so is the transcript's focus.
  if (!message) {
    focusRow();
    return true;
  }
  const actionable = !message.deleted && message.kind !== 'notice';

  switch (key) {
    case 'J':
    case 'K':
      seriesKey(key, chat, messages, at);
      return true;
    case 'k':
    case 'ArrowUp':
      if (at > 0) focusMessage(messages[at - 1]!.id, 'message');
      // Fetch ahead of the focus; at the very top, ask again even if the last try came back empty.
      if (at < 6) loadThread(chat.id, true, at > 0);
      return true;
    case 'j':
    case 'ArrowDown':
      if (at < messages.length - 1) focusMessage(messages[at + 1]!.id, 'message');
      return true;
    case 'l': {
      // Into the thread this message belongs to.
      const root = inThread ? undefined : threadsOf(all).rootOf.get(message.id);
      if (root !== undefined) enterThread(root);
      return true;
    }
    case 'h':
      // One step out: from a thread to the chat's messages, staying on this one; from those to the chat row.
      if (inThread) leaveThread();
      else backToRow();
      return true;
    case 'Escape':
      // What a message said before is put away first.
      if (editsShown.get() !== null) editsShown.set(null);
      // Then out of a thread: back to the message it was opened from.
      else if (inThread) closeThread();
      else backToRow();
      return true;
    case 'Enter':
      if (message.delivery === 'failed') retry(message);
      else openAttachment(message);
      return true;
    case 'r':
      if (!actionable || !chat.can.send) return true;
      if (!chat.can.reply) return say(`can't reply on ${chat.network}`, true), true;
      {
        // A message that is part of a thread is answered in its thread, not on its own.
        const root = inThread ? threadRoot.get() : threadsOf(all).rootOf.get(message.id);
        if (root != null) replyInThread(root, message.id);
        else {
          replyTo.set(message);
          focusBox();
        }
      }
      return true;
    case 'u':
      toggleUnread(chat);
      return true;
    case 'f':
      if (!actionable) return true;
      if (!chat.can.react) return say(`can't react on ${chat.network}`, true), true;
      // The choices appear around the message and take the keys from here; a tap leaves them open, a hold gives on release (ui/Reactions.tsx).
      reactionDown(message.id);
      return true;
    case '/':
      // Inside the chat: search its messages.
      openChatSearch();
      return true;
    case 'e': {
      // Edits: edit the message if it is yours to edit (what it said before shows
      // meanwhile, above it); otherwise show what it said before, and again to put that away.
      const mine = actionable && message.sender.isMe && message.text !== '' && chat.can.send;
      if (mine && chat.can.edit) {
        editsShown.set(null);
        // The message box picks this up and takes the text and the focus.
        editing.set(message);
      } else if (message.history.length > 0) editsShown.set(editsShown.get() === message.id ? null : message.id);
      else if (mine) say(`can't edit on ${chat.network}`, true);
      return true;
    }
    case 'Backspace':
      // A cancelled message leaves no row behind, so the focus moves to its neighbour.
      if (actionable && message.sender.isMe) holdToUnsend(message, chat, (messages[at - 1] ?? messages[at + 1])?.id ?? null);
      return true;
  }
  return false;
}

function openAttachment(message: Message): void {
  for (const a of message.attachments) {
    const href = a.url === null ? null : safeHref(a.url, location.href);
    if (href) return void window.open(href, '_blank', 'noopener,noreferrer');
  }
  const link = message.links[0] ? safeHref(message.links[0].url) : null;
  if (link) window.open(link, '_blank', 'noopener,noreferrer');
}

/**
 * Backspace on one of your messages. One that never left (failed, or still
 * queued) is discarded at once. One that was sent is unsent, for everyone, and
 * that takes holding the key for a second: a ring beside the bubble fills, and
 * letting go before it is full does nothing.
 */
function holdToUnsend(message: Message, chat: Chat, neighbour: string | null): void {
  const cancels = message.delivery === 'queued' || message.delivery === 'failed';
  if (cancels) {
    remove(message);
    focusedMessage.set(neighbour);
    return;
  }
  if (!chat.can.delete) return say(`can't unsend on ${chat.network}`, true);
  const within = chat.can.deleteWithin;
  if (within !== null && !message.localOnly && Date.now() - message.ts > within) {
    return say(`${chat.network} only lets a message be unsent within ${spanText(within)} of sending it`, true);
  }
  if (unsending.get() !== null) return;
  unsending.set(message.id);
  clearTimeout(unsendTimer);
  unsendTimer = setTimeout(() => {
    if (unsending.get() !== message.id) return;
    unsending.set(null);
    const held = getMessage(chat.id, message.id);
    if (held && !held.deleted) remove(held);
  }, UNSEND_HOLD_MS);
}

/** Ctrl+O / Ctrl+I work from anywhere, so they are caught before the message box or search sees them. */
function onJumpKey(e: KeyboardEvent): void {
  const key = e.key.toLowerCase();
  if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (key !== 'o' && key !== 'i') || isComposing(e)) return;
  burst = null;
  e.preventDefault();
  e.stopPropagation();
  jump(key === 'o' ? -1 : 1);
}

export function installKeys(): void {
  window.addEventListener('keydown', onJumpKey, true);
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
}
