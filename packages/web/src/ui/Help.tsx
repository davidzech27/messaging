import { For } from 'solid-js';

const KEYS: ReadonlyArray<readonly [place: string, keys: ReadonlyArray<readonly [string, string]>]> = [
  [
    'chat row',
    [
      ['j k ↓ ↑', 'move focus'],
      ['K', 'into the messages: top of the newest series'],
      ['J', 'into the messages: the newest message'],
      ['enter', 'message box'],
      ['/ ⌘K', 'search every chat. >live >dry >reset'],
      ['f ⌘F', 'search this chat'],
      ['t', 'message times: tap to keep, hold to peek'],
      ['o', 'open in Beeper'],
      ['ctrl O  ctrl I', 'back and forward through where you were working'],
      ['?', 'this list'],
    ],
  ],
  [
    'message box',
    [
      ['enter', 'send'],
      ['shift enter', 'newline'],
      ['esc', 'chat row; in a thread, the thread'],
      ['⌘Z', 'unsend, when empty, for 15 seconds'],
    ],
  ],
  [
    'transcript',
    [
      ['k j ↑ ↓', 'previous, next message'],
      ['K', 'top of this series, then of the one above'],
      ['J', 'bottom of this series, then of the one below'],
      ['l', 'into the thread this message is in'],
      ['h', 'out of the thread, staying on this message'],
      ['t', 'message times: tap to keep, hold to peek'],
      ['r', 'reply'],
      ['+', 'react'],
      ['e', 'edit'],
      ['backspace', 'delete, twice'],
      ['enter', 'open attachment or link, retry failed'],
      ['esc', 'chat row; in a thread, the message it was opened from'],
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
