import { createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js';
import type { Chat, SearchResponse } from '@bxs/contract';
import type { Command } from '../model.ts';
import { parseCommand, previewLine } from '../model.ts';
import { resetDryRun, setMode } from '../actions.ts';
import { api } from '../api.ts';
import { closeSearch, focusChat, focusRow, openSearch, startGroup } from '../nav.ts';
import { applyChats, chats } from '../store.ts';
import { loadList } from '../sync.ts';
import { ago } from '../time.ts';
import { isComposing } from './dom.ts';
import { Back, Compose, Lens } from './Glyph.tsx';
import { Row } from './Row.tsx';
import { asLabel, labelsFrom, mergeWith } from './InfoCard.tsx';
import { grouping, inbox, isDraftChat, merging, now, pictureOf, primaryOf, rowHints, search, searchRows, tabsOf } from './state.ts';
import { addToGroup, foundPeople, dropFromGroup, finishGroup } from '../groups.ts';

const NEAR_END_PX = 600;
const TYPE_AHEAD_MS = 60;
const NEAR_END_ROWS = 10;
const NOTHING: SearchResponse = { chats: [], messages: [], people: [] };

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
  const hints = createMemo(() => rowHints(items()));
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
            {/* The way to a new chat by mouse: what `n` does. */}
            <button class="compose" type="button" title="New chat (n)" aria-label="New chat" tabindex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => startGroup()}>
              <Compose />
            </button>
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
                  hint={hints().get(chat().id)}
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
 * (the newest message of any, unread if any is) under the name and picture of
 * their primary chat; the bar over the thread says which one is showing.
 */
function ChatRow(props: { chat: Chat; hint?: { network: string; handle: string | null }; focused: boolean; onFocusChat(): void }) {
  const all = createMemo(() => {
    const group = tabsOf(props.chat.id);
    return group.length > 0 ? group : [props.chat];
  });
  const newest = (): Chat => all()[0]!;
  // Someone on several platforms: the line under the name says which one what was said last is on (and the handle, if they have two chats there).
  const first = () => ({
    preview: previewLine(newest()),
    ago: isDraftChat(props.chat.id) || newest().lastActivity === null ? '' : ago(newest().lastActivity!, now.get()),
    via: all().length > 1 ? { network: newest().network, handle: all().some((o) => o.id !== newest().id && o.network === newest().network) ? newest().handle : null } : null,
  });
  return (
    <Row
      name={primaryOf(props.chat).title}
      avatar={pictureOf(props.chat)}
      faces={props.chat.faces}
      network={props.hint?.network ?? null}
      handle={props.hint?.handle ?? null}
      via={isDraftChat(props.chat.id) ? { network: props.chat.network, handle: props.chat.kind === 'dm' ? props.chat.handle : null } : first().via}
      unread={all().some((c) => c.unread)}
      preview={isDraftChat(props.chat.id) && !props.chat.draft ? (props.chat.kind === 'group' ? 'New group' : 'No chat yet') : first().preview}
      ago={first().ago}
      focused={props.focused}
      onFocusChat={props.onFocusChat}
    />
  );
}

/**
 * State that is both drawn and decided on within one key press: read back at
 * once (a signal alone would not read back until the next flush), and tracked.
 */
