/**
 * The jump list behind Ctrl+O / Ctrl+I, after vim's. Plain data, no UI.
 *
 * An entry is a place the user was working. There is at most one per chat (a newer
 * one replaces the older), so going back never visits the same chat twice.
 */
export interface JumpList<T extends { chatId: string }> {
  /** A jump motion happened: remember where the user left from. */
  push(from: T): void;
  /** Ctrl+O. `here` is where the user is now; from the tip it is remembered so Ctrl+I can return. */
  back(here: T | null): T | null;
  /** Ctrl+I. */
  forward(here: T | null): T | null;
}

const MAX = 100;

export function jumpList<T extends { chatId: string }>(): JumpList<T> {
  let entries: T[] = [];
  /** Index of the entry the user is at; entries.length = at the tip, on no entry. */
  let at = 0;

  const add = (loc: T): void => {
    entries = entries.filter((e) => e.chatId !== loc.chatId);
    entries.push(loc);
    if (entries.length > MAX) entries.shift();
  };
  /** Standing on an entry for the chat we are still in: keep it current. */
  const refresh = (here: T | null): void => {
    if (here && entries[at]?.chatId === here.chatId) entries[at] = here;
  };

  return {
    push(from) {
      add(from);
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
