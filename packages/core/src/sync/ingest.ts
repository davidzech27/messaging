import type { BChat, BMessage } from '../beeper/port.ts';
import type { ChatRow, MessageRow, Store, Unit } from '../store.ts';
import { parseJson, parseTs, remoteSortKey } from '../util.ts';

/**
 * While one of our sends is in flight we do not yet know which network id it
 * will get, so own messages that are new to us in that conversation are parked
 * here instead of being inserted. The sender releases them once it knows.
 */
export class Hold {
  readonly parked: BMessage[] = [];
  onArrival: () => void = () => {};
  constructor(readonly chatIds: Set<string>) {}
}

export interface IngestHooks {
  isSelf(id: string): boolean;
  /** A new own message that matches no binding: may be the echo of a send whose POST answer was lost. */
  adoptEcho(unit: Unit, message: BMessage): boolean;
}

/** Writes what Beeper told us into the mirror. Idempotent: keyed by (chat, message id). */
export class Ingest {
  private holds = new Set<Hold>();
  hooks: IngestHooks = { isSelf: () => false, adoptEcho: () => false };

  constructor(private store: Store) {}

  hold(chatIds: string[]): Hold {
    const hold = new Hold(new Set(chatIds));
    this.holds.add(hold);
    return hold;
  }

  /** Stops parking. The caller decides what to do with hold.parked (normally: ingest it). */
  release(hold: Hold): void {
    this.holds.delete(hold);
  }

  isMine(message: BMessage): boolean {
    return message.isSender === true || (typeof message.senderID === 'string' && this.hooks.isSelf(message.senderID));
  }

  // ── chats ──

  chats(unit: Unit, chats: BChat[], fromList: boolean): void {
    for (const chat of chats) {
      if (!chat || typeof chat.id !== 'string' || chat.id === '') continue;
      this.chat(unit, chat, fromList);
    }
  }

  private chat(unit: Unit, incoming: BChat, fromList: boolean): void {
    const { store } = this;
    const { preview, ...chat } = incoming;
    const existing = store.chat(chat.id);
    const before = existing ? parseJson<BChat>(existing.raw) : null;

    // List items carry at most 20 participants; do not let them shrink a fuller set we already fetched.
    const had = before?.participants?.items?.length ?? 0;
    if (had > (chat.participants?.items?.length ?? 0) && (chat.participants?.total ?? had) >= had) {
      chat.participants = { ...chat.participants, items: before?.participants?.items };
    }

    const raw = JSON.stringify(chat);
    const fp = fromList ? Bun.hash(JSON.stringify(incoming)).toString(36) : (existing?.list_fp ?? null);
    const mergedInto = typeof chat.mergedIntoChatID === 'string' && chat.mergedIntoChatID !== chat.id ? chat.mergedIntoChatID : null;
    const memberIds = (chat.merge?.chatIDs ?? []).filter((id): id is string => typeof id === 'string' && id !== chat.id);

    const affected = new Set<string>([chat.id, ...store.sources(store.listId(chat.id))]);
    if (!existing) {
      store.sql.query('INSERT INTO chats (id, raw, list_fp, merged_into) VALUES (?, ?, ?, ?)').run(chat.id, raw, fp, mergedInto);
    } else if (existing.raw !== raw || existing.removed || existing.merged_into !== mergedInto || existing.list_fp !== fp) {
      store.sql
        .query('UPDATE chats SET raw = ?, list_fp = ?, merged_into = ?, removed = 0 WHERE id = ?')
        .run(raw, fp, mergedInto, chat.id);
    }

    const oldMembers = store.sql
      .query<{ member_id: string }, [string]>('SELECT member_id FROM merge_members WHERE merged_id = ? ORDER BY pos')
      .all(chat.id)
      .map((r) => r.member_id);
    const membersChanged = oldMembers.join('\u0000') !== memberIds.join('\u0000');
    if (membersChanged) {
      store.sql.query('DELETE FROM merge_members WHERE merged_id = ?').run(chat.id);
      memberIds.forEach((id, pos) =>
        store.sql.query('INSERT OR REPLACE INTO merge_members (merged_id, member_id, pos) VALUES (?, ?, ?)').run(chat.id, id, pos),
      );
    }

    if (!existing || existing.removed || membersChanged || existing.merged_into !== mergedInto) {
      // Who is presented as whom may have changed: every message involved carries chatId.
      store.invalidateMerges();
      for (const id of [...oldMembers, ...memberIds, ...store.sources(store.listId(chat.id))]) affected.add(id);
      for (const id of affected) this.retouchThread(unit, id);
    }
    for (const id of affected) unit.touchChat(id);
    if (preview) this.messages(unit, [preview]);
  }

