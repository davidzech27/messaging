import { type Message, type SendMessageRequest, localMessageId, sameReaction } from '@bxs/contract';
import type { BChat, BMessage } from './beeper/port.ts';
import type { Gate } from './gate.ts';
import { type Ops, payloadOf } from './outbox/ops.ts';
import { canOf, spanText } from './project/chat.ts';
import { readChat, readMessage } from './project/index.ts';
import type { MessageBody } from './project/message.ts';
import { plainText } from './project/rich.ts';
import type { ChatRow, MessageRow, Store, Unit } from './store.ts';
import { ApiError, bad, localSortKey, notFound, parseJson } from './util.ts';

const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TEXT = 20_000;

function checkText(text: unknown): string {
  if (typeof text !== 'string') throw bad('text must be a string');
  if (text.trim() === '') throw bad('text is empty');
  if (text.length > MAX_TEXT) throw bad(`text is longer than ${MAX_TEXT} characters`);
  return text;
}

const unsupported = (what: string) => new ApiError('unsupported', what);

/** Message-level writes. Each validates, commits the effect locally and records an outbox op; none waits on Beeper. */
export class Messages {
  constructor(
    private store: Store,
    private ops: Ops,
    private gate: Gate,
    private isSelf: (id: string) => boolean,
    private getUndoMs: () => number,
  ) {}

  private find(chat: ChatRow, messageId: string): MessageRow {
    const row = this.store.threadMessage(chat.id, messageId);
    if (!row || row.proj === null) throw notFound('message');
    return row;
  }

  /** What the Beeper chat holding this message allows (members of a merged chat can differ). */
  private canIn(row: MessageRow) {
    const source = this.store.chat(row.route_chat_id ?? row.chat_id) ?? this.store.chat(row.chat_id);
    const raw = parseJson<BChat>(source?.raw);
    return canOf(raw, raw?.isReadOnly === true);
  }

  /** Changes to a message that exists only here can never be sent, whatever the mode. */
  private localOnly(row: MessageRow): boolean {
    return row.is_local === 1 && row.local_only === 1;
  }

  private result(row: MessageRow): Message {
    return readMessage(this.store.message(row.chat_id, row.id) as MessageRow);
  }

  // ── send ──

  send(chat: ChatRow, body: SendMessageRequest): { message: Message; created: boolean } {
    const { store } = this;
    if (typeof body.clientId !== 'string' || !CLIENT_ID.test(body.clientId)) throw bad('clientId must be 8-64 characters of [A-Za-z0-9_-]');
    const id = localMessageId(body.clientId);
    const existing = store.localMessage(id);
    if (existing) return { message: readMessage(existing), created: false };
    if (store.sql.query('SELECT 1 FROM client_ids WHERE client_id = ?').get(body.clientId)) {
      // The message was sent-and-cancelled or discarded. Re-creating it from a stale retry would undo the undo.
      throw new ApiError('conflict', 'this clientId was already used for a message that has since been removed');
    }
    const text = checkText(body.text);
    const replyToId = body.replyToId ?? null;
    if (replyToId !== null && typeof replyToId !== 'string') throw bad('replyToId must be a string or null');
    if (body.sendAt != null && (typeof body.sendAt !== 'number' || !Number.isFinite(body.sendAt))) throw bad('sendAt must be a time in ms or null');
    const can = readChat(chat).can;
    if (!can.send) throw unsupported('this chat cannot be sent to');
    if (replyToId !== null && !can.reply) throw unsupported('this chat does not support replies');

    const now = store.clock.now();
    const sendAt = body.sendAt != null ? Math.max(now, Math.floor(body.sendAt)) : now + this.getUndoMs();
    store.write((unit) => {
      const dry = this.gate.modeFor(chat.id) !== 'live';
      store.sql.query('INSERT INTO client_ids (client_id, chat_id, created_at) VALUES (?, ?, ?)').run(body.clientId, chat.id, now);
      store.sql
        .query(
          `INSERT INTO messages (chat_id, id, is_local, ts, sort_key, is_me, reply_to, text, delivery, send_at, local_only)
           VALUES (?, ?, 1, ?, ?, 1, ?, ?, 'queued', ?, ?)`,
        )
        .run(chat.id, id, now, localSortKey(now, body.clientId), replyToId, text, sendAt, dry ? 1 : 0);
      // In dry mode this op is born terminal; the message row alone carries the queued -> sent timing.
      this.ops.insert(unit, { kind: 'send', chatId: chat.id, srcChatId: chat.id, messageId: id, payload: {}, runAt: sendAt });
      unit.touchMessage(chat.id, id);
    });
    return { message: readMessage(store.localMessage(id) as MessageRow), created: true };
  }

  retry(chat: ChatRow, messageId: string): Message {
    const row = this.find(chat, messageId);
    if (!row.is_local || row.delivery !== 'failed') throw new ApiError('conflict', 'only a failed message can be retried');
    const { store } = this;
    const now = store.clock.now();
    store.write((unit) => {
      const dry = this.gate.modeFor(chat.id, row.chat_id) !== 'live';
      store.sql
        .query(
          `UPDATE messages SET delivery = 'queued', send_at = ?, error = NULL, local_only = ?, raw = NULL, pending_id = NULL,
             remote_id = NULL, send_started_at = NULL WHERE rowid = ?`,
        )
        .run(now, dry ? 1 : 0, row.rowid);
      this.ops.insert(unit, { kind: 'send', chatId: chat.id, srcChatId: row.chat_id, messageId: row.id, payload: {}, runAt: now });
      unit.touchMessage(row.chat_id, row.id);
    });
    return this.result(row);
  }

  // ── edit ──

