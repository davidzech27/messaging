/** What mock mode puts on `window`. Its own file so scripts can share the type. */
declare global {
  interface Window {
    __mock: {
      /** Every /api request the app has made, oldest first, for checking what a gesture sends. */
      requests: Array<{ method: string; path: string; body: unknown }>;
      /** A message arrives from the other person in this chat. */
      inbound(chatId: string, text: string): void;
      /** Core emits a notice. */
      notice(text: string, level?: 'error' | 'info'): void;
      /** The next write is refused with this error. */
      failNext(status?: number, message?: string): void;
      /** true: core stops answering and the stream drops. false: it is back. */
      down(isDown: boolean): void;
    };
  }
}

export {};
