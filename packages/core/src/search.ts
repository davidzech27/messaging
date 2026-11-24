import type { Chat, SearchHit, SearchResponse } from '@bxs/contract';
import { readChat, readMessage } from './project/index.ts';
import type { ChatRow, MessageRow, Store } from './store.ts';
import type { Sync } from './sync/connector.ts';
import { fold, tokenize } from './util.ts';

/** Words are AND-ed; every word but the last must match a whole word, the last one as a prefix. */
function matches(words: string[], query: string[]): boolean {
  return query.every((q, i) => (i === query.length - 1 ? words.some((w) => w.startsWith(q)) : words.includes(q)));
}

export class Search {
  constructor(
    private store: Store,
    private sync: Sync,
  ) {}

  run(q: string, limit: number): SearchResponse {
    const trimmed = q.trim();
    if (trimmed === '') return { chats: [], messages: [] };
    const query = tokenize(trimmed);
    const out = { chats: this.chats(trimmed, query, limit), messages: this.messages(trimmed, query, limit) };
    // Beeper's own search fills the index in the background; the next keystroke sees it. Never waited for.
    this.sync.searchRemote(trimmed);
    return out;
  }

  /** From the local store only: this is what jump-to-chat types against. */
  private chats(raw: string, query: string[], limit: number): Chat[] {
    const rows = this.store.sql
      .query<ChatRow & { search_text: string }, []>('SELECT * FROM chats WHERE proj IS NOT NULL ORDER BY last_activity DESC, id')
      .all();
    const needle = fold(raw);
    const scored: { row: ChatRow; score: number }[] = [];
    for (const row of rows) {
      const [title = '', people = ''] = row.search_text.split('\n');
      const titleWords = tokenize(title);
      let score = 0;
      if (query.length === 0) score = title.includes(needle) ? 2 : people.includes(needle) ? 1 : 0;
      else if (matches(titleWords, query)) score = titleWords[0]?.startsWith(query[0] as string) ? 3 : 2;
      else if (matches([...titleWords, ...tokenize(people)], query)) score = 1;
      if (score > 0) scored.push({ row, score });
    }
    // Stable sort: within a score the rows keep their most-recent-first order.
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => readChat(s.row));
  }

  private messages(raw: string, query: string[], limit: number): SearchHit[] {
    const { store } = this;
    let rows: MessageRow[];
    if (store.fts && query.length > 0) {
      const match = query.map((w, i) => `"${w}"${i === query.length - 1 ? '*' : ''}`).join(' ');
      rows = store.sql
        .query<MessageRow, [string, number]>(
          `SELECT m.rowid, m.* FROM msg_fts f JOIN messages m ON m.rowid = f.rowid
           WHERE msg_fts MATCH ? AND m.proj IS NOT NULL ORDER BY m.ts DESC LIMIT ?`,
        )
        .all(match, limit * 3);
    } else {
      // No FTS5 in this SQLite build, or a query with no word characters (an emoji): substring scan.
      const like = `%${(query.length > 0 ? (query[query.length - 1] as string) : raw).replace(/[\\%_]/g, '\\$&')}%`;
      rows = store.sql
        .query<MessageRow, [string, number]>(
          `SELECT rowid, * FROM messages WHERE proj IS NOT NULL AND json_extract(proj, '$.text') LIKE ? ESCAPE '\\' ORDER BY ts DESC LIMIT ?`,
        )
        .all(like, limit * 20)
        .filter((row) => query.length === 0 || matches(tokenize(readMessage(row).text), query));
    }
    const hits: SearchHit[] = [];
    for (const row of rows) {
      const chat = store.listedChat(store.listId(row.chat_id));
      if (!chat) continue;
      const { id, title, network } = readChat(chat);
      const message = readMessage(row);
      if (message.deleted) continue;
      hits.push({ message, chat: { id, title, network } });
      if (hits.length === limit) break;
    }
    return hits;
  }
}
