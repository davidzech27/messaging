import { createEffect, createMemo, For, onSettled, Show, untrack } from 'solid-js';
import { fuzzyMatch, fuzzyQuery, type Attachment, type Chat, type LinkPreview, type Message, type RichBlock } from '@bxs/contract';
import { api } from '../api.ts';
import {
  compareMessages,
  emojiOnly,
  linkify,
  oneLine,
  memberLine,
  richLines,
  type RichPiece,
  reachLine,
  safeHref,
  safeImage,
  shown,
  threadMessages,
  threadsOf,
  toRuns,
  type Threads,
  tabLabel,
} from '../model.ts';
import { closeChatSearch, enterThread, focusChatHit, focusMessage, showTab } from '../nav.ts';
import { hasPlatformIcon, PlatformIcon } from './Platform.tsx';
import { InfoCard } from './InfoCard.tsx';
import { chats, status, threads } from '../store.ts';
import { loadThread } from '../sync.ts';
import { clock, separator } from '../time.ts';
import { Avatar } from './Avatar.tsx';
import { Back, Info } from './Glyph.tsx';
import { atBottom, followBottom, isComposing, revealMessage, revealSeries } from './dom.ts';
import { MessageBox } from './MessageBox.tsx';
import { Glyph, ReactionPicker } from './Reactions.tsx';
import { info, infoFor, isDraftChat, platformsOf, primaryOf, chatSearch, editing, editsShown, focusedMessage, now, pinned, reacting, revealBy, tabsOf, threadRoot, times, unsending, type ChatSearch } from './state.ts';

const NONE: readonly Message[] = [];
const TYPE_AHEAD_MS = 60;
const NEAR_TOP_PX = 400;
/** The largest an inline picture is drawn. */
const PICTURE_MAX = { width: 320, height: 360 };

/**
 * The focused chat: who it is, its transcript, bottom-anchored, and the message box.
 * While a thread is focused, the transcript is blurred and the thread's own messages
 * are laid over it. Search within the chat does the same with the messages it finds.
 */
export function Thread(props: { chatId: string }) {
  const chatId = props.chatId;
  let transcript!: HTMLDivElement;
  const chat = createMemo(() => chats.get().get(chatId));
  const messages = createMemo(() => shown(threads.get().get(chatId)?.messages ?? NONE));
  const group = createMemo(() => chat()?.kind === 'group');
  const live = createMemo(() => status.get()?.mode === 'live');
  const replies = createMemo(() => threadsOf(messages()));
  const focusedThread = createMemo(() => threadMessages(messages(), threadRoot.get()));
  const find = createMemo(() => {
    const s = chatSearch.get();
    return s && s.chatId === chatId ? s : null;
  });
  /** Something has been typed into the chat's search: what it finds takes the pane. An empty bar changes nothing. */
  const finding = createMemo(() => (find()?.query.trim() ?? '') !== '');

  // Follow the bottom if the user is there; otherwise hold still when older messages arrive above.
  let before = { first: undefined as string | undefined, height: 0 };
  createEffect(messages, (list) => {
    const height = transcript.scrollHeight;
    if (pinned.current) transcript.scrollTop = height;
    else if (before.first !== list[0]?.id) transcript.scrollTop += height - before.height;
    before = { first: list[0]?.id, height };
  });
  const onScroll = (): void => {
    pinned.current = atBottom(transcript);
    // Following the bottom is not asking for history, however short the thread.
    if (!pinned.current && transcript.scrollTop < NEAR_TOP_PX) loadThread(chatId, true, true);
  };

  return (
    <main class={['thread', { times: times.get(), threaded: focusedThread() !== null || finding() }]}>
      <Show when={find()} fallback={<Show when={chat()}>{(c) => <Head chat={c()} />}</Show>}>
        <FindBar chatId={chatId} />
      </Show>
      <div class="pane">
        <div ref={transcript} class="transcript" onScroll={onScroll}>
          <Runs
            messages={messages()}
            group={group()}
            live={live()}
            threads={replies()}
            focus={focusedThread() === null && !finding() ? focusedMessage.get() : null}
          />
        </div>
        <Show
          when={finding() && find()}
          fallback={<Show when={focusedThread()}>{(list) => <Over messages={list()} group={group()} live={live()} />}</Show>}
        >
          {(s) => <Found search={s()} group={group()} live={live()} />}
        </Show>
        <Show when={infoFor(chatId)}>
          {(card) => (
            <>
              <div class={{ 'info-veil': true, open: card().mode === 'open' }} onMouseDown={() => info.set(null)} />
              <InfoCard chatId={chatId} />
            </>
          )}
        </Show>
      </div>
      <Show when={chat()?.can.send}>
        <MessageBox chatId={chatId} />
      </Show>
    </main>
  );
}

