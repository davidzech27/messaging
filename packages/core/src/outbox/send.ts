import type { BeeperPort, BMessage } from '../beeper/port.ts';
import type { Logger } from '../log.ts';
import type { MessageRow, Store, Unit } from '../store.ts';
import type { Sync } from '../sync/connector.ts';
import type { Hold, Ingest } from '../sync/ingest.ts';
import { parseTs, sleep } from '../util.ts';
import { MAX_ATTEMPTS } from './drain.ts';
import type { OpRow, Ops } from './ops.ts';
import { plainText } from '../project/rich.ts';

/** How long to keep asking Beeper what became of a pendingMessageID before leaving it to reconcile. */
const RESOLVE_MS = 30_000;
/** An echo may carry a network timestamp slightly before our own clock's send time. */
const ECHO_SKEW_MS = 10_000;

const FAILED = new Set(['FAIL_RETRIABLE', 'FAIL_PERMANENT']);

export interface SenderDeps {
  store: Store;
  ops: Ops;
  port: BeeperPort;
  sync: Sync;
  ingest: Ingest;
  log: Logger;
  retryBaseMs: number;
}

/**
 * Sends one message and makes sure its echo lands on the local row.
 *
 * From the moment the POST starts until the final network id is known, own
 * messages that are new to us in that conversation are parked (see Hold) rather
 * than inserted. So whichever comes first, the POST answer or the echo event,
 * and whether the echo shows up under the pending id, the final id or both,
 * there is never a second row.
 */
export class Sender {
  /** Local ids this process is sending right now. */
  private active = new Set<string>();

  constructor(private deps: SenderDeps) {}

  /** Part of the drainer's claim transaction: the message visibly leaves 'queued'. */
  claim(unit: Unit, op: OpRow, now: number): boolean {
    const row = op.message_id ? this.deps.store.localMessage(op.message_id) : null;
    if (!row || row.local_only || row.delivery !== 'queued') return false;
    this.deps.store.sql
      .query(`UPDATE messages SET delivery = 'sending', error = NULL, send_started_at = COALESCE(send_started_at, ?) WHERE rowid = ?`)
      .run(now, row.rowid);
    unit.touchMessage(row.chat_id, row.id);
    return true;
  }

  async run(op: OpRow): Promise<void> {
    const { store, port, ingest, sync } = this.deps;
    const localId = op.message_id as string;
    const row = store.localMessage(localId);
    if (!row) return;
    const hold = ingest.hold(store.sources(op.chat_id));
    this.active.add(localId);
    try {
      // An earlier attempt got no answer. Before posting again, look whether it arrived after all.
      if (op.attempts > 1) {
        await Promise.all(store.sources(op.chat_id).map((id) => sync.fetchNewest(id))).catch(() => {});
        if (this.adoptParked(op, row, hold)) return;
      }
      let sent: { chatID: string; pendingMessageID: string };
      try {
        sent = await port.sendMessage(op.chat_id, row.text ?? '', this.replyTarget(row));
      } catch (err) {
        this.postFailed(op, row, hold, err);
        return;
      }
      const routeChatId = typeof sent?.chatID === 'string' && sent.chatID ? sent.chatID : op.chat_id;
      const pendingId = sent?.pendingMessageID;
      if (typeof pendingId !== 'string' || pendingId === '') {
        // Accepted, but Beeper gave us nothing to follow it by: fall back to matching the echo by text.
        this.concludeUnresolved(op, localId);
        return;
      }
      store.write((unit) => {
        store.bind(pendingId, routeChatId, localId);
        store.sql.query('UPDATE messages SET pending_id = ?, route_chat_id = ? WHERE id = ? AND is_local = 1').run(pendingId, routeChatId, localId);
        unit.touchMessage(row.chat_id, localId);
      });
      const final = await this.resolve(routeChatId, pendingId, hold);
      if (final) this.conclude(op, localId, final);
      else this.concludeUnresolved(op, localId);
    } finally {
      this.active.delete(localId);
      ingest.release(hold);
      // Whatever was parked is ingested normally now: ids bound to the row fold into it, the rest are other messages.
      if (hold.parked.length > 0) store.write((unit) => ingest.messages(unit, hold.parked));
    }
  }

  private replyTarget(row: MessageRow): string | null {
    if (!row.reply_to) return null;
    if (!row.reply_to.startsWith('local:')) return row.reply_to;
    return this.deps.store.localMessage(row.reply_to)?.remote_id ?? null;
  }

