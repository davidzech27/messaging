import type { Chat, ChatCan, ChatPreview, Participant, View, ChatFace } from '@bxs/contract';
import type { BChat, BMessage, BUser } from '../beeper/port.ts';
import { type OpRow, type Ops, payloadOf } from '../outbox/ops.ts';
import type { ChatRow, MessageRow, Store, Unit } from '../store.ts';
import { fold, parseJson, parseTs, shortHash, singleLine } from '../util.ts';
import { type MessageBody, participantAvatarUrl } from './message.ts';
import { plainText } from './rich.ts';

export type ChatBody = Omit<Chat, 'rev'>;

/** The triage state Beeper holds for a chat, and what our pending writes turn it into. */
export interface ChatFlags {
  archived: boolean;
  unreadCount: number;
  marked: boolean;
  pinned: boolean;
  muted: boolean;
  low: boolean;
}

interface Raws {
  own: BChat;
  members: BChat[];
}

function rawsOf(_store: Store, row: ChatRow): Raws {
  // A listed chat is one Beeper chat. (`members` is from when a merged chat was presented as the union of its members.)
  return { own: parseJson<BChat>(row.raw) ?? { id: row.id }, members: [] };
}

/**
 * Whether a merged chat carries its own triage state or only its members do is
 * UNVERIFIED, so: the merged chat's own field when present, else derived from members.
 */
export function mirrorFlags(store: Store, row: ChatRow): ChatFlags {
  const { own, members } = rawsOf(store, row);
  const pick = (key: 'isArchived' | 'isMarkedUnread' | 'isPinned' | 'isMuted' | 'isLowPriority', all: boolean) => {
    if (typeof own[key] === 'boolean') return own[key] as boolean;
    if (members.length === 0) return false;
    return all ? members.every((m) => m[key] === true) : members.some((m) => m[key] === true);
  };
  const count = (c: BChat) => (typeof c.unreadCount === 'number' && c.unreadCount > 0 ? c.unreadCount : 0);
  return {
    archived: pick('isArchived', true),
    unreadCount: Math.max(count(own), members.reduce((sum, m) => sum + count(m), 0)),
    marked: pick('isMarkedUnread', false),
    pinned: pick('isPinned', false),
    muted: pick('isMuted', true),
    low: pick('isLowPriority', true),
  };
}

export function foldChat(mirror: ChatFlags, overlays: OpRow[]): ChatFlags {
  const flags = { ...mirror };
  for (const op of overlays) {
    switch (op.kind) {
      case 'archive':
        flags.archived = payloadOf(op, 'archive').archived;
        break;
      case 'read':
        // Messages that arrive after the user read the chat still count.
        flags.unreadCount = Math.max(0, mirror.unreadCount - payloadOf(op, 'read').base);
        flags.marked = false;
        break;
      case 'unread':
        flags.marked = true;
        break;
      case 'pin':
        flags.pinned = payloadOf(op, 'pin').value;
        break;
      case 'mute':
        flags.muted = payloadOf(op, 'mute').value;
        break;
      case 'low':
        flags.low = payloadOf(op, 'low').value;
        break;
    }
  }
  return flags;
}

function shown(op: OpRow, mirror: ChatFlags): boolean {
  switch (op.kind) {
    case 'archive':
      return mirror.archived === payloadOf(op, 'archive').archived;
    case 'read':
      return !mirror.marked && (mirror.unreadCount === 0 || mirror.unreadCount < payloadOf(op, 'read').base);
    case 'unread':
      return mirror.marked;
    case 'pin':
      return mirror.pinned === payloadOf(op, 'pin').value;
    case 'mute':
      return mirror.muted === payloadOf(op, 'mute').value;
    case 'low':
      return mirror.low === payloadOf(op, 'low').value;
    default:
      return false;
  }
}

/** Overlays still in force for a chat; completed ones the mirror already reflects are retired on the way. */
export function liveOverlays(ops: Ops, unit: Unit | null, row: ChatRow, mirror: ChatFlags): OpRow[] {
  const out: OpRow[] = [];
  for (const op of ops.chatOverlays(row.id)) {
    if (op.state === 'done' && shown(op, mirror)) {
      if (unit) ops.retire(unit, op);
    } else out.push(op);
  }
  return out;
}

