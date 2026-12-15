import { For, onSettled, Show, untrack } from 'solid-js';
import { type Message, type Reaction, sameReaction } from '@bxs/contract';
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

/** Where the selection is: which of the reactions offered, counted from the left. */
const at = cell(0);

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

/**
 * What is offered for a message, in one row: the six, then any reaction
 * already on it that is not among them (a custom emoji, say), so it can be
 * given too.
 */
function offered(message: Message, network: string): Pick<Reaction, 'key' | 'image'>[] {
  const choices = reactionChoices(network);
  const others = message.reactions.filter((r) => !choices.some((k) => sameReaction(k, r.key)));
  return [...choices.map((key) => ({ key, image: null })), ...others];
}

/** What the selection is on. */
function selected(to: { message: Message; network: string }): string | undefined {
  return offered(to.message, to.network)[at.get()]?.key;
}

/**
 * `f` goes down on a message. At once the rest of the thread darkens and the
 * choices open above the message, in one row: the six, then any reaction
 * already on it that is not among them; under each, whoever has given it. Nothing is focused yet: the
 * selection appears, on the leftmost choice, once HOLD_MS has passed.
 * What happens next depends on how long `f` stays down:
 *  - let go at once (a tap), they stay open: `h` `l` move along the row, Enter gives what is selected, `1` to `6` give one
 *    of the six directly, any emoji typed is used as it is, Esc closes;
 *  - held, the same keys move the selection and letting go gives what it is on.
 *    Any other key calls it off, and letting go then does nothing.
 * Giving a reaction you have already given takes it back.
 */
export function reactionDown(messageId: string): void {
  at.set(0);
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
  const i = at.get();
  const last = offered(to.message, to.network).length - 1;
  const n = Number(key);
  switch (key) {
    case 'f':
      // Held, the key repeats; tapped again, it puts the choices away.
      if (!holding) close();
      return true;
    case 'h':
    case 'ArrowLeft':
      at.set(Math.max(0, i - 1));
      return true;
    case 'l':
    case 'ArrowRight':
      at.set(Math.min(last, i + 1));
      return true;
    // One row: up and down go nowhere, and do not call a hold off.
    case 'k':
    case 'ArrowUp':
    case 'j':
    case 'ArrowDown':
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

/** How many of a reaction's people are shown while it is not the one being looked at. */
const COMPACT = 3;

const first = (name: string): string => name.split(/\s+/)[0] ?? name;

/**
 * Who gave a reaction: small overlapping pictures, and how many more there are,
 * until the selection is on it; then spread out, everyone, each with their
 * first name under their picture.
 */
function People(props: { reaction: Reaction; spread: boolean }) {
  const shown = () => (props.spread ? props.reaction.by : props.reaction.by.slice(0, COMPACT));
  const more = (): number => props.reaction.count - shown().length;
  return (
    <span class="people">
      <For each={shown()} keyed={false}>
        {(person) => (
          <span class="person">
            <Avatar src={person().avatar} name={person().name} />
            <Show when={props.spread}>
              <small>{first(person().name)}</small>
            </Show>
          </span>
        )}
      </For>
      <Show when={more() > 0}>
        <b>+{more()}</b>
      </Show>
    </span>
  );
}

/**
 * A reaction being chosen (see `reactionDown`), as Messages lays it out: over
 * the message one row, the six to give and then any other reaction already on
 * it, each with whoever has given it under it. Those people are small and
 * overlapping until the selection is on their reaction, then spread out with
 * their names. A click gives one too.
 */
export function ReactionPicker(props: { message: Message; network: string }) {
  let input!: HTMLInputElement;
  let stack!: HTMLDivElement;
  const six = untrack(() => reactionChoices(props.network)).length;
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
  const on = (key: string): Reaction | undefined => props.message.reactions.find((r) => sameReaction(r.key, key));
  return (
    <div ref={stack} class="pickers" onClick={(e) => e.stopPropagation()}>
      <div class="picker">
        <input ref={input} onKeyDown={onKeyDown} onInput={onInput} onBlur={() => here() && close()} />
        <For each={offered(props.message, props.network)} keyed={false}>
          {(r, i) => {
            const sel = (): boolean => armed.get() && at.get() === i;
            return (
              <span
                class={{ choice: true, extra: i >= six, sel: sel(), mine: !!on(r().key)?.mine, given: !!on(r().key) }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pick(r().key)}
              >
                <span class="face">
                  <Glyph reaction={r()} network={props.network} />
                </span>
                <Show when={on(r().key)}>{(given) => <People reaction={given()} spread={sel()} />}</Show>
              </span>
            );
          }}
        </For>
      </div>
    </div>
  );
}
