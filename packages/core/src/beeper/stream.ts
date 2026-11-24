import type { Logger } from '../log.ts';
import type { BMessage, BStreamEvent, StreamHandlers } from './port.ts';

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/** Flattens whatever arrives into the events core understands; anything else is dropped. */
export function parseStreamEvent(msg: Record<string, unknown>): BStreamEvent | null {
  const chatID = typeof msg.chatID === 'string' ? msg.chatID : null;
  const entries = Array.isArray(msg.entries) ? (msg.entries.filter((e) => e && typeof e === 'object') as BMessage[]) : [];
  const ids = [...new Set([...strings(msg.ids), ...entries.map((e) => e.id).filter((id) => typeof id === 'string')])];
  switch (msg.type) {
    case 'message.upserted':
      return chatID ? { type: 'message.upserted', chatID, ids, entries } : null;
    case 'message.deleted':
      return chatID ? { type: 'message.deleted', chatID, ids } : null;
    case 'chat.upserted':
    case 'chat.deleted':
      // Whether chat events carry `ids` or only `chatID` is unverified; accept both.
      return { type: msg.type, ids: ids.length > 0 ? ids : chatID ? [chatID] : [] };
    default:
      return null;
  }
}

/**
 * Beeper's experimental WebSocket. Subscribes to every chat and reconnects with
 * backoff until closed. There is no replay after a reconnect, which is why
 * onUp() makes core reconcile over REST.
 */
export function openStream(baseUrl: string, token: string, handlers: StreamHandlers, log: Logger): () => void {
  const url = `${baseUrl.replace(/^http/i, 'ws')}/v1/ws`;
  let socket: WebSocket | null = null;
  let stopped = false;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (stopped) return;
    let up = false;
    let subscribed = false;
    let fallback: ReturnType<typeof setTimeout> | null = null;
    // Bun extension: request headers on the upgrade.
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as unknown as string[]);
    socket = ws;

    const subscribe = () => {
      if (subscribed || ws.readyState !== WebSocket.OPEN) return;
      subscribed = true;
      ws.send(JSON.stringify({ type: 'subscriptions.set', requestID: 'bxs-1', chatIDs: ['*'] }));
      // If the acknowledgement never comes but the socket stays open, events may still flow.
      fallback = setTimeout(markUp, 2000);
    };
    const markUp = () => {
      if (up || ws !== socket || ws.readyState !== WebSocket.OPEN) return;
      up = true;
      failures = 0;
      handlers.onUp();
    };

    ws.onopen = () => {
      // The server normally speaks first ('ready'); do not wait for it forever.
      fallback = setTimeout(subscribe, 1000);
    };
    ws.onmessage = (event) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') return subscribe();
      if (msg.type === 'subscriptions.updated') return markUp();
      if (msg.type === 'error') {
        log.error('beeper stream error:', msg.code, msg.message);
        return ws.close();
      }
      const parsed = parseStreamEvent(msg);
      if (parsed) handlers.onEvent(parsed);
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (fallback) clearTimeout(fallback);
      if (ws !== socket) return;
      socket = null;
      if (up) handlers.onDown();
      if (stopped) return;
      const delay = Math.min(300 * 2 ** failures++, 10_000);
      retry = setTimeout(connect, delay);
    };
  };

  connect();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    const ws = socket;
    socket = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  };
}