/** The member a send to a merged chat is routed to (Beeper: the default, else the most recently active). */
export function sendTarget(store: Store, listId: string): string {
  const memberIds = store.members(listId);
  if (memberIds.length === 0) return listId;
  const own = parseJson<BChat>(store.chat(listId)?.raw);
  const preferred = own?.merge?.defaultChatID;
  if (preferred && memberIds.includes(preferred)) return preferred;
  let best = memberIds[0] as string;
  let bestTs = -1;
  for (const id of memberIds) {
    const row = store.chat(id);
    const ts = Math.max(parseTs(parseJson<BChat>(row?.raw)?.lastActivity), row?.last_activity ?? 0);
    if (ts > bestTs) [best, bestTs] = [id, ts];
  }
  return best;
}

/** Levels are -2..2 and unsupported ones are simply absent, so a missing level in a present object means no. */
export function canOf(chat: BChat | null, readOnly: boolean): ChatCan {
  const caps = chat?.capabilities;
  const level = (v: number | undefined) => (caps ? typeof v === 'number' && v >= 1 : true);
  const send = !readOnly;
  return {
    send,
    reply: send && level(caps?.reply),
    react: level(caps?.reaction),
    edit: level(caps?.edit),
    delete: caps ? level(caps.delete) || caps.deleteForMe === true : true,
    deleteWithin: deleteWindow(chat),
  };
}

/** Beeper reports no capabilities at all for iMessage, where Apple allows an unsend for two minutes and Beeper's attempt after that just fails. */
const IMESSAGE_UNSEND_MS = 120_000;

function deleteWindow(chat: BChat | null): number | null {
  const seconds = chat?.capabilities?.deleteMaxAge;
  if (typeof seconds === 'number' && seconds > 0) return seconds * 1000;
  return chat?.network === 'iMessage' ? IMESSAGE_UNSEND_MS : null;
}

