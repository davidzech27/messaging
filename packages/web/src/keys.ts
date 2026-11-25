/**
 * Keys for the chat row and the transcript (DESIGN.md "Keys"). The message box,
 * the search input and the status-line prompt handle their own.
 */
import type { Chat, Message } from '@bxs/contract';
import { openInBeeper, remove, retry, toggleReaction } from './actions.ts';
import { safeHref, shown, threadMessages, threadsOf, toRuns } from './model.ts';
import {
  backToRow,
  closeSearch,
  closeThread,
  enterThread,
  focusBox,
  focusMessage,
  focusRow,
  jump,
  leapFrom,
  leaveThread,
  moveFocus,
  closeChatSearch,
  openChatSearch,
  openSearch,
  toggleHelp,
} from './nav.ts';
import { chats, getMessage, threads } from './store.ts';
import { loadThread } from './sync.ts';
import { isComposing } from './ui/dom.ts';
import { chatSearch, editing, focusedMessage, help, hush, prompt, replyTo, say, search, shownChatId, threadRoot, times } from './ui/state.ts';

const CONFIRM_MS = 3000;
/** `t` held at least this long is a peek: the times go away again on release. Shorter is a tap: they stay. */
const PEEK_MS = 200;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
/**
 * Where the last J/K landed. Another J/K from that same message continues the
 * burst; anything else in between ends it, and the next J/K is a new leap.
 */
let burst: string | null = null;

/** The message a first Backspace armed for deletion. */
let armed: { id: string; until: number } | null = null;

/** When `t` went down and turned the times on; null when it is not down, or turned them off. */
let timesDown: number | null = null;

function timesKey(repeat: boolean): void {
  if (repeat) return;
  timesDown = times.get() ? null : performance.now();
  times.set(!times.get());
}

function onKeyUp(e: KeyboardEvent): void {
  if (e.key.toLowerCase() !== 't' || timesDown === null) return;
  if (performance.now() - timesDown >= PEEK_MS) times.set(false);
  timesDown = null;
}

/** The window lost the keyboard mid-press: the key-up will never come, so a peek ends here. */
function onBlur(): void {
  if (timesDown !== null) times.set(false);
  timesDown = null;
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

function onKeyDown(e: KeyboardEvent): void {
  if (isComposing(e) || MODIFIERS.has(e.key)) return;
  if (e.key !== 'J' && e.key !== 'K') burst = null;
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
  if (e.key === 't' && !search.get() && !chatSearch.get() && !help.get()) {
    e.preventDefault();
    timesKey(e.repeat);
  } else if (dispatch(e.key)) e.preventDefault();
}

function dispatch(key: string): boolean {
  if (search.get()) {
    // The search input lost focus: Esc still closes, anything else goes back to typing.
    if (key === 'Escape') closeSearch(false);
    else document.querySelector<HTMLInputElement>('.search')?.focus();
    return key === 'Escape';
  }
  if (chatSearch.get()) {
    // Likewise for search within the chat.
    if (key === 'Escape') closeChatSearch();
    else document.querySelector<HTMLInputElement>('.seek')?.focus();
    return key === 'Escape';
  }
  if (help.get()) {
    if (key !== '?' && key !== 'Escape') return false;
    toggleHelp();
    return true;
  }
  const chatId = shownChatId();
  const chat = chatId === null ? undefined : chats.get().get(chatId);
  return chat && focusedMessage.get() !== null ? transcriptKey(key, chat) : rowKey(key, chat);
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
    case 'Enter':
      // A chat that cannot be written to has no message box; its newest message is the next place.
      if (!focusBox() && chat) seriesKey('J', chat, shown(threads.get().get(chat.id)?.messages ?? []), -1);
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
  let start = 0;
  const bounds = toRuns(messages, chat.kind === 'group').map((run) => {
    const b = { first: start, last: start + run.messages.length - 1 };
    start = b.last + 1;
    return b;
  });
  const i = at < 0 ? bounds.length - 1 : bounds.findIndex((b) => at >= b.first && at <= b.last);
  const here = bounds[i]!;
  let to: number;
  if (at < 0) to = key === 'K' ? here.first : here.last;
  else if (key === 'K') to = at > here.first ? here.first : (bounds[i - 1]?.first ?? at);
  else to = at < here.last ? here.last : (bounds[i + 1]?.last ?? at);

  const from = messages[at]?.id ?? null;
  // The first J/K of a burst is the leap; the message it starts from is somewhere to jump back to.
  if (from !== null && burst !== from) leapFrom();
  burst = messages[to]!.id;
  focusMessage(burst, 'series');
  // Fetch ahead of the focus; at the very top, ask again even if the last try came back empty.
  if (to < 6) loadThread(chat.id, true, to > 0);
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
      // Back out of the thread, staying on the message.
      if (inThread) leaveThread();
      return true;
    case 'Escape':
      // Out of a thread first: back to the message it was opened from.
      if (inThread) closeThread();
      else backToRow();
      return true;
    case 'Enter':
      if (message.delivery === 'failed') retry(message);
      else openAttachment(message);
      return true;
    case 'r':
      if (!actionable || !chat.can.send) return true;
      if (!chat.can.reply) return say(`can't reply on ${chat.network}`, true), true;
      replyTo.set(message);
      focusBox();
      return true;
    case '+':
      if (!actionable) return true;
      if (!chat.can.react) return say(`can't react on ${chat.network}`, true), true;
      prompt.set({
        label: 'react: ',
        submit(text) {
          const held = getMessage(chat.id, message.id);
          if (held) toggleReaction(held, text.trim() || '👍');
        },
      });
      return true;
    case '/':
      // Inside the chat: search its messages.
      openChatSearch();
      return true;
    case 'e':
      if (!actionable || !message.sender.isMe || message.text === '' || !chat.can.send) return true;
      if (!chat.can.edit) return say(`can't edit on ${chat.network}`, true), true;
      // The message box picks this up and takes the text and the focus.
      editing.set(message);
      return true;
    case 'Backspace':
      // A cancelled message leaves no row behind, so the focus moves to its neighbour.
      if (actionable && message.sender.isMe) confirmRemove(message, chat, (messages[at - 1] ?? messages[at + 1])?.id ?? null);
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

/** A failed message is discarded at once; anything else needs a second Backspace. */
function confirmRemove(message: Message, chat: Chat, neighbour: string | null): void {
  const cancels = message.delivery === 'queued' || message.delivery === 'failed';
  if (!cancels && !chat.can.delete) return say(`can't delete on ${chat.network}`, true);
  if (message.delivery !== 'failed' && !(armed?.id === message.id && armed.until > Date.now())) {
    armed = { id: message.id, until: Date.now() + CONFIRM_MS };
    return say('backspace again to delete', false, CONFIRM_MS);
  }
  armed = null;
  hush();
  remove(message);
  if (cancels) focusedMessage.set(neighbour);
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
