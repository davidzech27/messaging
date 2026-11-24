import { createSignal, Show } from 'solid-js';
import { initials, safeImage } from '../model.ts';

/** A chat's picture, round. Without one (or if it fails to load), its initials, drawn by CSS so they are not text on the page. */
export function Avatar(props: { src: string | null; name: string }) {
  const [broken, setBroken] = createSignal(false);
  const src = (): string | null => (broken() ? null : safeImage(props.src, location.href));
  return (
    <Show when={src()} fallback={<span class="avatar" data-initials={initials(props.name)} />}>
      {(url) => <img class="avatar" src={url()} alt="" draggable={false} onError={() => setBroken(true)} />}
    </Show>
  );
}
