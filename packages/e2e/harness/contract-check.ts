/**
 * A strict, hand-written shape checker for everything core may return, derived
 * line by line from packages/contract/src/index.ts.
 *
 * "Every field is always present. 'No value' is null, never undefined/missing."
 * So for every object: every key of the contract type must be present with the
 * right type, and no other key may appear. On top of the shapes it checks the
 * invariants the type comments state (tombstones are empty, `sendAt` only while
 * queued, `view` derivation, ...).
 *
 * The harness runs it on every response body and every SSE event in the whole
 * suite and collects what it finds in `violations`; each test file ends with a
 * test asserting that list is empty (see `contractInvariants`).
 */
import type { Chat, ChatsPage, ErrorBody, Message, MessagesPage, SearchResponse, ServerEvent, Status } from '@bxs/contract';

/** Human-readable findings, de-duplicated. Reset at the start of each test file. */
export const violations: string[] = [];

export function report(problem: string): void {
  if (!violations.includes(problem)) violations.push(problem);
}

// ───────────────────────── a tiny schema language ─────────────────────────

type Spec = (v: unknown, path: string, out: string[]) => void;

const show = (v: unknown) => {
  const s = v === undefined ? 'undefined' : JSON.stringify(v);
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
};

const str: Spec = (v, p, out) => {
  if (typeof v !== 'string') out.push(`${p}: expected string, got ${show(v)}`);
};
const nonEmptyStr: Spec = (v, p, out) => {
  if (typeof v !== 'string' || v === '') out.push(`${p}: expected non-empty string, got ${show(v)}`);
};
const bool: Spec = (v, p, out) => {
  if (typeof v !== 'boolean') out.push(`${p}: expected boolean, got ${show(v)}`);
};
const num: Spec = (v, p, out) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) out.push(`${p}: expected number, got ${show(v)}`);
};
const count: Spec = (v, p, out) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) out.push(`${p}: expected a non-negative integer, got ${show(v)}`);
};
/** Unix epoch MILLISECONDS: an integer far too large to be seconds. */
const ms: Spec = (v, p, out) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1e11) out.push(`${p}: expected epoch milliseconds, got ${show(v)}`);
};
/** ChatCan.deleteWithin: a length of time in milliseconds, not a moment. */
const span: Spec = (v, p, out) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) out.push(`${p}: expected a positive whole number of milliseconds, got ${show(v)}`);
};

/** Settings.undoSendMs: "Range 0–60000". */
const undoMs: Spec = (v, p, out) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 60000) out.push(`${p}: expected an integer in 0–60000, got ${show(v)}`);
};
const literal =
  <T extends string | number | boolean>(...allowed: T[]): Spec =>
  (v, p, out) => {
    if (!allowed.includes(v as T)) out.push(`${p}: expected one of ${allowed.map(show).join(' | ')}, got ${show(v)}`);
  };
const nullable =
  (inner: Spec): Spec =>
  (v, p, out) => {
    if (v !== null) inner(v, p, out);
  };
const arr =
  (inner: Spec): Spec =>
  (v, p, out) => {
    if (!Array.isArray(v)) return void out.push(`${p}: expected array, got ${show(v)}`);
    v.forEach((item, i) => inner(item, `${p}[${i}]`, out));
  };
/** Exact object: every listed key present and not undefined, nothing else. */
const obj =
  (fields: Record<string, Spec>): Spec =>
  (v, p, out) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return void out.push(`${p}: expected object, got ${show(v)}`);
    const rec = v as Record<string, unknown>;
    for (const [k, spec] of Object.entries(fields)) {
      if (!(k in rec) || rec[k] === undefined) out.push(`${p}.${k}: missing (every field must be present; "no value" is null)`);
      else spec(rec[k], `${p}.${k}`, out);
    }
    for (const k of Object.keys(rec)) if (!(k in fields)) out.push(`${p}.${k}: unexpected key, not in the contract type`);
  };

// ───────────────────────── contract types ─────────────────────────

const attachmentKind = literal('image', 'video', 'audio', 'file');

const chatPreview = obj({ text: str, media: nullable(attachmentKind), senderName: str, isMe: bool, ts: ms });
const chatCan = obj({ send: bool, reply: bool, react: bool, edit: bool, delete: bool, deleteWithin: nullable(span) });
const chatFace = obj({ name: str, avatar: nullable(str) });
const participant = obj({ id: nonEmptyStr, name: str, isMe: bool, avatar: nullable(str), chatId: nullable(nonEmptyStr) });