  edit(chat: ChatRow, messageId: string, body: { text?: unknown }): Message {
    const row = this.find(chat, messageId);
    const text = checkText(body?.text);
    const current = parseJson<MessageBody>(row.proj) as MessageBody;
    if (!current.sender.isMe) throw unsupported('only your own messages can be edited');
    if (current.deleted) throw unsupported('a deleted message cannot be edited');
    if (current.attachments.length > 0) throw unsupported('messages with attachments cannot be edited');
    const { store } = this;
    if (row.is_local && (row.delivery === 'queued' || row.delivery === 'failed')) {
      // Not handed to Beeper yet: this simply changes what will be sent.
      store.write((unit) => {
        store.sql.query('UPDATE messages SET text = ? WHERE rowid = ?').run(text, row.rowid);
        unit.touchMessage(row.chat_id, row.id);
      });
      return this.result(row);
    }
    if (!this.canIn(row).edit) throw unsupported('this chat does not support editing');
    const mirror = parseJson<BMessage>(row.raw);
    const mirrorText = mirror ? plainText(mirror.text) : (row.text ?? '');
    store.write((unit) => {
      this.ops.request(
        unit,
        { kind: 'edit', chatId: chat.id, srcChatId: row.chat_id, messageId: row.id, payload: { text }, forceLocal: this.localOnly(row) },
        (remaining) => {
          let effective = mirrorText;
          for (const op of remaining) if (op.kind === 'edit') effective = payloadOf(op, 'edit').text;
          return effective === text;
        },
      );
      unit.touchMessage(row.chat_id, row.id);
    });
    return this.result(row);
  }

  // ── delete ──

  /** null = the message was removed outright (it had not left): answer 204. */
  remove(chat: ChatRow, messageId: string): Message | null {
    const row = this.find(chat, messageId);
    const { store } = this;
    if (row.is_local && (row.delivery === 'queued' || row.delivery === 'failed')) {
      store.write((unit) => this.discard(unit, row));
      return null;
    }
    if (row.is_local && row.delivery === 'sending') throw new ApiError('conflict', 'the message is being sent and can no longer be cancelled');
    const can = this.canIn(row);
    if (!can.delete) throw unsupported('this chat does not support deleting messages');
    // Past the network's window an unsend can only fail, and by then the message has long been read. Say so instead of trying.
    if (row.is_me === 1 && !this.localOnly(row) && can.deleteWithin !== null && store.clock.now() - row.ts > can.deleteWithin) {
      throw unsupported(`a message here can only be unsent within ${spanText(can.deleteWithin)} of sending it`);
    }
    const mirrorDeleted = parseJson<BMessage>(row.raw)?.isDeleted === true;
    store.write((unit) => {
      this.ops.request(
        unit,
        {
          kind: 'delete', chatId: chat.id, srcChatId: row.chat_id, messageId: row.id,
          // For everyone when it is the user's own message, otherwise only for the user.
          payload: { forEveryone: row.is_me === 1 }, forceLocal: this.localOnly(row),
        },
        (remaining) => mirrorDeleted || remaining.some((op) => op.kind === 'delete'),
      );
      unit.touchMessage(row.chat_id, row.id);
    });
    return this.result(row);
  }

  /** Hard removal of a local row. Its bindings stay, so a network copy of an abandoned attempt never resurfaces. */
  discard(unit: Unit, row: MessageRow): void {
    const { store } = this;
    this.ops.cancelForMessage(unit, row.id);
    if (store.fts) store.sql.query('DELETE FROM msg_fts WHERE rowid = ?').run(row.rowid);
    store.sql.query('DELETE FROM messages WHERE rowid = ?').run(row.rowid);
    const listId = store.listId(row.chat_id);
    unit.events.push({ type: 'message.removed', seq: store.nextSeq(), chatId: listId, messageId: row.id });
    unit.touchChat(row.chat_id);
  }

  // ── reactions ──

  react(chat: ChatRow, messageId: string, asked: string, add: boolean): Message {
    const row = this.find(chat, messageId);
    if (asked === '' || asked.length > 100) throw bad('invalid reaction key');
    // One reaction can be written two ways (👍 and 👍️; see reactionBase): it goes to Beeper the way it is already there, the user's own first.
    const there = (parseJson<BMessage>(row.raw)?.reactions ?? []).filter((r) => typeof r.reactionKey === 'string' && sameReaction(r.reactionKey, asked));
    const key = (there.find((r) => this.isSelf(r.participantID)) ?? there[0])?.reactionKey ?? asked;
    const current = parseJson<MessageBody>(row.proj) as MessageBody;
    const source = parseJson<BChat>(this.store.chat(row.route_chat_id ?? row.chat_id)?.raw);
    if (!this.canIn(row).react) throw unsupported('this chat does not support reactions');
    if (current.deleted || current.delivery === 'failed') throw unsupported('this message cannot be reacted to');
    const allowed = source?.capabilities?.allowedReactions;
    if (add && Array.isArray(allowed) && allowed.length > 0 && !allowed.some((a) => sameReaction(a, key))) throw unsupported('this chat does not allow that reaction');
    const mirrorHas = there.some((r) => this.isSelf(r.participantID));
    this.store.write((unit) => {
      this.ops.request(
        unit,
        { kind: 'react', chatId: chat.id, srcChatId: row.chat_id, messageId: row.id, payload: { key, add }, forceLocal: this.localOnly(row) },
        (remaining) => {
          let has = mirrorHas;
          for (const op of remaining) if (op.kind === 'react' && sameReaction(payloadOf(op, 'react').key, key)) has = payloadOf(op, 'react').add;
          return has === add;
        },
      );
      unit.touchMessage(row.chat_id, row.id);
    });
    return this.result(row);
  }
}