/**
 * Who this is: picture, name, and under the name how they are reached (for a
 * group, who is in it). A person on several networks has a tab for each, centred
 * in the bar; the line under the name then says how they are reached on the one
 * showing. At the right, the info mark opens their card (platforms, labels, notes).
 */
/** What a chat not made yet says of itself, after how it is reached: it is made by its first message, and only in live mode. */
function draftNote(chat: Chat): string {
  return `${chat.kind === 'group' ? 'new group' : 'no chat yet'}, made when you send${status.get()?.mode === 'live' ? '' : ' in live mode'}`;
}

function Head(props: { chat: Chat }) {
  const group = createMemo(() => (props.chat.kind === 'dm' ? platformsOf(props.chat.id) : []));
  const groupLine = (): string =>
    isDraftChat(props.chat.id)
      ? `${props.chat.network} · ${draftNote(props.chat)}`
      : props.chat.participants ? `${props.chat.network} · ${memberLine(props.chat.participants)}` : reachLine(props.chat);
  const open = (): boolean => infoFor(props.chat.id)?.mode === 'open';
  return (
    <header class="head bar">
      <Show
        when={group().length > 1}
        fallback={
          <div class="id">
            <Show
              when={props.chat.kind === 'group'}
              fallback={<Platform chat={props.chat} />}
            >
              <Avatar src={props.chat.avatar} name={props.chat.title} faces={props.chat.faces} />
              <div class="who">
                <bdi class="strong">{props.chat.title}</bdi>
                <bdi class="muted small" title={groupLine()}>
                  {groupLine()}
                </bdi>
              </div>
            </Show>
          </div>
        }
      >
        <Tabs chatId={props.chat.id} />
      </Show>
      {/* The way to labels and notes by mouse: the same card `i` taps open. */}
      <button
        class={{ info: true, on: open() }}
        type="button"
        title="Platforms, labels and notes (i)"
        aria-label="Platforms, labels and notes"
        aria-pressed={open() ? 'true' : 'false'}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => info.set(open() ? null : { chatId: props.chat.id, mode: 'open' })}
      >
        <Info />
      </button>
    </header>
  );
}

/**
 * A person as they are on one platform: the picture and name they have there,
 * and under the name the platform's icon, in its own colours, and how they are
 * reached there. The network is said in words where there is no handle to say,
 * no icon to say it, or (`named`) another of the person's platforms has the
 * same name and handle, so that only the icon would tell them apart.
 */
function Platform(props: { chat: Chat; named?: boolean; unread?: boolean }) {
  const reach = (): string => {
    const c = props.chat;
    const how = !c.handle ? c.network : hasPlatformIcon(c.network) && !props.named ? c.handle : `${c.network} · ${c.handle}`;
    return isDraftChat(c.id) ? `${how} · ${draftNote(c)}` : how;
  };
  return (
    <>
      <Avatar src={props.chat.avatar} name={props.chat.title} />
      <div class="who">
        <span class="name-line">
          <bdi class="strong">{props.chat.title}</bdi>
          <Show when={props.unread}>
            <span class="dot" />
          </Show>
        </span>
        <span class="muted small reach-line">
          <PlatformIcon network={props.chat.network} colour />
          <bdi>{reach()}</bdi>
        </span>
      </div>
    </>
  );
}

/**
 * Someone on several networks, in the bar from the left: each platform as
 * itself (see Platform). The primary one is first, a thin line after it; then
 * the rest, the most recently active first. The one showing is on the grey of
 * a focused row; the unread dot, at the right end of the name's line, marks
 * one with something unread. While search within
 * the chat is on something it found, the one on grey is the platform that
 * message is on.
 */
function Tabs(props: { chatId: string }) {
  const group = createMemo(() => platformsOf(props.chatId));
  const hit = (): string | undefined => {
    const s = chatSearch.get();
    return s && s.at >= 0 ? s.hits[s.at]?.chatId : undefined;
  };
  return (
    <nav class="tabs">
      <For each={group()} keyed={(c) => c.id}>
        {(c) => (
          <div
            class={{ tab: true, on: c().id === (hit() ?? props.chatId), unread: c().unread, primary: primaryOf(c()).id === c().id }}
            data-label={tabLabel(c(), group())}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => showTab(c().id)}
          >
            <Platform chat={c()} named={group().some((o) => o.id !== c().id && o.title === c().title && o.handle === c().handle)} unread={c().unread} />
          </div>
        )}
      </For>
    </nav>
  );
}

