/**
 * The jump list behind Ctrl+O / Ctrl+I, after vim's. Plain data, no UI.
 *
 * `absorb(incoming, existing)` says when a new entry makes an old one redundant:
 * it returns the entry to keep in place of both, or null to keep both. That is
 * how the caller decides what is "the same place".
 */
export interface JumpList<T> {
  /** A jump point: remember this place, as the newest. */
  push(place: T): void;
  /** Ctrl+O. `here` is where the user is now; from the newest end it is remembered so Ctrl+I can return. */
  back(here: T | null): T | null;
  /** Ctrl+I. */
  forward(here: T | null): T | null;
}

const MAX = 100;

export function jumpList<T>(absorb: (incoming: T, existing: T) => T | null): JumpList<T> {
  let entries: T[] = [];
  /** Index of the entry the user is at; entries.length = at the newest end, on no entry. */
  let at = 0;

  const add = (place: T): void => {
    let keep = place;
    entries = entries.filter((existing) => {
      const merged = absorb(keep, existing);
      if (merged === null) return true;
      keep = merged;
      return false;
    });
    entries.push(keep);
    if (entries.length > MAX) entries.shift();
  };
  /** Standing on an entry that `here` would replace: keep it current. */
  const refresh = (here: T | null): void => {
    const standing = entries[at];
    if (here === null || standing === undefined) return;
    const merged = absorb(here, standing);
    if (merged !== null) entries[at] = merged;
  };

  return {
    push(place) {
      add(place);
      at = entries.length;
    },
    back(here) {
      if (at >= entries.length) {
        if (here) add(here);
        at = here ? entries.length - 1 : entries.length;
      } else refresh(here);
      if (at <= 0) return null;
      at -= 1;
      return entries[at]!;
    },
    forward(here) {
      refresh(here);
      if (at >= entries.length - 1) return null;
      at += 1;
      return entries[at]!;
    },
  };
}