  private retouchThread(unit: Unit, chatId: string): void {
    const rows = this.store.sql.query<{ id: string }, [string]>('SELECT id FROM messages WHERE chat_id = ?').all(chatId);
    for (const r of rows) unit.touchMessage(chatId, r.id);
    unit.touchChat(chatId);
  }

  removeChat(unit: Unit, chatId: string): void {
    const row = this.store.chat(chatId);
    if (!row || row.removed) return;
    const related = this.store.sources(this.store.listId(chatId));
    this.store.sql.query('UPDATE chats SET removed = 1 WHERE id = ?').run(chatId);
    this.store.invalidateMerges();
    for (const id of new Set([chatId, ...related])) this.retouchThread(unit, id);
  }

  // ── messages ──

  messages(unit: Unit, messages: BMessage[]): void {
    for (const message of messages) {
      if (!message || typeof message.id !== 'string' || typeof message.chatID !== 'string' || !message.id || !message.chatID) continue;
      this.message(unit, message);
    }
  }

  private message(unit: Unit, message: BMessage): void {
    const { store } = this;
    const localId = store.binding(message.id, message.chatID);
    if (localId) {
      const local = store.localMessage(localId);
      // A removed row keeps its bindings so the network copy stays swallowed.
      if (local) this.attach(unit, local, message);
      return;
    }
    const existing = store.message(message.chatID, message.id);
    if (!existing && this.isMine(message)) {
      for (const hold of this.holds) {
        if (!hold.chatIds.has(message.chatID)) continue;
        hold.parked.push(message);
        hold.onArrival();
        return;
      }
      if (this.hooks.adoptEcho(unit, message)) return;
    }
    this.upsert(unit, existing, message);
  }

  private upsert(unit: Unit, existing: MessageRow | null, message: BMessage): void {
    const raw = JSON.stringify(message);
    if (existing?.raw === raw) return;
    const ts = parseTs(message.timestamp) || existing?.ts || this.store.clock.now();
    const sortKey = remoteSortKey(ts, message.sortKey, message.id);
    const mine = this.isMine(message) ? 1 : 0;
    const hidden = message.isHidden === true || message.type === 'REACTION' ? 1 : 0;
    // Newer than everything we held of this conversation (and we held something): it arrived since we last looked.
    const top = existing ? null : this.store.newestMessage(this.store.listId(message.chatID));
    const newest = top !== null && sortKey > top.sort_key;
    this.store.sql
      .query(
        `INSERT INTO messages (chat_id, id, raw, ts, sort_key, is_me, hidden, reply_to, versions) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(chat_id, id) DO UPDATE SET raw = ?3, ts = ?4, sort_key = ?5, is_me = ?6, hidden = ?7, reply_to = ?8, versions = ?9`,
      )
      .run(message.chatID, message.id, raw, ts, sortKey, mine, hidden, message.linkedMessageID ?? null, existing ? versionsWith(existing, message) : null);
    unit.touchMessage(message.chatID, message.id);
    if (!existing && !mine && !hidden && message.isDeleted !== true && message.type !== 'NOTICE') {
      unit.inbound.push({ chatId: message.chatID, ts, newest });
    }
  }

