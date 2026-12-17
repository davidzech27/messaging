import { For, Show } from 'solid-js';

/** One line: its keys (each drawn as a keycap), what they do, and a muted aside. */
type Line = readonly [keys: readonly string[], does: string, aside?: string];
type Section = readonly [title: string, lines: readonly Line[]];

/** Left column: the chat list, what works anywhere, writing. Right: among the messages, then find's commands. */
const COLUMNS: readonly (readonly Section[])[] = [
  [
    [
      'Chats',
      [
        [['j', 'k'], 'Next, previous chat'],
        [['gg', 'G'], 'First, last chat'],
        [['l'], 'Into the messages', 'where you were, else the newest'],
        [['J'], 'Into the messages', 'the newest'],
        [['K'], 'Into the messages', 'top of the newest series'],
        [['H', 'L'], 'Previous, next platform', 'someone on several'],
        [['i'], 'The card: who, labels, notes', 'tap keeps, hold peeks'],
        [['m'], 'Merge with someone', 'search finds who'],
        [['n'], 'New chat', 'search finds who, also people with no chat yet; one is a chat, more a group; made when you send'],
        [['x'], 'Split this platform off', 'a person of its own'],
        [['p'], 'Make this platform primary', 'its name and picture are theirs in the list; it leads the bar'],
        [['/'], 'Find a chat', 'label:work narrows'],
        [['r'], 'Write a message'],
        [['u'], 'Mark read, unread'],
        [['o'], 'Open in Beeper'],
        [['?'], 'This list'],
      ],
    ],
    [
      'Anywhere',
      [
        [['⌘K'], 'Find a chat'],
        [['⌘F'], 'Search this chat'],
        [['t'], 'Times', 'tap keeps, hold peeks'],
        [['⌃O', '⌃I'], 'Back, forward through where you were'],
      ],
    ],
    [
      'Writing',
      [
        [['↩'], 'Send', '⇧↩ new line'],
        [['⌘Z'], 'Unsend', 'box empty, within 15 s'],
        [['esc'], 'Back to the chats', 'in a thread, to the thread'],
      ],
    ],
  ],
  [
    [
      'Messages',
      [
        [['j', 'k'], 'Next, previous message'],
        [['J', 'K'], 'Bottom, top of the series', 'again for the next'],
        [['gg', 'G'], 'Oldest, newest message'],
        [['l'], 'Into its thread'],
        [['h'], 'Out of the thread', 'outside one, to the chats'],
        [['H', 'L'], 'Previous, next platform'],
        [['i', 'm', 'x', 'p'], 'As on the chats'],
        [['/'], 'Search this chat', '↩ onto a find, ↩ again goes there'],
        [['r'], 'Reply', 'in its thread if it has one'],
        [['f'], 'React', 'tap for the choices, or hold, h l, let go'],
        [['e'], 'Edit', 'or see what it said before'],
        [['u'], 'Mark read, unread'],
        [['⌫'], 'Unsend', 'hold until the ring fills'],
        [['↩'], 'Open the link or file', 'or retry a failed send'],
        [['esc'], 'Back to the chats', 'in a thread, to where it opened'],
      ],
    ],
    [
      'In the card',
      [
        [['j', 'k'], 'Next, previous', 'platforms or people, labels, note'],
        [['↩'], 'Go to the platform or person', 'on labels or the note, type'],
        [['m', 'x', 'p'], 'Merge; split, or make primary, the platform focus is on'],
        [['esc', 'i'], 'Close'],
      ],
    ],
    [
      'Commands in find',
      [
        [['>live'], 'Send for real', '↩ twice'],
        [['>dry'], 'Keep sends here, not in Beeper'],
        [['>reset'], 'Discard what the dry run kept'],
      ],
    ],
  ],
];

/** The key list, in place of the thread. */
export function Help() {
  return (
    <main class="help">
      <div class="help-cols">
        <For each={COLUMNS}>
          {(sections) => (
            <div class="help-col">
              <For each={sections}>
                {([title, lines]) => (
                  <section>
                    <h3>{title}</h3>
                    <dl>
                      <For each={lines}>
                        {([keys, does, aside]) => (
                          <>
                            <dt>
                              {/* A key is a keycap; a command (>live) is typed, so it is shown as text. */}
                              <For each={keys}>{(k) => (k.startsWith('>') ? <code>{k}</code> : <kbd>{k}</kbd>)}</For>
                            </dt>
                            <dd>
                              {does}
                              <Show when={aside}>
                                <span class="aside"> · {aside}</span>
                              </Show>
                            </dd>
                          </>
                        )}
                      </For>
                    </dl>
                  </section>
                )}
              </For>
            </div>
          )}
        </For>
      </div>
      {/* Which build this window is showing: if it is older than the last change, reload. */}
      <footer class="help-foot">
        <span>
          <kbd>?</kbd> or <kbd>esc</kbd> closes
        </span>
        <span class="built">built {built()}</span>
      </footer>
    </main>
  );
}

declare const __BUILD__: string;

function built(): string {
  const at = new Date(typeof __BUILD__ === 'string' ? __BUILD__ : Date.now());
  return at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
