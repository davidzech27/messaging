import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Mirror of Beeper chats plus our local columns and the cached projection.
CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY,
  raw TEXT NOT NULL,
  list_fp TEXT,
  merged_into TEXT,
  removed INTEGER NOT NULL DEFAULT 0,
  floor_key TEXT,
  oldest_cursor TEXT,
  history_complete INTEGER NOT NULL DEFAULT 0,
  refreshed_at INTEGER NOT NULL DEFAULT 0,
  draft TEXT,
  notes TEXT,
  labels TEXT,
  link TEXT,
  split INTEGER NOT NULL DEFAULT 0,
  is_primary INTEGER NOT NULL DEFAULT 0,
  proj TEXT,
  rev INTEGER NOT NULL DEFAULT 0,
  view TEXT,
  last_activity INTEGER NOT NULL DEFAULT 0,
  search_text TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS chats_list ON chats(view, last_activity DESC, id) WHERE proj IS NOT NULL;
CREATE INDEX IF NOT EXISTS chats_merged ON chats(merged_into) WHERE merged_into IS NOT NULL;

CREATE TABLE IF NOT EXISTS merge_members (
  merged_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  pos INTEGER NOT NULL,
  PRIMARY KEY (merged_id, member_id)
);

-- Mirror rows (is_local = 0, id = Beeper id) and rows composed here (is_local = 1, id = local:<clientId>).
CREATE TABLE IF NOT EXISTS messages (
  chat_id TEXT NOT NULL,
  id TEXT NOT NULL,
  is_local INTEGER NOT NULL DEFAULT 0,
  raw TEXT,
  ts INTEGER NOT NULL,
  sort_key TEXT NOT NULL,
  is_me INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  reply_to TEXT,
  text TEXT,
  delivery TEXT,
  error TEXT,
  send_at INTEGER,
  local_only INTEGER NOT NULL DEFAULT 0,
  route_chat_id TEXT,
  pending_id TEXT,
  remote_id TEXT,
  key_fixed INTEGER NOT NULL DEFAULT 0,
  send_started_at INTEGER,
  proj TEXT,
  rev INTEGER NOT NULL DEFAULT 0,
  -- JSON array: what the message said before each edit core saw, oldest first.
  versions TEXT,
  PRIMARY KEY (chat_id, id)
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(chat_id, sort_key);
CREATE UNIQUE INDEX IF NOT EXISTS messages_local ON messages(id) WHERE is_local = 1;
CREATE INDEX IF NOT EXISTS messages_reply ON messages(reply_to) WHERE reply_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS messages_delivery ON messages(delivery, send_at) WHERE is_local = 1;

-- Every network id (pending or final) that ever stood for one of our own sends.
CREATE TABLE IF NOT EXISTS bindings (
  remote_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  local_id TEXT NOT NULL,
  PRIMARY KEY (remote_id, chat_id)
);

CREATE TABLE IF NOT EXISTS client_ids (client_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, created_at INTEGER NOT NULL);

-- The outbox. overlay = 1 while the op's effect is laid over the mirror.
CREATE TABLE IF NOT EXISTS ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  src_chat_id TEXT,
  message_id TEXT,
  payload TEXT NOT NULL,
  accepted_mode TEXT NOT NULL,
  state TEXT NOT NULL,
  overlay INTEGER NOT NULL DEFAULT 1,
  run_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS ops_state ON ops(state, run_at);
CREATE INDEX IF NOT EXISTS ops_chat ON ops(chat_id) WHERE overlay = 1;
CREATE INDEX IF NOT EXISTS ops_message ON ops(message_id) WHERE message_id IS NOT NULL;
`;

export interface Db {
  sql: Database;
  /** False when this SQLite build has no FTS5 (macOS system SQLite can lack it); search then uses LIKE. */
  fts: boolean;
}

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const sql = new Database(path, { create: true });
  sql.run('PRAGMA journal_mode = WAL');
  sql.run('PRAGMA synchronous = NORMAL');
  sql.run('PRAGMA busy_timeout = 3000');
  sql.run(SCHEMA);
  // Databases made before edit history was kept.
  const columns = sql.query<{ name: string }, []>('PRAGMA table_info(messages)').all();
  if (!columns.some((c) => c.name === 'versions')) sql.run('ALTER TABLE messages ADD COLUMN versions TEXT');
  // Databases made before notes, labels and people were kept.
  const chatColumns = new Set(sql.query<{ name: string }, []>('PRAGMA table_info(chats)').all().map((c) => c.name));
  for (const [name, type] of [['notes', 'TEXT'], ['labels', 'TEXT'], ['link', 'TEXT'], ['split', 'INTEGER NOT NULL DEFAULT 0'], ['is_primary', 'INTEGER NOT NULL DEFAULT 0']] as const) {
    if (!chatColumns.has(name)) sql.run(`ALTER TABLE chats ADD COLUMN ${name} ${type}`);
  }
  let fts = true;
  try {
    sql.run(`CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(text, tokenize = 'unicode61 remove_diacritics 2')`);
  } catch {
    fts = false;
  }
  return { sql, fts };
}
