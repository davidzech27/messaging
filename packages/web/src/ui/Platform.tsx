import { Show } from 'solid-js';
import { reactionBase } from '@bxs/contract';
import { PLATFORM_ICONS, TAPBACK_GLYPHS } from './icons.gen.ts';

/** What Beeper may call a network, beyond the icon's own name (lower case, letters and digits only). */
const ALIASES: Record<string, string> = {
  facebook: 'messenger',
  facebookmessenger: 'messenger',
  fbmessenger: 'messenger',
  twitter: 'x',
  xtwitter: 'x',
  twitterx: 'x',
  gmessages: 'googlemessages',
  sms: 'googlemessages',
  rcs: 'googlemessages',
  androidsms: 'googlemessages',
  gchat: 'googlechat',
  hangouts: 'googlechat',
  beeper: 'matrix',
  kakao: 'kakaotalk',
};

/** Which icon a network has, if any. */
export function platformOf(network: string): string | null {
  const name = network.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (name in PLATFORM_ICONS) return name;
  if (name in ALIASES) return ALIASES[name]!;
  return name.includes('matrix') ? 'matrix' : null;
}

/**
 * A network's icon, in the current colour, where a platform is named. Nothing
 * for a network it does not know: its name, next to it, says it anyway.
 */
export function PlatformIcon(props: { network: string }) {
  const icon = () => {
    const slug = platformOf(props.network);
    return slug ? PLATFORM_ICONS[slug]! : null;
  };
  return <Show when={icon()}>{(i) => <svg class="platform" viewBox={i().viewBox} aria-hidden="true" innerHTML={i().body} />}</Show>;
}

// ───────────────────────────── iMessage's tapbacks ─────────────────────────────

export type Tapback = 'heart' | 'like' | 'dislike' | 'laugh' | 'emphasis' | 'question';

/**
 * The six classic tapbacks, by the emoji Beeper's iMessage bridge uses for them
 * (❤️ 👍️ 👎️ 😂 ‼️ ❓️, from its source), with the variation selectors taken out.
 */
const TAPBACKS: Record<string, Tapback> = {
  '❤': 'heart',
  '\u{1F44D}': 'like',
  '\u{1F44E}': 'dislike',
  '\u{1F602}': 'laugh',
  '‼': 'emphasis',
  '❓': 'question',
};

/** On iMessage, the tapback a reaction key is. null for any other emoji, and on any other network. */
export function tapbackOf(key: string, network: string): Tapback | null {
  return /imessage/i.test(network) ? (TAPBACKS[reactionBase(key)] ?? null) : null;
}

/** A tapback drawn as Messages draws it, not as the emoji it travels as: a heart, a thumb, HA HA, !!, ?. */
export function TapbackGlyph(props: { kind: Tapback }) {
  const drawn = (): 'heart' | 'like' | 'dislike' | null => (props.kind === 'heart' || props.kind === 'like' || props.kind === 'dislike' ? props.kind : null);
  return (
    <Show
      when={drawn()}
      fallback={
        <Show
          when={props.kind === 'laugh'}
          fallback={
            <span class={`tapback ${props.kind}`} role="img" aria-label={props.kind}>
              {props.kind === 'emphasis' ? '!!' : '?'}
            </span>
          }
        >
          <span class="tapback laugh" role="img" aria-label="laugh">
            <span>HA</span>
            <span>HA</span>
          </span>
        </Show>
      }
    >
      {(kind) => <svg class={`tapback ${kind()}`} viewBox="0 0 256 256" aria-label={kind()} role="img" innerHTML={TAPBACK_GLYPHS[kind()]} />}
    </Show>
  );
}