const chat = obj({
  id: nonEmptyStr,
  rev: count,
  title: str,
  kind: literal('dm', 'group'),
  network: str,
  avatar: nullable(nonEmptyStr),
  handle: nullable(nonEmptyStr),
  identity: arr(nonEmptyStr),
  primary: bool,
  notes: str,
  labels: arr(nonEmptyStr),
  view: literal('inbox', 'archive', 'low'),
  lastActivity: nullable(ms),
  preview: nullable(chatPreview),
  unreadCount: count,
  unread: bool,
  archived: bool,
  pinned: bool,
  muted: bool,
  lowPriority: bool,
  draft: nullable(str),
  can: chatCan,
  faces: arr(chatFace),
  participantCount: count,
  participants: nullable(arr(participant)),
  localOnly: bool,
});

const attachment = obj({
  kind: attachmentKind,
  name: nullable(str),
  mime: nullable(str),
  bytes: nullable(num),
  width: nullable(num),
  height: nullable(num),
  url: nullable(nonEmptyStr),
});
const reactor = obj({ name: nonEmptyStr, avatar: nullable(nonEmptyStr), isMe: bool });
const reaction = obj({ key: nonEmptyStr, count, mine: bool, by: arr(reactor), image: nullable(nonEmptyStr) });
const linkPreview = obj({ url: nonEmptyStr, title: nonEmptyStr, summary: nullable(nonEmptyStr), domain: nonEmptyStr, image: nullable(nonEmptyStr) });

/** RichRun: `text` always; a mark is `true` or absent, never false or null; href is absolute http(s); emoji is a same-origin path. */
const richRun: Spec = (v, p, out) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return void out.push(`${p}: expected object, got ${show(v)}`);
  const run = v as Record<string, unknown>;
  if (typeof run.text !== 'string' || run.text === '') out.push(`${p}.text: expected non-empty string, got ${show(run.text)}`);
  for (const [k, value] of Object.entries(run)) {
    if (k === 'text') continue;
    if (['bold', 'italic', 'strike', 'code', 'small', 'mention'].includes(k)) {
      if (value !== true) out.push(`${p}.${k}: a mark is true or absent, got ${show(value)}`);
    } else if (k === 'href') {
      if (typeof value !== 'string' || !/^https?:\/\//.test(value)) out.push(`${p}.href: expected an absolute http(s) url, got ${show(value)}`);
    } else if (k === 'emoji') {
      if (typeof value !== 'string' || !value.startsWith('/api/')) out.push(`${p}.emoji: expected a same-origin url served by core, got ${show(value)}`);
    } else out.push(`${p}.${k}: unexpected key, not in the contract type`);
  }
};
const richBlock: Spec = (v, p, out) => {
  const kind = (v as { kind?: unknown } | null)?.kind;
  if (kind === 'item') obj({ kind: literal('item'), ordered: bool, number: count, depth: count, runs: arr(richRun) })(v, p, out);
  else obj({ kind: literal('para', 'heading', 'quote', 'code'), runs: arr(richRun) })(v, p, out);
  const runs = (v as { runs?: unknown } | null)?.runs;
  if (Array.isArray(runs) && runs.length === 0) out.push(`${p}.runs: a block with nothing in it`);
};

const message = obj({
  id: nonEmptyStr,
  chatId: nonEmptyStr,
  rev: count,
  sortKey: nonEmptyStr,
  ts: ms,
  sender: obj({ id: str, name: str, isMe: bool }),
  text: str,
  rich: nullable(arr(richBlock)),
  kind: literal('text', 'media', 'notice'),
  attachments: arr(attachment),
  links: arr(linkPreview),
  replyToId: nullable(nonEmptyStr),
  replyToText: nullable(str),
  reactions: arr(reaction),
  edited: bool,
  history: arr(str),
  deleted: bool,
  delivery: nullable(literal('queued', 'sending', 'sent', 'failed')),
  error: nullable(nonEmptyStr),
  sendAt: nullable(ms),
  seen: bool,
  localOnly: bool,
  network: nullable(nonEmptyStr),
});

const status = obj({
  contract: num,
  mode: literal('dry', 'live'),
  modeLocked: bool,
  liveChats: nullable(arr(str)),
  beeper: obj({ state: literal('connected', 'connecting', 'down'), live: bool, version: nullable(str), error: nullable(str) }),
  sync: obj({ state: literal('initial', 'idle', 'reconciling'), lastReconcileAt: nullable(ms) }),
  pending: obj({ queued: count, failed: count }),
  dryRun: obj({ messages: count, changes: count }),
  settings: obj({ undoSendMs: undoMs }),
  seq: count,
  epoch: nonEmptyStr,
});

