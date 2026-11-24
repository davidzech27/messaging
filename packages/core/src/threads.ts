import type { MessagesPage } from '@bxs/contract';
import { readMessage } from './project/index.ts';
import type { ChatRow, MessageRow, Store } from './store.ts';
import type { Sync } from './sync/connector.ts';
import { sleep } from './util.ts';

/** The only read allowed to wait on Beeper, and only this long. */
const WAIT_MS = 3000;
const TOP = '￿';

interface Slice {
  rows: MessageRow[];
  /** Sources whose stored history does not reach far enough back to vouch for this slice. */
  short: string[];
  /** Rows older than this may have gaps; null = none are in doubt. */
  safeFrom: string | null;
  /** More exists further back, stored here or still at Beeper. */
  more: boolean;
}

/**
 * Thread paging over one or several Beeper chats (a merged chat is the union of
 * its members). Each source keeps a "floor": the stored messages from there up
 * to the newest are contiguous. A page is served only from above every floor it
 * depends on; reaching further back first extends the source from Beeper.
 */
export class Threads {
  constructor(
    private store: Store,
    private sync: Sync,
  ) {}

  private slice(listId: string, before: string, limit: number): Slice {
    const { store } = this;
    const rows: MessageRow[] = [];
    const sources = store.sources(listId).map((id) => ({ id, row: store.chat(id) }));
    for (const { id, row } of sources) {
      // A source that was never loaded contributes only what was composed here.
      const floor = row?.floor_key ?? TOP;
      rows.push(
        ...store.sql
          .query<MessageRow, [string, string, string, number]>(
            `SELECT rowid, * FROM messages WHERE chat_id = ? AND proj IS NOT NULL AND sort_key < ?
               AND (sort_key >= ? OR is_local = 1) ORDER BY sort_key DESC LIMIT ?`,
          )
          .all(id, before, floor, limit + 1),
      );
    }
    rows.sort((a, b) => (a.sort_key < b.sort_key ? 1 : a.sort_key > b.sort_key ? -1 : 0));
    const moreLocal = rows.length > limit;
    const page = rows.slice(0, limit);
    const oldest = page.length === limit ? (page[limit - 1] as MessageRow).sort_key : null;

    const short: string[] = [];
    let safeFrom: string | null = null;
    let more = moreLocal;
    for (const { id, row } of sources) {
      if (!row || row.history_complete || store.members(id).length > 0) continue;
      more = true;
      const floor = row.floor_key;
      // Fine if the page is full and ends above this source's floor: nothing of it is missing in between.
      if (floor !== null && oldest !== null && floor <= oldest) continue;
      short.push(id);
      const bound = floor ?? TOP;
      if (safeFrom === null || bound > safeFrom) safeFrom = bound;
    }
    return { rows: page, short, safeFrom, more };
  }

  async page(chat: ChatRow, before: string | null, limit: number): Promise<MessagesPage> {
    const { store, sync } = this;
    const upper = before ?? TOP;
    if (before === null) sync.refreshThread(chat.id);
    const deadline = Date.now() + WAIT_MS;
    let slice = this.slice(chat.id, upper, limit);
    while (slice.short.length > 0 && sync.connected) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const loads = Promise.all(slice.short.map((id) => sync.loadOlder(id))).then(
        () => true,
        () => false,
      );
      const ok = await Promise.race([loads, sleep(left).then(() => false)]);
      if (!ok) break;
      slice = this.slice(chat.id, upper, limit);
    }
    // Local rows (unsent messages) are always safe; network rows below a doubtful floor are held back.
    const safeFrom = slice.safeFrom;
    const items = (safeFrom === null ? slice.rows : slice.rows.filter((r) => r.is_local === 1 || r.sort_key >= safeFrom))
      .map(readMessage)
      .reverse();
    return { items, hasMore: slice.more, seq: store.seq };
  }
}