  /** Polls GET message with the pending id until the network has confirmed or refused the send. */
  private async resolve(chatId: string, pendingId: string, hold: Hold): Promise<BMessage | null> {
    const { port, sync } = this.deps;
    const deadline = Date.now() + RESOLVE_MS;
    let delay = 80;
    let unchanged = 0;
    while (Date.now() < deadline) {
      let message: BMessage | null = null;
      try {
        message = await port.getMessage(chatId, pendingId);
      } catch (err) {
        if (sync.failure(err).unreachable) return null;
      }
      if (message && typeof message.id === 'string') {
        message.chatID ??= chatId;
        const status = message.sendStatus?.status;
        if (status === 'SUCCESS' || FAILED.has(status ?? '')) return message;
        // No status at all: a different id means the final message; the same id is taken as final after a few looks.
        if (status === undefined && (message.id !== pendingId || ++unchanged >= 3)) return message;
      }
      // An echo arriving on the stream is a good moment to ask again.
      await Promise.race([sleep(delay), new Promise<void>((wake) => (hold.onArrival = wake))]);
      delay = Math.min(delay * 1.5, 1000);
    }
    return null;
  }

  private conclude(op: OpRow, localId: string, final: BMessage, mayRetry = true): void {
    const { store, ops, ingest } = this.deps;
    store.write((unit) => {
      const row = store.localMessage(localId);
      if (!row) return void ops.done(unit, op, true);
      // Bound either way, so a failed network copy never shows up as a row of its own.
      store.bind(final.id, final.chatID, localId);
      const status = final.sendStatus?.status ?? '';
      if (FAILED.has(status)) {
        const reason = final.sendStatus?.message || 'the network did not accept the message';
        if (status === 'FAIL_RETRIABLE' && mayRetry) this.retryOrFail(unit, op, row, reason);
        else this.fail(unit, op, row, reason);
        return;
      }
      store.sql.query('UPDATE messages SET remote_id = ?, route_chat_id = ? WHERE rowid = ?').run(final.id, final.chatID, row.rowid);
      ingest.attach(unit, store.localMessage(localId) as MessageRow, final);
      ops.done(unit, op, true);
    });
  }

  /** Handed to Beeper, outcome unknown. The row stays 'sending'; adoptEcho or settle() finishes it. */
  private concludeUnresolved(op: OpRow, localId: string): void {
    this.deps.store.write((unit) => this.deps.ops.done(unit, op, true));
    this.deps.log.debug(`send ${localId}: not resolved yet`);
  }

  private postFailed(op: OpRow, row: MessageRow, hold: Hold, err: unknown): void {
    const { store, sync } = this.deps;
    const e = sync.failure(err);
    store.write((unit) => {
      if (e.notProcessed) {
        // Certainly not sent (gate closed, connection refused, Beeper not serving): back in line, attempt not counted.
        store.sql.query(`UPDATE ops SET state = 'queued', attempts = attempts - 1 WHERE id = ?`).run(op.id);
        store.sql.query(`UPDATE messages SET delivery = 'queued', send_started_at = NULL WHERE rowid = ?`).run(row.rowid);
        unit.touchMessage(row.chat_id, row.id);
        return;
      }
      if (e.kind === 'transport') {
        // No answer: it may have been sent. If its echo is already here, it was.
        if (this.adoptParked(op, row, hold, unit)) return;
        return this.retryOrFail(unit, op, row, 'no answer from Beeper');
      }
      const retriable = e.status === 408 || e.status === 429 || (e.status ?? 0) >= 500;
      if (retriable) this.retryOrFail(unit, op, row, e.message);
      else this.fail(unit, op, row, e.message);
    });
  }

  /** At most MAX_ATTEMPTS posts per send, spaced out: heavy automated sending gets accounts suspended. */
  private retryOrFail(unit: Unit, op: OpRow, row: MessageRow, reason: string): void {
    const { store, retryBaseMs } = this.deps;
    const fresh = this.deps.ops.get(op.id);
    if (!fresh || fresh.attempts >= MAX_ATTEMPTS) return this.fail(unit, op, row, reason);
    const at = store.clock.now() + retryBaseMs * 3 ** (fresh.attempts - 1);
    store.sql.query(`UPDATE ops SET state = 'queued', run_at = ?, error = ? WHERE id = ?`).run(at, reason, op.id);
    store.sql
      .query(`UPDATE messages SET delivery = 'queued', send_at = ?, pending_id = NULL, raw = NULL WHERE rowid = ?`)
      .run(at, row.rowid);
    unit.touchMessage(row.chat_id, row.id);
  }

  private fail(unit: Unit, op: OpRow, row: MessageRow, reason: string): void {
    this.deps.ops.finish(unit, op, 'failed', reason);
    this.markFailed(unit, row.id, reason);
  }

