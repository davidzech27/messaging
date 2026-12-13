import { Show } from 'solid-js';
import { type IconsResponse, reactionBase, routes, type TapbackKind } from '@bxs/contract';
import { api } from '../api.ts';
import { cell } from '../cell.ts';
import { PLATFORM_ICONS, TAPBACK_GLYPHS } from './icons.gen.ts';

// ───────────────────────────── The owner's own icons ─────────────────────────────

/**
 * Beeper's platform tiles and Messages' tapback pictures, if the owner has put
 * them where core can serve them (they stay out of the repository: see core's
 * http/icons.ts). Asked for once; null until core has answered. With none, the
 * open-licence icons in icons.gen.ts are drawn instead.
 */
const local = cell<IconsResponse | null>(null);
let asked = false;
function localIcons(): IconsResponse | null {
  if (!asked) {
    asked = true;
    api.icons().then(
      (icons) => local.set(icons),
      () => local.set({ platforms: [], tapbacks: [] }),
    );
  }
  return local.get();
}

/** The file Beeper's export has for each platform. */
const BEEPER_FILES: Record<string, string> = {
  imessage: 'imessage',
  whatsapp: 'whatsapp',
  instagram: 'instagram',
  signal: 'signal',
  telegram: 'telegram',
  messenger: 'facebook',
  discord: 'discord',
  x: 'twitter',
  googlemessages: 'gmessages',
  googlechat: 'googlechat',
  googlevoice: 'gvoice',
  matrix: 'beeper',
  line: 'line',
  slack: 'slack',
  linkedin: 'linkedin',
  tumblr: 'tumblr',
};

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
  gvoice: 'googlevoice',
  beeper: 'matrix',
  kakao: 'kakaotalk',
};

/** Which icon a network has, if any. */
export function platformOf(network: string): string | null {
  const name = network.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (name in PLATFORM_ICONS || name in BEEPER_FILES) return name;
  if (name in ALIASES) return ALIASES[name]!;
  return name.includes('matrix') ? 'matrix' : null;
}

/**
 * A network's icon, where a platform is named. With the owner's Beeper tiles,
 * the tile as Beeper draws it, and nothing for a platform Beeper has no tile
 * for; without them, an open-licence icon in the current colour. Either way a
 * network with no icon is named in words alone, by the name beside it.
 */
export function PlatformIcon(props: { network: string }) {
  const tiles = (): boolean | null => {
    const icons = localIcons();
    return icons ? icons.platforms.length > 0 : null;
  };
  const tile = (): string | null => {
    const file = BEEPER_FILES[platformOf(props.network) ?? ''];
    return tiles() && file && localIcons()!.platforms.includes(file) ? routes.platformIcon(file) : null;
  };
  const mono = () => (tiles() === false ? (PLATFORM_ICONS[platformOf(props.network) ?? ''] ?? null) : null);
  return (
    <Show when={tile()} fallback={<Show when={mono()}>{(i) => <svg class="platform" viewBox={i().viewBox} aria-hidden="true" innerHTML={i().body} />}</Show>}>
      {(src) => <img class="platform tile" src={src()} alt="" aria-hidden="true" draggable={false} />}
    </Show>
  );
}

// ───────────────────────────── iMessage's tapbacks ─────────────────────────────

export type Tapback = TapbackKind;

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

/**
 * A tapback drawn as Messages draws it, not as the emoji it travels as: a heart,
 * a thumb, HA HA, !!, ?. Messages' own picture where the owner has it; otherwise
 * a drawing of it in the ink around it. Only ever for iMessage's six: see tapbackOf.
 */
export function TapbackGlyph(props: { kind: Tapback }) {
  const picture = (): boolean | null => {
    const icons = localIcons();
    return icons ? icons.tapbacks.includes(props.kind) : null;
  };
  return (
    <Show when={picture() !== null} fallback={<span class="tapback" aria-hidden="true" />}>
      <Show when={picture()} fallback={<DrawnTapback kind={props.kind} />}>
        <img class={`tapback pic ${props.kind}`} src={routes.tapbackIcon(props.kind)} alt={props.kind} draggable={false} />
      </Show>
    </Show>
  );
}

function DrawnTapback(props: { kind: Tapback }) {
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
