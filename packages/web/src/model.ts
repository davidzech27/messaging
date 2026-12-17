/** Pure rules over contract objects. No DOM, no signals, no I/O. */
import type { Chat, Message, Ms, Participant, RichBlock, Status, View } from '@bxs/contract';

// ───────────────────────────── The rev rule ─────────────────────────────

/** CONTRACT §2. The only implementation; every incoming Chat and Message passes through it. */
export function supersedes(held: { rev: number } | undefined, incoming: { rev: number }): boolean {
  return held === undefined || incoming.rev > held.rev;
}

/** Returns `held` itself when the incoming copy is discarded. */
export function mergeChat(held: Chat | undefined, incoming: Chat): Chat {
  if (held === undefined) return incoming;
  if (!supersedes(held, incoming)) {
    // The same chat fetched whole (GET chat) at the rev already held: only its participants are news.
    return incoming.rev === held.rev && held.participants === null && incoming.participants !== null ? { ...held, participants: incoming.participants } : held;
  }
  // Lists and events carry participants: null; that must not erase a list we already hold.
  return incoming.participants === null && held.participants !== null
    ? { ...incoming, participants: held.participants }
    : incoming;
}

// ───────────────────────────── Lists ─────────────────────────────

type ListKey = Pick<Chat, 'lastActivity' | 'id'>;

