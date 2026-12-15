import type { ChatPatch } from '@bxs/contract';
import { type OpKind, type Ops, type Payloads, payloadOf } from './outbox/ops.ts';
import { type ChatFlags, foldChat, mirrorFlags } from './project/chat.ts';
import type { ChatRow, Store, Unit } from './store.ts';
import { bad } from './util.ts';

/** A message stamped this much before the archive still counts as arriving after it (clock skew). */
const SKEW_MS = 10_000;
const PATCH_KEYS = new Set(['archived', 'unread', 'pinned', 'muted', 'lowPriority', 'draft', 'notes', 'labels', 'linkWith', 'split', 'primary']);
/** A label: one lower-case word. */
export const LABEL = /^[a-z0-9][a-z0-9-]{0,39}$/;

type ChatKind = Exclude<OpKind, 'send' | 'edit' | 'delete' | 'react'>;

/**
 * Chat-level writes: Beeper's own flags (archive, read state, pin, mute, low
 * priority), each through the outbox and the gate. There is no triage model here.
 */
export class Triage {
  constructor(
    private store: Store,
    private ops: Ops,
  ) {}

  private request<K extends ChatKind>(unit: Unit, row: ChatRow, kind: K, payload: Payloads[K], wanted: (flags: ChatFlags) => boolean): void {
    const mirror = mirrorFlags(this.store, row);
    this.ops.request(unit, { kind, chatId: row.id, payload }, (remaining) => wanted(foldChat(mirror, remaining)));
    unit.touchChat(row.id);
  }

  /** PATCH /api/chats/:id. Omitted keys are untouched; unknown keys are an error. */
  patch(unit: Unit, row: ChatRow, patch: ChatPatch): void {
    for (const key of Object.keys(patch)) if (!PATCH_KEYS.has(key)) throw bad(`unknown field: ${key}`);
    for (const key of ['archived', 'unread', 'pinned', 'muted', 'lowPriority'] as const) {
      if (patch[key] !== undefined && typeof patch[key] !== 'boolean') throw bad(`${key} must be a boolean`);
    }
    if (patch.draft !== undefined && patch.draft !== null && typeof patch.draft !== 'string') throw bad('draft must be a string or null');
    if (typeof patch.draft === 'string' && patch.draft.length > 100_000) throw bad('draft is too long');

    if (patch.draft !== undefined) {
      // Drafts never leave core, so they are not an outbox matter.
      this.store.sql.query('UPDATE chats SET draft = ? WHERE id = ?').run(patch.draft || null, row.id);
      unit.touchChat(row.id);
    }
    this.patchPerson(unit, row, patch);
    const { archived, pinned, muted, lowPriority } = patch;
    if (archived !== undefined) this.request(unit, row, 'archive', { archived }, (f) => f.archived === archived);
    // The only way a chat ever becomes read. Nothing else in core records a read op.
    if (patch.unread === false) this.markRead(unit, row);
    if (patch.unread === true) this.request(unit, row, 'unread', {}, (f) => f.marked);
    if (pinned !== undefined) this.request(unit, row, 'pin', { value: pinned }, (f) => f.pinned === pinned);
    if (muted !== undefined) this.request(unit, row, 'mute', { value: muted }, (f) => f.muted === muted);
    if (lowPriority !== undefined) this.request(unit, row, 'low', { value: lowPriority }, (f) => f.low === lowPriority);
  }

