/**
 * A value that can be read, replaced and watched. All app state lives in cells as
 * plain data: a read right after a write sees the write. The view layer plugs
 * itself in through `trackReads` (ui/reactive.ts), so nothing outside ui/ depends
 * on a UI framework and all of it runs under `bun test`.
 */
export interface Cell<T> {
  get(): T;
  set(value: T): void;
  /** Calls `listener` after every change. Returns the function that stops it. */
  watch(listener: () => void): () => void;
}

let onRead: ((cell: Cell<unknown>) => void) | null = null;

/** Lets the view layer learn of every read, so it can subscribe whatever is reading. */
export function trackReads(hook: (cell: Cell<unknown>) => void): void {
  onRead = hook;
}

export function cell<T>(initial: T): Cell<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  const self: Cell<T> = {
    get() {
      onRead?.(self as Cell<unknown>);
      return value;
    },
    set(next) {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    watch(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return self;
}
