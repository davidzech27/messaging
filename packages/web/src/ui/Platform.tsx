import { Show } from 'solid-js';
import { type IconsResponse, reactionBase, routes } from '@bxs/contract';
import { api } from '../api.ts';
import { cell } from '../cell.ts';
import { TAPBACK_GLYPHS } from './Glyph.tsx';
import { type IconData, PLATFORM_ICONS } from './icons.gen.ts';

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

/** Beeper's tile for a network, if the owner's tiles are there and have it. */
function tileOf(network: string): string | null {
  const icons = localIcons();
  const file = BEEPER_FILES[platformOf(network) ?? ''];
  return icons && icons.platforms.length > 0 && file && icons.platforms.includes(file) ? routes.platformIcon(file) : null;
}

/** The open-licence icon for a network, drawn only when the owner has no tiles at all. */
function monoOf(network: string): IconData | null {
  const icons = localIcons();
  return icons && icons.platforms.length === 0 ? (PLATFORM_ICONS[platformOf(network) ?? ''] ?? null) : null;
}

/** Whether PlatformIcon draws anything for this network (taken as yes for a known one until core has answered). */
export function hasPlatformIcon(network: string): boolean {
  return localIcons() === null ? platformOf(network) !== null : tileOf(network) !== null || monoOf(network) !== null;
}

/**
 * A network's icon, where a platform is named. With the owner's Beeper tiles,
 * the tile as Beeper draws it, and nothing for a platform Beeper has no tile
 * for; without them, an open-licence icon in the current colour, or with
 * `colour` in the brand's own. Either way a network with no icon is named in
 * words alone, by the name beside it.
 */
export function PlatformIcon(props: { network: string; colour?: boolean }) {
  return (
    <Show
      when={tileOf(props.network)}
      fallback={
        <Show when={monoOf(props.network)}>
          {(i) => <svg class="platform" viewBox={i().viewBox} aria-hidden="true" style={props.colour ? { color: i().hex } : undefined} innerHTML={i().body} />}
        </Show>
      }
    >
      {(src) => <img class="platform tile" src={src()} alt="" aria-hidden="true" draggable={false} />}
    </Show>
  );
}

// ───────────────────────────── iMessage's tapbacks ─────────────────────────────

/** iMessage's six classic tapbacks, which Messages draws as pictures of its own rather than as the emoji they travel as. */
export type Tapback = 'heart' | 'like' | 'dislike' | 'laugh' | 'emphasis' | 'question';

/** The file Beeper's export has for each tapback. */
const TAPBACK_FILES: Record<Tapback, string> = {
  heart: 'heart',
  like: 'thumbsUp',
  dislike: 'thumbsDown',
  laugh: 'haha',
  emphasis: 'exclamation',
  question: 'question',
};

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
    return icons ? icons.tapbacks.includes(TAPBACK_FILES[props.kind]) : null;
  };
  return (
    <Show when={picture() !== null} fallback={<span class="tapback" aria-hidden="true" />}>
      <Show when={picture()} fallback={<DrawnTapback kind={props.kind} />}>
        <img class={`tapback pic ${props.kind}`} src={routes.tapbackIcon(TAPBACK_FILES[props.kind])} alt={props.kind} draggable={false} />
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
      {(kind) => <svg class={`tapback ${kind()}`} viewBox="0 0 24 24" aria-label={kind()} role="img" innerHTML={TAPBACK_GLYPHS[kind()]} />}
    </Show>
  );
}