  markFailed(unit: Unit, localId: string, reason: string): void {
    const row = this.deps.store.localMessage(localId);
    if (!row) return;
    this.deps.store.sql
      .query(`UPDATE messages SET delivery = 'failed', error = ?, send_at = NULL, pending_id = NULL, raw = NULL WHERE rowid = ?`)
      .run(reason, row.rowid);
    unit.touchMessage(row.chat_id, row.id);
  }

  // ── echo matching without ids ──

  private looksLikeEcho(row: MessageRow, message: BMessage): boolean {
    if (plainText(message.text).trim() !== (row.text ?? '').trim()) return false;
    const ts = parseTs(message.timestamp);
    return ts === 0 || ts >= (row.send_started_at ?? row.ts) - ECHO_SKEW_MS;
  }

  private adopt(unit: Unit, row: MessageRow, message: BMessage): void {
    const { store, ingest } = this.deps;
    store.bind(message.id, message.chatID, row.id);
    store.sql
      .query(`UPDATE messages SET remote_id = ?, route_chat_id = ?, delivery = 'sending', error = NULL WHERE rowid = ?`)
      .run(message.id, message.chatID, row.rowid);
    store.sql
      .query(`UPDATE ops SET state = 'done', done_at = ? WHERE message_id = ? AND kind = 'send' AND state IN ('queued', 'running')`)
      .run(store.clock.now(), row.id);
    ingest.attach(unit, store.localMessage(row.id) as MessageRow, message);
    unit.touchMessage(row.chat_id, row.id);
  }

  /** During a send whose POST got no answer: is the echo among the parked messages? */
  private adoptParked(_op: OpRow, row: MessageRow, hold: Hold, unit?: Unit): boolean {
    const index = hold.parked.findIndex((m) => this.looksLikeEcho(row, m));
    if (index < 0) return false;
    const [message] = hold.parked.splice(index, 1) as [BMessage];
    const fresh = this.deps.store.localMessage(row.id);
    if (!fresh) return false;
    if (unit) this.adopt(unit, fresh, message);
    else this.deps.store.write((u) => this.adopt(u, fresh, message));
    return true;
  }

  /**
   * Ingest hook. A new own message that no binding explains: if one of our sends
   * in this conversation was handed over without us learning its id, this is it.
   */
  adoptEcho(unit: Unit, message: BMessage): boolean {
    const { store } = this.deps;
    const listId = store.listId(message.chatID);
    for (const source of store.sources(listId)) {
      const candidates = store.sql
        .query<MessageRow, [string]>(
          `SELECT rowid, * FROM messages WHERE chat_id = ? AND is_local = 1 AND local_only = 0 AND remote_id IS NULL
             AND send_started_at IS NOT NULL ORDER BY sort_key`,
        )
        .all(source);
      for (const row of candidates) {
        if (this.active.has(row.id) || !this.looksLikeEcho(row, message)) continue;
        this.adopt(unit, row, message);
        return true;
      }
    }
    return false;
  }

  // ── leftovers ──

  /** A send that was in flight when the process stopped. */
  recover(unit: Unit, op: OpRow): void {
    const row = op.message_id ? this.deps.store.localMessage(op.message_id) : null;
    // With a pending id it was handed over; without one we cannot know. Either way never post it again unasked.
    this.deps.ops.done(unit, op, true);
    if (row) unit.touchMessage(row.chat_id, row.id);
  }

  /** After a reconcile: finish sends that were left 'sending' (resolve timed out, or the process restarted mid-send). */
  async settle(): Promise<void> {
    const { store, port, ops, sync } = this.deps;
    const rows = store.sql
      .query<MessageRow, []>(`SELECT rowid, * FROM messages WHERE is_local = 1 AND delivery = 'sending' AND remote_id IS NULL`)
      .all();
    for (const row of rows) {
      const op = ops.sendOp(row.id);
      if (this.active.has(row.id) || !op || op.state === 'running' || op.state === 'queued') continue;
      try {
        if (row.pending_id) {
          const chatId = row.route_chat_id ?? row.chat_id;
          const final = await port.getMessage(chatId, row.pending_id);
          if (final && final.sendStatus?.status !== 'PENDING') {
            final.chatID ??= chatId;
            this.conclude(op, row.id, final, false);
            continue;
          }
        }
        // No id to ask by: had the message arrived, fetching the newest messages lets adoptEcho claim it.
        await Promise.all(store.sources(store.listId(row.chat_id)).map((id) => sync.fetchNewest(id)));
      } catch {
        continue;
      }
      const now = store.localMessage(row.id);
      if (!now || now.delivery !== 'sending' || now.remote_id) continue;
      const age = store.clock.now() - (now.send_started_at ?? now.ts);
      if (!now.pending_id || age > 10 * 60_000) {
        store.write((unit) => this.markFailed(unit, row.id, 'not confirmed by Beeper; check the chat before retrying'));
      }
    }
  }
}
