import { For, onSettled, Show, untrack } from 'solid-js';
import type { Message, Reaction } from '@bxs/contract';
import { sameReaction } from '@bxs/contract';
import { toggleReaction } from '../actions.ts';
import { cell } from '../cell.ts';
import { emojiOnly, safeImage } from '../model.ts';
import { chats, getMessage } from '../store.ts';
import { isComposing } from './dom.ts';
import { Avatar } from './Avatar.tsx';
import { type Tapback, TapbackGlyph, tapbackOf } from './Platform.tsx';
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

/** How long `f` is down before it counts as held: shorter is a tap, which only opens the choices. */
const HOLD_MS = 200;

/**
 * Where the selection is: among the six to give, just above the message
 * ('give'), or on one of the reactions already on it, in the card above those
 * ('given').
 */
const at = cell<{ row: 'give' | 'given'; i: number }>({ row: 'give', i: 0 });

/** When `f` went down, for as long as it is still down and nothing has called the hold off. */
let heldSince: number | null = null;

/**
 * Whether the selection is drawn. Not at first: the choices open the moment `f`
 * goes down, but nothing in them is focused until `f` has been down for HOLD_MS,
 * which is when letting go starts to mean "give this one". (After a tap the
 * selection appears at the same moment, for the keys that follow.)
 */
const armed = cell(false);
let arming: ReturnType<typeof setTimeout> | undefined;

/** The message being reacted to, and the network whose choices it gets. */
function target(): { message: Message; network: string } | null {
  const id = reacting.get();
  const chatId = shownChatId();
  const message = id === null || chatId === null ? undefined : getMessage(chatId, id);
  return message ? { message, network: message.network ?? chats.get().get(message.chatId)?.network ?? '' } : null;
}

function close(): void {
  clearTimeout(arming);
  heldSince = null;
  reacting.set(null);
}

function pick(key: string): void {
  const to = target();
  close();
  if (!to) return;
  // Only what the six are drawn from is remembered: emoji, not a network's own keys.
  if (emojiOnly(key)) remember(to.network, key);
  toggleReaction(to.message, key);
}

/** What the selection is on: one of the six, or one of the reactions already there. */
function selected(to: { message: Message; network: string }): string | undefined {
  const { row, i } = at.get();
  return row === 'give' ? reactionChoices(to.network)[i] : to.message.reactions[i]?.key;
}

/**
 * `f` goes down on a message. At once the rest of the thread darkens, the
 * choices open above the message and, if it has any, a card of the reactions
 * already on it (and who gave them) above those. Nothing is focused yet: the
 * selection appears, on the leftmost choice, once HOLD_MS has passed.
 * What happens next depends on how long `f` stays down:
 *  - let go at once (a tap), they stay open: `h` `l` move along a row, `k` goes
 *    up to the card and `j` back down, Enter gives what is selected, `1` to `6` give one
 *    of the six directly, any emoji typed is used as it is, Esc closes;
 *  - held, the same keys move the selection and letting go gives what it is on.
 *    Any other key calls it off, and letting go then does nothing.
 * Giving a reaction you have already given takes it back.
 */
export function reactionDown(messageId: string): void {
  at.set({ row: 'give', i: 0 });
  heldSince = performance.now();
  armed.set(false);
  clearTimeout(arming);
  arming = setTimeout(() => armed.set(true), HOLD_MS);
  reacting.set(messageId);
}

/** `f` comes up. */
export function reactionUp(): void {
  const since = heldSince;
  heldSince = null;
  if (since === null || performance.now() - since < HOLD_MS) return;
  const to = target();
  const key = to ? selected(to) : undefined;
  if (key !== undefined) pick(key);
  else close();
}

/** The window lost the keyboard: the key-up will never come, so a hold ends with nothing given. */
export function reactionBlur(): void {
  if (heldSince !== null) close();
}

/**
 * A key pressed while a reaction is being chosen. True if it was taken. It does
 * not wait for the choices to be on screen, so keys typed in one breath are not lost.
 */
