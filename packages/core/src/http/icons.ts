import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { IconsResponse } from '@bxs/contract';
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
 * Core lists and serves what is there under the names the files have; which
 * file is for which platform or tapback is the UI's to know. Read on every
 * request, so files dropped in show without a restart. Absent, every list is
 * empty and the UI draws its own icons.
 */
interface Kind {
  folder: string;
  ext: string;
  type: string;
}
const PLATFORMS: Kind = { folder: 'platform-icons', ext: '.svg', type: 'image/svg+xml' };
const TAPBACKS: Kind = { folder: 'imessage-reactions', ext: '.png', type: 'image/png' };
const NAME = /^[A-Za-z0-9]{1,40}$/;

export class LocalIcons {
  constructor(private dir: string | null) {}

  private names(kind: Kind): string[] {
    const root = this.dir ? locate(this.dir) : null;
    if (!root) return [];
    try {
      return readdirSync(join(root, kind.folder))
        .filter((f) => f.endsWith(kind.ext))
        .map((f) => f.slice(0, -kind.ext.length))
        .filter((name) => NAME.test(name))
        .sort();
    } catch {
      return [];
    }
  }

  /** Only a file the listing names is served, so no path leads out of the folder. */
  private serve(kind: Kind, file: string): Response {
    const name = file.endsWith(kind.ext) ? file.slice(0, -kind.ext.length) : '';
    if (!this.names(kind).includes(name)) throw notFound('icon');
    return new Response(Bun.file(join(locate(this.dir!)!, kind.folder, name + kind.ext)), {
      headers: {
        'Content-Type': kind.type,
        // The files may be replaced while core runs.
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        // An SVG opened on its own must not run anything as this origin.
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
      },
    });
  }

  list(): IconsResponse {
    return { platforms: this.names(PLATFORMS), tapbacks: this.names(TAPBACKS) };
  }

  /** GET /api/icons/platforms/<name>.svg */
  platform(file: string): Response {
    return this.serve(PLATFORMS, file);
  }

  /** GET /api/icons/tapbacks/<name>.png */
  tapback(file: string): Response {
    return this.serve(TAPBACKS, file);
  }
}
