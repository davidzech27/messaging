import type { Mode } from '@bxs/contract';
import type { Gate } from '../gate.ts';
import type { Store, Unit } from '../store.ts';

export type OpKind = 'send' | 'edit' | 'delete' | 'react' | 'archive' | 'read' | 'unread' | 'pin' | 'mute' | 'low';

/**
 * queued    accepted in live, waiting for the drainer (held while mode is dry)
 * running   handed to Beeper, no answer yet
 * done      Beeper accepted it
 * failed    gave up or expired; effect reverted
 * local     accepted in dry: terminal, never sent
 * cancelled withdrawn before it left (undo, superseded, dry-run reset)
 */
export type OpState = 'queued' | 'running' | 'done' | 'failed' | 'local' | 'cancelled';

export interface Payloads {
  send: Record<string, never>;
  edit: { text: string };
  delete: { forEveryone: boolean };
  react: { key: string; add: boolean };
  archive: { archived: boolean };
  /** base = Beeper's unread count when the user read the chat; through = newest network message id then. */
  read: { base: number; through: string | null };
  unread: Record<string, never>;
  pin: { value: boolean };
  mute: { value: boolean };
  low: { value: boolean };
}

export interface OpRow {
  id: number;
  kind: OpKind;
  /** The listed chat the user acted on. Ops of one chat drain strictly in order. */
  chat_id: string;
  /** For message ops: the Beeper chat holding the message row. */
  src_chat_id: string | null;
  message_id: string | null;
  payload: string;
  accepted_mode: Mode;
  state: OpState;
  overlay: number;
  run_at: number;
  attempts: number;
  error: string | null;
  created_at: number;
  done_at: number | null;
}

export function payloadOf<K extends OpKind>(op: OpRow, _kind?: K): Payloads[K] {
  return JSON.parse(op.payload) as Payloads[K];
}

export interface OpSpec<K extends OpKind> {
  kind: K;
  chatId: string;
  srcChatId?: string | null;
  messageId?: string | null;
  payload: Payloads[K];
  runAt?: number;
  /** The target exists only locally, so the op can never be sent whatever the mode. */
  forceLocal?: boolean;
}

/** Ops that a new op of the given kind replaces, provided they have not left the machine. */
const REPLACES: Record<OpKind, OpKind[]> = {
  send: [],
  edit: ['edit'],
  delete: ['delete'],
  react: ['react'],
  archive: ['archive'],
  read: ['read', 'unread'],
  unread: ['unread'],
  pin: ['pin'],
  mute: ['mute'],
  low: ['low'],
};

export class Ops {
  constructor(
    private store: Store,
    private gate: Gate,
  ) {}

  get(id: number): OpRow | null {
    return this.store.sql.query<OpRow, [number]>('SELECT * FROM ops WHERE id = ?').get(id);
  }

  /** Chat-level ops whose effect is currently laid over the mirror, oldest first. */
  chatOverlays(listId: string): OpRow[] {
    return this.store.sql
      .query<OpRow, [string]>('SELECT * FROM ops WHERE chat_id = ? AND overlay = 1 AND message_id IS NULL ORDER BY id')
      .all(listId);
  }

  messageOverlays(srcChatId: string, messageId: string): OpRow[] {
    return this.store.sql
      .query<OpRow, [string, string]>('SELECT * FROM ops WHERE message_id = ? AND src_chat_id = ? AND overlay = 1 ORDER BY id')
      .all(messageId, srcChatId);
  }

  sendOp(messageId: string): OpRow | null {
    return this.store.sql
      .query<OpRow, [string]>(`SELECT * FROM ops WHERE message_id = ? AND kind = 'send' ORDER BY id DESC LIMIT 1`)
      .get(messageId);
  }