export function reactionKey(key: string): boolean {
  const to = target();
  if (!to) {
    close();
    return false;
  }
  const holding = heldSince !== null;
  // Any key that is not the held key repeating means the selection is in use: draw it.
  if (key !== 'f') armed.set(true);
  const choices = reactionChoices(to.network);
  const given = to.message.reactions;
  const { row, i } = at.get();
  const last = (row === 'give' ? choices.length : given.length) - 1;
  const n = Number(key);
  switch (key) {
    case 'f':
      // Held, the key repeats; tapped again, it puts the choices away.
      if (!holding) close();
      return true;
    case 'h':
    case 'ArrowLeft':
      at.set({ row, i: Math.max(0, i - 1) });
      return true;
    case 'l':
    case 'ArrowRight':
      at.set({ row, i: Math.min(last, i + 1) });
      return true;
    case 'k':
    case 'ArrowUp':
      if (row === 'give' && given.length > 0) at.set({ row: 'given', i: 0 });
      return true;
    case 'j':
    case 'ArrowDown':
      if (row === 'given') at.set({ row: 'give', i: 0 });
      return true;
    case 'Escape':
      close();
      return true;
    case 'Enter': {
      const pickNow = selected(to);
      if (pickNow !== undefined) pick(pickNow);
      return true;
    }
  }
  if (n >= 1 && n <= choices.length) {
    pick(choices[n - 1]!);
    return true;
  }
  // Held, anything else calls it off. Tapped open, anything else is for the field: an emoji being typed.
  if (holding) close();
  return holding;
}

/** A reaction as it is drawn: its picture if it has one (a custom emoji), else its key. */
export function Glyph(props: { reaction: Pick<Reaction, 'key' | 'image'>; network: string }) {
  const src = (): string | null => (props.reaction.image ? safeImage(props.reaction.image, location.href) : null);
  const tapback = (): Tapback | null => tapbackOf(props.reaction.key, props.network);
  return (
    <Show when={src()} fallback={<Show when={tapback()} fallback={<>{props.reaction.key}</>}>{(kind) => <TapbackGlyph kind={kind()} />}</Show>}>
      {(url) => <img class="emoji" src={url()} alt={props.reaction.key} title={props.reaction.key} />}
    </Show>
  );
}

/** How many of a reaction's people a group shows while it is not the one being looked at. */
const COMPACT = 3;

const first = (name: string): string => name.split(/\s+/)[0] ?? name;

/**
 * A reaction being chosen (see `reactionDown`), as Messages lays it out: over
 * the message the six to give, and over those a card of the reactions already
 * on it. In the card each reaction is a group with whoever gave it: small
 * overlapping pictures until the selection is on it, then spread out, with the
 * count and each person's name under their picture. A click gives one too.
 */
export function ReactionPicker(props: { message: Message; network: string }) {
  let input!: HTMLInputElement;
  let stack!: HTMLDivElement;
  const choices = untrack(() => reactionChoices(props.network));
  /** False once this is on its way out: whatever its field reports after that is stale. */
  let open = true;
  onSettled(() => {
    input.focus({ preventScroll: true });
    stack.scrollIntoView({ block: 'nearest' });
    return () => {
      open = false;
    };
  });
  const here = (): boolean => open && reacting.get() === props.message.id;
  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e) || e.metaKey || e.ctrlKey || e.altKey || !reactionKey(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  // Anything typed that is an emoji is the reaction; anything else is not kept.
  const onInput = (): void => {
    const typed = input.value.trim();
    input.value = '';
    if (here() && emojiOnly(typed)) pick(typed);
  };
  const mine = (key: string): boolean => props.message.reactions.some((r) => sameReaction(r.key, key) && r.mine);
  return (
    <div ref={stack} class="pickers" onClick={(e) => e.stopPropagation()}>
      <Show when={props.message.reactions.length > 0}>
        <div class="picker given">
          <For each={props.message.reactions} keyed={false}>
            {(r, i) => {
              const spread = (): boolean => armed.get() && at.get().row === 'given' && at.get().i === i;
              const unseen = (): number => r().count - (spread() ? r().by.length : Math.min(r().by.length, COMPACT));
              return (
                <span
                  class={{ group: true, sel: spread(), mine: r().mine }}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(r().key)}
                >
                  <span class="what">
                    <Glyph reaction={r()} network={props.network} />
                    <Show when={spread() || unseen() > 0}>
                      <b>{r().count}</b>
                    </Show>
                  </span>
                  <For each={spread() ? r().by : r().by.slice(0, COMPACT)} keyed={false}>
                    {(person) => (
                      <span class="person">
                        <Avatar src={person().avatar} name={person().name} />
                        <Show when={spread()}>
                          <small>{first(person().name)}</small>
                        </Show>
                      </span>
                    )}
                  </For>
                </span>
              );
            }}
          </For>
        </div>
      </Show>
      <div class="picker give">
        <input ref={input} onKeyDown={onKeyDown} onInput={onInput} onBlur={() => here() && close()} />
        <For each={choices} keyed={false}>
          {(key, i) => (
            <span
              class={{ sel: armed.get() && at.get().row === 'give' && at.get().i === i, mine: mine(key()) }}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(key())}
            >
              <Glyph reaction={{ key: key(), image: null }} network={props.network} />
            </span>
          )}
        </For>
      </div>
    </div>
  );
}
