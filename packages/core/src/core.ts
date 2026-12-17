import { People } from './people.ts';
import { Contacts } from './contacts.ts';
import { NewChats } from './newchat.ts';
import { CONTRACT_VERSION, type Mode, type Settings, type SettingsPatch, type Status } from '@bxs/contract';
import { type BeeperPort, noTokenPort } from './beeper/port.ts';
import { sdkPort } from './beeper/sdk.ts';
import type { Config } from './config.ts';
import { openDb } from './db.ts';
import { Gate } from './gate.ts';
import { type Logger, createLogger } from './log.ts';
import { Messages } from './messages.ts';
import { Outbox } from './outbox/drain.ts';
import { type OpRow, Ops } from './outbox/ops.ts';
import { Sender } from './outbox/send.ts';
import { Projector } from './project/index.ts';
import { Search } from './search.ts';
import { type MessageRow, Store, type Unit } from './store.ts';
import { Sync } from './sync/connector.ts';
import { Ingest } from './sync/ingest.ts';
import { Threads } from './threads.ts';
import { Triage } from './triage.ts';
import { ApiError, type Clock, bad, systemClock } from './util.ts';

export interface CoreOptions {
  config: Config;
  /** Tests pass a stub; production builds the SDK-backed port from config. */
  port?: BeeperPort;
  clock?: Clock;
  log?: Logger;
  /** Milliseconds before the second send attempt; the third waits three times as long. */
  retryBaseMs?: number;
}

const DEFAULT_UNDO_MS = 0;
const MAX_UNDO_MS = 60_000;

/** Everything except HTTP: the store, the Beeper connection, the outbox, and the operations the routes call. */
/** Bump whenever the shape of a projected Chat or Message changes. */
const PROJECTION_SHAPE = '13';

export class Core {
  readonly store: Store;
  readonly gate: Gate;
  readonly ops: Ops;
  readonly projector: Projector;
  readonly ingest: Ingest;
  readonly sync: Sync;
  readonly sender: Sender;
  readonly outbox: Outbox;
  readonly triage: Triage;
  readonly people: People;
  readonly contacts: Contacts;
  readonly newChats: NewChats;
  readonly messages: Messages;
  readonly threads: Threads;
  readonly search: Search;
  readonly port: BeeperPort;
  readonly log: Logger;
  private lastStatus = '';

  constructor(readonly options: CoreOptions) {
    const { config } = options;
    const clock = options.clock ?? systemClock;
    const log = (this.log = options.log ?? createLogger(config.logLevel));
    const db = openDb(config.dbPath);
    const store = (this.store = new Store(db, clock));
    const gate = (this.gate = new Gate(db.sql, config.forceDry, config.liveChats));
    const port = (this.port =
      options.port ??
      (config.beeperToken ? sdkPort({ baseUrl: config.beeperBaseUrl, token: config.beeperToken, gate, log }) : noTokenPort()));
    const retryBaseMs = options.retryBaseMs ?? 800;

    const ops = (this.ops = new Ops(store, gate));
    const projector = (this.projector = new Projector(store, ops));
    const ingest = (this.ingest = new Ingest(store));
    const sync = (this.sync = new Sync({ store, ingest, projector, port, log, reconcileMs: config.reconcileMs }));
    const sender = (this.sender = new Sender({ store, ops, port, sync, ingest, log, retryBaseMs }));
    const outbox = (this.outbox = new Outbox({
      store, ops, gate, port, sync, ingest, sender, log, expiryMs: config.sendExpiryMs, retryBaseMs,
    }));
    this.triage = new Triage(store, ops);
    this.people = new People(store);
    this.contacts = new Contacts(port, store, clock);
    this.messages = new Messages(store, ops, gate, projector.isSelf, () => this.settings().undoSendMs);
    this.threads = new Threads(store, sync);
    this.search = new Search(store, sync);
    this.newChats = new NewChats(port, store, gate, ingest, this.messages, projector);

    ingest.hooks = { isSelf: projector.isSelf, adoptEcho: (unit, message) => sender.adoptEcho(unit, message) };
    store.finalizer = (unit) => this.finalize(unit);
    sync.onStatus = () => this.flushStatus();
    sync.onConnected = () => outbox.kick();
    sync.onReconciled = () => void sender.settle().catch(() => {});
    this.reprojectIfShapeChanged();
  }

