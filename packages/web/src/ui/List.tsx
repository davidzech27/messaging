import { createMemo, createSignal, For, onSettled, Show } from 'solid-js';
import type { Chat, SearchResponse } from '@bxs/contract';
import type { Command } from '../model.ts';
import { oneLine, parseCommand, previewLine } from '../model.ts';
import { resetDryRun, setMode } from '../actions.ts';
import { api } from '../api.ts';
import { closeSearch, focusBox, focusChat, focusRow, openSearch } from '../nav.ts';
import { applyChats, chats } from '../store.ts';
import { loadList } from '../sync.ts';
import { ago } from '../time.ts';
import { isComposing } from './dom.ts';
import { Row } from './Row.tsx';
import { inbox, now, search } from './state.ts';

const NEAR_END_PX = 600;
const TYPE_AHEAD_MS = 60;
const NOTHING: SearchResponse = { chats: [], messages: [] };

/** The search field, and under it the inbox, one row per chat; or, while searching, the results. */
export function List(props: { shown: string | null }) {
  let el!: HTMLElement;
  const items = createMemo(inbox);
  /** Names that more than one row has: those rows also say their network. */
  const shared = createMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const c of items()) (seen.has(c.title) ? twice : seen).add(c.title);
    return twice;
  });
  // Fetch the next page as the scroll position nears the end (the focus does the same in nav.ts).
  const onScroll = (): void => {
    if (el.scrollTop + el.clientHeight > el.scrollHeight - NEAR_END_PX) loadList(true);
  };
  return (
    <aside class="side">
      <Show
        when={search.get()}
        fallback={<input class="find" placeholder="Search" readonly tabindex={-1} onFocus={() => openSearch()} />}
      >
        <SearchField />
      </Show>
      <nav ref={el} class="list" onScroll={onScroll}>
        <Show
          when={search.get()}
          fallback={
            <For each={items()} keyed={(chat) => chat.id}>
              {(chat) => (
                <ChatRow
                  chat={chat()}
                  network={shared().has(chat().title)}
                  focused={chat().id === props.shown}
                  onFocusChat={() => {
                    focusChat(chat().id);
                    focusRow();
                  }}
                />
              )}
            </For>
          }
        >
          <Results />
        </Show>
      </nav>
    </aside>
  );
}

function ChatRow(props: { chat: Chat; network?: boolean; focused: boolean; onFocusChat(): void }) {
  return (
    <Row
      name={props.chat.title}
      avatar={props.chat.avatar}
      network={props.network ? props.chat.network : null}
      unread={props.chat.unread}
      preview={previewLine(props.chat)}
      ago={ago(props.chat.lastActivity, now.get())}
      focused={props.focused}
      onFocusChat={props.onFocusChat}
    />
  );
}

/** Search and jump over every chat, whatever its view; with `>`, a command line. */
function SearchField() {
  let input!: HTMLInputElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Counts lookups, so a slow answer to an old query is not shown over a newer one. */
  let asked = 0;
  /** The line under a command: a confirmation being asked for, or a complaint. */
  const [note, setNote] = createSignal<{ text: string; error: boolean } | null>(null);
  /** The command a first Enter armed. A plain variable: a signal would not read back until the next flush. */
  let armed: Command | null = null;

  onSettled(() => {
    input.focus();
    return () => clearTimeout(timer);
  });

  const show = (found: SearchResponse, index: number): void => {
    if (search.get()) search.set({ results: found, at: index });
  };

  const onInput = (): void => {
    const q = input.value;
    const mine = ++asked;
    armed = null;
    setNote(null);
    clearTimeout(timer);
    if (q.startsWith('>') || q.trim() === '') return show(NOTHING, 0);
    timer = setTimeout(() => {
      api.search(q.trim()).then(
        (found) => {
          if (mine !== asked) return;
          applyChats(found.chats);
          show(found, 0);
        },
        () => {},
      );
    }, TYPE_AHEAD_MS);
  };

  const run = (): void => {
    const command = parseCommand(input.value);
    if (!command) return void setNote({ text: 'unknown command', error: true });
    if (command !== 'dry' && armed !== command) {
      armed = command;
      return void setNote({ text: 'enter again to confirm', error: false });
    }
    closeSearch(false);
    if (command === 'reset') resetDryRun();
    else setMode(command);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e)) return;
    const current = search.get();
    if (!current) return;
    const total = current.results.chats.length + current.results.messages.length;
    const move = (delta: number): void =>
      show(current.results, Math.max(0, Math.min(current.at + delta, total - 1)));
    switch (e.key) {
      case 'Escape':
        closeSearch(false);
        break;
      case 'ArrowDown':
        move(1);
        break;
      case 'ArrowUp':
        move(-1);
        break;
      case 'Enter':
        if (input.value.startsWith('>')) run();
        else {
          // The focused result becomes the focused chat, and the caret goes to its message box.
          closeSearch(true);
          focusBox();
        }
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <>
      <input ref={input} class="search" placeholder="Search" dir="auto" spellcheck={false} onInput={onInput} onKeyDown={onKeyDown} />
      <Show when={note()}>{(n) => <div class={['note', n().error ? 'error' : 'muted']}>{n().text}</div>}</Show>
    </>
  );
}

function Results() {
  const results = createMemo(() => search.get()?.results ?? NOTHING);
  const at = createMemo(() => search.get()?.at ?? 0);
  const show = (index: number): void => {
    if (search.get()) search.set({ results: results(), at: index });
  };
  return (
    <>
      <For each={results().chats} keyed={(hit) => hit.id}>
        {(hit, i) => <ChatRow chat={chats.get().get(hit().id) ?? hit()} focused={i() === at()} onFocusChat={() => show(i())} />}
      </For>
      <For each={results().messages} keyed={(hit) => hit.message.id}>
        {(hit, i) => (
          <Row
            name={hit().chat.title}
            avatar={chats.get().get(hit().chat.id)?.avatar ?? null}
            snippet={oneLine(hit().message.text) || (hit().message.attachments[0]?.kind ?? '')}
            focused={results().chats.length + i() === at()}
            onFocusChat={() => show(results().chats.length + i())}
          />
        )}
      </For>
    </>
  );
}
