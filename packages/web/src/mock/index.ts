/**
 * Mock mode (`?mock`): replaces fetch and EventSource for /api/* with MockCore, so
 * the app can be developed and checked without the backend. `window.__mock` drives
 * the other side of the conversation.
 */
import type { ServerEvent } from '@bxs/contract';
import { MockCore } from './core.ts';
import { seed } from './seed.ts';
import './window.ts';

const isApi = (url: URL): boolean => url.origin === location.origin && url.pathname.startsWith('/api/');
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** `variant` is the value of `?mock=`: `empty` starts with nothing in the inbox. */
export function install(variant: string): void {
  const seeded = seed(Date.now());
  const core = new MockCore(variant === 'empty' ? seeded.filter((s) => s.chat.view !== 'inbox') : seeded);
  const requests: Window['__mock']['requests'] = [];
  const streams = new Set<MockEventSource>();
  let down = false;
  let refusal: { status: number; message: string } | null = null;

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (!isApi(url)) return realFetch(input, init);
    // Everything up to here is synchronous, so the log and `failNext` go by the order of issue.
    let body: unknown;
    try {
      body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    } catch {
      body = undefined;
    }
    requests.push({ method: req.method, path: url.pathname, body });
    const refused = req.method === 'GET' ? null : refusal;
    if (refused) refusal = null;

    await later(2);
    if (down) throw new TypeError('Failed to fetch');
    if (req.signal.aborted) throw new DOMException('The user aborted a request.', 'AbortError');
    const isJson = req.headers.get('Content-Type')?.startsWith('application/json') ?? false;
    const reply = refused
      ? { status: refused.status, body: { error: { code: 'internal', message: refused.message } } }
      : core.handle(req.method, url, body, isJson);
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  /** The slice of EventSource the app uses: onmessage, onerror, close. */
  class MockEventSource {
    onmessage: ((e: MessageEvent<string>) => void) | null = null;
    onerror: (() => void) | null = null;
    private unsubscribe: (() => void) | null = null;
    private closed = false;

    constructor(url: URL) {
      streams.add(this);
      // Frames arrive later than the call that caused them, and in order.
      const frame = (ev: ServerEvent): void => {
        const data = JSON.stringify(ev);
        setTimeout(() => !this.closed && this.onmessage?.(new MessageEvent('message', { data })), 1);
      };
      setTimeout(() => {
        if (this.closed) return;
        if (down) this.drop();
        else this.unsubscribe = core.connect(frame, url.searchParams.get('since'));
      }, 1);
    }

    drop(): void {
      this.unsubscribe?.();
      this.onerror?.();
    }

    close(): void {
      this.closed = true;
      this.unsubscribe?.();
      streams.delete(this);
    }
  }

  const RealEventSource = window.EventSource;
  window.EventSource = new Proxy(RealEventSource, {
    construct(target, [url, init]: [string | URL, EventSourceInit?]) {
      const resolved = new URL(url, location.href);
      return isApi(resolved) ? new MockEventSource(resolved) : new target(url, init);
    },
  });

  window.__mock = {
    requests,
    inbound: (chatId, text) => core.inbound(chatId, text),
    notice: (text, level = 'info') => core.notice(text, level),
    failNext: (status = 500, message = 'mock refused this write') => void (refusal = { status, message }),
    down(isDown) {
      down = isDown;
      if (isDown) for (const s of [...streams]) s.drop();
    },
  };
}
