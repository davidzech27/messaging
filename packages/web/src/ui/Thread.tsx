import { createEffect, createMemo, For, Match, Show, Switch } from 'solid-js';
import type { Attachment, Message } from '@bxs/contract';
import { linkify, oneLine, safeHref, shown, toRuns } from '../model.ts';
import { chats, status, threads } from '../store.ts';
import { loadThread } from '../sync.ts';
import { clockTime } from '../time.ts';
import { atBottom, revealMessage, revealSeries } from './dom.ts';
import { MessageBox } from './MessageBox.tsx';
import { focusedMessage, now, pinned, revealBy } from './state.ts';

const NONE: readonly Message[] = [];
const NEAR_TOP_PX = 400;

/** The focused chat: its transcript, bottom-anchored, and the message box under it. */
export function Thread(props: { chatId: string }) {
  const chatId = props.chatId;
  let transcript!: HTMLDivElement;
  const chat = createMemo(() => chats.get().get(chatId));
  const messages = createMemo(() => shown(threads.get().get(chatId)?.messages ?? NONE));
  const runs = createMemo(() => toRuns(messages(), chat()?.kind === 'group'));
  const live = createMemo(() => status.get()?.mode === 'live');
  const quoteOf = (m: Message): string | null => {
    if (m.replyToId === null || m.deleted) return null;
    return m.replyToText ?? (oneLine(messages().find((x) => x.id === m.replyToId)?.text ?? '') || null);
  };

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
    if (transcript.scrollTop < NEAR_TOP_PX) loadThread(chatId, true, true);
  };

  return (
    <main class="thread">
      <div ref={transcript} class="transcript" onScroll={onScroll}>
        <div class="runs">
          <For each={runs()} keyed={(run) => run.messages[0]!.id}>
            {(run) => (
              <section class={{ me: run().me }}>
                <Show when={run().name !== null || run().time !== null}>
                  <div class="muted label">
                    <bdi>{run().name}</bdi>
                    {run().name !== null && run().time !== null && ' · '}
                    {run().time !== null && clockTime(run().time!, now.get())}
                  </div>
                </Show>
                <For each={run().messages} keyed={(m) => m.id}>
                  {(m) => (
                    <MessageRow
                      message={m()}
                      quote={quoteOf(m())}
                      focused={m().id === focusedMessage.get()}
                      live={live()}
                    />
                  )}
                </For>
              </section>
            )}
          </For>
        </div>
      </div>
      <Show when={chat()?.can.send}>
        <MessageBox chatId={chatId} />
      </Show>
    </main>
  );
}

interface RowProps {
  message: Message;
  quote: string | null;
  focused: boolean;
  /** In live mode, local-only leftovers are marked. */
  live: boolean;
}

type Line = { text: string } | { attachment: Attachment } | { deleted: true };

function MessageRow(props: RowProps) {
  let el!: HTMLDivElement;
  const focused = createMemo(() => props.focused);
  createEffect(focused, (isFocused) => {
    if (isFocused) (revealBy.current === 'series' ? revealSeries : revealMessage)(el);
  });

  const lines = createMemo((): Line[] => {
    const m = props.message;
    if (m.deleted) return [{ deleted: true }];
    const all: Line[] = m.attachments.map((attachment) => ({ attachment }));
    return m.text || all.length === 0 ? [{ text: m.text }, ...all] : all;
  });
  const waiting = (): boolean => props.message.delivery === 'queued' || props.message.delivery === 'sending';

  return (
    <div
      ref={el}
      class={[
        'msg',
        {
          me: props.message.sender.isMe && props.message.kind !== 'notice',
          notice: props.message.kind === 'notice',
          muted: waiting() || props.message.kind === 'notice',
          focused: focused(),
        },
      ]}
      onClick={() => focusedMessage.set(props.message.id)}
    >
      <Show when={props.quote}>
        {(quote) => (
          <div class="muted clip">
            {'> '}
            <bdi>{quote()}</bdi>
          </div>
        )}
      </Show>
      <For each={lines()} keyed={false}>
        {(line, i) => (
          <div>
            <LineContent line={line()} />
            {/* Reactions and state trail the message's last line. */}
            <Show when={i === lines().length - 1}>
              <For each={props.message.reactions} keyed={(r) => r.key}>
                {(r) => <span class="muted tag">{r().count > 1 ? `${r().key} ${r().count}` : r().key}</span>}
              </For>
              <Show when={props.message.delivery === 'failed'}>
                <span class="error tag">failed</span>
              </Show>
              <Show when={props.live && props.message.localOnly}>
                <span class="muted tag">local</span>
              </Show>
            </Show>
          </div>
        )}
      </For>
    </div>
  );
}

function LineContent(props: { line: Line }) {
  return (
    <Switch fallback={<span class="muted">deleted</span>}>
      <Match when={'text' in props.line && props.line} keyed>
        {(line) => <Text text={line.text} />}
      </Match>
      <Match when={'attachment' in props.line && props.line} keyed>
        {(line) => <AttachmentLine attachment={line.attachment} />}
      </Match>
    </Switch>
  );
}

/** Network text goes in as text nodes. http(s) URLs become links, built as elements. */
function Text(props: { text: string }) {
  return (
    <span class="text" dir="auto">
      <For each={linkify(props.text)} keyed={false}>
        {(segment) => (
          <Show when={segment().href} fallback={segment().text}>
            {(href) => (
              <a href={href()} target="_blank" rel="noopener noreferrer">
                {segment().text}
              </a>
            )}
          </Show>
        )}
      </For>
    </span>
  );
}

function AttachmentLine(props: { attachment: Attachment }) {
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
    <Show when={href()} fallback={<span class="muted">{label}</span>}>
      {(h) => (
        <a class="muted attachment" href={h()} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      )}
    </Show>
  );
}
