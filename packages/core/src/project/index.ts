import type { Chat, Message } from '@bxs/contract';
import type { Ops } from '../outbox/ops.ts';
import type { ChatRow, MessageRow, Store, Unit } from '../store.ts';
import { parseJson } from '../util.ts';
import { type ChatBody, participantsOf, projectChat } from './chat.ts';
import { type MessageBody, projectMessage } from './message.ts';

export function readChat(row: ChatRow): Chat {
  return { ...(JSON.parse(row.proj as string) as ChatBody), rev: row.rev };
}

export function readMessage(row: MessageRow): Message {
  return { ...(JSON.parse(row.proj as string) as MessageBody), rev: row.rev };
}

/**
 * Keeps the cached projections (chats.proj, messages.proj) equal to "mirror + overlays".
 * An object gets a new rev and an event exactly when its projection actually changes,
 * which is what makes re-ingesting the same Beeper data harmless.
 */
export class Projector {
  private selfIds = new Set<string>();

  constructor(
    private store: Store,
    private ops: Ops,
  ) {
    this.selfIds = new Set(parseJson<string[]>(store.kv('self_ids')) ?? []);
  }

  isSelf = (id: string): boolean => this.selfIds.has(id);

  setSelfIds(ids: string[]): void {
    this.selfIds = new Set(ids);
    this.store.setKv('self_ids', JSON.stringify(ids));
  }

  /** Messages first, then chats: a chat's preview is read from the message projections. */
  messages(unit: Unit): void {
    for (let pass = 0; pass < 4 && unit.dirtyMessages.size > 0; pass++) {
      const batch = [...unit.dirtyMessages.values()];
      unit.dirtyMessages.clear();
      for (const { chatId, id } of batch) this.message(unit, chatId, id);
    }
    unit.dirtyMessages.clear();
  }

  chats(unit: Unit): void {
    const listIds = new Set<string>();
    for (const id of unit.dirtyChats) {
      listIds.add(id);
      // What a merged chat says of its members is part of what they are known by.
      for (const member of this.store.members(id)) listIds.add(member);
    }
    unit.dirtyChats.clear();
    for (const id of listIds) this.chat(unit, id);
  }

  private message(unit: Unit, chatId: string, id: string): void {
    const { store } = this;
    const row = store.message(chatId, id);
    if (!row) return;
    const body = projectMessage({ store, ops: this.ops, isSelf: this.isSelf }, unit, row);
    const json = body ? JSON.stringify(body) : null;
    if (json === row.proj) return;
    const before = parseJson<MessageBody>(row.proj);
    const seq = store.nextSeq();
    store.sql.query('UPDATE messages SET proj = ?, rev = ? WHERE rowid = ?').run(json, seq, row.rowid);
    this.index(row.rowid, body);
    if (body) unit.events.push({ type: 'message.upserted', seq, message: { ...body, rev: seq } });
    else if (before) unit.events.push({ type: 'message.removed', seq, chatId: before.chatId, messageId: id });
    unit.touchChat(chatId);
    if (before && body && before.chatId !== body.chatId) unit.touchChat(before.chatId);
    // Quotes of this message elsewhere in the thread show its text.
    if (!before || !body || before.text !== body.text || before.deleted !== body.deleted) {
      const quoting = store.sql
        .query<{ chat_id: string; id: string }, [string, string | null]>(
          'SELECT chat_id, id FROM messages WHERE reply_to IN (?1, ?2) AND reply_to IS NOT NULL',
        )
        .all(id, row.remote_id);
      for (const q of quoting) if (q.id !== id) unit.dirtyMessages.set(`${q.chat_id}\u0000${q.id}`, { chatId: q.chat_id, id: q.id });
    }
  }

  private index(rowid: number, body: MessageBody | null): void {
    if (!this.store.fts) return;
    this.store.sql.query('DELETE FROM msg_fts WHERE rowid = ?').run(rowid);
    if (body && !body.deleted && body.text) this.store.sql.query('INSERT INTO msg_fts (rowid, text) VALUES (?, ?)').run(rowid, body.text);
  }

  private chat(unit: Unit, id: string): void {
    const { store } = this;
    const row = store.chat(id);
    if (!row) return;
    // A chat Beeper made by merging others holds nothing of its own: its members are listed, it is not.
    if (row.removed || store.members(id).length > 0) return this.unlist(unit, id);
    const { body, searchText } = projectChat(store, this.ops, unit, row);
    const json = JSON.stringify(body);
    if (json === row.proj) return;
    const seq = store.nextSeq();
    store.sql
      .query('UPDATE chats SET proj = ?, rev = ?, view = ?, last_activity = ?, search_text = ? WHERE id = ?')
      .run(json, seq, body.view, body.lastActivity ?? 0, searchText, id);
    unit.events.push({ type: 'chat.upserted', seq, chat: { ...body, rev: seq } });
  }

  /** The chat stops being a list entry: deleted, or found to be a merged chat. */
  private unlist(unit: Unit, id: string): void {
    const row = this.store.chat(id);
    if (!row || row.proj === null) return;
    const seq = this.store.nextSeq();
    this.store.sql.query('UPDATE chats SET proj = NULL, view = NULL, rev = ? WHERE id = ?').run(seq, id);
    unit.events.push({ type: 'chat.removed', seq, chatId: id });
  }

  /** GET /api/chats/:id is the one place participants are populated. */
  chatWithParticipants(row: ChatRow): Chat {
    return { ...readChat(row), participants: participantsOf(this.store, row, true) };
  }
}
