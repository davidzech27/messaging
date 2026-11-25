import { fuzzyMatch, fuzzyQuery, type Chat, type FuzzyQuery, type SearchHit, type SearchResponse } from '@bxs/contract';
import { readChat, readMessage } from './project/index.ts';
import type { ChatRow, MessageRow, Store } from './store.ts';
import type { Sync } from './sync/connector.ts';
import { tokenize } from './util.ts';

/** How many of the newest messages the near-miss pass reads when the search is over every chat. */
const SCAN_ALL = 20_000;
/** And within one chat. */
const SCAN_CHAT = 50_000;

export class Search {
  constructor(
    private store: Store,
    private sync: Sync,
  ) {}

  /** `chatId`: search within that chat only (a list id; a merged chat's members are all searched). */
  run(q: string, limit: number, chatId: string | null = null): SearchResponse {
    const trimmed = q.trim();
    if (trimmed === '') return { chats: [], messages: [] };
    const query = fuzzyQuery(trimmed);
    const sources = chatId === null ? null : this.store.sources(chatId);
    const out = {
      chats: sources === null ? this.chats(query, limit) : [],
      messages: this.messages(trimmed, query, limit, sources),
    };
    // Beeper's own search fills the index in the background; the next keystroke sees it. Never waited for.
    this.sync.searchRemote(trimmed);
    return out;
  }

  /** From the local store only: this is what jump-to-chat types against. */
  private chats(query: FuzzyQuery, limit: number): Chat[] {
    const rows = this.store.sql
      .query<ChatRow & { search_text: string }, []>('SELECT * FROM chats WHERE proj IS NOT NULL ORDER BY last_activity DESC, id')
      .all();
    const scored: { row: ChatRow; score: number }[] = [];
    for (const row of rows) {
      const [title = '', people = ''] = row.search_text.split('\n');
      // The title counts double, and its first word a little more; the people in it are a fallback.
      const inTitle = fuzzyMatch(query, title, { initials: true });
      const match = inTitle ?? fuzzyMatch(query, `${title} ${people}`);
      if (!match) continue;
      const score = inTitle ? match.score * 2 + (match.ranges[0]?.[0] === 0 ? 15 : 0) : match.score;
      scored.push({ row, score });
    }
    // Stable sort: within a score the rows keep their most-recent-first order.
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => readChat(s.row));
  }

  private messages(raw: string, query: FuzzyQuery, limit: number, sources: string[] | null): SearchHit[] {
    const { store } = this;
    const words = tokenize(raw);
    const within = sources === null ? '' : ` AND m.chat_id IN (${sources.map(() => '?').join(', ')})`;
    const scope = sources ?? [];

    // First, word for word: whole words, the last one as a prefix. The index answers this at any size.
    let rows: MessageRow[];
    if (store.fts && words.length > 0) {
      const match = words.map((w, i) => `"${w}"${i === words.length - 1 ? '*' : ''}`).join(' ');
      rows = store.sql
        .query<MessageRow, (string | number)[]>(
          `SELECT m.rowid, m.* FROM msg_fts f JOIN messages m ON m.rowid = f.rowid
           WHERE msg_fts MATCH ? AND m.proj IS NOT NULL${within} ORDER BY m.ts DESC LIMIT ?`,
        )
        .all(match, ...scope, limit * 3);
    } else {
      // No FTS5 in this SQLite build, or a query with no word characters (an emoji): substring scan.
      const last = words[words.length - 1];
      const like = `%${(last ?? raw).replace(/[\\%_]/g, '\\$&')}%`;
      const exact = (text: string): boolean => {
        const have = tokenize(text);
        return words.every((w, i) => (i === words.length - 1 ? have.some((h) => h.startsWith(w)) : have.includes(w)));
      };
      rows = store.sql
        .query<MessageRow, (string | number)[]>(
          `SELECT m.rowid, m.* FROM messages m WHERE m.proj IS NOT NULL AND json_extract(m.proj, '$.text') LIKE ? ESCAPE '\\'${within} ORDER BY m.ts DESC LIMIT ?`,
        )
        .all(like, ...scope, limit * 20)
        .filter((row) => words.length === 0 || exact(readMessage(row).text));
    }
    const hits: SearchHit[] = [];
    const seen = new Set<number>();
    const take = (row: MessageRow): void => {
      seen.add(row.rowid);
      const chat = store.listedChat(store.listId(row.chat_id));
      if (!chat) return;
      const message = readMessage(row);
      if (message.deleted) return;
      const { id, title, network } = readChat(chat);
      hits.push({ message, chat: { id, title, network } });
    };
    for (const row of rows) {
      if (hits.length === limit) return hits;
      take(row);
    }
    if (hits.length === limit || query.words.length === 0) return hits;

    // Then the near misses: typos, letters in order, a word inside a word. No index answers
    // these, so the newest messages are read and scored here.
    const texts = store.fts
      ? store.sql
          .query<{ rowid: number; text: string }, (string | number)[]>(
            `SELECT m.rowid AS rowid, f.text AS text FROM messages m JOIN msg_fts f ON f.rowid = m.rowid
             WHERE m.proj IS NOT NULL${within} ORDER BY m.ts DESC LIMIT ?`,
          )
          .all(...scope, sources === null ? SCAN_ALL : SCAN_CHAT)
      : store.sql
          .query<{ rowid: number; text: string }, (string | number)[]>(
            `SELECT m.rowid AS rowid, json_extract(m.proj, '$.text') AS text FROM messages m
             WHERE m.proj IS NOT NULL${within} ORDER BY m.ts DESC LIMIT ?`,
          )
          .all(...scope, sources === null ? SCAN_ALL : SCAN_CHAT);
    const near: { rowid: number; score: number }[] = [];
    for (const { rowid, text } of texts) {
      if (seen.has(rowid) || !text) continue;
      const match = fuzzyMatch(query, text);
      if (match) near.push({ rowid, score: match.score });
    }
    // Stable sort: within a score, newest first.
    near.sort((a, b) => b.score - a.score);
    const byRowid = store.sql.query<MessageRow, [number]>('SELECT rowid, * FROM messages WHERE rowid = ?');
    for (const { rowid } of near) {
      if (hits.length === limit) break;
      const row = byRowid.get(rowid);
      if (row) take(row);
    }
    return hits;
  }
}