  /**
   * The cached Chat and Message objects are stored as JSON. When the contract gains
   * a field, an existing database still holds the old shape: rebuild them all, once.
   */
  private reprojectIfShapeChanged(): void {
    const { store } = this;
    if (store.kv('proj_shape') === PROJECTION_SHAPE) return;
    store.write((unit) => {
      for (const m of store.sql.query<{ chat_id: string; id: string }, []>('SELECT chat_id, id FROM messages').all()) {
        unit.touchMessage(m.chat_id, m.id);
      }
      for (const c of store.sql.query<{ id: string }, []>('SELECT id FROM chats').all()) unit.touchChat(c.id);
      store.setKv('proj_shape', PROJECTION_SHAPE);
    });
  }

  /**
   * Runs inside every transaction just before COMMIT: project what was touched
   * (messages before chats), apply the back-to-inbox rule, then queue notices
   * and a status event if the status changed.
   */
  private finalize(unit: Unit): void {
    this.projector.messages(unit);
    this.triage.returnToInbox(unit);
    this.projector.messages(unit);
    this.projector.chats(unit);
    for (const notice of unit.notices) unit.events.push({ type: 'notice', seq: this.store.nextSeq(), notice });
    const status = this.status();
    const json = JSON.stringify({ ...status, seq: 0 });
    if (json !== this.lastStatus) {
      const seq = this.store.nextSeq();
      unit.events.push({ type: 'status', seq, status: { ...status, seq } });
      unit.afterCommit.push(() => (this.lastStatus = json));
    }
    if (unit.outboxDirty) unit.afterCommit.push(() => this.outbox.kick());
  }

  private flushStatus(): void {
    this.store.write(() => {});
  }

  start(): void {
    this.lastStatus = JSON.stringify({ ...this.status(), seq: 0 });
    this.outbox.start();
    this.sync.start();
  }

  stop(): void {
    this.sync.stop();
    this.outbox.stop();
  }

  // ── status, mode, settings ──

  settings(): Settings {
    const stored = this.store.kv('undoSendMs');
    const undo = stored === null ? DEFAULT_UNDO_MS : Number(stored);
    return { undoSendMs: Number.isFinite(undo) && undo >= 0 && undo <= MAX_UNDO_MS ? undo : DEFAULT_UNDO_MS };
  }

  status(): Status {
    const { store } = this;
    const count = (sql: string) => store.sql.query<{ n: number }, []>(sql).get()?.n ?? 0;
    return {
      contract: CONTRACT_VERSION,
      mode: this.gate.mode(),
      modeLocked: this.gate.locked,
      liveChats: this.gate.liveChats === null ? null : [...this.gate.liveChats],
      beeper: { ...this.sync.beeper },
      sync: { ...this.sync.sync },
      pending: {
        queued: count(`SELECT COUNT(*) AS n FROM ops WHERE state IN ('queued', 'running')`),
        failed: count(`SELECT COUNT(*) AS n FROM messages WHERE is_local = 1 AND delivery = 'failed'`),
      },
      dryRun: {
        messages: count('SELECT COUNT(*) AS n FROM messages WHERE is_local = 1 AND local_only = 1'),
        changes: count(`SELECT COUNT(*) AS n FROM ops WHERE state = 'local' AND overlay = 1`),
      },
      settings: this.settings(),
      seq: store.seq,
      epoch: store.events.epoch,
    };
  }

  setMode(body: { mode?: unknown }): Status {
    const mode = body?.mode;
    if (mode !== 'dry' && mode !== 'live') throw bad(`mode must be 'dry' or 'live'`);
    if (this.gate.locked) throw new ApiError('mode_locked', 'dry mode is forced by BXS_FORCE_DRY');
    // Switching never converts anything: local ops stay local, queued live ops are held or resume.
    this.store.write((unit) => {
      this.gate.setMode(mode as Mode);
      unit.outboxDirty = true;
    });
    return this.status();
  }

  patchSettings(body: SettingsPatch): Status {
    if (body.undoSendMs !== undefined) {
      const v = body.undoSendMs;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_UNDO_MS) throw bad(`undoSendMs must be an integer from 0 to ${MAX_UNDO_MS}`);
      this.store.write(() => this.store.setKv('undoSendMs', String(v)));
    }
    return this.status();
  }

  /** Discards every local-only message and reverts every local-only change. Held live ops are untouched. */
  resetDryRun(): Status {
    const { store, ops } = this;
    store.write((unit) => {
      const rows = store.sql
        .query<MessageRow, []>('SELECT rowid, * FROM messages WHERE is_local = 1 AND local_only = 1')
        .all();
      for (const row of rows) this.messages.discard(unit, row);
      for (const op of store.sql.query<OpRow, []>(`SELECT * FROM ops WHERE state = 'local' AND overlay = 1`).all()) {
        ops.finish(unit, op, 'cancelled', null);
      }
    });
    return this.status();
  }
}