const errorBody = obj({
  error: obj({ code: literal('bad_request', 'forbidden', 'not_found', 'conflict', 'mode_locked', 'unsupported', 'internal'), message: str }),
});

const notice = obj({ level: literal('error', 'info'), text: nonEmptyStr, chatId: nullable(nonEmptyStr), messageId: nullable(nonEmptyStr) });

// ───────────────────────── invariants the comments state ─────────────────────────

export interface CheckContext {
  /** 'http://127.0.0.1:<port>' of the core under test; attachment urls must be same-origin. */
  origin: string;
  /** Chat ids that must never surface (a chat Beeper made by merging others). */
  hiddenChatIds: ReadonlySet<string>;
}

function chatInvariants(c: Chat, p: string, out: string[]): void {
  // CONTRACT §5: "archive if archived; else low if lowPriority; else inbox".
  const expected = c.archived ? 'archive' : c.lowPriority ? 'low' : 'inbox';
  if (c.view !== expected) out.push(`${p}.view: is ${show(c.view)} but archived/lowPriority derive ${show(expected)}`);
  if (c.unreadCount > 0 && !c.unread) out.push(`${p}.unread: false although unreadCount is ${c.unreadCount}`);
  if (c.draft === '') out.push(`${p}.draft: '' (an empty draft clears; it must be null)`);
  if (c.participants && c.participants.filter((x) => x.isMe).length > 1) out.push(`${p}.participants: more than one participant isMe`);
}

