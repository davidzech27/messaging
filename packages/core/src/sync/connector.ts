import type { Status } from '@bxs/contract';
import { type BChat, type BeeperError, type BeeperPort, type BMessage, type BPage, type BStreamEvent, toBeeperError } from '../beeper/port.ts';
import type { Logger } from '../log.ts';
import type { Projector } from '../project/index.ts';
import type { Store } from '../store.ts';
import { errorText, parseTs, pool, remoteSortKey } from '../util.ts';
import type { Ingest } from './ingest.ts';

const CHAT_PAGE = 200;
/** Stop an incremental walk once this many consecutive chats are unchanged. */
const UNCHANGED_RUN = 20;
/** Give up closing a gap after this many message pages; the thread then restarts from its newest run. */
const MAX_CATCHUP_PAGES = 10;
const PREFETCH_CHATS = 30;
const THREAD_REFRESH_MS = 15_000;

export interface SyncDeps {
  store: Store;
  ingest: Ingest;
  projector: Projector;
  port: BeeperPort;
  log: Logger;
  reconcileMs: number;
}

/**
 * The read side of the Beeper connection: health, initial sync, reconcile, lazy
 * thread loading and the live stream. Stream events are only hints; REST
 * reconcile is what makes the mirror correct.
 */
export class Sync {
  beeper: Status['beeper'] = { state: 'connecting', live: false, version: null, error: null };
  sync: Status['sync'] = { state: 'initial', lastReconcileAt: null };
  /** Health or sync state changed (core turns this into a status event). */
  onStatus: () => void = () => {};
  /** Beeper became reachable (the outbox resumes). */
  onConnected: () => void = () => {};
  /** A reconcile pass finished. */
  onReconciled: () => void = () => {};

  private stopped = false;
  private stopStream: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private probing = false;
  private probeFailures = 0;
  private reconciling: Promise<void> | null = null;
  private reconcileAgain: boolean | null = null;
  private inFlight = new Map<string, Promise<void>>();
  private chatRefresh = new Map<string, ReturnType<typeof setTimeout>>();
  private recentSearches: string[] = [];

  constructor(private deps: SyncDeps) {
    if (deps.store.kv('initial_sync_done') === '1') this.sync.state = 'idle';
  }

  start(): void {
    void this.probe();
    this.timer = setInterval(() => {
      if (this.beeper.state === 'connected') void this.reconcile(false);
      else void this.probe();
    }, this.deps.reconcileMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.probeTimer) clearTimeout(this.probeTimer);
    for (const t of this.chatRefresh.values()) clearTimeout(t);
    this.stopStream?.();
  }

  get connected(): boolean {
    return this.beeper.state === 'connected';
  }

  // ── health ──

  private setBeeper(patch: Partial<Status['beeper']>): void {
    const next = { ...this.beeper, ...patch };
    if (JSON.stringify(next) === JSON.stringify(this.beeper)) return;
    this.beeper = next;
    this.onStatus();
  }

  private setSync(patch: Partial<Status['sync']>): void {
    this.sync = { ...this.sync, ...patch };
    this.onStatus();
  }

  /** Checks REST reachability and the token. On success starts the stream (once) and reconciles. */
  async probe(): Promise<void> {
    if (this.probing || this.stopped) return;
    this.probing = true;
    const { port } = this.deps;
    let version = this.beeper.version;
    try {
      version = await port.version();
      const selfIds = await port.selfIds();
      this.probeFailures = 0;
      this.deps.projector.setSelfIds(selfIds);
      const wasConnected = this.connected;
      this.setBeeper({ state: 'connected', version, error: null });
      this.stopStream ??= port.stream({
        onUp: () => {
          this.setBeeper({ live: true });
          void this.reconcile(true);
        },
        onDown: () => {
          this.setBeeper({ live: false });
          void this.probe();
        },
        onEvent: (event) => this.onEvent(event),
      });
      if (!wasConnected) {
        this.onConnected();
        void this.reconcile(true);
      }
    } catch (err) {
      const e = toBeeperError(err);
      const error =
        e.kind === 'no_token' ? e.message
        : e.status === 401 || e.status === 403 ? `Beeper rejected the access token (${e.status})`
        : `Beeper Desktop is unreachable: ${e.message}`;
      this.setBeeper({ state: 'down', version, error });
      if (e.kind !== 'no_token' && !this.stopped) {
        const delay = Math.min(1000 * 2 ** this.probeFailures++, 5000);
        if (this.probeTimer) clearTimeout(this.probeTimer);
        this.probeTimer = setTimeout(() => void this.probe(), delay);
      }
    } finally {
      this.probing = false;
    }
  }

