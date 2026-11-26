import { For, onSettled, untrack } from 'solid-js';
import type { Message } from '@bxs/contract';
import { toggleReaction } from '../actions.ts';
import { cell } from '../cell.ts';
import { emojiOnly } from '../model.ts';
import { chats, getMessage } from '../store.ts';
import { isComposing } from './dom.ts';
import { reacting, shownChatId } from './state.ts';

/** iMessage's own six. */
const TAPBACKS = ['❤️', '👍', '👎', '😂', '‼️', '❓'];
/** What the other networks start from, until there are six of your own. */
const COMMON = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const SHOWN = 6;
const STORE = 'bxs.reactions';

function recent(): string[] {
  try {
    const held: unknown = JSON.parse(localStorage.getItem(STORE) ?? '[]');
    return Array.isArray(held) ? held.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/** The six offered for a message on this network: iMessage's own there, elsewhere the ones used most recently. */
export function reactionChoices(network: string): string[] {
  if (/imessage/i.test(network)) return TAPBACKS;
  const mine = recent();
  return [...mine, ...COMMON.filter((k) => !mine.includes(k))].slice(0, SHOWN);
}

function remember(network: string, key: string): void {
  if (/imessage/i.test(network)) return;
  try {
    localStorage.setItem(STORE, JSON.stringify([key, ...recent().filter((k) => k !== key)].slice(0, SHOWN)));
  } catch {
    // No storage: the choices simply stay as they are.
  }
}

/** Which of the six the arrows are on. */
const at = cell(0);

/** `+`: the choices open over this message. */
export function openReactions(messageId: string): void {
  at.set(0);
  reacting.set(messageId);
}

/** The message being reacted to, and the network whose choices it gets. */
function target(): { message: Message; network: string } | null {
  const id = reacting.get();
  const chatId = shownChatId();
  const message = id === null || chatId === null ? undefined : getMessage(chatId, id);
  return message ? { message, network: message.network ?? chats.get().get(message.chatId)?.network ?? '' } : null;
}

function pick(key: string): void {
  const to = target();
  reacting.set(null);
  if (!to) return;
  remember(to.network, key);
  toggleReaction(to.message, key);
}

/**
 * A key pressed while a reaction is being chosen: 1 to 6 pick one, the arrows
 * (or h and l) move and Enter picks, Esc puts the choices away. True if the key
 * was taken. It does not wait for the choices to be on screen, so `+` `2` typed
 * in one breath does what it says.
 */
export function reactionKey(key: string): boolean {
  const to = target();
  if (!to) {
    reacting.set(null);
    return false;
  }
  const choices = reactionChoices(to.network);
  const n = Number(key);
  if (key === 'Escape') reacting.set(null);
  else if (key === 'Enter') pick(choices[at.get()]!);
  else if (key === 'ArrowLeft' || key === 'h') at.set(Math.max(0, at.get() - 1));
  else if (key === 'ArrowRight' || key === 'l') at.set(Math.min(choices.length - 1, at.get() + 1));
  else if (n >= 1 && n <= choices.length) pick(choices[n - 1]!);
  else return false;
  return true;
}

/**
 * The six reactions over a message (`+`). A click picks one too, and any emoji
 * typed is used as it is. Picking one you have already given takes it back.
 */
export function ReactionPicker(props: { message: Message; network: string }) {
  let input!: HTMLInputElement;
  const choices = untrack(() => reactionChoices(props.network));
  /** False once this is on its way out: whatever its field reports after that is stale. */
  let open = true;
  onSettled(() => {
    input.focus({ preventScroll: true });
    return () => {
      open = false;
    };
  });
  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e) || e.metaKey || e.ctrlKey || e.altKey || !reactionKey(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  // Anything typed that is an emoji is the reaction; anything else is not kept.
  const onInput = (): void => {
    const typed = input.value.trim();
    input.value = '';
    if (open && reacting.get() === props.message.id && emojiOnly(typed)) pick(typed);
  };
  return (
    <div class="picker" onClick={(e) => e.stopPropagation()}>
      <input ref={input} onKeyDown={onKeyDown} onInput={onInput} onBlur={() => open && reacting.get() === props.message.id && reacting.set(null)} />
      <For each={choices} keyed={false}>
        {(key, i) => (
          <span class={{ at: i === at.get(), mine: props.message.reactions.some((r) => r.key === key() && r.mine) }} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(key())}>
            {key()}
          </span>
        )}
      </For>
    </div>
  );
}
