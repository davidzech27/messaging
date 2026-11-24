import { createEffect, createMemo, Show } from 'solid-js';
import { revealRow } from './dom.ts';

interface Props {
  name: string;
  strong?: boolean;
  /** A chat row: its time, what was said last, and how many are unread. */
  time?: string;
  preview?: string;
  unread?: number;
  /** A message hit carries a snippet instead. */
  snippet?: string;
  focused: boolean;
  onFocusChat(): void;
}

/** One entry of the list: a chat, or a search result. */
export function Row(props: Props) {
  let el!: HTMLDivElement;
  const focused = createMemo(() => props.focused);
  createEffect(focused, (isFocused) => {
    if (isFocused) revealRow(el);
  });
  return (
    <div ref={el} class={['row', { focused: focused(), hit: props.snippet !== undefined }]} onClick={() => props.onFocusChat()}>
      <div class="top">
        <bdi class={{ strong: props.strong }}>{props.name}</bdi>
        <bdi class="muted small">{props.snippet ?? props.time}</bdi>
      </div>
      <Show when={props.snippet === undefined && (props.preview || props.strong)}>
        <div class="under">
          <bdi class="muted small preview" dir="auto">
            {props.preview}
          </bdi>
          <Show when={props.strong}>
            {/* Unread: a dot, or the count when there is more than one. */}
            <span class={['small', (props.unread ?? 0) > 1 ? 'count' : 'dot']}>{(props.unread ?? 0) > 1 ? props.unread : ''}</span>
          </Show>
        </div>
      </Show>
    </div>
  );
}
