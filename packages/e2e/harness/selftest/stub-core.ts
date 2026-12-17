/**
 * NOT core. A few dozen lines that speak just enough of the process interface
 * and wire format for the harness to be tested on its own: the listening line,
 * /api/status, an SSE stream with awkward chunking, and a few deliberately
 * wrong answers the harness must notice.
 */
const port = Number(process.env.BXS_PORT);
const behaviour = process.env.STUB_BEHAVIOUR ?? 'ok';

if (behaviour === 'crash') {
  console.error('stub: refusing to start (simulated crash)');
  process.exit(3);
}

const epoch = 'stubepoch';
let seq = 0;
const status = () => ({
  contract: 1,
  mode: 'dry',
  modeLocked: false,
  liveChats: null,
  beeper: { state: 'down', live: false, version: null, error: 'stub: no Beeper' },
  sync: { state: 'initial', lastReconcileAt: null },
  pending: { queued: 0, failed: 0 },
  dryRun: { messages: 0, changes: 0 },
  settings: { undoSendMs: 0 },
  seq,
  epoch,
});
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const encoder = new TextEncoder();
const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
function emit(event: Record<string, unknown>): void {
  const frame = `id: ${epoch}.${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
  // Split every frame in two chunks, mid-line, to exercise the reader's buffering.
  const cut = Math.floor(frame.length / 2);
  for (const c of clients) {
    c.enqueue(encoder.encode(frame.slice(0, cut)));
    c.enqueue(encoder.encode(frame.slice(cut)));
  }
}

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/api/status') return json(status());
    if (url.pathname === '/api/echo-host') return json({ host: req.headers.get('host'), contentType: req.headers.get('content-type'), body: await req.text() });
    if (url.pathname === '/api/cors') return json(status(), 200, { 'access-control-allow-origin': '*' });
    if (url.pathname === '/api/bad-status') return json({ ...status(), mode: 'wet', extra: 1 });
    if (url.pathname === '/api/plain-error') return new Response('nope', { status: 500 });
    if (url.pathname === '/api/poke') {
      emit({ type: 'notice', seq: ++seq, notice: { level: 'info', text: `poke ${seq}`, chatId: null, messageId: null } });
      return json({ ok: true });
    }
    if (url.pathname === '/api/poke-bad') {
      emit({ type: 'message.upserted', seq: ++seq, message: { id: 'm1', chatId: 'c1' } });
      return json({ ok: true });
    }
    if (url.pathname === '/api/events') {
      let self: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          self = controller;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'hello', status: status() })}\n\n: hb\n\n`));
          clients.add(controller);
        },
        cancel() {
          clients.delete(self);
        },
      });
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
    }
    return json({ error: { code: 'not_found', message: 'stub' } }, 404);
  },
});

if (behaviour !== 'silent') console.log(`bxs listening http://127.0.0.1:${server.port}`);

const heartbeat = setInterval(() => {
  for (const c of clients) c.enqueue(encoder.encode(': hb\n\n'));
}, 100);

if (behaviour !== 'stubborn') {
  const shutdown = () => {
    clearInterval(heartbeat);
    void server.stop(true).then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
} else {
  // Ignores polite signals: the harness must fall back to SIGKILL.
  process.on('SIGTERM', () => {});
  process.on('SIGINT', () => {});
}
