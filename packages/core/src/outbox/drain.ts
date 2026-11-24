import type { BChat, BeeperError, BeeperPort, BMessage } from '../beeper/port.ts';
import type { Gate } from '../gate.ts';
import type { Logger } from '../log.ts';
import type { MessageRow, Store, Unit } from '../store.ts';
import type { Sync } from '../sync/connector.ts';
import type { Ingest } from '../sync/ingest.ts';
import { errorText, parseJson } from '../util.ts';
import { type OpRow, type Ops, payloadOf } from './ops.ts';
import type { Sender } from './send.ts';

export const MAX_ATTEMPTS = 3;
/** A completed op's overlay yields to the mirror after this long even if the mirror never showed its effect. */
const OVERLAY_TTL_MS = 30_000;
const HOLD_MS = 1000;
const DEFER_MS = 300;

export interface OutboxDeps {
  store: Store;
  ops: Ops;
  gate: Gate;
  port: BeeperPort;
  sync: Sync;
  ingest: Ingest;
  sender: Sender;
  log: Logger;
  expiryMs: number;
  retryBaseMs: number;
}

const VERBS: Record<string, (op: OpRow) => string> = {
  archive: (op) => (payloadOf(op, 'archive').archived ? 'archive' : 'unarchive'),
  read: () => 'mark as read',
  unread: () => 'mark as unread',
  pin: (op) => (payloadOf(op, 'pin').value ? 'pin' : 'unpin'),
  mute: (op) => (payloadOf(op, 'mute').value ? 'mute' : 'unmute'),
  low: () => 'change the priority of',
  edit: () => 'edit a message in',
  delete: () => 'delete a message in',
  react: () => 'react in',
};

type Target = { chatId: string; messageId: string } | 'wait' | 'gone';

/**
 * Hands accepted writes to Beeper. Only ops accepted in live mode ever reach it,
 * and it re-reads the mode from the database right before every network call.
 */
export class Outbox {
  /** Chats with an op in flight; ops of one chat drain one at a time, in order. */
  private busy = new Set<string>();
  /** In-memory "not before" for ops that are held or waiting, so run_at keeps meaning "due since". */
  private notBefore = new Map<number, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Tests turn timers off and call tick() themselves. */
  timers = true;

  constructor(private deps: OutboxDeps) {}

  start(): void {
    this.recover();
    this.kick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  /** Something changed: run a pass as soon as the current call stack unwinds. */
  kick(): void {
    this.schedule(0);
  }

  private schedule(delay: number): void {
    if (!this.timers || this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      try {
        this.tick();
      } catch (err) {
        this.deps.log.error('outbox pass failed:', errorText(err));
      }
    }, Math.max(0, Math.min(delay, 30_000)));
  }

  /** One pass: finish dry sends, expire, retire stale overlays, start what is due. */
  tick(): void {
    const { store, gate, sync } = this.deps;
    const now = store.clock.now();
    store.write((unit) => {
      this.finishLocalSends(unit, now);
      this.expire(unit, now);
      this.retireStale(unit, now);
    });
    if (gate.isOpen() && sync.connected) this.drain(now);
    this.schedule(this.nextWake(now) - now);
  }

  // ── passes ──

  /** Dry sends honour sendAt / undo exactly like live ones, they just end locally. */
  private finishLocalSends(unit: Unit, now: number): void {
    const rows = this.deps.store.sql
      .query<MessageRow, [number]>(
        `SELECT rowid, * FROM messages WHERE is_local = 1 AND local_only = 1 AND delivery = 'queued' AND send_at <= ?`,
      )
      .all(now);
    for (const row of rows) {
      this.deps.store.sql.query(`UPDATE messages SET delivery = 'sent', send_at = NULL WHERE rowid = ?`).run(row.rowid);
      unit.touchMessage(row.chat_id, row.id);
    }
  }

  /** A write still not handed to Beeper `expiryMs` after it was due is given up, never sent late. */
  private expire(unit: Unit, now: number): void {
    const rows = this.deps.store.sql
      .query<OpRow, [number]>(`SELECT * FROM ops WHERE state = 'queued' AND run_at <= ? ORDER BY id`)
      .all(now - this.deps.expiryMs);
    for (const op of rows) this.giveUp(unit, op, 'expired, not sent');
  }

