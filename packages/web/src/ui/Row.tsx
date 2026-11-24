import { createEffect, createMemo, Show } from 'solid-js';
import { reveal } from './dom.ts';

interface Props {
  name: string;
  strong?: boolean;
  /** A chat row ends in its time, and when selected its network before that. */
  time?: string;
  network?: string;
  /** A message hit carries a snippet instead. */
  snippet?: string;
  selected: boolean;
  onSelect(): void;
}

/** One line of the list: a chat, or a search result. */
export function Row(props: Props) {
  let el!: HTMLDivElement;
  const selected = createMemo(() => props.selected);
  createEffect(selected, (isSelected) => {
    if (isSelected) reveal(el);
  });
  return (
    <div ref={el} class={['row', { sel: selected(), hit: props.snippet !== undefined }]} onClick={() => props.onSelect()}>
      <bdi class={{ strong: props.strong }}>{props.name}</bdi>
      <Show when={selected() && props.network}>
        <span class="muted">{props.network}</span>
      </Show>
      <bdi class="muted">{props.snippet ?? props.time}</bdi>
    </div>
  );
}
