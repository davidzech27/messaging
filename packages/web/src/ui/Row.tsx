import type { ChatFace } from '@bxs/contract';
import { createEffect, createMemo, Show } from 'solid-js';
import { revealRow } from './dom.ts';
import { Avatar } from './Avatar.tsx';
import { PlatformIcon } from './Platform.tsx';

interface Props {
  name: string;
  avatar: string | null;
  /** A group's two faces, drawn when it has no picture. */
  faces?: readonly ChatFace[];
  /** The network, said only when another row has the same name. */
  network?: string | null;
  /** The handle, said only when that other row is on the same network too. */
  handle?: string | null;
  /** Someone on several platforms: the one what was said last is on (and the handle, if they have two chats there). Said before the time, on the line under the name. */
  via?: Via | null;
  unread?: boolean;
  /** What was said last, and how long ago. */
  preview?: string;
  ago?: string;
  focused: boolean;
  onFocusChat(): void;
}

/** One entry of the list: a chat. */
export function Row(props: Props) {
  let el!: HTMLDivElement;
  const focused = createMemo(() => props.focused);
  createEffect(focused, (isFocused) => {
    if (isFocused) revealRow(el);
  });
  return (
    <div
      ref={el}
      class={['row', { focused: focused(), unread: props.unread }]}
      onClick={() => props.onFocusChat()}
    >
      <Avatar src={props.avatar} name={props.name} faces={props.faces} />
      <div class="who">
        <div class="name">
          <bdi class={{ strong: props.unread }}>{props.name}</bdi>
          <Show when={props.network}>
            {(network) => (
              <span class="muted network">
                <PlatformIcon network={network()} /> {network()}
                {props.handle ? ` · ${props.handle}` : ''}
              </span>
            )}
          </Show>
        </div>
        <Under preview={props.preview} ago={props.ago} via={props.via} />
      </div>
      <Show when={props.unread}>
        <span class="dot" />
      </Show>
    </div>
  );
}

export interface Via {
  network: string;
  handle: string | null;
}

/** The line under the name: what was said last, the platform it is on (for someone on several), how long ago. */
function Under(props: { preview?: string; ago?: string; via?: Via | null }) {
  return (
    <div class="under">
      <bdi class="preview" dir="auto">
        {props.preview}
      </bdi>
      <Show when={props.via}>
        {(via) => (
          <span class="via">
            {props.preview ? ' · ' : ''}
            {via().network}
            {via().handle ? ` · ${via().handle}` : ''}
          </span>
        )}
      </Show>
      <Show when={props.ago}>
        <span class="ago">
          {props.preview || props.via ? ' · ' : ''}
          {props.ago}
        </span>
      </Show>
    </div>
  );
}