  private retireStale(unit: Unit, now: number): void {
    const rows = this.deps.store.sql
      .query<OpRow, [number]>(`SELECT * FROM ops WHERE state = 'done' AND overlay = 1 AND done_at <= ?`)
      .all(now - OVERLAY_TTL_MS);
    for (const op of rows) this.deps.ops.retire(unit, op);
  }

  private drain(now: number): void {
    const due = this.deps.store.sql
      .query<OpRow, []>(`SELECT * FROM ops WHERE state = 'queued' AND accepted_mode = 'live' ORDER BY id`)
      .all();
    const blocked = new Set<string>();
    for (const op of due) {
      if (this.busy.has(op.chat_id) || blocked.has(op.chat_id)) continue;
      if (op.run_at > now || (this.notBefore.get(op.id) ?? 0) > now) {
        // A scheduled send that has not been tried may be overtaken; anything else keeps its place in line.
        if (!(op.kind === 'send' && op.attempts === 0 && op.run_at > now)) blocked.add(op.chat_id);
        continue;
      }
      this.launch(op);
      blocked.add(op.chat_id);
    }
  }

  private nextWake(now: number): number {
    const { store, expiryMs } = this.deps;
    const one = (sql: string, after: number) => store.sql.query<{ t: number | null }, [number]>(sql).get(after)?.t ?? null;
    const times = [
      one(`SELECT MIN(send_at) AS t FROM messages WHERE is_local = 1 AND local_only = 1 AND delivery = 'queued' AND send_at > ?`, now),
      one(`SELECT MIN(run_at) AS t FROM ops WHERE state = 'queued' AND accepted_mode = 'live' AND run_at > ?`, now),
      one(`SELECT MIN(done_at) + ${OVERLAY_TTL_MS} AS t FROM ops WHERE state = 'done' AND overlay = 1 AND done_at > ?`, now - OVERLAY_TTL_MS),
      one(`SELECT MIN(run_at) + ${expiryMs} AS t FROM ops WHERE state = 'queued' AND run_at > ?`, now - expiryMs),
    ];
    for (const [id, t] of this.notBefore) {
      if (t <= now) this.notBefore.delete(id);
      else times.push(t);
    }
    let next = now + 30_000;
    for (const t of times) if (t !== null && t > now && t < next) next = t;
    // Something already due but not startable (gate closed, Beeper down, lane busy) is picked up by kick().
    return next;
  }

  // ── one op ──

  private launch(op: OpRow): void {
    const { store, ops, gate, sender } = this.deps;
    const now = store.clock.now();
    const claimed = store.write((unit) => {
      const fresh = ops.get(op.id);
      if (!fresh || fresh.state !== 'queued' || fresh.accepted_mode !== 'live') return null;
      // Gate layer 2: the mode as stored at this instant, not as remembered.
      if (!gate.isOpen()) return null;
      if (fresh.kind !== 'send') {
        const target = this.target(fresh);
        if (target === 'gone') {
          ops.finish(unit, fresh, 'cancelled', null);
          return null;
        }
        if (target === 'wait') {
          this.notBefore.set(fresh.id, now + DEFER_MS);
          return null;
        }
      }
      store.sql.query(`UPDATE ops SET state = 'running', attempts = attempts + 1 WHERE id = ?`).run(fresh.id);
      if (fresh.kind === 'send' && !sender.claim(unit, fresh, now)) {
        ops.finish(unit, fresh, 'cancelled', null);
        return null;
      }
      return ops.get(fresh.id);
    });
    if (!claimed) return;
    this.busy.add(claimed.chat_id);
    const work = claimed.kind === 'send' ? sender.run(claimed) : this.perform(claimed);
    work
      .catch((err) => this.deps.log.error(`op ${claimed.id} (${claimed.kind}) crashed:`, errorText(err)))
      .finally(() => {
        this.busy.delete(claimed.chat_id);
        this.kick();
      });
  }

  /** Where a message op goes on the network: the Beeper chat and network id of its message. */
  private target(op: OpRow): Target {
    if (!op.message_id) return { chatId: op.chat_id, messageId: '' };
    const row = this.deps.store.message(op.src_chat_id ?? op.chat_id, op.message_id);
    if (!row) return 'gone';
    if (!row.is_local) return { chatId: row.chat_id, messageId: row.id };
    if (row.remote_id) return { chatId: row.route_chat_id ?? row.chat_id, messageId: row.remote_id };
    // Our own message that the network has not named yet: wait for the send to finish.
    return row.delivery === 'queued' || row.delivery === 'sending' ? 'wait' : 'gone';
  }

