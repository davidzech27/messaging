import { createEffect, createMemo, Show } from 'solid-js';
import { revealRow } from './dom.ts';
import { Avatar } from './Avatar.tsx';

interface Props {
  name: string;
  avatar: string | null;
  /** The network, said only when another row has the same name. */
  network?: string | null;
  unread?: boolean;
  /** A chat row: what was said last, and how long ago. */
  preview?: string;
  ago?: string;
  /** A message hit carries a snippet instead. */
  snippet?: string;
  /** A search result says how the chat is reached instead, and nothing else. */
  detail?: string;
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
    <div
      ref={el}
      class={['row', { focused: focused(), hit: props.snippet !== undefined, unread: props.unread }]}
      onClick={() => props.onFocusChat()}
    >
      <Avatar src={props.avatar} name={props.name} />
      <div class="who">
        <div class="name">
          <bdi class={{ strong: props.unread }}>{props.name}</bdi>
          <Show when={props.network}>{(network) => <span class="muted"> {network()}</span>}</Show>
        </div>
        <div class="under">
          <bdi class="preview" dir="auto">
            {props.snippet ?? props.detail ?? props.preview}
          </bdi>
          <Show when={props.snippet === undefined && props.detail === undefined && props.ago}>
            <span class="ago">
              {props.preview ? ' · ' : ''}
              {props.ago}
            </span>
          </Show>
        </div>
      </div>
      <Show when={props.unread}>
        <span class="dot" />
      </Show>
    </div>
  );
}