/** A focused thread: its messages alone, in order, over the blurred transcript. */
function Over(props: { messages: readonly Message[]; group: boolean; live: boolean }) {
  let el!: HTMLDivElement;
  // A reply sent from the message box arrives at the bottom; with a message focused, the view is the user's.
  createEffect(
    () => [props.messages.length, focusedMessage.get() === null] as const,
    ([, free]) => {
      if (free) el.scrollTop = el.scrollHeight;
    },
  );
  return (
    <div ref={el} class="transcript over">
      <Runs messages={props.messages} group={props.group} live={props.live} threads={null} focus={focusedMessage.get()} />
    </div>
  );
}

/**
 * Search within the chat, in place of the strip above the thread: a way back, and
 * the field. What it finds is shown by `Found`, and nothing there is focused while
 * the field is being typed in. Enter moves the focus onto what was found, on the
 * newest (keys.ts takes it from there); Esc closes.
 */
function FindBar(props: { chatId: string }) {
  let input!: HTMLInputElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Counts lookups, so a slow answer to an old query is not shown over a newer one. */
  let asked = 0;
  /** The lookup whose answer is on screen. Behind `asked` while one is on its way. */
  let answered = 0;
  onSettled(() => {
    input.focus();
    return () => clearTimeout(timer);
  });
  const update = (patch: Partial<ChatSearch>): void => {
    const s = chatSearch.get();
    if (s) chatSearch.set({ ...s, ...patch });
  };
  const onInput = (): void => {
    const query = input.value;
    const mine = ++asked;
    clearTimeout(timer);
    if (query.trim() === '') {
      answered = mine;
      return update({ query: '', hits: [], at: -1 });
    }
    update({ query, at: -1 });
    timer = setTimeout(() => void lookup(query, mine), TYPE_AHEAD_MS);
  };
  const lookup = (query: string, mine: number): Promise<void> =>
    // Every platform the person is on is searched, not only the one showing.
    Promise.all((tabsOf(props.chatId).length > 0 ? tabsOf(props.chatId).map((c) => c.id) : [props.chatId]).map((id) => api.search(query.trim(), id))).then(
      (all) => {
        if (mine !== asked) return;
        // As a transcript reads: oldest first. Across platforms that is by time; within one, by its own order.
        const hits = all
          .flatMap((found) => found.messages.map((hit) => hit.message))
          .sort((a, b) => (a.chatId === b.chatId ? compareMessages(a, b) : a.ts - b.ts || compareMessages(a, b)));
        answered = mine;
        update({ hits, at: -1 });
      },
      () => {},
    );
  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e)) return;
    const s = chatSearch.get();
    if (!s) return;
    switch (e.key) {
      case 'Escape':
        closeChatSearch();
        break;
      case 'Enter':
        if (answered === asked) focusChatHit();
        else {
          // Typed and entered faster than the answer came: wait for it.
          clearTimeout(timer);
          const mine = asked;
          void lookup(input.value, mine).then(() => {
            if (chatSearch.get() && answered === mine) focusChatHit();
          });
        }
        break;
      default:
        return;
    }
    e.preventDefault();
  };
  return (
    <header class="head finder active">
      <Back onBack={() => closeChatSearch()} />
      <input ref={input} class="seek" placeholder="Search this chat" dir="auto" spellcheck={false} onInput={onInput} onKeyDown={onKeyDown} />
      {/* Search covers every platform; on something it found, the tabs say which platform it is on. */}
      <Show when={tabsOf(props.chatId).length > 1 && chats.get().get(props.chatId)?.kind === 'dm'}>
        <Tabs chatId={props.chatId} />
      </Show>
    </header>
  );
}

/** What search within the chat found: those messages alone, in order, over the blurred transcript, what matched marked. */
function Found(props: { search: ChatSearch; group: boolean; live: boolean }) {
  let el!: HTMLDivElement;
  const marks = createMemo(() => {
    const query = fuzzyQuery(props.search.query);
    return new Map(props.search.hits.map((m) => [m.id, fuzzyMatch(query, m.text)?.ranges ?? []]));
  });
  // Until one of them is focused, the newest are the ones in view.
  createEffect(
    () => [props.search.hits, props.search.at < 0] as const,
    ([, free]) => {
      if (free) el.scrollTop = el.scrollHeight;
    },
  );
  return (
    <div ref={el} class="transcript over">
      <Runs
        messages={props.search.hits}
        group={props.group}
        live={props.live}
        threads={null}
        focus={props.search.hits[props.search.at]?.id ?? null}
        marks={marks()}
        onPick={(id) => focusChatHit(id)}
      />
    </div>
  );
}

/** The quoted message above a group of replies, as iMessage draws it. */
interface Lead {
  quote: string;
  /** Replies in the thread; 0 when the thread is not loaded. */
  count: number;
  root: string | null;
  /** The quoted message is the user's own: the quote sits on the right, in blue. */
  mine: boolean;
}