  /** Notes, labels, and who is the same person: the user's own, kept by core alone, so never an outbox matter. */
  private patchPerson(unit: Unit, row: ChatRow, patch: ChatPatch): void {
    const { sql } = this.store;
    if (patch.notes !== undefined) {
      if (typeof patch.notes !== 'string') throw bad('notes must be a string');
      if (patch.notes.length > 100_000) throw bad('notes are too long');
      sql.query('UPDATE chats SET notes = ? WHERE id = ?').run(patch.notes || null, row.id);
      unit.touchChat(row.id);
    }
    if (patch.labels !== undefined) {
      if (!Array.isArray(patch.labels) || patch.labels.some((l) => typeof l !== 'string' || !LABEL.test(l))) {
        throw bad('labels must be lower-case single words: letters, digits, hyphens');
      }
      const labels = [...new Set(patch.labels)];
      if (labels.length > 50) throw bad('too many labels');
      sql.query('UPDATE chats SET labels = ? WHERE id = ?').run(labels.length > 0 ? JSON.stringify(labels) : null, row.id);
      unit.touchChat(row.id);
    }
    if (patch.primary !== undefined) {
      if (typeof patch.primary !== 'boolean') throw bad('primary must be a boolean');
      sql.query('UPDATE chats SET is_primary = ? WHERE id = ?').run(patch.primary ? 1 : 0, row.id);
      unit.touchChat(row.id);
    }
    if (patch.split !== undefined) {
      if (typeof patch.split !== 'boolean') throw bad('split must be a boolean');
      // Splitting off also drops any link the user made: the chat is alone again.
      sql.query('UPDATE chats SET split = ?, link = CASE WHEN ? THEN NULL ELSE link END WHERE id = ?').run(patch.split ? 1 : 0, patch.split ? 1 : 0, row.id);
      unit.touchChat(row.id);
    }
    if (patch.linkWith !== undefined) {
      const other = typeof patch.linkWith === 'string' ? this.store.listedChat(patch.linkWith) : null;
      if (!other || other.id === row.id) throw bad('linkWith must be the id of another chat');
      const isDm = (r: ChatRow): boolean => (JSON.parse(r.proj ?? '{}') as { kind?: string }).kind === 'dm';
      if (!isDm(row) || !isDm(other)) throw bad('only two DMs can be the same person');
      const mine = this.store.chat(row.id)?.link ?? null;
      const key = other.link ?? mine ?? crypto.randomUUID();
      // Whoever was already linked to this one comes along.
      const moved = mine && mine !== key ? sql.query<{ id: string }, [string]>('SELECT id FROM chats WHERE link = ?').all(mine).map((r) => r.id) : [];
      for (const id of new Set([row.id, other.id, ...moved])) {
        sql.query('UPDATE chats SET link = ?, split = 0 WHERE id = ?').run(key, id);
        unit.touchChat(id);
      }
    }
  }

  /** GET /api/labels: every label in use, the most used first, then by name. */
  labels(): string[] {
    const uses = new Map<string, number>();
    for (const { labels } of this.store.sql.query<{ labels: string }, []>('SELECT labels FROM chats WHERE labels IS NOT NULL AND proj IS NOT NULL').all()) {
      for (const label of (JSON.parse(labels) as string[])) uses.set(label, (uses.get(label) ?? 0) + 1);
    }
    return [...uses].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([label]) => label);
  }

  private markRead(unit: Unit, row: ChatRow): void {
    const mirror = mirrorFlags(this.store, row);
    // Read receipts go out "through" the newest network message we hold; a merged chat has no single such message.
    let through: string | null = null;
    if (this.store.members(row.id).length === 0) {
      const newest = this.store.sql
        .query<{ id: string; remote_id: string | null }, [string]>(
          `SELECT id, remote_id FROM messages WHERE chat_id = ? AND (is_local = 0 OR remote_id IS NOT NULL) ORDER BY sort_key DESC LIMIT 1`,
        )
        .get(row.id);
      through = newest ? (newest.remote_id ?? newest.id) : null;
    }
    this.request(unit, row, 'read', { base: mirror.unreadCount, through }, (f) => f.unreadCount === 0 && !f.marked);
  }

  /**
   * Runs at commit for messages from other people that are new to the store.
   * Beeper unarchives a chat itself when someone writes; an archive that exists
   * only as our overlay (dry-run, or live and not yet sent) has to yield the same way.
   * This never creates a write: it only withdraws ours.
   */
  returnToInbox(unit: Unit): void {
    const { store, ops } = this;
    for (const item of unit.inbound.splice(0)) {
      const listId = store.listId(item.chatId);
      for (const op of ops.chatOverlays(listId)) {
        if (op.kind !== 'archive' || !payloadOf(op, 'archive').archived) continue;
        // Only a message that came after the archive: loading older history must not undo it.
        if (!(item.newest || item.ts > op.created_at - SKEW_MS)) continue;
        if (op.state === 'local' || (op.state === 'queued' && op.attempts === 0)) ops.finish(unit, op, 'cancelled', null);
        else if (op.state === 'done') ops.retire(unit, op);
      }
    }
  }
}
