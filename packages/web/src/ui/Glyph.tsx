/** The two glyphs of the search field, in Instagram's shapes. They take the text colour. */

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