/**
 * The line that ties a message to its replies, as Messages draws it: down the
 * left of the pane, 14px in from the bubbles' edge. Where it begins or ends at
 * something on the right it turns toward it with a round-tipped arm, level with
 * its middle; where it passes a reply on the right and carries on, it makes a
 * small loop there instead. Beside bubbles on the left it runs straight and
 * stops short of them, above and below, with round ends. These are the pieces
 * drawn in one message's rows.
 */
interface Rail {
  /**
   * Beside a quote on the right: an arm at the quote's middle, turning down. 'stop' ends
   * just short of a reply on the left; 'through' carries on to a reply on the right.
   */
  arm: 'none' | 'stop' | 'through';
  /** Under a quote on the left, beside the reply count: straight down, to a reply on the left ('stop') or on to one on the right ('through'). */
  down: 'none' | 'stop' | 'through';
  /** Beside this message's bubble: an arm from its middle turning down, when it is on the right and its reply follows directly. */
  start: boolean;
  /** Under this message's bubble, on the way down to its reply. */
  pass: boolean;
  /** Arriving at this message: passing it ('mid'), turning to its middle ('end'), or stopping short of its top ('tick'). */
  row: 'none' | 'mid' | 'end' | 'tick';
  /** The arriving piece also reaches up over the gap to the message above. */
  bridge: boolean;
  /** The message above is a bubble on the left: the line begins clear of it, with a round end. */
  fromLeft: boolean;
}

/** What surrounds a message and so shapes how it is drawn. */
interface Around {
  lead: Lead | null;
  rail: Rail;
  /** A reply joined straight to the message it answers, just above: no quote is needed. */
  answer: boolean;
  /** A joined reply on the other side of the pane from the message it is joined to. */
  cross: boolean;
  /** A joined reply on the left under a message on the left: the line between them is clear of both. */
  under: boolean;
  /** For the first message of a thread: its reply count, said under its bubble, unless its replies all follow it directly. */
  count: { n: number; root: string } | null;
  /** The message above, though from the same sender, belongs to a thread this one is not in: they stand apart. */
  apart: boolean;
  /** Joined to the bubble above, below: those corners are tight. */
  above: boolean;
  below: boolean;
}

const NO_RAIL: Rail = { arm: 'none', down: 'none', start: false, pass: false, row: 'none', bridge: false, fromLeft: false };
const ALONE: Around = { lead: null, rail: NO_RAIL, answer: false, cross: false, under: false, count: null, apart: false, above: false, below: false };

interface RunsProps {
  messages: readonly Message[];
  group: boolean;
  /** In live mode, local-only leftovers are marked. */
  live: boolean;
  /** Reply threads among the messages; null inside a focused thread, where everything is one. */
  threads: Threads | null;
  /** The focused message, if it is one of these; null while something laid over this transcript has the focus. */
  focus: string | null;
  /** What to mark in each message's text (search within the chat). */
  marks?: Map<string, Array<[number, number]>>;
  /** A click on a message, when it should do something other than focus it. */
  onPick?: (id: string) => void;
}

