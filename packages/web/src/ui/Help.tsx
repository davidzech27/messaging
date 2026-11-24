import { For } from 'solid-js';

const KEYS: ReadonlyArray<readonly [place: string, keys: ReadonlyArray<readonly [string, string]>]> = [
  [
    'chat row',
    [
      ['j k ↓ ↑', 'move focus'],
      ['J K', 'into the messages'],
      ['enter', 'message box'],
      ['/ ⌘K', 'search. >live >dry >reset'],
      ['o', 'open in Beeper'],
      ['hover', 'preview a chat. type to focus it, esc to let go'],
      ['ctrl O  ctrl I', 'back and forward through where you were working'],
      ['?', 'this list'],
    ],
  ],
  [
    'message box',
    [
      ['enter', 'send'],
      ['shift enter', 'newline'],
      ['esc', 'chat row'],
      ['↑', 'transcript, from the first line'],
      ['⌘Z', 'unsend, when empty, for 15 seconds'],
    ],
  ],
  [
    'transcript',
    [
      ['↑ ↓ k j K J', 'move'],
      ['r', 'reply'],
      ['+', 'react'],
      ['e', 'edit'],
      ['backspace', 'delete, twice'],
      ['enter', 'open attachment, retry failed'],
      ['esc', 'back where you came from'],
    ],
  ],
];

/** The key list, in place of the thread. */
export function Help() {
  return (
    <main class="help muted">
      <For each={KEYS}>
        {([place, keys]) => (
          <dl>
            <dt class="place">{place}</dt>
            <For each={keys}>
              {([key, action]) => (
                <>
                  <dt>{key}</dt>
                  <dd>{action}</dd>
                </>
              )}
            </For>
          </dl>
        )}
      </For>
    </main>
  );
}
