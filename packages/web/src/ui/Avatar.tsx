import { createSignal, Show } from 'solid-js';
import type { ChatFace } from '@bxs/contract';
import { initials, safeImage } from '../model.ts';

/**
 * A chat's picture, round. Without one (or if it fails to load), its initials,
 * drawn by CSS so they are not text on the page. A group with no picture of its
 * own is two of its people instead, as Instagram draws one: the latest to send
 * in front at the bottom right, the one before behind at the top left.
 */
export function Avatar(props: { src: string | null; name: string; faces?: readonly ChatFace[] }) {
  const [broken, setBroken] = createSignal(false);
  const src = (): string | null => (broken() ? null : safeImage(props.src, location.href));
  const pair = (): readonly ChatFace[] | null => (src() === null && props.faces && props.faces.length >= 2 ? props.faces : null);
  return (
    <Show when={src()} fallback={<Show when={pair()} fallback={<span class="avatar" data-initials={initials(props.name)} />}>{(faces) => <Pair faces={faces()} />}</Show>}>
      {(url) => <img class="avatar" src={url()} alt="" draggable={false} onError={() => setBroken(true)} />}
    </Show>
  );
}

function Pair(props: { faces: readonly ChatFace[] }) {
  return (
    <span class="avatar pair">
      <Avatar src={props.faces[1]!.avatar} name={props.faces[1]!.name} />
      <Avatar src={props.faces[0]!.avatar} name={props.faces[0]!.name} />
    </span>
  );
}