function Runs(props: RunsProps) {
  const runs = createMemo(() => toRuns(props.messages, props.group));

  const around = createMemo(() => {
    const t = props.threads;
    const byId = new Map(props.messages.map((m) => [m.id, m]));
    const out = new Map<string, Around>();
    /** Thread root to how many of its replies follow it in one unbroken run of joined bubbles. */
    const joined = new Map<string, number>();
    /** A message to the root whose unbroken run it is part of. */
    const chain = new Map<string, string>();
    const mine = (m: Message): boolean => m.sender.isMe && m.kind !== 'notice' && !m.deleted;
    const join = (m: Message, before: Message, root: string | undefined): void => {
      const head = before.id === root ? root : chain.get(before.id);
      if (head === undefined) return;
      chain.set(m.id, head);
      joined.set(head, (joined.get(head) ?? 0) + 1);
    };

    let prev: Message | undefined;
    for (const run of runs()) {
      /** The group of replies being walked: consecutive replies in one thread, from one sender. */
      let open: { root: string | null; last: Around } | null = null;
      run.messages.forEach((m, i) => {
        const n = t?.replies.get(m.id) ?? 0;
        const a: Around = { ...ALONE, rail: { ...NO_RAIL }, count: n > 0 ? { n, root: m.id } : null };
        out.set(m.id, a);
        const root = t?.rootOf.get(m.id);
        const isReply = t !== null && m.replyToId !== null && !m.deleted && root !== m.id;
        const before = prev;
        prev = m;
        if (!isReply) {
          // Straight after a group of replies, a message that is not one of them stands apart: it is not in their thread.
          a.apart = open !== null;
          open = null;
          return;
        }
        if (open && root !== undefined && open.root === root) {
          // One more reply in the group. On the right the line carries on down to it; on the left the stack says enough.
          if (mine(m)) {
            open.last.rail.row = 'mid';
            a.rail.row = 'end';
            a.rail.bridge = true;
            open.last = a;
          }
          join(m, before!, root);
          return;
        }
        // Straight under another message of its thread, with at most a name between them: the line joins the two bubbles.
        const sameThread = root !== undefined && before !== undefined && t!.rootOf.get(before.id) === root;
        if (sameThread && (i > 0 || run.time === null)) {
          const origin = out.get(before!.id)!;
          if (mine(before!)) origin.rail.start = true;
          origin.rail.pass = true;
          a.answer = true;
          a.cross = mine(m) !== mine(before!);
          a.rail.row = mine(m) ? 'end' : 'tick';
          a.rail.bridge = true;
          // Under a bubble on the left the line starts clear of it, whichever side it is going to.
          a.rail.fromLeft = !mine(before!);
          a.under = !mine(m) && !mine(before!);
          join(m, before!, root);
          open = { root: root ?? null, last: a };
          return;
        }
        const target = byId.get(m.replyToId!);
        const quote = m.replyToText ?? (target ? oneLine(target.text) || target.attachments[0]?.kind : null);
        if (!quote) {
          a.apart = open !== null;
          open = null;
          return;
        }
        const quoteMine = target ? mine(target) : !mine(m);
        a.lead = { quote, count: root !== undefined ? (t!.replies.get(root) ?? 0) : 0, root: root ?? null, mine: quoteMine };
        // From a quote on the right the line turns in with an arm; under one on the left it runs straight down.
        if (quoteMine) a.rail.arm = mine(m) ? 'through' : 'stop';
        else a.rail.down = mine(m) ? 'through' : 'stop';
        if (mine(m)) {
          a.rail.row = 'end';
          a.rail.bridge = true;
        }
        open = { root: root ?? null, last: a };
      });
    }
    // A message whose replies all hang directly off it needs no count.
    for (const [root, n] of joined) {
      const a = out.get(root);
      if (a?.count && n >= a.count.n) a.count = null;
    }
    const hasUnder = (m: Message): boolean => m.reactions.length > 0 || metaOf(m, props.live).length > 0 || !!out.get(m.id)?.count;
    // Corners: a bubble joins its neighbour in the run unless something sits between them.
    for (const run of runs()) {
      run.messages.forEach((m, i) => {
        const a = out.get(m.id)!;
        const before = run.messages[i - 1];
        const after = run.messages[i + 1];
        const next = after ? out.get(after.id)! : null;
        // An unsent message is a line of its own, not a bubble.
        a.above = before !== undefined && !m.deleted && !before.deleted && a.lead === null && !a.answer && !a.apart && !hasUnder(before);
        a.below = next !== null && !m.deleted && !after!.deleted && !hasUnder(m) && next.lead === null && !next.answer && !next.apart;
      });
    }
    return out;
  });

  return (
    <div class="runs">
      <For each={runs()} keyed={(run) => run.messages[0]!.id}>
        {(run) => (
          <section class={{ me: run().me }}>
            <Show when={run().time}>{(time) => <div class="sep">{separator(time(), now.get())}</div>}</Show>
            <Show when={run().name}>
              {(name) => <bdi class={['label', { railed: around().get(run().messages[0]!.id)?.answer }]}>{name()}</bdi>}
            </Show>
            <For each={run().messages} keyed={(m) => m.id}>
              {(m) => (
                <MessageRow
                  message={m()}
                  around={around().get(m().id) ?? ALONE}
                  named={run().name !== null && run().messages[0]!.id === m().id}
                  focused={m().id === props.focus}
                  live={props.live}
                  marks={props.marks?.get(m().id)}
                  onPick={props.onPick}
                />
              )}
            </For>
          </section>
        )}
      </For>
    </div>
  );
}

/** What is said under a bubble about its state. */
interface Meta {
  text: string;
  error: boolean;
  /** "Edited", of a message whose earlier wordings are known: it opens them. */
  edits?: boolean;
}
function metaOf(m: Message, live: boolean): Meta[] {
  const out: Meta[] = [];
  if (m.delivery === 'failed') out.push({ text: 'Not Delivered', error: true });
  if (m.edited && !m.deleted) out.push({ text: 'Edited', error: false, edits: m.history.length > 0 });
  if (live && m.localOnly && !m.deleted) out.push({ text: 'local', error: false });
  return out;
}

const countLabel = (n: number): string => (n === 1 ? '1 Reply' : `${n} Replies`);

interface RowProps {
  message: Message;
  around: Around;
  /** The sender's name sits just above this message. */
  named: boolean;
  focused: boolean;
  live: boolean;
  marks?: Array<[number, number]>;
  onPick?: (id: string) => void;
}

