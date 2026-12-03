import { createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js';
import type { Chat, SearchResponse } from '@bxs/contract';
import type { Command } from '../model.ts';
import { parseCommand, previewLine } from '../model.ts';
import { resetDryRun, setMode } from '../actions.ts';
import { api } from '../api.ts';
import { closeSearch, focusChat, focusRow, openSearch } from '../nav.ts';
import { applyChats, chats } from '../store.ts';
import { loadList } from '../sync.ts';
import { ago } from '../time.ts';
import { isComposing } from './dom.ts';
import { Back, Lens } from './Glyph.tsx';
import { Row } from './Row.tsx';
import { mergeWith } from './Profile.tsx';
import { inbox, merging, now, search, searchRows, tabsOf } from './state.ts';

const NEAR_END_PX = 600;
const TYPE_AHEAD_MS = 60;
const NEAR_END_ROWS = 10;
const NOTHING: SearchResponse = { chats: [], messages: [] };

/**
 * The search field, and under it the inbox, one row per chat. While searching the
 * rows are what was found; with the bar still empty they are the same chats in the
 * same order. A chat's row is the same row wherever it is shown.
 */
export function List(props: { shown: string | null }) {
  let el!: HTMLElement;
  const items = createMemo(inbox);
  const searching = createMemo(() => search.get() !== null);
  const found = createMemo(() => search.get()?.results ?? null);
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
        when={searching()}
        fallback={
          <div class="finder">
            <Lens />
            <input class="find" placeholder="Search" readonly tabindex={-1} onFocus={() => openSearch()} />
          </div>
        }
      >
        <SearchField />
      </Show>
      <nav ref={el} class="list" onScroll={onScroll}>
        <Show
          when={found()}
          fallback={
            <For each={items()} keyed={(chat) => chat.id}>
              {(chat, i) => (
                <ChatRow
                  chat={chat()}
                  network={shared().has(chat().title)}
                  focused={chat().id === props.shown}
                  onFocusChat={() => {
                    if (search.get()) return void search.set({ results: null, at: i() });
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

/**
 * A row is a person: with chats on several networks it speaks for all of them
 * (the newest message of any, unread if any is), and the pill over the thread
 * says which one is showing.
 */
function ChatRow(props: { chat: Chat; network?: boolean; focused: boolean; onFocusChat(): void }) {
  const all = createMemo(() => {
    const group = tabsOf(props.chat.id);
    return group.length > 0 ? group : [props.chat];
  });
  const newest = (): Chat => all()[0]!;
  return (
    <Row
      name={props.chat.title}
      avatar={props.chat.avatar ?? all().find((c) => c.avatar)?.avatar ?? null}
      network={props.network && all().length === 1 ? props.chat.network : null}
      unread={all().some((c) => c.unread)}
      preview={previewLine(newest())}
      ago={ago(newest().lastActivity, now.get())}
      focused={props.focused}
      onFocusChat={props.onFocusChat}
    />
  );
}

/** Finds a chat by who is in it, whatever its view; with `>`, a command line. */
function SearchField() {
  let input!: HTMLInputElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Counts lookups, so a slow answer to an old query is not shown over a newer one. */
  let asked = 0;
  /** The lookup whose answer is on screen. Behind `asked` while one is on its way. */
  let answered = 0;
  /** The line under a command: a confirmation being asked for, or a complaint. */
  const [note, setNote] = createSignal<{ text: string; error: boolean } | null>(null);
  /** The command a first Enter armed. A plain variable: a signal would not read back until the next flush. */
  let armed: Command | null = null;
  /** The row that was focused when search opened: where focus rests again whenever the bar is emptied. */
  const home = untrack(() => search.get()?.at ?? -1);

  onSettled(() => {
    input.focus();
    return () => clearTimeout(timer);
  });

  const show = (found: SearchResponse | null, index: number): void => {
    if (search.get()) search.set({ results: found, at: index });
  };

  const onInput = (): void => {
    const q = input.value;
    const mine = ++asked;
    armed = null;
    setNote(null);
    clearTimeout(timer);
    // An empty bar is the list as it was; a command line has no rows.
    if (q.trim() === '' || q.startsWith('>')) {
      answered = mine;
      return show(q.trim() === '' ? null : NOTHING, q.trim() === '' ? home : 0);
    }
    timer = setTimeout(() => void lookup(q, mine), TYPE_AHEAD_MS);
  };

  const lookup = (q: string, mine: number): Promise<void> =>
    api.search(q.trim()).then(
      (found) => {
        if (mine !== asked) return;
        applyChats(found.chats);
        answered = mine;
        show(found, 0);
      },
      () => {},
    );

  /** The focused result becomes the focused chat, on its row. While a merge is being made, it is merged in instead. */
  const choose = (): void => {
    if (merging.get() === null) return closeSearch(true);
    const s = search.get();
    const picked = s?.results ? searchRows(s).chats[s.at]?.id : undefined;
    mergeWith(picked);
    closeSearch(false);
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
    const rows = searchRows(current);
    const total = rows.chats.length + rows.messages.length;
    const move = (delta: number): void => {
      const to = Math.max(0, Math.min(current.at + delta, total - 1));
      show(current.results, to);
      // Walking down the list itself: fetch the next page before its end is reached.
      if (current.results === null && to > total - NEAR_END_ROWS) loadList(true);
    };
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
        else if (answered === asked) choose();
        else {
          // Typed and entered faster than the answer came: Enter means the answer, not the rows it will replace.
          clearTimeout(timer);
          const mine = asked;
          void lookup(input.value, mine).then(() => {
            if (search.get() && answered === mine) choose();
          });
        }
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  return (
    <>
      <div class="finder active">
        <Back onBack={() => closeSearch(false)} />
        <input ref={input} class="search" placeholder={merging.get() === null ? 'Search' : 'Merge with…'} dir="auto" spellcheck={false} onInput={onInput} onKeyDown={onKeyDown} />
      </div>
      <Show when={note()}>{(n) => <div class={['note', n().error ? 'error' : 'muted']}>{n().text}</div>}</Show>
    </>
  );
}

/** What search found: chats, best first. */
function Results() {
  const found = createMemo(() => {
    const s = search.get();
    return s?.results ? searchRows(s).chats : [];
  });
  const at = createMemo(() => search.get()?.at ?? 0);
  /** Names that more than one result has: those rows also say their network. */
  const shared = createMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const c of found()) (seen.has(c.title) ? twice : seen).add(c.title);
    return twice;
  });
  const show = (index: number): void => {
    const s = search.get();
    if (s) search.set({ results: s.results, at: index });
  };
  return (
    <For each={found()} keyed={(hit) => hit.id}>
      {(hit, i) => <ChatRow chat={hit()} network={shared().has(hit().title)} focused={i() === at()} onFocusChat={() => show(i())} />}
    </For>
  );
}
