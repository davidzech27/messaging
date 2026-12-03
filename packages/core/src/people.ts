import type { Chat } from '@bxs/contract';
import { readChat } from './project/index.ts';
import type { ChatRow, Store } from './store.ts';

/**
 * Who is the same person. DMs that share any identity key (see Chat.identity:
 * a phone number, an email, a full name, a merge Beeper made, a link the user
 * made) are one person's chats, through each other too. Worked out over every
 * listed chat, whatever its view, and again whenever anything has changed.
 *
 * Core answers with a person's chats together: a list page, or what a search
 * found, comes with the other chats of the people in it, so the UI never shows
 * someone as less than they are for want of having paged far enough.
 */
export class People {
  private built: { seq: number; of: Map<string, string[]> } | null = null;

  constructor(private readonly store: Store) {}

  private groups(): Map<string, string[]> {
    const { store } = this;
    if (this.built?.seq === store.seq) return this.built.of;
    const rows = store.sql
      .query<{ id: string; identity: string | null }, []>(
        `SELECT id, json_extract(proj, '$.identity') AS identity FROM chats
          WHERE proj IS NOT NULL AND json_extract(proj, '$.kind') = 'dm' AND json_array_length(proj, '$.identity') > 0`,
      )
      .all();
    const parent = new Map<string, string>();
    const root = (id: string): string => {
      let at = id;
      while (parent.get(at) !== at) at = parent.get(at)!;
      parent.set(id, at);
      return at;
    };
    const byKey = new Map<string, string>();
    for (const row of rows) {
      parent.set(row.id, row.id);
      for (const key of JSON.parse(row.identity ?? '[]') as string[]) {
        const other = byKey.get(key);
        if (other === undefined) byKey.set(key, row.id);
        else parent.set(root(row.id), root(other));
      }
    }
    const members = new Map<string, string[]>();
    for (const row of rows) {
      const at = root(row.id);
      members.set(at, [...(members.get(at) ?? []), row.id]);
    }
    const of = new Map<string, string[]>();
    for (const group of members.values()) {
      if (group.length < 2) continue;
      for (const id of group) of.set(id, group);
    }
    this.built = { seq: store.seq, of };
    return of;
  }

  /** Every chat of this chat's person, itself included. Just itself for a group, or someone on one network. */
  of(chatId: string): string[] {
    return this.groups().get(chatId) ?? [chatId];
  }

  /** The chats of the same people as these that are not among these. */
  alongside(chatIds: readonly string[]): Chat[] {
    const have = new Set(chatIds);
    const out: Chat[] = [];
    for (const id of chatIds) {
      for (const other of this.of(id)) {
        if (have.has(other)) continue;
        have.add(other);
        const row = this.store.listedChat(other);
        if (row) out.push(readChat(row as ChatRow));
      }
    }
    return out;
  }
}
