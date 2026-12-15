import type { Database } from 'bun:sqlite';
import type { Notice } from '@bxs/contract';
import type { Db } from './db.ts';
import { EventHub, type SequencedEvent } from './hub.ts';
import type { Clock } from './util.ts';

export interface ChatRow {
  id: string;
  raw: string;
  list_fp: string | null;
  merged_into: string | null;
  removed: number;
  floor_key: string | null;
  oldest_cursor: string | null;
  history_complete: number;
  refreshed_at: number;
  draft: string | null;
  notes: string | null;
  /** JSON array of strings. */
  labels: string | null;
  /** The key this chat shares with the chats the user linked it to. */
  link: string | null;
  split: number;
  /** The user made this the primary chat of its person. */
  is_primary: number;
  proj: string | null;
  rev: number;
  view: string | null;
  last_activity: number;
}

export interface MessageRow {
  rowid: number;
  chat_id: string;
  id: string;
  is_local: number;
  raw: string | null;
  ts: number;
  sort_key: string;
  is_me: number;
  hidden: number;
  reply_to: string | null;
  text: string | null;
  delivery: string | null;
  error: string | null;
  send_at: number | null;
  local_only: number;
  route_chat_id: string | null;
  pending_id: string | null;
  remote_id: string | null;
  key_fixed: number;
  send_started_at: number | null;
  proj: string | null;
  rev: number;
  versions: string | null;
}

export interface NewInbound {
  chatId: string;
  ts: number;
  /** It sorts after every message the conversation held before. */
  newest: boolean;
}

/** What one transaction changed. Projection and event emission happen from this at commit. */
export class Unit {
  readonly dirtyMessages = new Map<string, { chatId: string; id: string }>();
  readonly dirtyChats = new Set<string>();
  readonly events: SequencedEvent[] = [];
  readonly notices: Notice[] = [];
  /** Messages from other people that were not in the store before this transaction. */
  readonly inbound: NewInbound[] = [];
  readonly afterCommit: (() => void)[] = [];
  /** The outbox has something new to consider (an op or the mode changed). */
  outboxDirty = false;

  touchMessage(chatId: string, id: string): void {
    this.dirtyMessages.set(`${chatId}\u0000${id}`, { chatId, id });
    this.dirtyChats.add(chatId);
  }

  touchChat(chatId: string): void {
    this.dirtyChats.add(chatId);
  }

  notice(level: Notice['level'], text: string, chatId: string | null = null, messageId: string | null = null): void {
    this.notices.push({ level, text, chatId, messageId });
  }
}

const MESSAGE_COLUMNS = 'rowid, *';

/**
 * SQLite access plus the unit of work. Every change goes through write(): the
 * finalizer (set by core) projects what was touched, stamps revs from the global
 * seq and queues events; they are published only after COMMIT.
 */
export class Store {
  readonly sql: Database;
  readonly fts: boolean;
  private seqValue: number;
  private unit: Unit | null = null;
  private mergeCache: { parent: Map<string, string>; members: Map<string, string[]> } | null = null;
  finalizer: (unit: Unit) => void = () => {};

  readonly events: EventHub;

  constructor(
    db: Db,
    readonly clock: Clock,
  ) {
    this.sql = db.sql;
    this.fts = db.fts;
    this.seqValue = Number(this.kv('seq') ?? 0) || 0;
    this.events = new EventHub(this.seqValue);
  }

  get seq(): number {
    return this.seqValue;
  }

  nextSeq(): number {
    return ++this.seqValue;
  }

  write<T>(fn: (unit: Unit) => T): T {
    if (this.unit) return fn(this.unit);
    const unit = new Unit();
    const seqBefore = this.seqValue;
    this.unit = unit;
    let result: T;
    this.sql.run('BEGIN IMMEDIATE');
    try {
      result = fn(unit);
      this.finalizer(unit);
      if (this.seqValue !== seqBefore) this.setKv('seq', String(this.seqValue));
      this.sql.run('COMMIT');
    } catch (err) {
      this.sql.run('ROLLBACK');
      this.seqValue = seqBefore;
      this.mergeCache = null;
      throw err;
    } finally {
      this.unit = null;
    }
    this.events.publish(unit.events);
    for (const callback of unit.afterCommit) callback();
    return result;
  }

  // ── kv ──

  kv(key: string): string | null {
    return this.sql.query<{ value: string }, [string]>('SELECT value FROM kv WHERE key = ?').get(key)?.value ?? null;
  }

  setKv(key: string, value: string): void {
    this.sql.query('INSERT INTO kv (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2').run(key, value);
  }