/** lastActivity descending (a chat with none comes last), ties by id ascending. */
export function compareChats(a: ListKey, b: ListKey): number {
  return (b.lastActivity ?? 0) - (a.lastActivity ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * A view's list: every held chat whose `view` matches, in order. Membership is
 * core's `chat.view`, never derived here. `floor` is the last row of the last page
 * fetched while more pages remain; chats sorting below it (held because search
 * returned them) are left out until paging reaches them, so the list has no gap.
 */
export function listFor(chats: Iterable<Chat>, view: View, floor: ListKey | null): Chat[] {
  const out: Chat[] = [];
  for (const c of chats) {
    if (c.view === view && (floor === null || compareChats(c, floor) <= 0)) out.push(c);
  }
  return out.sort(compareChats);
}

// ───────────────────────────── People ─────────────────────────────

/**
 * One person can be reached on several networks: DMs that share any identity
 * key (see Chat.identity) are that person's chats. Returns, for every chat id,
 * the chats of its person, the most recently active first. A group, or a DM
 * nothing is known about, is alone in its list.
 */
export function peopleOf(chats: Iterable<Chat>): Map<string, Chat[]> {
  const all = [...chats];
  const parent = new Map<string, string>();
  const root = (id: string): string => {
    let at = id;
    while (parent.get(at) !== at) at = parent.get(at)!;
    parent.set(id, at);
    return at;
  };
  const byKey = new Map<string, string>();
  for (const chat of all) {
    parent.set(chat.id, chat.id);
    if (chat.kind !== 'dm') continue;
    for (const key of chat.identity) {
      const other = byKey.get(key);
      if (other === undefined) byKey.set(key, chat.id);
      else parent.set(root(chat.id), root(other));
    }
  }
  const groups = new Map<string, Chat[]>();
  for (const chat of all) {
    const at = root(chat.id);
    groups.set(at, [...(groups.get(at) ?? []), chat]);
  }
  const out = new Map<string, Chat[]>();
  for (const group of groups.values()) {
    group.sort(compareChats);
    for (const chat of group) out.set(chat.id, group);
  }
  return out;
}

/** A name for a person that does not depend on which of their chats is asked about, or on their order. */
export function personKey(group: readonly Chat[]): string {
  return group.reduce((least, c) => (c.id < least ? c.id : least), group[0]?.id ?? '');
}

/** What a platform's tab says: the network; with how the person is reached there, when two tabs are on one network. */
/**
 * Which platform stands for a person nobody chose one for, the first first:
 * texting, then the messengers people are most reached on, then the rest.
 * Names as Beeper may give them, lower case, letters and digits only.
 */
const PLATFORM_ORDER: readonly (readonly string[])[] = [
  ['imessage', 'sms'],
  ['googlemessages', 'gmessages', 'rcs', 'androidsms'],
  ['googlevoice', 'gvoice'],
  ['whatsapp'],
  ['signal'],
  ['telegram'],
  ['instagram'],
  ['messenger', 'facebook', 'facebookmessenger', 'fbmessenger'],
  ['discord'],
  ['x', 'twitter', 'xtwitter', 'twitterx'],
  ['linkedin'],
  ['slack'],
  ['googlechat', 'gchat', 'hangouts'],
  ['line'],
];

/** Where a network stands in that order; one not in it comes after all that are. */
export function platformRank(network: string): number {
  const name = network.toLowerCase().replace(/[^a-z0-9]/g, '');
  const at = PLATFORM_ORDER.findIndex((names) => names.includes(name));
  return at < 0 ? PLATFORM_ORDER.length : at;
}

/** What a list row says of itself. */
export interface RowName {
  id: string;
  name: string;
  network: string;
  handle: string | null;
}

/**
 * What a row adds to its name so it is not taken for another: nothing when the
 * name is the only one of its kind; the platform when another row has the name;
 * the handle too when that one is on the same platform.
 */
export function hintsFor(rows: readonly RowName[]): Map<string, { network: string; handle: string | null }> {
  const hints = new Map<string, { network: string; handle: string | null }>();
  for (const row of rows) {
    const same = rows.filter((r) => r.id !== row.id && r.name === row.name);
    if (same.length === 0) continue;
    hints.set(row.id, { network: row.network, handle: same.some((r) => r.network === row.network) ? row.handle : null });
  }
  return hints;
}

export function tabLabel(chat: Chat, group: readonly Chat[]): string {
  const twice = group.some((c) => c.id !== chat.id && c.network === chat.network);
  return twice && chat.handle ? `${chat.network} · ${chat.handle}` : chat.network;
}

// ───────────────────────────── Threads ─────────────────────────────

export function compareMessages(a: Message, b: Message): number {
  return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** One row per id, rev rule applied, sorted by sortKey. Returns `held` itself when nothing changed. */
export function mergeMessages(held: readonly Message[], incoming: readonly Message[]): readonly Message[] {
  const byId = new Map(held.map((m) => [m.id, m]));
  let changed = false;
  for (const m of incoming) {
    if (supersedes(byId.get(m.id), m)) {
      byId.set(m.id, m);
      changed = true;
    }
  }
  return changed ? [...byId.values()].sort(compareMessages) : held;
}

/** sortKey of the oldest row core has confirmed; the `before` cursor for paging. */
export function oldestKey(messages: readonly Message[]): string | null {
  return messages.find((m) => m.rev > 0)?.sortKey ?? null;
}

/**
 * An event for a message older than everything loaded, while older pages remain,
 * would leave a hole that paging then skips. Such events are dropped; paging fetches them.
 */
export function inWindow(thread: { messages: readonly Message[]; hasMore: boolean }, m: Message): boolean {
  if (!thread.hasMore || thread.messages.some((x) => x.id === m.id)) return true;
  const oldest = oldestKey(thread.messages);
  return oldest === null || m.sortKey > oldest;
}

/**
 * sortKey is opaque and core assigns it, but an optimistic row needs one that sorts
 * last. This one is never sent to core and is replaced by the POST response.
 */
export function keyAfter(messages: readonly Message[]): string {
  return `${messages[messages.length - 1]?.sortKey ?? ''}￿`;
}

export interface Run {
  /** The user's own run: drawn on the right. */
  me: boolean;
  /** Muted label above the run; null = unlabelled. */
  name: string | null;
  /** Shown when more than an hour has passed since the previous message. */
  time: Ms | null;
  messages: Message[];
}

/** What the transcript shows: everything. An unsent message stays, as a line saying it was unsent. */
export function shown(messages: readonly Message[]): readonly Message[] {
  return messages;
}

const RUN_GAP: Ms = 60 * 60_000;

/**
 * Consecutive messages from one sender form a run. Own runs sit on the right and
 * need no label. In a DM the other person's runs carry none either; in a group they carry the name.
 */
export function toRuns(messages: readonly Message[], group: boolean): Run[] {
  const runs: Run[] = [];
  let who: string | null = null;
  let last: Message | undefined;
  for (const m of messages) {
    const sender = m.kind === 'notice' ? '\0notice' : m.sender.isMe ? '\0me' : m.sender.id;
    const gap = last === undefined || m.ts - last.ts > RUN_GAP;
    if (gap || sender !== who) {
      const me = m.kind !== 'notice' && m.sender.isMe;
      const name = m.kind === 'notice' || me || !group ? null : m.sender.name;
      runs.push({ me, name, time: gap ? m.ts : null, messages: [] });
    }
    runs[runs.length - 1]!.messages.push(m);
    who = sender;
    last = m;
  }
  return runs;
}

// ───────────────────────────── Text ─────────────────────────────

export function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/** How a chat is reached: its network, and the person's handle or, for a group, how many are in it. */
export function reachLine(chat: Chat): string {
  const more = chat.kind === 'group' ? `${chat.participantCount} people` : chat.handle;
  return more ? `${chat.network} · ${more}` : chat.network;
}

/** A group's people, yourself left out. Empty until the chat has been read whole. */
export function others(chat: Chat | undefined): Participant[] {
  return chat?.participants?.filter((p) => !p.isMe) ?? [];
}

/**
 * Who is in a group, for the line under its name: everyone but you, by first
 * name (the full name where two share a first name), in the order given.
 */
export function memberLine(participants: readonly Participant[]): string {
  const others = participants.filter((p) => !p.isMe);
  const first = (name: string): string => name.trim().split(/\s+/)[0] || name;
  const counts = new Map<string, number>();
  for (const p of others) counts.set(first(p.name), (counts.get(first(p.name)) ?? 0) + 1);
  const names = others.map((p) => (counts.get(first(p.name))! > 1 ? p.name.trim() : first(p.name)));
  return names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** Up to two letters to stand in for a missing picture. */
export function initials(title: string): string {
  const words = title
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const picked = words.length > 1 ? [words[0]!, words[words.length - 1]!] : words;
  return picked.map((w) => [...w][0]!.toUpperCase()).join('') || '#';
}

/** What a chat row says under the name: the draft if there is one, else who said what last. */
/** `2 minutes`, `1 hour`, `24 hours`: a window in the largest unit that divides it. */
export function spanText(ms: number): string {
  const [n, unit] = ms % 3_600_000 === 0 ? [ms / 3_600_000, 'hour'] : ms % 60_000 === 0 ? [ms / 60_000, 'minute'] : [Math.round(ms / 1000), 'second'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

export function previewLine(chat: Chat): string {
  if (chat.draft) return `Draft: ${oneLine(chat.draft)}`;
  // Several unread: how many matters more than what the last one said.
  if (chat.unreadCount > 1) return `${chat.unreadCount} new messages`;
  const p = chat.preview;
  if (!p) return '';
  const said = oneLine(p.text) || (p.media ?? '');
  if (p.isMe) return `You: ${said}`;
  const first = chat.kind === 'group' ? p.senderName.trim().split(/\s+/)[0] : '';
  return first ? `${first}: ${said}` : said;
}

export interface Segment {
  text: string;
  href: string | null;
}

/** Splits text into plain and http(s) link segments. Nothing else is ever a link. */
export function linkify(text: string): Segment[] {
  const out: Segment[] = [];
  let at = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/g)) {
    const url = m[0].replace(/[.,;:!?)\]}]+$/, '');
    if (safeHref(url) === null) continue;
    if (m.index > at) out.push({ text: text.slice(at, m.index), href: null });
    out.push({ text: url, href: url });
    at = m.index + url.length;
  }
  if (at < text.length) out.push({ text: text.slice(at), href: null });
  return out;
}

/** A stretch of a formatted message as it is drawn: one style, one link or none, matched by a search or not. */
export interface RichPiece {
  text: string;
  href: string | null;
  mark: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  small: boolean;
  mention: boolean;
  /** A custom emoji's picture; `text` is its name. */
  emoji: string | null;
}

export interface RichLine {
  kind: RichBlock['kind'];
  /** What stands before a list item: `•` or `3.`. null for every other block. */
  bullet: string | null;
  depth: number;
  pieces: RichPiece[];
}

/** What stands before a list item in the message's plain text, and so in what a search counts positions in. */
const bulletOf = (block: RichBlock): string | null => (block.kind === 'item' ? (block.ordered ? `${block.number}.` : '•') : null);

/**
 * A formatted message, block by block, cut where styles, links and search marks begin and end.
 * `marks` are ranges in Message.text, which core builds from the same blocks: a line per block,
 * a list item led by its indent, its bullet and a space. An address written out in plain words
 * becomes a link here, as it does in a message with no formatting.
 */
export function richLines(blocks: readonly RichBlock[], marks: ReadonlyArray<readonly [number, number]> = []): RichLine[] {
  const lines: RichLine[] = [];
  let at = 0;
  for (const block of blocks) {
    const bullet = bulletOf(block);
    const depth = block.kind === 'item' ? block.depth : 0;
    if (bullet !== null) at += depth * 2 + bullet.length + 1;
    const pieces: RichPiece[] = [];
    for (const run of block.runs) {
      const style = {
        bold: run.bold === true,
        italic: run.italic === true,
        strike: run.strike === true,
        code: run.code === true,
        small: run.small === true,
        mention: run.mention === true,
        emoji: run.emoji ?? null,
      };
      const fixed = run.href !== undefined || style.mention || style.emoji !== null || style.code || block.kind === 'code';
      const segments: Segment[] = fixed ? [{ text: run.text, href: run.href !== undefined ? safeHref(run.href) : null }] : linkify(run.text);
      for (const segment of segments) {
        const end = at + segment.text.length;
        let i = at;
        const cut = (to: number, mark: boolean) => {
          if (to > i) pieces.push({ text: segment.text.slice(i - at, to - at), href: segment.href, mark, ...style });
          i = Math.max(i, to);
        };
        // A custom emoji is one thing: it is marked whole or not at all.
        if (style.emoji !== null) cut(end, marks.some(([from, to]) => from < end && to > at));
        else {
          for (const [from, to] of marks) {
            if (to <= i || from >= end) continue;
            cut(from, false);
            cut(Math.min(to, end), true);
          }
          cut(end, false);
        }
        at = end;
      }
    }
    lines.push({ kind: block.kind, bullet, depth, pieces });
    at += 1; // the line break between blocks
  }
  return lines;
}

/** An absolute http(s) URL, or null. Keeps `javascript:` and friends out of href and window.open. */
export function safeHref(url: string, base?: string): string | null {
  try {
    const u = new URL(url, base);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

// ───────────────────────────── Status line, commands, unsend ─────────────────────────────

/** The status line: nothing at all when there is nothing to say. */
export function statusText(status: Status | null, coreDown: boolean): string {
  const parts: string[] = [];
  if (coreDown || (status !== null && status.beeper.state !== 'connected')) parts.push('offline');
  else if (status?.sync.state === 'initial') parts.push('syncing');
  if (status?.mode === 'dry') parts.push('dry');
  else if (status?.liveChats) parts.push(`live in ${status.liveChats.length} ${status.liveChats.length === 1 ? 'chat' : 'chats'}, dry elsewhere`);
  return parts.join(' · ');
}

/** Would a write to this chat stay on this machine (dry mode, or live with the chat off the allowlist)? */
export function staysLocal(status: Status | null, chatId: string): boolean {
  if (status?.mode !== 'live') return true;
  return status.liveChats != null && !status.liveChats.includes(chatId);
}

export type Command = 'live' | 'dry' | 'reset';

/** `>live`, `>dry`, `>reset`. null = not a command we know. */
export function parseCommand(input: string): Command | null {
  const name = input.replace(/^>/, '').trim().toLowerCase();
  return name === 'live' || name === 'dry' || name === 'reset' ? name : null;
}

/** How long after a send Cmd+Z still unsends it (DESIGN.md "Unsend details"). */
export const UNSEND_WINDOW_MS: Ms = 15_000;

export interface Sent {
  messageId: string;
  text: string;
  at: Ms;
}

/** The send Cmd+Z would take back right now, if any. */
export function unsendable(last: Sent | undefined, now: Ms): Sent | null {
  return last !== undefined && now - last.at <= UNSEND_WINDOW_MS ? last : null;
}

export interface Threads {
  /** Message id to the id of its thread's first message, for every message that is part of a thread. */
  rootOf: Map<string, string>;
  /** Thread root id to how many replies it has. */
  replies: Map<string, number>;
}

/**
 * Replies form threads: a first message and everything that replies to it, directly
 * or through another reply. A reply whose target is not loaded is not part of one.
 */
export function threadsOf(messages: readonly Message[]): Threads {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const rootOf = new Map<string, string>();
  const replies = new Map<string, number>();
  for (const m of messages) {
    if (m.replyToId === null || !byId.has(m.replyToId)) continue;
    let top = m;
    const walked = new Set<string>();
    while (top.replyToId !== null && byId.has(top.replyToId) && !walked.has(top.id)) {
      walked.add(top.id);
      top = byId.get(top.replyToId)!;
    }
    rootOf.set(m.id, top.id);
    rootOf.set(top.id, top.id);
    replies.set(top.id, (replies.get(top.id) ?? 0) + 1);
  }
  return { rootOf, replies };
}

/** The messages of one thread, oldest first; null when there is no such thread among them. */
export function threadMessages(messages: readonly Message[], root: string | null): Message[] | null {
  if (root === null) return null;
  const { rootOf } = threadsOf(messages);
  const list = messages.filter((m) => rootOf.get(m.id) === root);
  return list.length > 1 ? list : null;
}

const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}|[\u200d\ufe0f\u{e0020}-\u{e007f}]|\s)+$/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** One to three emoji and nothing else: drawn large, with no bubble. */
export function emojiOnly(text: string): boolean {
  const t = text.trim();
  if (t === '' || t.length > 40 || !EMOJI.test(t) || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(t)) return false;
  let n = 0;
  for (const g of graphemes.segment(t)) if (g.segment.trim() !== '' && ++n > 3) return false;
  return true;
}

/** A url an <img> may load: served by core (same origin), or an inline image. Anything else is dropped. */
export function safeImage(url: string | null, base?: string): string | null {
  if (url === null) return null;
  if (/^data:image\/(png|jpeg|gif|webp|svg\+xml)[;,]/i.test(url)) return url;
  if (base === undefined) return null;
  try {
    const u = new URL(url, base);
    return u.origin === new URL(base).origin ? u.href : null;
  } catch {
    return null;
  }
}
