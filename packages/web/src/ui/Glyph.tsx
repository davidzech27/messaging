/**
 * The app's own glyphs, all drawn here in Instagram's manner (a 2px line with
 * round ends, shapes that fill their box): the search field's two, the info
 * mark, and the tapbacks drawn when the owner's pictures are absent. They take
 * the text colour.
 */

/** A magnifier: the field, at rest. */
export function Lens() {
  return (
    <svg class="glyph lens" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="10.5" cy="10.5" r="8.5" />
      <line x1="16.511" y1="16.511" x2="22" y2="22" />
    </svg>
  );
}

/** A chevron: the way back out of a search. */
export function Back(props: { onBack(): void }) {
  return (
    <svg class="glyph back" viewBox="0 0 24 24" aria-hidden="true" onClick={() => props.onBack()}>
      <polyline points="16.502 3 7.498 12 16.502 21" />
    </svg>
  );
}

/** A pencil over a sheet with its corner open: a new chat. */
export function Compose() {
  return (
    <svg class="glyph" viewBox="0 0 24 24" aria-hidden="true">
      <path d="M11 3.5H6.5a3.5 3.5 0 0 0-3.5 3.5v10.5a3.5 3.5 0 0 0 3.5 3.5H17a3.5 3.5 0 0 0 3.5-3.5V13" />
      <path d="M18.6 2.9a1.77 1.77 0 0 1 2.5 2.5L12.5 14l-3.4.9.9-3.4Z" />
    </svg>
  );
}

/**
 * An i in a ring, in Instagram's manner: a bold serif i (a rounded flag, a wide
 * foot, a full dot) inside a heavy ring. What is kept about whoever is on screen.
 */
export function Info() {
  return (
    <svg class="glyph info-mark" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path class="stem" d="M10.4 10.7h1.55v6.3M10.2 17h3.6" />
      <circle class="dot-mark" cx="11.9" cy="7.7" r="1.4" />
    </svg>
  );
}

/**
 * Heart, thumbs up, thumbs down: filled, as a reaction that has been given is,
 * their corners rounded by a stroke of their own colour. 24 x 24.
 */
const THUMB =
  'M7 20.5H4.5A1.5 1.5 0 0 1 3 19v-6.5A1.5 1.5 0 0 1 4.5 11H7zM8.6 11l3.5-7.1a2.4 2.4 0 0 1 2.6 2.8L14 10h5a2 2 0 0 1 2 2.3l-1.1 6.4a2.2 2.2 0 0 1-2.2 1.8H8.6z';
export const TAPBACK_GLYPHS = {
  heart:
    '<path d="M16.8 3.6c-2.2 0-3.8 1.2-4.8 2.9-1-1.7-2.6-2.9-4.8-2.9A5 5 0 0 0 2 8.8c0 5.6 6.8 9.9 10 11.8 3.2-1.9 10-6.2 10-11.8a5 5 0 0 0-5.2-5.2z"/>',
  like: `<path d="${THUMB}"/>`,
  dislike: `<path transform="rotate(180 12 12)" d="${THUMB}"/>`,
} as const;