  // ── chats ──

  chat(id: string): ChatRow | null {
    return this.sql.query<ChatRow, [string]>('SELECT * FROM chats WHERE id = ?').get(id);
  }

  /** Every chat that can appear in a list right now. */
  listedChats(): ChatRow[] {
    return this.sql.query<ChatRow, []>('SELECT * FROM chats WHERE removed = 0 AND proj IS NOT NULL').all();
  }

  /** A chat that can appear in a list right now. */
  listedChat(id: string): ChatRow | null {
    const row = this.chat(id);
    return row && row.proj !== null ? row : null;
  }

  // ── merged chats ──

  private merges() {
    if (this.mergeCache) return this.mergeCache;
    const parent = new Map<string, string>();
    const members = new Map<string, string[]>();
    const known = new Set(
      this.sql.query<{ id: string }, []>('SELECT id FROM chats WHERE removed = 0').all().map((r) => r.id),
    );
    const link = (member: string, merged: string) => {
      // A member is hidden only once the merged chat itself is in the store, so
      // Message.chatId always names a listable chat.
      if (member === merged || parent.has(member) || !known.has(merged)) return;
      parent.set(member, merged);
      members.set(merged, [...(members.get(merged) ?? []), member]);
    };
    for (const r of this.sql
      .query<{ merged_id: string; member_id: string }, []>('SELECT merged_id, member_id FROM merge_members ORDER BY merged_id, pos')
      .all())
      link(r.member_id, r.merged_id);
    for (const r of this.sql
      .query<{ id: string; merged_into: string }, []>('SELECT id, merged_into FROM chats WHERE merged_into IS NOT NULL ORDER BY id')
      .all())
      link(r.id, r.merged_into);
    // A merged chat cannot itself be a member.
    for (const merged of members.keys()) parent.delete(merged);
    this.mergeCache = { parent, members };
    return this.mergeCache;
  }

  invalidateMerges(): void {
    this.mergeCache = null;
  }

  /**
   * The chat a given Beeper chat is presented as: itself. Each chat is its own
   * conversation; the chats Beeper has merged are tied together only by a key
   * in their identity (see `mergedInto`), which is how they come to be one
   * person's platforms. The merged chat itself is never presented.
   */
  listId(chatId: string): string {
    return chatId;
  }

  /** The merged chat this chat is a member of, if Beeper has merged it with others. */
  mergedInto(chatId: string): string | null {
    return this.merges().parent.get(chatId) ?? null;
  }

  /** The chats a merged chat is made of. A chat with any is a merged chat: it holds no messages and is never listed. */

  members(listId: string): string[] {
    return this.merges().members.get(listId) ?? [];
  }

  /** Every Beeper chat whose messages make up this conversation: the chat itself. */
  sources(listId: string): string[] {
    return [listId];
  }

  // ── messages ──

  message(chatId: string, id: string): MessageRow | null {
    return this.sql
      .query<MessageRow, [string, string]>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ? AND id = ?`)
      .get(chatId, id);
  }

  localMessage(id: string): MessageRow | null {
    return this.sql
      .query<MessageRow, [string]>(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE id = ? AND is_local = 1`)
      .get(id);
  }

  /** Looks a contract message id up across every source of a conversation. */
  threadMessage(listId: string, id: string): MessageRow | null {
    for (const source of this.sources(listId)) {
      const row = this.message(source, id);
      if (row) return row;
    }
    return null;
  }

  newestMessage(listId: string): MessageRow | null {
    let best: MessageRow | null = null;
    for (const source of this.sources(listId)) {
      const row = this.sql
        .query<MessageRow, [string]>(
          `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE chat_id = ? AND hidden = 0 ORDER BY sort_key DESC LIMIT 1`,
        )
        .get(source);
      if (row && (!best || row.sort_key > best.sort_key)) best = row;
    }
    return best;
  }

  /** The local row a network id (pending or final) belongs to, if it is one of our sends. */
  binding(remoteId: string, chatId: string): string | null {
    const rows = this.sql
      .query<{ chat_id: string; local_id: string }, [string]>('SELECT chat_id, local_id FROM bindings WHERE remote_id = ?')
      .all(remoteId);
    const listId = this.listId(chatId);
    return rows.find((r) => r.chat_id === chatId || this.listId(r.chat_id) === listId)?.local_id ?? null;
  }

  bind(remoteId: string, chatId: string, localId: string): void {
    this.sql.query('INSERT OR REPLACE INTO bindings (remote_id, chat_id, local_id) VALUES (?, ?, ?)').run(remoteId, chatId, localId);
  }
}