function MessageRow(props: RowProps) {
  let el!: HTMLDivElement;
  const focused = createMemo(() => props.focused);
  createEffect(focused, (isFocused) => {
    if (isFocused) (revealBy.current === 'series' ? revealSeries : revealMessage)(el);
  });

  /** Unsent: what is left is a line saying so, as a notice is drawn. */
  const gone = (): boolean => props.message.deleted;
  const me = (): boolean => props.message.sender.isMe && props.message.kind !== 'notice' && !gone();
  const notice = (): boolean => props.message.kind === 'notice' || gone();
  /** The network the message is on: how its reactions are drawn and which are offered. */
  const network = (): string => props.message.network ?? chats.get().get(props.message.chatId)?.network ?? '';
  // What it said before: asked for with `e`, and all the while it is being edited.
  const edits = createMemo(() => ((editsShown.get() === props.message.id || editing.get()?.id === props.message.id) && !gone() ? props.message.history : []));
  const toggleEdits = (): void => editsShown.set(editsShown.get() === props.message.id ? null : props.message.id);
  // The earlier wordings come and go above the bubble: stay at the bottom if that is where the view was, and keep the message in view.
  createEffect(
    () => edits().length,
    () => {
      followBottom();
      if (untrack(focused)) revealMessage(el);
    },
  );
  const waiting = (): boolean => props.message.delivery === 'queued' || props.message.delivery === 'sending';
  const meta = createMemo(() => metaOf(props.message, props.live));
  const pictures = createMemo(() => props.message.attachments.filter((a) => a.kind === 'image' && safeImage(a.url, location.href) !== null));
  const files = createMemo(() => props.message.attachments.filter((a) => !pictures().includes(a)));
  const cards = createMemo(() => props.message.links.filter((l) => safeHref(l.url) !== null));
  /** The text, unless it is nothing but the link a card already shows. */
  const text = createMemo((): string | null => {
    const m = props.message;
    if (m.deleted) return null;
    if (cards().some((l) => l.url === m.text.trim())) return null;
    return m.text !== '' || (pictures().length === 0 && files().length === 0 && cards().length === 0) ? m.text : null;
  });
  const jumbo = createMemo(() => {
    const t = text();
    return t !== null && pictures().length + files().length + cards().length === 0 && emojiOnly(t);
  });
  const junction = (): boolean => props.around.rail.start && props.around.rail.row === 'end';
  /** Into the thread, by pointer: the message takes focus first, as `l` would find it. */
  const open = (root: string | null): void => {
    if (root === null) return;
    focusMessage(props.message.id, 'series');
    enterThread(root);
  };

  return (
    <div
      class={[
        'line',
        {
          me: me(),
          notice: notice(),
          chips: props.message.reactions.length > 0,
          lead: props.around.lead !== null,
          left: props.around.lead !== null && !props.around.lead.mine,
          counted: (props.around.lead?.count ?? 0) > 1,
          cross: props.around.cross,
          beneath: props.around.under,
          answer: props.around.answer,
          apart: props.around.apart,
          named: props.around.answer && props.named,
          railed: props.around.rail.pass,
        },
      ]}
    >
      <Show when={props.around.lead}>
        {(lead) => (
          <>
            <div class={['quote', { mine: lead().mine }]} onClick={() => open(lead().root)}>
              <bdi>{lead().quote}</bdi>
            </div>
            {/* One reply is the one right here; more than one is worth saying. */}
            <div class={['count', { mine: lead().mine }]}>
              <Show when={lead().count > 1}>
                <span class="replies" onClick={() => open(lead().root)}>
                  {countLabel(lead().count)}
                </span>
              </Show>
            </div>
          </>
        )}
      </Show>
      <Show when={props.around.rail.arm !== 'none'}>
        <span class={['rail', 'arm', { stop: props.around.rail.arm === 'stop' }]} />
      </Show>
      {/* Where the line from the arm stops short of a reply on the left, its end is round. */}
      <Show when={props.around.rail.arm === 'stop'}>
        <span class="rail cap" />
      </Show>
      <Show when={props.around.rail.down !== 'none'}>
        <span class={['rail', 'down', { through: props.around.rail.down === 'through' }]} />
      </Show>
      {/* Where the line both arrives at a bubble on the right and leaves it for the next reply, it passes with a small loop. */}
      <Show when={props.around.rail.start}>
        <Show when={junction()} fallback={<span class="rail start" />}>
          <svg class="loop" viewBox="0 0 16.5 40" aria-hidden="true">
            <path d="M1.5 2V6.5C1.5 13 3.5 15 3.5 20C3.5 25 1.5 27 1.5 33.5V38" />
            <circle cx="9.1" cy="20" r="5.6" />
          </svg>
        </Show>
      </Show>
      <Show when={props.around.rail.pass}>
        <span class="rail pass" />
      </Show>
      <Show when={props.around.rail.row !== 'none'}>
        <span
          class={[
            'rail',
            junction() ? 'thru' : props.around.rail.row,
            { bridge: props.around.rail.bridge, 'from-left': props.around.rail.fromLeft },
          ]}
        />
      </Show>
      {/* Below a bubble on the left the line begins a little way down, with a round end. */}
      <Show when={props.around.rail.fromLeft}>
        <span class="rail nib" />
      </Show>
      <div
        ref={el}
        class={[
          'msg',
          {
            me: me(),
            notice: notice(),
            pending: waiting(),
            jumbo: jumbo(),
            above: props.around.above,
            below: props.around.below,
            focused: focused(),
            versions: edits().length > 0,
            reacting: reacting.get() === props.message.id,
          },
        ]}
        onClick={() => (props.onPick ? props.onPick(props.message.id) : focusMessage(props.message.id, 'message'))}
      >
        {/* What it said before, oldest first, paler, above what it says now. */}
        <For each={edits()} keyed={false}>
          {(was) => (
            <div class="was">
              <Text text={was()} />
            </div>
          )}
        </For>
        <Show when={reacting.get() === props.message.id}>
          <ReactionPicker message={props.message} network={network()} />
        </Show>
        {/* Backspace is being held on it: when the ring is full, it is unsent. */}
        <Show when={unsending.get() === props.message.id}>
          <svg class="ring" viewBox="0 0 24 24" aria-hidden="true">
            <circle class="track" cx="12" cy="12" r="9" />
            <circle class="fill" cx="12" cy="12" r="9" />
          </svg>
        </Show>
        <div class="body">
          <For each={pictures()} keyed={false}>
            {(a) => <Picture attachment={a()} />}
          </For>
          <Show when={gone()}>
            <div class="text">{props.message.sender.isMe ? 'You' : props.message.sender.name || 'They'} unsent a message</div>
          </Show>
          <Show when={text() !== null}>
            <Text text={text() ?? ''} rich={props.message.rich} marks={props.marks} />
          </Show>
          <For each={files()} keyed={false}>
            {(a) => <FileLine attachment={a()} />}
          </For>
          <For each={cards()} keyed={false}>
            {(l) => <Card link={l()} />}
          </For>
        </div>
        <Show when={props.message.reactions.length > 0}>
          <div class="chipset">
            <For each={props.message.reactions} keyed={(r) => r.key}>
              {(r) => (
                <span class={['chip', { mine: r().mine, apple: /imessage/i.test(network()) }]}>
                  <Glyph reaction={r()} network={network()} />
                  {r().count > 1 ? ` ${r().count}` : ''}
                </span>
              )}
            </For>
          </div>
        </Show>
      </div>
      <Show when={meta().length > 0 || props.around.count}>
        <div class="meta">
          <For each={meta()} keyed={false}>
            {(part) => (
              <Show when={part().edits} fallback={<span class={part().error ? 'error' : 'muted'}>{part().text}</span>}>
                <span class="edits" onClick={toggleEdits}>
                  {edits().length > 0 ? 'Hide Edits' : part().text}
                </span>
              </Show>
            )}
          </For>
          <Show when={props.around.count}>
            {(count) => (
              <span class="replies" onClick={() => open(count().root)}>
                {countLabel(count().n)}
              </span>
            )}
          </Show>
        </div>
      </Show>
      {/* Always there, out of sight past the right edge, so it can slide in and out with the bubbles (`t`). */}
      <Show when={!notice()}>
        <span class="at">
          <time>{clock(props.message.ts)}</time>
        </span>
      </Show>
    </div>
  );
}

