/**
 * HTTP + WebSocket front of the fake: the Beeper surface under `/v1`, the
 * control API under `/__control`, the call log and the fault switches.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server, ServerWebSocket } from 'bun';
import { PNG_SIGNATURE, solidPng } from './png.ts';
import { buildSeed } from './seed.ts';
import { HttpError, World } from './state.ts';
import {
  DEFAULT_CONFIG,
  type BAssetDownloadResponse,
  type BError,
  type BFocusResponse,
  type BInfo,
  type BMessage,
  type Call,
  type Config,
  type DomainEvent,
  type DomainEventType,
  type InboundRequest,
  type SeedName,
  type ServerFrame,
} from './types.ts';

/** How long a send's echo event is given to arrive before the POST response is written. */
const EVENT_LEAD_MS = 30;

interface WsData {
  /** '*' = everything; otherwise the subscribed chat ids. Starts empty. */
  subs: '*' | Set<string>;
  seq: number;
}
type Socket = ServerWebSocket<WsData>;

type Body = Record<string, unknown>;

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const noContent = (): Response => new Response(null, { status: 204 });
const error = (status: number, code: string, message: string): Response => json({ code, message } satisfies BError, status);

function isSeed(v: unknown): v is SeedName {
  return v === 'default' || v === 'empty';
}

export class FakeServer {
  private world!: World;
  private config: Config = { ...DEFAULT_CONFIG };
  private calls: Call[] = [];
  private nextCall = 1;
  private readonly sockets = new Set<Socket>();
  /** Cancels for every outstanding timer (send confirmations, held responses). */
  private readonly timers = new Set<() => void>();
  private server!: Server<WsData>;
  private tmp: string | null = null;
  private seed: SeedName;
  private stopped = false;

  constructor(
    private readonly token: string,
    seed: SeedName,
  ) {
    this.seed = seed;
    this.reseed(seed);
  }

  get port(): number {
    return this.server.port ?? 0;
  }
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  listen(port: number): void {
    this.server = Bun.serve<WsData>({
      hostname: '127.0.0.1',
      port,
      fetch: (req, server) => this.handle(req, server),
      websocket: {
        open: (ws) => {
          this.sockets.add(ws);
          this.sendFrame(ws, { type: 'ready', version: 1, chatIDs: [] });
        },
        message: (ws, data) => this.onSocketMessage(ws, typeof data === 'string' ? data : data.toString('utf8')),
        close: (ws) => {
          this.sockets.delete(ws);
        },
      },
      error: (err) => error(500, 'INTERNAL_ERROR', String(err)),
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.cancelTimers();
    this.closeSockets();
    await this.server.stop(true);
    if (this.tmp) rmSync(this.tmp, { recursive: true, force: true });
  }

  // ───────────────────────── state plumbing ─────────────────────────

  private reseed(seed: SeedName): void {
    this.seed = seed;
    // Events of a world that has been replaced (a send confirming after a reset) go nowhere.
    const world: World = new World(buildSeed(seed, Date.now()), (type, chatID, ids, entries) => {
      if (this.world === world) this.broadcast(type, chatID, ids, entries);
    });
    this.world = world;
  }

  private cancelTimers(): void {
    for (const cancel of [...this.timers]) cancel();
    this.timers.clear();
  }

  /** Resolves true after `ms`, or false early when the fake is reset or stopped. */
  private sleep(ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const cancel = () => {
        clearTimeout(timer);
        this.timers.delete(cancel);
        resolve(false);
      };
      const timer = setTimeout(() => {
        this.timers.delete(cancel);
        resolve(true);
      }, ms);
      this.timers.add(cancel);
    });
  }

  private later(ms: number, fn: () => void): void {
    void this.sleep(ms).then((elapsed) => {
      if (elapsed) fn();
    });
  }

  // ───────────────────────── WebSocket ─────────────────────────

  private sendFrame(ws: Socket, frame: ServerFrame): void {
    ws.send(JSON.stringify(frame));
  }

  private closeSockets(): void {
    for (const ws of [...this.sockets]) ws.close(1001, 'going away');
    this.sockets.clear();
  }

  private broadcast(type: DomainEventType, chatID: string, ids: string[], entries?: BMessage[]): void {
    if (this.config.dropEvents || this.config.down) return;
    const ts = Date.now();
    for (const ws of this.sockets) {
      const { subs } = ws.data;
      if (subs !== '*' && !subs.has(chatID)) continue;
      const frame: DomainEvent = { type, seq: ++ws.data.seq, ts, chatID, ids };
      if (type === 'message.upserted' && entries && !this.config.omitEntries) frame.entries = entries;
      this.sendFrame(ws, frame);
    }
  }

