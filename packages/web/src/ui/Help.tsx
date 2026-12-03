import { For } from 'solid-js';

const KEYS: ReadonlyArray<readonly [place: string, keys: ReadonlyArray<readonly [string, string]>]> = [
  [
    'chat row',
    [
      ['j k ↓ ↑', 'move focus'],
      ['K', 'into the messages: top of the newest series'],
      ['J', 'into the messages: the newest message'],
      ['l', 'into the messages: the newest message'],
      ['H L', 'previous, next tab: platforms, then the profile, round and round'],
      ['l', 'on a profile: in. Then j k move, enter types or goes, m merges, x splits, h out'],
      ['r', 'message box'],
      ['u', 'read, unread'],
      ['/ ⌘K', 'find a chat by who is in it; label:xxx narrows by label. >live >dry >reset'],
      ['⌘F', "search this chat's messages"],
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
      ['/ ⌘F', "search this chat's messages; enter moves onto what it found, enter again goes there"],
      ['l', 'into the thread this message is in'],
      ['h', 'out: of the thread, staying on this message; else to the chat row'],
      ['t', 'message times: tap to keep, hold to peek'],
      ['r', 'reply; to the thread, if the message is in one'],
      ['f', 'react: tap for the choices, or hold, move with h l and let go; k shows who reacted'],
      ['e', 'edit, with what it said before shown; on a message you cannot edit, just what it said before'],
      ['u', 'read, unread'],
      ['backspace', 'unsend: hold for a second, until the ring is full'],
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
      {/* Which build this window is showing: if it is older than the last change, reload. */}
      <div class="built">built {built()}</div>
    </main>
  );
}

declare const __BUILD__: string;

function built(): string {
  const at = new Date(typeof __BUILD__ === 'string' ? __BUILD__ : Date.now());
  return at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
