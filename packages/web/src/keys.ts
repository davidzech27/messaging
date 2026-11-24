/**
 * Keys for the chat row and the transcript (DESIGN.md "Keys"). The message box,
 * the search input and the status-line prompt handle their own.
 */
import type { Chat, Message } from '@bxs/contract';
import { openInBeeper, remove, retry, toggleReaction } from './actions.ts';
import { safeHref, shown } from './model.ts';
import {
  closeSearch,
  endPreview,
  focusBox,
  focusRow,
  focusTranscript,
  hasBox,
  jump,
  keepPreview,
  moveFocus,
  openSearch,
  toggleHelp,
  transcriptCameFrom,
} from './nav.ts';
import { chats, getMessage, threads } from './store.ts';
import { loadThread } from './sync.ts';
import { isComposing } from './ui/dom.ts';
import { editing, focusedMessage, help, hush, preview, prompt, replyTo, say, search, shownChatId } from './ui/state.ts';

const CONFIRM_MS = 3000;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

/** The message a first Backspace armed for deletion. */
let armed: { id: string; until: number } | null = null;

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

function onKeyDown(e: KeyboardEvent): void {
  if (isComposing(e)) return;
  if (e.key.toLowerCase() === 'k' && (isMac ? e.metaKey : e.ctrlKey) && !e.altKey && !e.shiftKey) {
    e.preventDefault();
    openSearch();
    return;
  }
  if (isTyping(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
  if (preview.get()) {
    // A previewed chat with no message box: Esc lets it go, any other key works on it.
    if (e.key === 'Escape') {
      e.preventDefault();
      endPreview();
      return;
    }
    if (e.key.length === 1 || e.key.startsWith('Arrow') || e.key === 'Enter') keepPreview();
  }
  if (dispatch(e.key)) e.preventDefault();
}

function dispatch(key: string): boolean {
  if (search.get()) {
    // The search input lost focus: Esc still closes, anything else goes back to typing.
    if (key === 'Escape') closeSearch(false);
    else document.querySelector<HTMLInputElement>('.search')?.focus();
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
      // Straight from the chat row into its messages, newest first.
      focusTranscript('row');
      return true;
    case 'Enter':
      // A chat that cannot be written to has no message box; its transcript is the next place.
      if (!focusBox()) focusTranscript('row');
      return true;
    case '/':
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

function transcriptKey(key: string, chat: Chat): boolean {
  const messages = shown(threads.get().get(chat.id)?.messages ?? []);
  const at = messages.findIndex((m) => m.id === focusedMessage.get());
  const message = messages[at];
  // The focused message is gone (cancelled, or reset away): so is the transcript's focus.
  if (!message) {
    if (!focusBox()) focusRow();
    return true;
  }
  const actionable = !message.deleted && message.kind !== 'notice';

  switch (key) {
    case 'k':
    case 'K':
    case 'ArrowUp':
      if (at > 0) focusedMessage.set(messages[at - 1]!.id);
      // Fetch ahead of the focus; at the very top, ask again even if the last try came back empty.
      if (at < 6) loadThread(chat.id, true, at > 0);
      return true;
    case 'j':
    case 'J':
    case 'ArrowDown':
      if (at < messages.length - 1) focusedMessage.set(messages[at + 1]!.id);
      // Past the newest is the message box, if that is where the user came from. Otherwise focus stays.
      else if (hasBox() && transcriptCameFrom() === 'box') focusBox();
      return true;
    case 'Escape':
      // Back to wherever the transcript was entered from.
      if (transcriptCameFrom() === 'row' || !focusBox()) focusRow();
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
  e.preventDefault();
  e.stopPropagation();
  jump(key === 'o' ? -1 : 1);
}

export function installKeys(): void {
  window.addEventListener('keydown', onJumpKey, true);
  window.addEventListener('keydown', onKeyDown);
}