  private onSocketMessage(ws: Socket, raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      this.sendFrame(ws, { type: 'error', code: 'INVALID_PAYLOAD', message: 'frame is not valid JSON' });
      return;
    }
    const m = (typeof msg === 'object' && msg !== null ? msg : {}) as { type?: unknown; requestID?: unknown; chatIDs?: unknown };
    const requestID = typeof m.requestID === 'string' ? { requestID: m.requestID } : {};
    const fail = (message: string) => this.sendFrame(ws, { type: 'error', ...requestID, code: 'INVALID_PAYLOAD', message });
    if (m.type !== 'subscriptions.set') return fail(`unknown frame type ${JSON.stringify(m.type ?? null)}`);
    if (!Array.isArray(m.chatIDs) || !m.chatIDs.every((c): c is string => typeof c === 'string')) {
      return fail('chatIDs must be an array of strings');
    }
    const chatIDs = m.chatIDs as string[];
    if (chatIDs.includes('*') && chatIDs.length > 1) return fail("'*' cannot be combined with chat ids");
    ws.data.subs = chatIDs.includes('*') ? '*' : new Set(chatIDs);
    this.sendFrame(ws, { type: 'subscriptions.updated', ...requestID, chatIDs: [...chatIDs] });
  }

  // ───────────────────────── HTTP entry ─────────────────────────

  private async handle(req: Request, server: Server<WsData>): Promise<Response | undefined> {
    const url = new URL(req.url);
    let segs: string[];
    try {
      segs = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    } catch {
      return error(400, 'INVALID_REQUEST', 'malformed path');
    }
    try {
      if (segs[0] === '__control') return await this.control(req, url, segs.slice(1));
      if (segs[0] === 'v1') return await this.beeper(req, url, segs.slice(1), server);
      return error(404, 'NOT_FOUND', `no route ${url.pathname}`);
    } catch (err) {
      if (err instanceof HttpError) return error(err.status, err.code, err.message);
      return error(500, 'INTERNAL_ERROR', err instanceof Error ? err.message : String(err));
    }
  }

  /** Parse a request body as a JSON object. Empty body = {}. */
  private async readBody(req: Request): Promise<{ raw: unknown; obj: Body | null }> {
    if (req.method === 'GET' || req.method === 'HEAD') return { raw: null, obj: {} };
    const text = await req.text();
    if (text.trim() === '') return { raw: null, obj: {} };
    try {
      const raw: unknown = JSON.parse(text);
      const obj = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Body) : null;
      return { raw, obj };
    } catch {
      return { raw: text, obj: null };
    }
  }

  // ───────────────────────── control API ─────────────────────────

  private async control(req: Request, url: URL, segs: string[]): Promise<Response> {
    const route = `${req.method} /${segs.join('/')}`;
    const { obj } = await this.readBody(req);
    if (obj === null) return error(400, 'INVALID_REQUEST', 'body must be a JSON object');
    switch (route) {
      case 'GET /calls': {
        const mutatingOnly = ['1', 'true'].includes(url.searchParams.get('mutating') ?? '');
        return json({ calls: mutatingOnly ? this.calls.filter((c) => c.mutating) : this.calls });
      }
      case 'POST /calls/clear':
        this.calls = [];
        return json({});
      case 'POST /reset': {
        if (obj.seed !== undefined && !isSeed(obj.seed)) return error(400, 'INVALID_REQUEST', "seed must be 'default' or 'empty'");
        this.cancelTimers();
        this.closeSockets();
        this.reseed(isSeed(obj.seed) ? obj.seed : this.seed);
        this.calls = [];
        this.nextCall = 1;
        this.config = { ...DEFAULT_CONFIG };
        return json({});
      }
      case 'POST /inbound':
        return json(this.world.inbound(obj as unknown as InboundRequest));
      case 'GET /config':
        return json(this.config);
      case 'POST /config': {
        const problem = validateConfigPatch(obj);
        if (problem) return error(400, 'INVALID_REQUEST', problem);
        Object.assign(this.config, obj);
        if (this.config.down) this.closeSockets();
        return json(this.config);
      }
      case 'GET /state':
        return json(this.world.dump());
      case 'POST /ws/disconnect':
        this.closeSockets();
        return json({});
      default:
        return error(404, 'NOT_FOUND', `no control route ${route}`);
    }
  }

  // ───────────────────────── Beeper surface ─────────────────────────

  private async beeper(req: Request, url: URL, segs: string[], server: Server<WsData>): Promise<Response | undefined> {
    const method = req.method;
    const path = `/v1/${segs.join('/')}`;
    const route = `${method} /${segs.join('/')}`;
    const q = url.searchParams;
    const { raw, obj } = await this.readBody(req);

    const query: Record<string, string> = {};
    for (const k of new Set(q.keys())) query[k] = q.getAll(k).join(',');
    const mutating = method !== 'GET' && method !== 'HEAD' && route !== 'POST /assets/download' && route !== 'POST /focus';
    this.calls.push({ n: this.nextCall++, ts: Date.now(), method, path, query, body: raw, mutating });

    if (this.config.down) return error(503, 'SERVICE_UNAVAILABLE', 'fake-beeper is down');

    if (route === 'GET /info') return json(this.info());

    if (req.headers.get('authorization') !== `Bearer ${this.token}`) {
      return error(401, 'UNAUTHORIZED', 'missing or invalid access token');
    }

    if (route === 'GET /ws') {
      const data: WsData = { subs: new Set(), seq: 0 };
      if (server.upgrade(req, { data })) return undefined;
      return error(426, 'UPGRADE_REQUIRED', 'expected a WebSocket upgrade');
    }

    if (obj === null) return error(400, 'INVALID_REQUEST', 'body must be a JSON object');
    const w = this.world;

    // Fixed routes first.
    switch (route) {
      case 'GET /accounts':
        return json(w.accounts);
      case 'GET /chats':
        return json(w.listChats(q));
      case 'GET /chats/search':
        return json(w.searchChats(q));
      case 'GET /messages/search':
        return json(w.searchMessages(q));
      case 'GET /search':
        return json(w.search(q));
      case 'POST /focus':
        return json({ success: true } satisfies BFocusResponse);
      case 'POST /assets/download':
        return json(this.download(obj));
      case 'GET /assets/serve':
        return this.serve(q.get('url'));
    }

    if (segs[0] === 'accounts' && segs.length === 3 && segs[2] === 'contacts' && method === 'GET') return json(w.searchContacts(segs[1]!, q));
    if (route === 'POST /chats') {
      if (this.config.failWrites) throw new HttpError(500, 'INTERNAL_ERROR', 'fake-beeper: failWrites is on');
      return json(w.createChat(obj));
    }

    if (segs[0] === 'accounts' && segs.length === 2 && method === 'GET') {
      const account = w.accounts.find((a) => a.accountID === segs[1]);
      return account ? json(account) : error(404, 'NOT_FOUND', `account ${segs[1]} not found`);
    }

    if (segs[0] === 'chats' && segs.length >= 2) {
      const chatID = segs[1]!;
      const rest = segs.slice(2);
      const sub = `${method} /${rest.join('/')}`;
      const write = <T>(fn: () => T): T => {
        if (this.config.failWrites) throw new HttpError(500, 'INTERNAL_ERROR', 'fake-beeper: failWrites is on');
        return fn();
      };

      if (rest.length === 0) {
        if (method === 'GET') return json(w.getChat(chatID, q));
        if (method === 'PATCH') return json(write(() => w.patchChat(chatID, obj)));
      }
      switch (sub) {
        case 'POST /archive':
          write(() => w.archive(chatID, obj));
          return noContent();
        case 'POST /read':
          return json(write(() => w.markRead(chatID, obj)));
        case 'POST /unread':
          return json(write(() => w.markUnread(chatID, obj)));
        case 'POST /reminders':
          write(() => w.setReminder(chatID, obj));
          return noContent();
        case 'DELETE /reminders':
          write(() => w.clearReminder(chatID));
          return noContent();
        case 'GET /messages':
          return json(w.listMessages(chatID, q));
        case 'POST /messages':
          return this.send(chatID, obj);
      }
      if (rest[0] === 'messages' && rest.length === 2) {
        const messageID = rest[1]!;
        if (method === 'GET') return json(w.getMessage(chatID, messageID));
        if (method === 'PUT') return json(write(() => w.editMessage(chatID, messageID, obj)));
        if (method === 'DELETE') {
          write(() => w.deleteMessage(chatID, messageID, q));
          return noContent();
        }
      }
      if (rest[0] === 'messages' && rest[2] === 'reactions') {
        const messageID = rest[1]!;
        if (method === 'POST' && rest.length === 3) return json(write(() => w.addReaction(chatID, messageID, obj)));
        if (method === 'DELETE' && rest.length === 4) return json(write(() => w.removeReaction(chatID, messageID, rest[3]!)));
      }
    }

    return error(404, 'NOT_FOUND', `no route ${method} ${path}`);
  }

  private async send(chatID: string, body: Body): Promise<Response> {
    const cfg: Readonly<Config> = { ...this.config };
    const pending = this.world.beginSend(chatID, body, cfg);
    const gone = () => error(503, 'SERVICE_UNAVAILABLE', 'fake-beeper was reset while the send was in flight');

    if (cfg.eventBeforeResponse && !pending.echoed) {
      // 'final-only': the one echo there is comes with the confirmation, so the
      // response has to wait for it.
      if (!(await this.sleep(cfg.sendDelayMs))) return gone();
      pending.finalize();
      if (!(await this.sleep(EVENT_LEAD_MS))) return gone();
      return json(pending.response);
    }
    this.later(cfg.sendDelayMs, pending.finalize);
    if (cfg.eventBeforeResponse && !(await this.sleep(EVENT_LEAD_MS))) return gone();
    return json(pending.response);
  }

  private info(): BInfo {
    const base = this.url;
    return {
      app: { bundle_id: 'test.beeper.fake', name: 'fake-beeper', version: '4.2.999-fake' },
      platform: { arch: process.arch, os: process.platform, release: 'fake' },
      server: { base_url: base, hostname: '127.0.0.1', port: this.port, status: 'running', mcp_enabled: false, remote_access: false },
      endpoints: {
        mcp: `${base}/v0/mcp`,
        spec: `${base}/v1/spec`,
        ws_events: `${base.replace(/^http/, 'ws')}/v1/ws`,
        oauth: {
          authorization_endpoint: `${base}/oauth/authorize`,
          introspection_endpoint: `${base}/oauth/introspect`,
          registration_endpoint: `${base}/oauth/register`,
          revocation_endpoint: `${base}/oauth/revoke`,
          token_endpoint: `${base}/oauth/token`,
          userinfo_endpoint: `${base}/oauth/userinfo`,
        },
      },
    };
  }

  // ───────────────────────── assets ─────────────────────────

  private assetBytes(url: string): { bytes: Uint8Array; mime: string; fileName: string } | null {
    const asset = this.world.asset(url);
    if (!asset) return null;
    const bytes = asset.mime === 'image/png' ? solidPng(asset.color) : new TextEncoder().encode(`%PDF-1.4\n% fake-beeper asset ${asset.fileName}\n%%EOF\n`);
    return { bytes, mime: asset.mime, fileName: asset.fileName };
  }

  private download(body: Body): BAssetDownloadResponse {
    if (typeof body.url !== 'string' || body.url === '') throw new HttpError(400, 'INVALID_REQUEST', 'url is required');
    const found = this.assetBytes(body.url);
    if (!found) return { error: `asset ${body.url} not found` };
    this.tmp ??= mkdtempSync(join(tmpdir(), 'fake-beeper-'));
    const file = join(this.tmp, found.fileName);
    writeFileSync(file, found.bytes);
    return { srcURL: `file://${file}` };
  }

  private serve(url: string | null): Response {
    if (!url) throw new HttpError(400, 'INVALID_REQUEST', 'url is required');
    if (url.startsWith('file://') && this.tmp && url.slice('file://'.length).startsWith(`${this.tmp}/`)) {
      const file = Bun.file(url.slice('file://'.length));
      return new Response(file, { headers: BARE });
    }
    const found = this.assetBytes(url);
    if (!found) throw new HttpError(404, 'NOT_FOUND', `asset ${url} not found`);
    return new Response(found.bytes, { headers: { ...BARE, 'content-length': String(found.bytes.length) } });
  }
}

/**
 * Beeper Desktop 4.3 answers /v1/assets/serve with the bytes and no usable type: a client has
 * to tell what it was given from the bytes, or from what the message said about the attachment.
 */
const BARE = { 'content-type': 'application/octet-stream' } as const;

function validateConfigPatch(patch: Body): string | null {
  const bools = ['down', 'dropEvents', 'omitEntries', 'eventBeforeResponse', 'failWrites'] as const;
  for (const [k, v] of Object.entries(patch)) {
    if ((bools as readonly string[]).includes(k)) {
      if (typeof v !== 'boolean') return `${k} must be a boolean`;
    } else if (k === 'echoMode') {
      if (v !== 'final-only' && v !== 'pending-then-final') return "echoMode must be 'final-only' or 'pending-then-final'";
    } else if (k === 'failSends') {
      if (v !== 'none' && v !== 'retriable' && v !== 'permanent') return "failSends must be 'none', 'retriable' or 'permanent'";
    } else if (k === 'sendDelayMs') {
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return 'sendDelayMs must be a non-negative number';
    } else {
      return `unknown config key ${k}`;
    }
  }
  return null;
}

export { PNG_SIGNATURE };