function live<T>(initial: T): [() => T, (next: T) => void] {
  let now = initial;
  let changes = 0;
  const [changed, change] = createSignal(0);
  return [
    () => (changed(), now),
    (next) => {
      now = next;
      change(++changes);
    },
  ];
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
    api.labels().then((found) => setKnown(found.labels), () => {});
    return () => clearTimeout(timer);
  });

  const show = (found: SearchResponse | null, index: number): void => {
    if (search.get()) search.set({ results: found, at: index });
  };

  // ── Labels: `label:work` written into the bar becomes a chip, and narrows who is found ──
  /** The labels written so far, as chips at the start of the bar. */
  const [chips, setChips] = live<string[]>([]);
  /** The chip the caret is on (right after the last one, or moved onto another with the arrows or a click): the focused one. A letter then edits it, Backspace erases it, a space moves past it. Null: the caret is in the text. */
  const [chipAt, setChipAt] = live<number | null>(null);
  /** A label being typed (`label:wo`, the caret at its end): what has been typed of it. Null when none is. */
  const [partial, setPartial] = live<string | null>(null);
  const [known, setKnown] = createSignal<string[]>([]);
  const offered = createMemo(() => (partial() === null ? [] : labelsFrom(known(), partial()!, chips())));
  let chipsEl: HTMLSpanElement | undefined;
  /** The text starts after the chips. */
  const indent = (): void => {
    input.style.paddingLeft = chips().length + (grouping.get()?.length ?? 0) > 0 && chipsEl ? `${chipsEl.offsetWidth + 22}px` : '';
  };
  const setLabels = (next: string[], focus: number | null): void => {
    setChips(next);
    setChipAt(focus === null || next.length === 0 ? null : Math.max(0, Math.min(focus, next.length - 1)));
    queueMicrotask(() => requestAnimationFrame(indent));
  };
  const TYPING = /(^|\s)label:(\S*)$/i;
  /** What core is asked: the chips as `label:` words, then whatever else is in the bar (less a label still being typed). */
  const query = (): string => [...chips().map((l) => `label:${l}`), input.value.replace(TYPING, '$1').trim()].join(' ').trim();
  /** The label being typed becomes a chip: as given, else as typed. */
  const complete = (label: string, focused: boolean): void => {
    input.value = input.value.replace(TYPING, '$1');
    setPartial(null);
    if (label !== '' && !chips().includes(label)) setLabels([...chips(), label], focused && input.value === '' ? chips().length : null);
    onInput();
  };

  const onInput = (): void => {
    // `label:work ` with the space typed: written, so it is a chip, and the caret is past it.
    const written = /(^|\s)label:(\S+)\s$/i.exec(input.value);
    if (written) {
      input.value = input.value.slice(0, written.index) + written[1];
      const label = asLabel(written[2]!);
      if (label !== '' && !chips().includes(label)) setLabels([...chips(), label], null);
    }
    const typing = input.selectionStart === input.value.length ? TYPING.exec(input.value) : null;
    setPartial(typing ? typing[2]!.toLowerCase() : null);
    const q = query();
    const mine = ++asked;
    armed = null;
    setNote(null);
    clearTimeout(timer);
    // An empty bar is the list as it was; a command line has no rows.
    if (q.trim() === '' || input.value.startsWith('>')) {
      answered = mine;
      return show(q.trim() === '' ? null : NOTHING, q.trim() === '' ? home : 0);
    }
    timer = setTimeout(() => void lookup(q, mine), TYPE_AHEAD_MS);
  };

  /** A key while there are chips or a label is being typed. True: taken. */
  const chipKey = (e: KeyboardEvent): boolean => {
    if (partial() !== null && (e.key === 'Tab' || e.key === 'Enter')) {
      // Tab or Enter takes the first label offered, else what was typed.
      complete(offered()[0] ?? asLabel(partial()!), true);
      return true;
    }
    if (chips().length === 0 || e.metaKey || e.ctrlKey || e.altKey) return false;
    const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
    const at = chipAt();
    if (at === null) {
      // Back onto the last chip: the caret is right after it again.
      if (atStart && (e.key === 'Backspace' || e.key === 'ArrowLeft')) return setChipAt(chips().length - 1), true;
      return false;
    }
    const label = chips()[at]!;
    const rest = chips().filter((_, i) => i !== at);
    if (e.key === 'Backspace') {
      // Erased: the caret is right after the one before, or on the one that is now first.
      setLabels(rest, at > 0 ? at - 1 : 0);
      onInput();
    } else if (e.key === 'ArrowLeft') {
      setChipAt(Math.max(at - 1, 0));
    } else if (e.key === 'ArrowRight') {
      // Past the last chip is the text.
      setChipAt(at < chips().length - 1 ? at + 1 : null);
    } else if (e.key === ' ') {
      setChipAt(null);
    } else if (e.key.length === 1) {
      // A letter: the chip is text again, with the letter added, and is being edited.
      const after = input.value;
      setLabels(rest, null);
      input.value = `label:${label}${e.key}${after === '' ? '' : ` ${after}`}`;
      const caret = `label:${label}${e.key}`.length;
      input.setSelectionRange(caret, caret);
      onInput();
      // With text after it the caret is not at the end, but it is this label that is being typed.
      setPartial(`${label}${e.key}`.toLowerCase());
    } else return false;
    return true;
  };

  const lookup = (q: string, mine: number): Promise<void> =>
    api.search(q.trim()).then(
      (found) => {
        if (mine !== asked) return;
        // Whoever was found comes with their other chats, so each row is the whole person.
        applyChats([...found.chats, ...found.people]);
        answered = mine;
        show(found, 0);
        if (grouping.get() !== null) return others(q, mine, found);
      },
      () => {},
    );

  /**
   * Starting a chat: after the chats found come the people Beeper finds whom
   * there is no chat with yet (asked of every account, so they come a moment
   * later, under what is already shown, and the focus stays where it is).
   */
  const others = (q: string, mine: number, found: SearchResponse): Promise<void> =>
    api.contacts(q.trim()).then(
      ({ contacts }) => {
        if (mine !== asked || grouping.get() === null) return;
        const shown = new Set(found.chats.map((c) => c.id));
        const more = foundPeople(contacts).filter((c) => !shown.has(c.id));
        if (more.length > 0) show({ ...found, chats: [...found.chats, ...more] }, search.get()?.at ?? 0);
      },
      () => {},
    );

  /** While a group is being gathered: the focused result's person joins it, and the bar is empty for the next. */
  const gather = (): void => {
    const s = search.get();
    const refused = addToGroup(s?.results ? searchRows(s).chats[s.at] : undefined);
    if (refused !== null) return void setNote({ text: refused, error: true });
    input.value = '';
    onInput();
    queueMicrotask(() => requestAnimationFrame(indent));
    const chosen = grouping.get()?.length ?? 0;
    setNote({ text: chosen > 1 ? 'Enter makes the group' : 'Enter opens the chat, or add someone for a group', error: false });
  };

  /** The focused result becomes the focused chat, on its row. While a merge is being made, it is merged in instead. While a group is being gathered, its person joins it. */
  const choose = (): void => {
    if (grouping.get() !== null) return gather();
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
    if (chipKey(e)) return void e.preventDefault();
    // Gathering a group: Backspace at the start takes out the last person chosen; Enter on an empty bar makes the group.
    if (grouping.get() !== null && input.value === '') {
      if (e.key === 'Backspace' && grouping.get()!.length > 0) {
        dropFromGroup();
        setNote(null);
        queueMicrotask(() => requestAnimationFrame(indent));
        return void e.preventDefault();
      }
      if (e.key === 'Enter') {
        const refused = finishGroup();
        if (refused !== null) setNote({ text: refused, error: true });
        return void e.preventDefault();
      }
    }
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
          void lookup(query(), mine).then(() => {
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
        <Show when={chips().length + (grouping.get()?.length ?? 0) > 0}>
          <span ref={chipsEl} class="chips">
            <For each={grouping.get() ?? []} keyed={(c) => c.id}>{(c) => <span class="tag person">{c().title.trim().split(/\s+/)[0]}</span>}</For>
            <For each={chips()} keyed={false}>
              {(label, i) => (
                <span
                  class={{ tag: true, focused: chipAt() === i }}
                  onMouseDown={(e) => {
                    // The caret goes onto the chip; the keys stay with the bar.
                    e.preventDefault();
                    input.focus();
                    setChipAt(i);
                  }}
                >
                  {label()}
                </span>
              )}
            </For>
          </span>
        </Show>
        <input
          ref={input}
          class="search"
          placeholder={chips().length + (grouping.get()?.length ?? 0) > 0 ? '' : grouping.get() !== null ? 'New chat with…' : merging.get() === null ? 'Search' : 'Merge with…'}
          dir="auto"
          spellcheck={false}
          autocapitalize="off"
          onInput={() => {
            // Text arriving any other way than a key the chips took (a paste, say) is typed into the text.
            setChipAt(null);
            onInput();
          }}
          onKeyDown={onKeyDown}
          onMouseDown={() => setChipAt(null)}
        />
      </div>
      <Show when={offered().length > 0}>
        <div class="offer">
          <For each={offered()} keyed={false}>
            {(label, i) => <span class={{ tag: true, focused: i === 0 }}>{label()}</span>}
          </For>
        </div>
      </Show>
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
  const hints = createMemo(() => rowHints(found()));
  const show = (index: number): void => {
    const s = search.get();
    if (s) search.set({ results: s.results, at: index });
  };
  return (
    <For each={found()} keyed={(hit) => hit.id}>
      {(hit, i) => <ChatRow chat={hit()} hint={hints().get(hit().id)} focused={i() === at()} onFocusChat={() => show(i())} />}
    </For>
  );
}