  /**
   * Records a write. Layer 1 of the gate lives here: an op accepted while the mode
   * is dry is born in the terminal state 'local' and no code path ever moves it out.
   */
  insert<K extends OpKind>(unit: Unit, spec: OpSpec<K>): OpRow {
    const now = this.store.clock.now();
    const mode: Mode = spec.forceLocal ? 'dry' : this.gate.modeFor(spec.chatId, spec.srcChatId);
    const state: OpState = mode === 'live' ? 'queued' : 'local';
    const row = this.store.sql
      .query<OpRow, [string, string, string | null, string | null, string, string, string, number, number, number]>(
        `INSERT INTO ops (kind, chat_id, src_chat_id, message_id, payload, accepted_mode, state, overlay, run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        spec.kind,
        spec.chatId,
        spec.srcChatId ?? null,
        spec.messageId ?? null,
        JSON.stringify(spec.payload),
        mode,
        state,
        spec.kind === 'send' ? 0 : 1,
        spec.runAt ?? now,
        now,
      ) as OpRow;
    this.touch(unit, row);
    return row;
  }

  /**
   * Accepts a non-send write with undo semantics: earlier ops of the same kind on the
   * same target that never left are withdrawn, and if what Beeper has (or is about to
   * have) already equals what is wanted, nothing new is recorded.
   * `settled` receives the overlays that remain and says whether they already yield the wanted state.
   */
  request<K extends Exclude<OpKind, 'send'>>(unit: Unit, spec: OpSpec<K>, settled: (remaining: OpRow[]) => boolean): OpRow | null {
    const all = spec.messageId
      ? this.messageOverlays(spec.srcChatId ?? spec.chatId, spec.messageId)
      : this.chatOverlays(spec.chatId);
    const remaining: OpRow[] = [];
    for (const op of all) {
      const sameTarget =
        REPLACES[spec.kind].includes(op.kind) &&
        (spec.kind !== 'react' || payloadOf(op, 'react').key === (spec.payload as Payloads['react']).key);
      const neverLeft = op.state === 'local' || (op.state === 'queued' && op.attempts === 0);
      if (sameTarget && neverLeft) this.finish(unit, op, 'cancelled', null);
      else remaining.push(op);
    }
    return settled(remaining) ? null : this.insert(unit, spec);
  }

  /** Moves an op to a state in which it has no effect on what the user sees. */
  finish(unit: Unit, op: OpRow, state: 'failed' | 'cancelled', error: string | null): void {
    this.store.sql
      .query('UPDATE ops SET state = ?, overlay = 0, error = ?, done_at = ? WHERE id = ?')
      .run(state, error, this.store.clock.now(), op.id);
    this.touch(unit, op);
  }

  /** Beeper accepted it. The overlay stays until the mirror shows the effect (or `retire` is set). */
  done(unit: Unit, op: OpRow, retire: boolean): void {
    this.store.sql
      .query(`UPDATE ops SET state = 'done', overlay = ?, error = NULL, done_at = ? WHERE id = ?`)
      .run(retire || op.kind === 'send' ? 0 : 1, this.store.clock.now(), op.id);
    this.touch(unit, op);
  }

  /** Drops the overlay of an op without changing its state: the mirror has caught up, or the op was overtaken. */
  retire(unit: Unit, op: OpRow): void {
    this.store.sql.query('UPDATE ops SET overlay = 0 WHERE id = ?').run(op.id);
    this.touch(unit, op);
  }

  touch(unit: Unit, op: OpRow): void {
    unit.outboxDirty = true;
    if (op.message_id) unit.touchMessage(op.src_chat_id ?? op.chat_id, op.message_id);
    unit.touchChat(op.chat_id);
  }

  /** Withdraws every op on a message that is being removed outright. */
  cancelForMessage(unit: Unit, messageId: string): void {
    const rows = this.store.sql
      .query<OpRow, [string]>(`SELECT * FROM ops WHERE message_id = ? AND state IN ('queued', 'local', 'done')`)
      .all(messageId);
    for (const op of rows) {
      if (op.state === 'done') this.retire(unit, op);
      else this.finish(unit, op, 'cancelled', null);
    }
  }
}
