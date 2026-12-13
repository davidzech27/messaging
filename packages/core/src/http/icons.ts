import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IconsResponse, TapbackKind } from '@bxs/contract';
import { notFound } from '../util.ts';
import { locate } from './static.ts';

/**
 * The owner's own icon files: Beeper's platform tiles and the pictures Messages
 * draws its tapbacks with. They are other people's artwork, so they never enter
 * the repository or the built UI: they sit in a gitignored folder (BXS_ICONS_DIR,
 * by default `local/icons`), laid out as Beeper's export is:
 *
 *   platform-icons/<name>.svg        imessage.svg, facebook.svg, gmessages.svg, ...
 *   imessage-reactions/<name>.png    heart, thumbsUp, thumbsDown, haha, exclamation, question
 *
 * Read on every request, so files dropped in show without a restart. Absent,
 * every list is empty and the UI draws its own icons.
 */
const PLATFORMS = 'platform-icons';
const TAPBACKS = 'imessage-reactions';
const TAPBACK_FILES: Record<TapbackKind, string> = {
  heart: 'heart',
  like: 'thumbsUp',
  dislike: 'thumbsDown',
  laugh: 'haha',
  emphasis: 'exclamation',
  question: 'question',
};
const NAME = /^[a-z0-9]{1,40}$/;

function headers(type: string): Headers {
  return new Headers({
    'Content-Type': type,
    // The files may be replaced while core runs.
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // An SVG opened on its own must not run anything as this origin.
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  });
}

export class LocalIcons {
  constructor(private dir: string | null) {}

  private root(): string | null {
    return this.dir ? locate(this.dir) : null;
  }

  private platformNames(root: string): string[] {
    try {
      return readdirSync(join(root, PLATFORMS))
        .filter((f) => f.endsWith('.svg'))
        .map((f) => f.slice(0, -4))
        .filter((name) => NAME.test(name))
        .sort();
    } catch {
      return [];
    }
  }

  list(): IconsResponse {
    const root = this.root();
    if (!root) return { platforms: [], tapbacks: [] };
    const tapbacks = (Object.keys(TAPBACK_FILES) as TapbackKind[]).filter((kind) => existsSync(join(root, TAPBACKS, `${TAPBACK_FILES[kind]}.png`)));
    return { platforms: this.platformNames(root), tapbacks };
  }

  /** GET /api/icons/platforms/<name>.svg */
  platform(file: string): Response {
    const root = this.root();
    const name = file.endsWith('.svg') ? file.slice(0, -4) : '';
    if (!root || !this.platformNames(root).includes(name)) throw notFound('icon');
    return new Response(Bun.file(join(root, PLATFORMS, `${name}.svg`)), { headers: headers('image/svg+xml') });
  }

  /** GET /api/icons/tapbacks/<kind>.png */
  tapback(file: string): Response {
    const root = this.root();
    const kind = file.endsWith('.png') ? file.slice(0, -4) : '';
    if (!root || !Object.hasOwn(TAPBACK_FILES, kind)) throw notFound('icon');
    const path = join(root, TAPBACKS, `${TAPBACK_FILES[kind as TapbackKind]}.png`);
    if (!existsSync(path)) throw notFound('icon');
    return new Response(Bun.file(path), { headers: headers('image/png') });
  }
}
