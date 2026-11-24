import type { ChatPatch } from '@bxs/contract';
import { type OpKind, type Ops, type Payloads, payloadOf } from './outbox/ops.ts';
import { type ChatFlags, foldChat, mirrorFlags } from './project/chat.ts';
import type { ChatRow, Store, Unit } from './store.ts';
import { bad } from './util.ts';

/** A message stamped this much before the archive still counts as arriving after it (clock skew). */
const SKEW_MS = 10_000;
const PATCH_KEYS = new Set(['archived', 'unread', 'pinned', 'muted', 'lowPriority', 'draft']);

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
    const { archived, pinned, muted, lowPriority } = patch;
    if (archived !== undefined) this.request(unit, row, 'archive', { archived }, (f) => f.archived === archived);
    // The only way a chat ever becomes read. Nothing else in core records a read op.
    if (patch.unread === false) this.markRead(unit, row);
    if (patch.unread === true) this.request(unit, row, 'unread', {}, (f) => f.marked);
    if (pinned !== undefined) this.request(unit, row, 'pin', { value: pinned }, (f) => f.pinned === pinned);
    if (muted !== undefined) this.request(unit, row, 'mute', { value: muted }, (f) => f.muted === muted);
    if (lowPriority !== undefined) this.request(unit, row, 'low', { value: lowPriority }, (f) => f.low === lowPriority);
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