  /** Any caller that saw a Beeper call fail reports it here. */
  failure(err: unknown): BeeperError {
    const e = toBeeperError(err);
    if (e.unreachable && this.connected) {
      this.setBeeper({ state: 'down', error: `Beeper Desktop is unreachable: ${e.message}` });
      void this.probe();
    }
    return e;
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw this.failure(err);
    }
  }

  private once(key: string, fn: () => Promise<void>): Promise<void> {
    const running = this.inFlight.get(key);
    if (running) return running;
    const p = fn().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  // ── chats ──

  /**
   * Walks the chat list newest-first. An incremental pass stops once it reaches
   * chats whose stored state already matches; a full pass sees every chat.
   */
  reconcile(full: boolean): Promise<void> {
    if (this.reconciling) {
      this.reconcileAgain = this.reconcileAgain || full;
      return this.reconciling;
    }
    this.reconciling = this.runReconcile(full)
      .catch((err) => this.deps.log.debug('reconcile failed:', errorText(err)))
      .finally(() => {
        this.reconciling = null;
        const again = this.reconcileAgain;
        this.reconcileAgain = null;
        if (again !== null && this.connected && !this.stopped) void this.reconcile(again);
      });
    return this.reconciling;
  }

  private async runReconcile(full: boolean): Promise<void> {
    const { store, ingest, port } = this.deps;
    const initial = this.sync.state === 'initial';
    if (!initial) this.setSync({ state: 'reconciling' });
    try {
      const seen = new Set<string>();
      const changed = new Set<string>();
      let cursor: string | null = null;
      let sawEverything = false;
      for (let page = 0; page < 1000; page++) {
        const res: BPage<BChat> = await this.call(() => port.listChats(cursor, CHAT_PAGE));
        let unchangedRun = 0;
        store.write((unit) => {
          for (const chat of res.items) {
            if (typeof chat?.id !== 'string') continue;
            seen.add(chat.id);
            const row = store.chat(chat.id);
            if (row && !row.removed && row.list_fp === Bun.hash(JSON.stringify(chat)).toString(36)) unchangedRun++;
            else {
              unchangedRun = 0;
              changed.add(chat.id);
            }
          }
          ingest.chats(unit, res.items, true);
        });
        cursor = res.oldestCursor;
        if (!res.hasMore || !cursor || res.items.length === 0) {
          sawEverything = true;
          break;
        }
        if (!full && !initial && unchangedRun >= UNCHANGED_RUN) break;
      }
      await this.fetchUnknownRelatives();
      if (sawEverything && (full || initial)) await this.verifyUnlisted(seen);
      if (initial) {
        // The first sync also loads the threads the user is most likely to open.
        await this.prefetchRecent().catch(() => {});
        store.setKv('initial_sync_done', '1');
      }

      // Changed chats whose thread we hold: bring the thread up to date as well.
      const sources = new Set<string>();
      for (const id of changed) for (const s of store.sources(store.listId(id))) if (store.chat(s)?.floor_key != null) sources.add(s);
      if (initial) this.setSync({ state: 'idle' });
      await pool([...sources], 4, (id) => this.fetchNewest(id));
      this.setSync({ state: 'idle', lastReconcileAt: store.clock.now() });
    } finally {
      if (this.sync.state === 'reconciling') this.setSync({ state: 'idle' });
    }
    this.onReconciled();
  }

  /** Members a merged chat names, and merged chats a member names, that the list did not give us. */
  private async fetchUnknownRelatives(): Promise<void> {
    const { store } = this.deps;
    const ids = store.sql
      .query<{ id: string }, []>(
        `SELECT member_id AS id FROM merge_members WHERE member_id NOT IN (SELECT id FROM chats)
         UNION SELECT merged_into AS id FROM chats WHERE merged_into IS NOT NULL AND merged_into NOT IN (SELECT id FROM chats)`,
      )
      .all()
      .map((r) => r.id);
    await pool(ids.slice(0, 100), 4, (id) => this.refreshChat(id));
  }

  /** After a complete walk, chats we hold that the list no longer has: ask Beeper about each. */
  private async verifyUnlisted(seen: Set<string>): Promise<void> {
    const ids = this.deps.store.sql
      .query<{ id: string }, []>('SELECT id FROM chats WHERE removed = 0')
      .all()
      .map((r) => r.id)
      .filter((id) => !seen.has(id));
    await pool(ids.slice(0, 100), 4, (id) => this.refreshChat(id));
  }

  async refreshChat(chatId: string): Promise<void> {
    const { store, ingest, port } = this.deps;
    const chat = await this.call(() => port.getChat(chatId));
    store.write((unit) => {
      if (chat) ingest.chats(unit, [chat], false);
      else ingest.removeChat(unit, chatId);
    });
  }

  private scheduleChatRefresh(chatId: string): void {
    if (this.chatRefresh.has(chatId) || this.stopped) return;
    this.chatRefresh.set(
      chatId,
      setTimeout(() => {
        this.chatRefresh.delete(chatId);
        this.refreshChat(chatId)
          .then(() => this.fetchUnknownRelatives())
          .catch(() => {});
      }, 60),
    );
  }

  // ── messages ──

  private async prefetchRecent(): Promise<void> {
    const ids = this.deps.store.sql
      .query<{ id: string }, [number]>('SELECT id FROM chats WHERE proj IS NOT NULL ORDER BY last_activity DESC LIMIT ?')
      .all(PREFETCH_CHATS)
      .map((r) => r.id);
    await pool(ids, 4, (id) => this.ensureThread(id));
  }

  /** Loads the newest messages of every source of a conversation that has never been loaded. */
  async ensureThread(listId: string): Promise<void> {
    const { store } = this.deps;
    const missing = store.sources(listId).filter((s) => store.chat(s)?.floor_key == null && store.members(s).length === 0);
    await Promise.all(missing.map((s) => this.fetchNewest(s)));
  }

  /** Background freshness for a thread the user is looking at (edits and reactions on older messages have no other trigger). */
  refreshThread(listId: string): void {
    if (!this.connected) return;
    const { store } = this.deps;
    const now = store.clock.now();
    for (const s of store.sources(listId)) {
      const row = store.chat(s);
      if (row && row.floor_key != null && now - row.refreshed_at > THREAD_REFRESH_MS) void this.fetchNewest(s).catch(() => {});
    }
  }

  private keyOf(m: BMessage): string {
    return remoteSortKey(parseTs(m.timestamp), m.sortKey, m.id);
  }

  /** Fetches from the newest message back until it meets messages we already hold. */
  fetchNewest(chatId: string): Promise<void> {
    return this.once(`newest:${chatId}`, async () => {
      const { store, ingest, port } = this.deps;
      const before = store.chat(chatId);
      // A merged chat holds no messages of its own.
      if (!before || store.members(chatId).length > 0) return;
      const fetched: BMessage[] = [];
      let cursor: string | null = null;
      let ended = false;
      let overlap = false;
      for (let i = 0; i < MAX_CATCHUP_PAGES; i++) {
        const page = await this.call(() => port.listMessages(chatId, cursor));
        fetched.push(...page.items);
        cursor = page.oldestCursor;
        ended = !page.hasMore || !cursor || page.items.length === 0;
        overlap = before.floor_key !== null && page.items.some((m) => this.held(chatId, m.id, before.floor_key as string));
        if (overlap || ended) break;
      }
      store.write((unit) => {
        ingest.messages(unit, fetched);
        const row = store.chat(chatId);
        if (!row) return;
        const lowest = fetched.map((m) => this.keyOf(m)).sort()[0] ?? '';
        if (row.floor_key === null || !overlap) ingest.setThreadState(row, lowest, cursor, ended);
        else if (lowest < row.floor_key) ingest.setThreadState(row, lowest, cursor, ended);
        else ingest.setThreadState(row, row.floor_key, row.oldest_cursor, row.history_complete === 1);
        unit.touchChat(chatId);
      });
    });
  }

  private held(chatId: string, messageId: string, floorKey: string): boolean {
    const { store } = this.deps;
    if (store.binding(messageId, chatId)) return true;
    const row = store.message(chatId, messageId);
    return row !== null && row.sort_key >= floorKey;
  }

  /** Extends one source's stored history one page further into the past. */
  loadOlder(chatId: string): Promise<void> {
    const { store, ingest, port } = this.deps;
    const row = store.chat(chatId);
    if (!row || row.history_complete || store.members(chatId).length > 0) return Promise.resolve();
    if (row.floor_key === null) return this.fetchNewest(chatId);
    return this.once(`older:${chatId}`, async () => {
      if (!row.oldest_cursor) {
        ingest.setThreadState(row, row.floor_key as string, null, true);
        return;
      }
      const page = await this.call(() => port.listMessages(chatId, row.oldest_cursor));
      store.write((unit) => {
        ingest.messages(unit, page.items);
        const now = store.chat(chatId);
        if (!now) return;
        const lowest = page.items.map((m) => this.keyOf(m)).sort()[0];
        const floor = lowest !== undefined && lowest < (now.floor_key ?? '￿') ? lowest : (now.floor_key as string);
        ingest.setThreadState(now, floor, page.oldestCursor, !page.hasMore || !page.oldestCursor || page.items.length === 0);
      });
    });
  }

  async fetchMessage(chatId: string, messageId: string): Promise<void> {
    const message = await this.call(() => this.deps.port.getMessage(chatId, messageId));
    if (message) this.deps.store.write((unit) => this.deps.ingest.messages(unit, [message]));
  }

  /** Tops the local index up from Beeper's search, in the background. */
  searchRemote(query: string): void {
    if (!this.connected || query.length < 3 || this.recentSearches.includes(query)) return;
    this.recentSearches.push(query);
    if (this.recentSearches.length > 30) this.recentSearches.shift();
    const { store, ingest, port } = this.deps;
    this.call(() => port.searchMessages(query, 20))
      .then((found) => {
        const known = found.filter((m) => typeof m?.chatID === 'string' && store.chat(m.chatID) !== null);
        if (known.length > 0) store.write((unit) => ingest.messages(unit, known));
      })
      .catch(() => {});
  }

  // ── live stream ──

  /**
   * A message event is a hint. Entries are used when complete, the rest is fetched
   * by id, and the chat is fetched alongside so that one commit carries both the
   * message and the chat state that goes with it (unread count, activity).
   */
  private async applyMessageEvent(chatId: string, ids: string[], entries: BMessage[]): Promise<void> {
    const { store, ingest, port } = this.deps;
    const complete = entries.filter((m) => typeof m?.id === 'string' && typeof m.timestamp === 'string');
    for (const m of complete) m.chatID ??= chatId;
    const have = new Set(complete.map((m) => m.id));
    const [chat, fetched] = await Promise.all([
      this.call(() => port.getChat(chatId)).catch(() => null),
      Promise.all(ids.filter((id) => !have.has(id)).map((id) => this.call(() => port.getMessage(chatId, id)).catch(() => null))),
    ]);
    const messages = [...complete, ...fetched.filter((m): m is BMessage => m !== null)];
    store.write((unit) => {
      if (chat) ingest.chats(unit, [chat], false);
      ingest.messages(unit, messages);
    });
    if (chat) void this.fetchUnknownRelatives().catch(() => {});
    else this.scheduleChatRefresh(chatId);
  }

  private onEvent(event: BStreamEvent): void {
    const { store, ingest } = this.deps;
    try {
      switch (event.type) {
        case 'message.upserted':
          void this.applyMessageEvent(event.chatID, event.ids, event.entries);
          break;
        case 'message.deleted':
          store.write((unit) => ingest.deleteMessages(unit, event.chatID, event.ids));
          this.scheduleChatRefresh(event.chatID);
          break;
        case 'chat.upserted':
          for (const id of event.ids) this.scheduleChatRefresh(id);
          break;
        case 'chat.deleted':
          store.write((unit) => {
            for (const id of event.ids) ingest.removeChat(unit, id);
          });
          break;
      }
    } catch (err) {
      this.deps.log.error('stream event failed:', errorText(err));
    }
  }
}