interface Piece {
  text: string;
  href: string | null;
  mark: boolean;
}

/** The text cut where links and marks begin and end. */
function pieces(text: string, marks: ReadonlyArray<[number, number]>): Piece[] {
  const out: Piece[] = [];
  let at = 0;
  for (const segment of linkify(text)) {
    const end = at + segment.text.length;
    let i = at;
    for (const [from, to] of marks) {
      if (to <= i || from >= end) continue;
      if (from > i) out.push({ text: text.slice(i, from), href: segment.href, mark: false });
      const stop = Math.min(to, end);
      out.push({ text: text.slice(Math.max(from, i), stop), href: segment.href, mark: true });
      i = stop;
    }
    if (i < end) out.push({ text: text.slice(i, end), href: segment.href, mark: false });
    at = end;
  }
  return out;
}

/** Network text goes in as text nodes. http(s) URLs become links, built as elements; what a search matched is marked. */
function Text(props: { text: string; rich?: RichBlock[] | null; marks?: Array<[number, number]> }) {
  return (
    <Show when={props.rich} fallback={<PlainText text={props.text} marks={props.marks} />}>
      {(rich) => <RichText blocks={rich()} marks={props.marks} />}
    </Show>
  );
}

/**
 * A message the network formatted: paragraphs, lists, quotes, headings, code, and within them bold,
 * italics, links, people named and custom emoji. Core has already read the network's markup into
 * plain runs; every word here goes in as a text node and every element is built here.
 */