  private async perform(op: OpRow): Promise<void> {
    const { store, ops, port, ingest, sync } = this.deps;
    let chat: BChat | null = null;
    let message: BMessage | null = null;
    try {
      const target = this.target(op) as { chatId: string; messageId: string };
      const { chatId, messageId } = target;
      switch (op.kind) {
        case 'archive':
          await port.archiveChat(chatId, payloadOf(op, 'archive').archived);
          break;
        case 'read':
          chat = await port.markRead(chatId, payloadOf(op, 'read').through);
          break;
        case 'unread':
          chat = await port.markUnread(chatId);
          break;
        case 'pin':
          chat = await port.updateChat(chatId, { isPinned: payloadOf(op, 'pin').value });
          break;
        case 'mute':
          chat = await port.updateChat(chatId, { isMuted: payloadOf(op, 'mute').value });
          break;
        case 'low':
          chat = await port.updateChat(chatId, { isLowPriority: payloadOf(op, 'low').value });
          break;
        case 'edit':
          message = await port.editMessage(chatId, messageId, payloadOf(op, 'edit').text);
          break;
        case 'delete':
          await port.deleteMessage(chatId, messageId, payloadOf(op, 'delete').forEveryone);
          break;
        case 'react': {
          const { key, add } = payloadOf(op, 'react');
          if (add) await port.addReaction(chatId, messageId, key);
          else await port.removeReaction(chatId, messageId, key);
          break;
        }
      }
      store.write((unit) => {
        // An answer that carries the updated object is Beeper's own state after the write: the overlay can go at once.
        if (chat && chat.id === chatId) ingest.chats(unit, [chat], false);
        if (message && message.id === messageId) ingest.messages(unit, [message]);
        ops.done(unit, op, (chat?.id === chatId && store.members(chatId).length === 0) || message?.id === messageId);
      });
      // Otherwise let the mirror catch up now rather than at the next reconcile.
      if (op.message_id) void sync.fetchMessage(chatId, messageId).catch(() => {});
      else for (const id of store.sources(op.chat_id)) void sync.refreshChat(id).catch(() => {});
    } catch (err) {
      this.failed(op, sync.failure(err));
    }
  }

  private failed(op: OpRow, err: BeeperError): void {
    const { store, retryBaseMs } = this.deps;
    const now = store.clock.now();
    store.write((unit) => {
      const fresh = this.deps.ops.get(op.id);
      if (!fresh || fresh.state !== 'running') return;
      if (err.notProcessed || err.kind === 'transport') {
        // Beeper is not serving (or the gate closed under us). These writes are idempotent: hold, do not count.
        store.sql.query(`UPDATE ops SET state = 'queued', attempts = attempts - 1 WHERE id = ?`).run(op.id);
        this.notBefore.set(op.id, now + HOLD_MS);
      } else if ((err.status === 408 || err.status === 429) && fresh.attempts < MAX_ATTEMPTS) {
        store.sql.query(`UPDATE ops SET state = 'queued', error = ? WHERE id = ?`).run(err.message, op.id);
        this.notBefore.set(op.id, now + retryBaseMs * 3 ** (fresh.attempts - 1));
      } else this.giveUp(unit, fresh, err.message);
    });
  }

  /** Permanent failure or expiry: the effect is reverted and the user is told. A send becomes 'failed' instead. */
  giveUp(unit: Unit, op: OpRow, reason: string): void {
    const { store, ops } = this.deps;
    ops.finish(unit, op, 'failed', reason);
    if (op.kind === 'send') {
      if (op.message_id) this.deps.sender.markFailed(unit, op.message_id, reason);
      return;
    }
    const title = parseJson<{ title?: string }>(store.chat(op.chat_id)?.proj)?.title || 'chat';
    const verb = VERBS[op.kind]?.(op) ?? op.kind;
    unit.notice('error', `Couldn't ${verb} ${title}: ${reason}`, op.chat_id, op.message_id);
  }

  /** After a restart nothing is in flight any more. */
  private recover(): void {
    const { store } = this.deps;
    store.write((unit) => {
      const rows = store.sql.query<OpRow, []>(`SELECT * FROM ops WHERE state = 'running'`).all();
      for (const op of rows) {
        if (op.kind === 'send') this.deps.sender.recover(unit, op);
        // Non-send writes are idempotent: simply try again.
        else store.sql.query(`UPDATE ops SET state = 'queued' WHERE id = ?`).run(op.id);
      }
    });
  }
}
