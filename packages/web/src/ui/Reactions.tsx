import { createSignal, For, onSettled, untrack } from 'solid-js';
import type { Message } from '@bxs/contract';
import { toggleReaction } from '../actions.ts';
import { emojiOnly } from '../model.ts';
import { getMessage } from '../store.ts';
import { isComposing } from './dom.ts';
import { reacting } from './state.ts';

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

/** The choices on screen, if any: they take the keys even before the caret has reached their field. */
let active: ((key: string) => boolean) | null = null;

/** A key pressed while a reaction is being chosen. True if it was taken. */
export function reactionKey(key: string): boolean {
  if (active) return active(key);
  reacting.set(null);
  return false;
}

/**
 * `+` on a message: six reactions over it. 1 to 6 or a click picks one; the
 * arrows (or h and l) and Enter do too; any emoji typed is used as it is. Picking
 * one you have already given takes it back. Esc puts the choices away.
 */
export function ReactionPicker(props: { message: Message; network: string }) {
  let input!: HTMLInputElement;
  const choices = untrack(() => reactionChoices(props.network));
  const [at, setAt] = createSignal(0);
  /** False once a choice is made or the choices are put away: whatever the field reports after that is stale. */
  let open = true;
  const close = (): void => {
    open = false;
    reacting.set(null);
  };
  onSettled(() => {
    input.focus({ preventScroll: true });
    return () => {
      open = false;
      if (active === take) active = null;
    };
  });

  const pick = (key: string): void => {
    const { chatId, id } = props.message;
    close();
    const held = getMessage(chatId, id);
    if (!held) return;
    remember(props.network, key);
    toggleReaction(held, key);
  };
  const take = (key: string): boolean => {
    if (!open) return false;
    const n = Number(key);
    if (key === 'Escape') close();
    else if (key === 'Enter') pick(choices[at()]!);
    else if (key === 'ArrowLeft' || key === 'h') setAt(Math.max(0, at() - 1));
    else if (key === 'ArrowRight' || key === 'l') setAt(Math.min(choices.length - 1, at() + 1));
    else if (n >= 1 && n <= choices.length) pick(choices[n - 1]!);
    else return false;
    return true;
  };
  active = take;
  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e) || e.metaKey || e.ctrlKey || e.altKey || !take(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  // Anything typed that is an emoji is the reaction; anything else is not kept.
  const onInput = (): void => {
    const typed = input.value.trim();
    input.value = '';
    if (open && emojiOnly(typed)) pick(typed);
  };
  return (
    <div class="picker" onClick={(e) => e.stopPropagation()}>
      <input ref={input} onKeyDown={onKeyDown} onInput={onInput} onBlur={() => open && close()} />
      <For each={choices} keyed={false}>
        {(key, i) => (
          <span class={{ at: i === at(), mine: props.message.reactions.some((r) => r.key === key() && r.mine) }} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(key())}>
            {key()}
          </span>
        )}
      </For>
    </div>
  );
}