function messageInvariants(m: Message, p: string, out: string[], ctx: CheckContext): void {
  if (m.deleted && (m.text !== '' || m.attachments.length > 0)) out.push(`${p}: tombstone must have text '' and attachments []`);
  if (m.error !== null && m.delivery !== 'failed') out.push(`${p}.error: set although delivery is ${show(m.delivery)} (only when 'failed')`);
  if (m.delivery === 'failed' && m.error === null) out.push(`${p}.error: null although delivery is 'failed' ("error says why")`);
  if (m.sendAt !== null && m.delivery !== 'queued') out.push(`${p}.sendAt: set although delivery is ${show(m.delivery)} (only while 'queued')`);
  if (m.delivery === 'queued' && m.sendAt === null) out.push(`${p}.sendAt: null although delivery is 'queued'`);
  if (m.id.startsWith('local:') && !m.sender.isMe) out.push(`${p}: id is local:* but sender.isMe is false`);
  if (m.kind !== 'notice' && m.delivery !== null && !m.sender.isMe) out.push(`${p}.delivery: ${show(m.delivery)} on a message that is not the user's (inbound must be null)`);
  if (m.kind !== 'notice' && m.delivery === null && m.sender.isMe) out.push(`${p}.delivery: null on the user's own message`);
  if (m.replyToText !== null && m.replyToId === null) out.push(`${p}.replyToText: set without replyToId`);
  if (m.deleted && m.rich !== null) out.push(`${p}.rich: a deleted message carries formatting`);
  if (m.rich !== null && m.rich.length === 0) out.push(`${p}.rich: [] (no formatting is null)`);
  if (m.deleted && m.links.length > 0) out.push(`${p}.links: a deleted message carries link previews`);
  for (const [i, l] of m.links.entries()) if (!/^https?:\/\//.test(l.url)) out.push(`${p}.links[${i}].url: not an http(s) url`);
  if (m.seen && !m.sender.isMe) out.push(`${p}.seen: true on a message that is not the user's own`);
  const keys = m.reactions.map((r) => r.key);
  if (new Set(keys).size !== keys.length) out.push(`${p}.reactions: duplicate keys ${show(keys)}`);
  for (const r of m.reactions) {
    if (r.count < 1) out.push(`${p}.reactions: ${show(r.key)} has count ${r.count}`);
    // `by` can never be more people than the count, and the user is in it exactly when the reaction is theirs.
    else if (r.by.length > r.count) out.push(`${p}.reactions: ${show(r.key)} names ${r.by.length} people for a count of ${r.count}`);
    else if (r.by.filter((x) => x.isMe).length !== (r.mine ? 1 : 0)) out.push(`${p}.reactions: ${show(r.key)} is ${r.mine ? '' : 'not '}mine but names the user ${r.by.filter((x) => x.isMe).length} times`);
  }
  for (const [i, a] of m.attachments.entries()) {
    if (a.url === null) continue;
    let ok = false;
    try {
      ok = new URL(a.url, ctx.origin).origin === ctx.origin;
    } catch {
      ok = false;
    }
    if (!ok) out.push(`${p}.attachments[${i}].url: ${show(a.url)} is not same-origin with core`);
  }
  if (ctx.hiddenChatIds.has(m.chatId)) out.push(`${p}.chatId: ${show(m.chatId)} is a merged chat; chatId must be a chat that can appear in a list`);
}

// ───────────────────────── the rev rule ─────────────────────────

/**
 * CONTRACT §2: the UI discards any copy whose rev is <= the one it holds. That
 * is only safe if one (object, rev) pair always means one content. This map
 * remembers what was seen at each rev and reports any contradiction.
 */
const seenAtRev = new Map<string, string>();

export function resetTracking(): void {
  violations.length = 0;
  seenAtRev.clear();
}

function track(scope: string, kind: 'chat' | 'message', key: string, rev: number, value: object, where: string): void {
  const json = JSON.stringify(value, (k, v: unknown) => (kind === 'chat' && k === 'participants' ? undefined : v));
  const at = `${scope} ${kind} ${key} @${rev}`;
  const prev = seenAtRev.get(at);
  if (prev === undefined) seenAtRev.set(at, json);
  else if (prev !== json) report(`rev rule: ${kind} ${key} was seen with two different contents at rev ${rev} (${where}):\n    ${prev}\n    ${json}`);
}

// ───────────────────────── entry points ─────────────────────────

export class ContractChecker {
  constructor(
    private readonly ctx: CheckContext,
    /** Distinguishes core instances so revs of different processes are never compared. */
    private readonly scope: string,
  ) {}

  private run(where: string, fn: (out: string[]) => void): void {
    const out: string[] = [];
    try {
      fn(out);
    } catch (err) {
      out.push(`checker crashed on malformed data: ${String(err)}`);
    }
    for (const problem of out) report(`${where}: ${problem}`);
  }

  private chatIn(v: unknown, p: string, out: string[], participants: 'null' | 'array' | 'either', where: string): void {
    const before = out.length;
    chat(v, p, out);
    if (out.length > before) return;
    const c = v as Chat;
    chatInvariants(c, p, out);
    if (participants === 'null' && c.participants !== null) out.push(`${p}.participants: must be null in list responses and events`);
    if (participants === 'array' && c.participants === null) out.push(`${p}.participants: must be populated by GET /api/chats/:id`);
    if (this.ctx.hiddenChatIds.has(c.id)) out.push(`${p}.id: ${show(c.id)} is a merged chat and must never be presented`);
    track(this.scope, 'chat', c.id, c.rev, c, where);
  }

  private messageIn(v: unknown, p: string, out: string[], where: string): void {
    const before = out.length;
    message(v, p, out);
    if (out.length > before) return;
    const m = v as Message;
    messageInvariants(m, p, out, this.ctx);
    track(this.scope, 'message', `${m.chatId} ${m.id}`, m.rev, m, where);
  }

  status(v: unknown, where: string): void {
    this.run(where, (out) => status(v, 'Status', out));
  }

  chat(v: unknown, where: string, participants: 'null' | 'array' | 'either'): void {
    this.run(where, (out) => this.chatIn(v, 'Chat', out, participants, where));
  }

  message(v: unknown, where: string): void {
    this.run(where, (out) => this.messageIn(v, 'Message', out, where));
  }

  /** `people`: chats of the same people as the listed ones, never one of them, each sharing an identity key with someone. */
  private peopleIn(listed: Chat[], people: Chat[], p: string, out: string[], where: string): void {
    const ids = new Set(listed.map((c) => c?.id));
    // How many of these chats carry each key: someone's other chat shares at least one key with another of them.
    const carried = new Map<string, number>();
    for (const c of [...listed, ...people]) for (const k of new Set(c?.identity ?? [])) carried.set(k, (carried.get(k) ?? 0) + 1);
    people.forEach((c, i) => {
      this.chatIn(c, `${p}.people[${i}]`, out, 'null', where);
      if (ids.has(c?.id)) out.push(`${p}.people[${i}]: ${show(c.id)} is also listed, or is there twice`);
      ids.add(c?.id);
      if (c?.kind !== 'dm' || !(c.identity ?? []).some((k) => (carried.get(k) ?? 0) > 1)) out.push(`${p}.people[${i}]: ${show(c?.id)} is nobody's other chat`);
    });
  }

  chatsPage(v: unknown, where: string): void {
    this.run(where, (out) => {
      obj({ items: arr(() => {}), nextCursor: nullable(nonEmptyStr), seq: count, people: arr(() => {}) })(v, 'ChatsPage', out);
      if (out.length) return;
      const page = v as ChatsPage;
      page.items.forEach((c, i) => {
        this.chatIn(c, `ChatsPage.items[${i}]`, out, 'null', where);
        if (typeof c?.rev === 'number' && c.rev > page.seq) out.push(`ChatsPage.items[${i}].rev ${c.rev} exceeds the page's seq ${page.seq}`);
      });
      this.peopleIn(page.items, page.people, 'ChatsPage', out, where);
    });
  }

  messagesPage(v: unknown, where: string): void {
    this.run(where, (out) => {
      obj({ items: arr(() => {}), hasMore: bool, seq: count })(v, 'MessagesPage', out);
      if (out.length) return;
      const page = v as MessagesPage;
      page.items.forEach((m, i) => {
        this.messageIn(m, `MessagesPage.items[${i}]`, out, where);
        if (typeof m?.rev === 'number' && m.rev > page.seq) out.push(`MessagesPage.items[${i}].rev ${m.rev} exceeds the page's seq ${page.seq}`);
      });
      for (let i = 1; i < page.items.length; i++) {
        if (!(page.items[i - 1]!.sortKey < page.items[i]!.sortKey)) out.push(`MessagesPage.items: not strictly ascending by sortKey at index ${i}`);
      }
    });
  }

  search(v: unknown, where: string): void {
    this.run(where, (out) => {
      obj({ chats: arr(() => {}), messages: arr(() => {}), people: arr(() => {}) })(v, 'SearchResponse', out);
      if (out.length) return;
      const res = v as SearchResponse;
      res.chats.forEach((c, i) => this.chatIn(c, `SearchResponse.chats[${i}]`, out, 'null', where));
      this.peopleIn(res.chats, res.people, 'SearchResponse', out, where);
      res.messages.forEach((hit, i) => {
        const p = `SearchResponse.messages[${i}]`;
        obj({ message: () => {}, chat: obj({ id: nonEmptyStr, title: str, network: str }) })(hit, p, out);
        if (hit && typeof hit === 'object') this.messageIn(hit.message, `${p}.message`, out, where);
        if (hit?.chat && hit.message && hit.chat.id !== hit.message.chatId) out.push(`${p}: chat.id differs from message.chatId`);
      });
    });
  }

  error(v: unknown, where: string, httpStatus: number): void {
    this.run(where, (out) => {
      errorBody(v, 'ErrorBody', out);
      if (out.length) return;
      const code = (v as ErrorBody).error.code;
      const expected: Record<number, string[]> = {
        400: ['bad_request'],
        403: ['forbidden'],
        404: ['not_found'],
        409: ['conflict', 'mode_locked'],
        422: ['unsupported'],
        500: ['internal'],
      };
      const allowed = expected[httpStatus];
      if (allowed && !allowed.includes(code)) out.push(`ErrorBody.error.code: ${show(code)} with HTTP ${httpStatus} (expected ${allowed.join(' | ')})`);
    });
  }

  event(v: unknown, where: string): void {
    this.run(where, (out) => {
      const type = (v as { type?: unknown } | null)?.type;
      const any: Spec = () => {};
      switch (type) {
        case 'hello':
          obj({ type: any, status })(v, 'hello', out);
          break;
        case 'status':
          obj({ type: any, seq: count, status })(v, 'status', out);
          break;
        case 'chat.upserted':
          obj({ type: any, seq: count, chat: any })(v, 'chat.upserted', out);
          this.chatIn((v as { chat: unknown }).chat, 'chat.upserted.chat', out, 'null', where);
          break;
        case 'chat.removed':
          obj({ type: any, seq: count, chatId: nonEmptyStr })(v, 'chat.removed', out);
          break;
        case 'message.upserted':
          obj({ type: any, seq: count, message: any })(v, 'message.upserted', out);
          this.messageIn((v as { message: unknown }).message, 'message.upserted.message', out, where);
          break;
        case 'message.removed': {
          obj({ type: any, seq: count, chatId: nonEmptyStr, messageId: nonEmptyStr })(v, 'message.removed', out);
          const chatId = (v as { chatId?: unknown }).chatId;
          if (typeof chatId === 'string' && this.ctx.hiddenChatIds.has(chatId)) out.push(`message.removed.chatId: ${show(chatId)} is a merged chat`);
          break;
        }
        case 'notice':
          obj({ type: any, seq: count, notice })(v, 'notice', out);
          break;
        case 'reset':
          obj({ type: any, seq: count })(v, 'reset', out);
          break;
        default:
          out.push(`event: unknown type ${show(type)}`);
      }
    });
  }
}

export type { Chat, Message, Status, ServerEvent };