/** `2 minutes`, `1 hour`, `24 hours`: a window in the largest unit that divides it. */
export function spanText(ms: number): string {
  const [n, unit] = ms % 3_600_000 === 0 ? [ms / 3_600_000, 'hour'] : ms % 60_000 === 0 ? [ms / 60_000, 'minute'] : [Math.round(ms / 1000), 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

const nameOf = (u: BUser) => u.fullName || u.username || u.phoneNumber || u.email || u.id;

/** In a DM, the person who is not the user. */
function counterpart({ own, members }: Raws): BUser | null {
  for (const chat of [own, ...members]) {
    const other = chat.participants?.items?.find((u) => typeof u?.id === 'string' && u.isSelf !== true);
    if (other) return other;
  }
  return null;
}

/**
 * Chat.identity: what the other person in a DM is known by. A phone number is
 * its last ten digits (so a country code written or left out is the same
 * number), an email is lower case, and a name counts only when it is two words
 * or more (first names collide too often to mean the same person).
 */
function identityOf({ own, members }: Raws): string[] {
  const keys = new Set<string>();
  for (const chat of [own, ...members]) {
    const other = chat.participants?.items?.find((u) => typeof u?.id === 'string' && u.isSelf !== true);
    if (!other) continue;
    const digits = (other.phoneNumber ?? '').replace(/\D/g, '');
    if (digits.length >= 7) keys.add(`phone:${digits.slice(-10)}`);
    const email = (other.email ?? '').trim().toLowerCase();
    if (email.includes('@')) keys.add(`email:${email}`);
    const name = fold(other.fullName ?? '').trim().replace(/\s+/g, ' ');
    if (name.split(' ').length >= 2 && /\p{L}/u.test(name)) keys.add(`name:${name}`);
  }
  return [...keys].sort();
}

/** Where the chat's picture comes from: the chat's own, a merged member's, or in a DM the other person's. */
export function avatarSource(store: Store, row: ChatRow): string | null {
  const raws = rawsOf(store, row);
  const dm = (raws.own.type ?? raws.members[0]?.type) !== 'group';
  const candidates = [raws.own.imgURL, ...raws.members.map((m) => m.imgURL), dm ? counterpart(raws)?.imgURL : null];
  return candidates.find((v): v is string => typeof v === 'string' && v !== '') ?? null;
}

export function avatarUrl(listId: string, source: string): string {
  // The hash changes when the picture does, so the browser may cache each version for good.
  return `/api/chats/${encodeURIComponent(listId)}/avatar?v=${shortHash(source)}`;
}

/**
 * The one-to-one chat with each person, by their id, on one network: how a
 * group's member leads to the chat with them. Worked out when a chat is read
 * whole (GET chat), not for lists.
 */
function directChats(store: Store, network: string | undefined): Map<string, string> {
  const found = new Map<string, string>();
  for (const row of store.listedChats()) {
    const raw = parseJson<BChat>(row.raw);
    if (!raw || raw.type === 'group' || raw.network !== network || store.members(row.id).length > 0) continue;
    const other = counterpart({ own: raw, members: [] });
    if (other && !found.has(other.id)) found.set(other.id, row.id);
  }
  return found;
}

/** `direct`: also say which one-to-one chat each leads to (a scan of every chat: for a chat read whole, not for lists). */
export function participantsOf(store: Store, row: ChatRow, direct = false): Participant[] {
  const { own, members } = rawsOf(store, row);
  const seen = new Map<string, Participant>();
  const chatWith = direct && own.type === 'group' ? directChats(store, own.network) : new Map<string, string>();
  let me = false;
  for (const chat of [own, ...members]) {
    for (const user of chat.participants?.items ?? []) {
      if (typeof user?.id !== 'string' || seen.has(user.id)) continue;
      // The user has one identity per network; a merged chat still lists them once.
      if (user.isSelf === true && me) continue;
      me ||= user.isSelf === true;
      const avatar = typeof user.imgURL === 'string' && user.imgURL !== '' ? participantAvatarUrl(row.id, user.id) : null;
      seen.set(user.id, { id: user.id, name: nameOf(user), isMe: user.isSelf === true, avatar, chatId: user.isSelf === true ? null : (chatWith.get(user.id) ?? null) });
    }
  }
  return [...seen.values()];
}

/**
 * Chat.faces: the last two other people to have sent something in a group, the
 * latest first, made up to two from its members.
 */
function facesOf(store: Store, row: ChatRow, people: Participant[]): ChatFace[] {
  const known = new Map(people.map((p) => [p.id, p]));
  const faces = new Map<string, ChatFace>();
  for (const message of newestRows(store, row.id, 40)) {
    const body = parseJson<MessageBody>(message.proj);
    if (!body || body.deleted || body.kind === 'notice' || body.sender.isMe || faces.has(body.sender.id)) continue;
    const person = known.get(body.sender.id);
    faces.set(body.sender.id, { name: person?.name ?? body.sender.name, avatar: person?.avatar ?? null });
    if (faces.size === 2) break;
  }
  for (const p of people) {
    if (faces.size === 2) break;
    if (!p.isMe && !faces.has(p.id)) faces.set(p.id, { name: p.name, avatar: p.avatar });
  }
  return [...faces.values()];
}

function previewOf(newest: MessageRow[]): ChatPreview | null {
  for (const row of newest) {
    const body = parseJson<MessageBody>(row.proj);
    if (!body || body.deleted) continue;
    return {
      text: singleLine(body.text, 200),
      media: body.text ? null : (body.attachments[0]?.kind ?? null),
      senderName: body.sender.name,
      isMe: body.sender.isMe,
      ts: body.ts,
    };
  }
  return null;
}

/**
 * iMessage's tapbacks arrive as rows of their own, hidden from the thread, that say in words what
 * someone did: `{{sender}} loved "see you at 8"`. When one is newer than everything shown, it is
 * what happened last in the chat, and the row says so: `Loved "see you at 8"`. The quote is our own
 * projection of the message it is on, not Beeper's wording.
 */
const TAPBACK = /^(?:\{\{sender\}\}|You)\s+([a-z][a-z ]*?)\s+(a message\b.*|an? \w+\b.*|["“]([\s\S]*)["”])$/i;

const ATTACHED: Record<string, string> = { image: 'a picture', gif: 'a GIF', video: 'a video', audio: 'an audio message', voice: 'a voice message', sticker: 'a sticker' };

function tapbackPreview(store: Store, listId: string, shown: MessageRow | undefined): ChatPreview | null {
  let best: MessageRow | null = null;
  for (const source of store.sources(listId)) {
    const row = store.sql
      .query<MessageRow, [string, string]>(
        `SELECT rowid, * FROM messages WHERE chat_id = ? AND hidden = 1 AND reply_to IS NOT NULL AND sort_key > ? ORDER BY sort_key DESC LIMIT 1`,
      )
      .get(source, shown?.sort_key ?? '');
    if (row && (!best || row.sort_key > best.sort_key)) best = row;
  }
  const raw = parseJson<BMessage>(best?.raw);
  const said = TAPBACK.exec(plainText(raw?.text));
  const verb = said?.[1];
  if (!best || !raw || !verb || raw.isDeleted) return null;
  const on = parseJson<MessageBody>(store.threadMessage(listId, best.reply_to ?? '')?.proj);
  // Our own copy of the message when we hold it; otherwise the words Beeper quoted.
  const quoted = singleLine(on ? (on.deleted ? '' : on.text) : (said?.[3] ?? ''), 160);
  const what = quoted ? `“${quoted}”` : on && !on.deleted && on.attachments[0] ? ATTACHED[on.attachments[0].kind] ?? 'an attachment' : 'a message';
  return {
    text: `${verb[0]!.toUpperCase()}${verb.slice(1).toLowerCase()} ${what}`,
    media: null,
    senderName: raw.senderName ?? '',
    isMe: best.is_me === 1,
    ts: best.ts,
  };
}

function newestRows(store: Store, listId: string, count: number): MessageRow[] {
  const rows: MessageRow[] = [];
  for (const source of store.sources(listId)) {
    rows.push(
      ...store.sql
        .query<MessageRow, [string, number]>(
          'SELECT rowid, * FROM messages WHERE chat_id = ? AND hidden = 0 ORDER BY sort_key DESC LIMIT ?',
        )
        .all(source, count),
    );
  }
  return rows.sort((a, b) => (a.sort_key < b.sort_key ? 1 : -1)).slice(0, count);
}

export interface ChatProjection {
  body: ChatBody;
  searchText: string;
}

export function projectChat(store: Store, ops: Ops, unit: Unit | null, row: ChatRow): ChatProjection {
  const raws = rawsOf(store, row);
  const { own, members } = raws;
  const mirror = mirrorFlags(store, row);
  const overlays = liveOverlays(ops, unit, row, mirror);
  const flags = foldChat(mirror, overlays);

  const newest = newestRows(store, row.id, 4);
  const lastActivity = Math.max(
    parseTs(own.lastActivity),
    ...members.map((m) => parseTs(m.lastActivity)),
    newest[0]?.ts ?? 0,
  );

  const target = members.length > 0 ? parseJson<BChat>(store.chat(sendTarget(store, row.id))?.raw) : own;
  const capsFrom = own.capabilities ? own : target;
  const networks = members.length > 0 ? [...new Set(members.map((m) => m.network).filter(Boolean))] : [];
  const people = participantsOf(store, row);
  const view: View = flags.archived ? 'archive' : flags.low ? 'low' : 'inbox';
  const title = own.title || members.find((m) => m.title)?.title || '';
  const kind = (own.type ?? members[0]?.type) === 'group' ? 'group' : 'dm';
  const picture = avatarSource(store, row);
  const other = kind === 'dm' ? counterpart(raws) : null;
  const merged = store.mergedInto(row.id);

  const body: ChatBody = {
    id: row.id,
    title,
    kind,
    network: networks.length > 0 ? networks.join(' + ') : (own.network ?? ''),
    avatar: picture ? avatarUrl(row.id, picture) : null,
    faces: kind === 'group' ? facesOf(store, row, people) : [],
    handle: other?.username || other?.phoneNumber || other?.email || null,
    // Split off by the user: alone. Linked by the user: one more key, of core's making.
    // Merged by Beeper with other chats: they share a key, so they are one person's platforms.
    identity: kind !== 'dm' || row.split ? [] : [...identityOf(raws), ...(merged ? [`merge:${merged}`] : []), ...(row.link ? [`link:${row.link}`] : [])],
    view,
    lastActivity: lastActivity > 0 ? lastActivity : null,
    preview: tapbackPreview(store, row.id, newest[0]) ?? previewOf(newest),
    unreadCount: flags.unreadCount,
    unread: flags.unreadCount > 0 || flags.marked,
    archived: flags.archived,
    pinned: flags.pinned,
    muted: flags.muted,
    lowPriority: flags.low,
    draft: row.draft || null,
    primary: row.is_primary === 1,
    notes: row.notes ?? '',
    labels: parseJson<string[]>(row.labels) ?? [],
    can: canOf(capsFrom, own.isReadOnly === true || target?.isReadOnly === true),
    participantCount: Math.max(own.participants?.total ?? 0, people.length),
    participants: null,
    localOnly: overlays.some((op) => op.state === 'local'),
  };
  // What a chat is found by: its title, then the people in it and the handle it is reached at.
  return { body, searchText: `${fold(title)}\n${[...people.map((p) => p.name), body.handle ?? ''].map(fold).join(' ')}` };
}