function RichText(props: { blocks: RichBlock[]; marks?: Array<[number, number]> }) {
  return (
    <div class="text rich" dir="auto">
      <For each={richLines(props.blocks, props.marks ?? [])} keyed={false}>
        {(line) => (
          <div class={['rb', line().kind]} style={line().depth > 0 ? { 'margin-inline-start': `${line().depth * 18}px` } : undefined}>
            <Show when={line().bullet}>{(bullet) => <span class="bullet">{bullet()}</span>}</Show>
            <span class="words">
              <For each={line().pieces} keyed={false}>{(piece) => <RichWords piece={piece()} />}</For>
            </span>
          </div>
        )}
      </For>
    </div>
  );
}

function RichWords(props: { piece: RichPiece }) {
  const p = (): RichPiece => props.piece;
  const picture = (): string | null => (p().emoji === null ? null : safeImage(p().emoji, location.href));
  const words = (): unknown => (p().mark ? <mark>{p().text}</mark> : p().text);
  const styled = (): unknown => (
    <Show when={picture()} fallback={<span class={{ b: p().bold, i: p().italic, s: p().strike, code: p().code, small: p().small, mention: p().mention }}>{words() as never}</span>}>
      {(src) => <img class={['emoji', { marked: p().mark }]} src={src()} alt={p().text} title={p().text} draggable={false} />}
    </Show>
  );
  return (
    <Show when={p().href} fallback={styled() as never}>
      {(href) => (
        <a href={href()} target="_blank" rel="noopener noreferrer">
          {styled() as never}
        </a>
      )}
    </Show>
  );
}

/** Network text goes in as text nodes. http(s) URLs become links, built as elements; what a search matched is marked. */
function PlainText(props: { text: string; marks?: Array<[number, number]> }) {
  return (
    <div class="text" dir="auto">
      <For each={pieces(props.text, props.marks ?? [])} keyed={false}>
        {(piece) => {
          const words = (): unknown => (piece().mark ? <mark>{piece().text}</mark> : piece().text);
          return (
            <Show when={piece().href} fallback={words() as never}>
              {(href) => (
                <a href={href()} target="_blank" rel="noopener noreferrer">
                  {words() as never}
                </a>
              )}
            </Show>
          );
        }}
      </For>
    </div>
  );
}

/** An image, in the thread. Its box is sized before it loads when the network said how large it is. */
function Picture(props: { attachment: Attachment }) {
  const size = (): { width: string; 'aspect-ratio': string } | undefined => {
    const { width, height } = props.attachment;
    if (!width || !height) return undefined;
    const scale = Math.min(PICTURE_MAX.width / width, PICTURE_MAX.height / height, 1);
    return { width: `${Math.round(width * scale)}px`, 'aspect-ratio': `${width} / ${height}` };
  };
  return (
    <img
      class="pic"
      src={safeImage(props.attachment.url, location.href) ?? ''}
      alt={props.attachment.name ?? ''}
      style={size()}
      draggable={false}
      onLoad={() => followBottom()}
    />
  );
}

/** Anything that is not a picture: what it is and its name, a link when it can be fetched. */
function FileLine(props: { attachment: Attachment }) {
  const href = (): string | null => {
    const url = props.attachment.url;
    return url === null ? null : safeHref(url, location.href);
  };
  const label = (
    <>
      {props.attachment.kind}
      <Show when={props.attachment.name}>
        {(name) => (
          <>
            {' · '}
            <bdi>{name()}</bdi>
          </>
        )}
      </Show>
    </>
  );
  return (
    <Show when={href()} fallback={<div class="file muted">{label}</div>}>
      {(h) => (
        <a class="file" href={h()} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      )}
    </Show>
  );
}

/** What a link points to: its picture, title, a line of summary, and the site. */
function Card(props: { link: LinkPreview }) {
  return (
    <a class="card" href={safeHref(props.link.url) ?? undefined} target="_blank" rel="noopener noreferrer">
      <Show when={safeImage(props.link.image, location.href)}>
        {(src) => <img src={src()} alt="" draggable={false} onLoad={() => followBottom()} />}
      </Show>
      <div class="caption">
        <bdi class="title">{props.link.title}</bdi>
        <Show when={props.link.summary}>{(summary) => <bdi class="summary">{summary()}</bdi>}</Show>
        <span class="domain">{props.link.domain}</span>
      </div>
    </a>
  );
}
