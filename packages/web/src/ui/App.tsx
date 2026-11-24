import { createMemo, Show } from 'solid-js';
import { Help } from './Help.tsx';
import { List } from './List.tsx';
import { help, shownChatId } from './state.ts';
import { StatusLine } from './StatusLine.tsx';
import { Thread } from './Thread.tsx';

/** The list, and beside it the selected chat's thread. */
export function App() {
  const shown = createMemo(shownChatId);
  return (
    <>
      <List shown={shown()} />
      <Show when={!help.get()} fallback={<Help />}>
        {/* keyed: another chat is another thread, built from scratch. */}
        <Show when={shown()} keyed>
          {(chatId) => <Thread chatId={chatId} />}
        </Show>
      </Show>
      <StatusLine />
    </>
  );
}