  /**
   * A network copy of one of our own sends: fold it into the local row. The row
   * keeps its local id forever; its sort position moves to the network's once.
   */
  attach(unit: Unit, local: MessageRow, message: BMessage): void {
    // Once the final id is known, anything under another id (the pending placeholder, an earlier attempt) is stale.
    if (local.remote_id && local.remote_id !== message.id) return;
    const status = message.sendStatus?.status;
    let final = local.remote_id === message.id;
    let delivery = local.delivery;
    let error = local.error;
    if (!final && status === 'SUCCESS' && (delivery === 'queued' || delivery === 'failed')) {
      // An attempt we had written off went through after all. This is the message; never send it again.
      final = true;
      this.store.sql.query('UPDATE messages SET remote_id = ? WHERE rowid = ?').run(message.id, local.rowid);
      this.store.sql
        .query(`UPDATE ops SET state = 'cancelled', done_at = ? WHERE message_id = ? AND kind = 'send' AND state = 'queued'`)
        .run(this.store.clock.now(), local.id);
    }
    // Until the final id is known the row stays as composed: the sender is still deciding (it may retry).
    if (!final) return;
    let { ts, sort_key: sortKey, key_fixed: keyFixed } = local;
    if (!keyFixed) {
      ts = parseTs(message.timestamp) || ts;
      sortKey = remoteSortKey(ts, message.sortKey, message.id);
      keyFixed = 1;
    }
    const failed = status === 'FAIL_RETRIABLE' || status === 'FAIL_PERMANENT';
    if (failed && (delivery === 'sending' || delivery === 'sent')) {
      delivery = 'failed';
      error = message.sendStatus?.message || 'not delivered';
    } else if (status === 'SUCCESS' || (status === undefined && delivery === 'sending')) {
      delivery = 'sent';
      error = null;
    }
    const raw = JSON.stringify(message);
    if (raw === local.raw && delivery === local.delivery && sortKey === local.sort_key) return;
    this.store.sql
      .query('UPDATE messages SET raw = ?, ts = ?, sort_key = ?, key_fixed = ?, delivery = ?, error = ?, is_me = 1, versions = ? WHERE rowid = ?')
      .run(raw, ts, sortKey, keyFixed, delivery, error, versionsWith(local, message), local.rowid);
    unit.touchMessage(local.chat_id, local.id);
  }

  /** Deletes become tombstones in the mirror. */
  deleteMessages(unit: Unit, chatId: string, ids: string[]): void {
    for (const id of ids) {
      if (typeof id !== 'string') continue;
      const localId = this.store.binding(id, chatId);
      const local = localId ? this.store.localMessage(localId) : null;
      // The pending placeholder disappearing is not the message being deleted.
      if (localId && (!local || local.remote_id !== id)) continue;
      const row = local ?? this.store.message(chatId, id);
      const raw = parseJson<BMessage>(row?.raw);
      if (!row || !raw || raw.isDeleted === true) continue;
      raw.isDeleted = true;
      this.store.sql.query('UPDATE messages SET raw = ? WHERE rowid = ?').run(JSON.stringify(raw), row.rowid);
      unit.touchMessage(row.chat_id, row.id);
    }
  }

  // ── thread sync state ──

  /** Records that the stored messages of a Beeper chat are contiguous from `floorKey` up to the newest. */
  setThreadState(chat: ChatRow, floorKey: string, oldestCursor: string | null, complete: boolean): void {
    this.store.sql
      .query('UPDATE chats SET floor_key = ?, oldest_cursor = ?, history_complete = ?, refreshed_at = ? WHERE id = ?')
      .run(floorKey, oldestCursor, complete ? 1 : 0, this.store.clock.now(), chat.id);
  }
}

/**
 * Edit history is kept here, because Beeper gives only a message's current
 * wording: when an edited copy arrives over one already held, what the held one
 * said goes on record. Returns the row's `versions` as it should now be.
 */
function versionsWith(held: MessageRow, next: BMessage): string | null {
  const before = parseJson<BMessage>(held.raw);
  if (!before || !next.editedTimestamp || before.isDeleted === true || next.isDeleted === true) return held.versions;
  const was = before.text ?? '';
  if (was === '' || was === (next.text ?? '')) return held.versions;
  const versions = parseJson<string[]>(held.versions) ?? [];
  return versions[versions.length - 1] === was ? held.versions : JSON.stringify([...versions, was]);
}
