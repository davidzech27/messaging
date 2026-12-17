/**
 * Deterministic seeds. Same seed name → same ids, same texts, same timestamps
 * relative to the `now` passed in (captured once when the fake starts).
 *
 * Everything here is invented. No real people, no real accounts.
 */
import { asHtml } from './html.ts';
import type { BAccount, BAttachment, BCapabilities, BChat, BMessage, BParticipant, BReaction, SeedName } from './types.ts';

// ───────────────────────── records the store works on ─────────────────────────

export interface MsgRec {
  /** `msg.id` is the pending id until the send is confirmed, the final id afterwards. */
  msg: BMessage;
  /** Set for messages sent through the API; keeps resolving after the id changed. */
  pendingId: string | null;
  /** Visible in message lists, search and previews. */
  listed: boolean;
}

export interface ChatRec {
  chat: BChat;
  activityMs: number;
  /** Ascending by sortKey. Always empty for a merged chat. */
  msgs: MsgRec[];
  sortBase: number;
  sortNext: number;
}

export interface AssetRec {
  url: string;
  mime: string;
  fileName: string;
  /** RGB of the generated PNG (ignored for non-images). */
  color: [number, number, number];
}

export interface SeedData {
  accounts: BAccount[];
  chats: ChatRec[];
  assets: AssetRec[];
}

// ───────────────────────── well-known ids for tests ─────────────────────────

const HS = 'fake.beeper.test';
const room = (slug: string) => `!${slug}:${HS}`;

/**
 * Ids and texts of the 'default' seed that tests may rely on. Not part of
 * Beeper; exported for convenience so tests do not hard-code strings.
 */
export const SEED = {
  selfName: 'Sam Testerson',
  chats: {
    /** Signal DM, 230 messages. The newest chat. */
    long: room('milo-farrow-signal'),
    /** WhatsApp group, 8 other senders; replies, reactions, an edit, a delete, a notice. */
    bigGroup: room('harbor-street-book-club'),
    /** Merged chat (holds no messages) and its two members. */
    merged: room('merged-dana-whitlock'),
    mergedWhatsApp: room('dana-whitlock-whatsapp'),
    mergedIMessage: 'imsg##thread:dana-whitlock-0f3a',
    /** Telegram DM with the hostile and awkward texts. */
    hostile: room('ignatius-pell-telegram'),
    /** Telegram channel, `isReadOnly`. */
    readOnly: room('tidewater-transit-alerts'),
    /** Slack channel, muted. */
    muted: room('slack-random-fake'),
    /** iMessage DM, pinned, no capabilities object at all. */
    pinned: 'imsg##thread:priya-raman-77c1',
    /** Instagram DM whose capabilities forbid edit and react. */
    noEditNoReact: room('casimir-vogt-instagram'),
    lowPriority: [room('slack-deploy-bot-fake'), room('brand-deals-fake-instagram')] as const,
    /** Exactly one message each. The last two share the same lastActivity. */
    singles: [
      room('odalys-ferreira-whatsapp'),
      room('bram-tindall-signal'),
      room('saoirse-quill-telegram'),
      'imsg##thread:tobias-lindqvist-b2d9',
    ] as const,
    /** WhatsApp DM with two images and a file. */
    attachments: room('wren-okafor-whatsapp'),
    /** A plain, quiet, non-archived WhatsApp DM with full capabilities. Good for write tests. */
    plain: room('juniper-hale-whatsapp'),
    /** A plain archived Signal DM. */
    archived: room('archived-leopold-brandt-signal'),
    /** Another archived chat (WhatsApp DM). */
    archived2: room('archived-percival-snow-whatsapp'),
    /**
     * Fifteen ordinary inbox chats, one to sixteen days quiet. `esme` has 2 unread,
     * `football` has 1 unread; the Instagram ones have level-1 (partial) capabilities.
     */
    quiet: {
      esme: room('esme-larkspur-signal'),
      rufus: room('rufus-calloway-telegram'),
      football: room('sunday-football-whatsapp'),
      ottoline: room('ottoline-reyes-instagram'),
      design: room('slack-design-fake'),
      thessaly: room('thessaly-moon-whatsapp'),
      family: room('family-fake-signal'),
      percival: room('percival-snow-telegram'),
      landlord: room('landlord-fake-whatsapp'),
      zadie: room('zadie-northcott-signal'),
      climbing: room('climbing-crew-telegram'),
      fennimore: room('fennimore-ash-instagram'),
      leopold: room('slack-dm-leopold'),
      marisol: room('marisol-vance-whatsapp'),
      neighbours: room('neighbours-fake-signal'),
    },
  },
  /** Unique words planted in the seed, for search tests. */
  search: {
    /** In one message of `chats.long`. */
    messageWord: 'marmalade',
    messageText: 'The lighthouse keeper left a marmalade sandwich on the windowsill again.',
    /** A participant (not a title) of `chats.bigGroup`. */
    participantName: 'Thessaly Moon',
    /** Title of `chats.plain`. */
    title: 'Juniper Hale',
  },
  hostile: {
    html: '<img src=x onerror=alert(1)>',
    script: '<script>document.title="pwned"</script> & "quotes" \'single\' </textarea>',
    emoji: '🎉🦑🚀',
    rtl: 'مرحبا بالعالم, this is mixed שלום עולם text',
    url: 'https://example.test/a/very/long/path?with=query&and=<angle>#fragment',
    multiline: 'line one\nline two\n\n    indented line four\n\ttabbed line five',
    longLength: 3000,
  },
  counts: {
    /** Entries in GET /v1/chats (merged chat and both members included). */
    chatsListed: 41,
    archived: 8,
    unread: 6,
    lowPriority: 2,
    longMessages: 230,
  },
} as const;

// ───────────────────────── tiny deterministic helpers ─────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

type Net = 'whatsapp' | 'signal' | 'imessage' | 'telegram' | 'instagram' | 'slack';

const NETWORKS: Record<Net, { accountID: string; network: string; bridgeType: string; provider: 'cloud' | 'local' }> = {
  whatsapp: { accountID: 'local-whatsapp_ba_FAKE0001', network: 'WhatsApp', bridgeType: 'whatsapp', provider: 'local' },
  signal: { accountID: 'local-signal_ba_FAKE0002', network: 'Signal', bridgeType: 'signal', provider: 'local' },
  imessage: { accountID: 'imessagego', network: 'iMessage', bridgeType: 'imessagego', provider: 'local' },
  telegram: { accountID: 'telegram', network: 'Telegram', bridgeType: 'telegram', provider: 'cloud' },
  instagram: { accountID: 'instagramgo', network: 'Instagram', bridgeType: 'instagramgo', provider: 'cloud' },
  slack: { accountID: 'slackgo.TFAKE0001-UFAKE0001', network: 'Slack', bridgeType: 'slackgo', provider: 'cloud' },
};

const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '');
const userId = (name: string, net: Net) => `@${slug(name)}:${net}.${HS}`;
const selfId = (net: Net) => `@sam.testerson:${net}.${HS}`;

function selfUser(net: Net): BParticipant {
  return { id: selfId(net), fullName: SEED.selfName, isSelf: true, username: 'sam.testerson' };
}
function otherUser(name: string, net: Net): BParticipant {
  return { id: userId(name, net), fullName: name, isSelf: false, username: slug(name) };
}

const FULL_CAPS: BCapabilities = {
  archive: true,
  markAsUnread: true,
  readReceipts: true,
  reaction: 2,
  edit: 2,
  delete: 2,
  reply: 2,
  deleteForMe: true,
  maxTextLength: 65536,
};
const PARTIAL_CAPS: BCapabilities = { ...FULL_CAPS, edit: 1, reaction: 1, reply: 1 };

const PHRASES = [
  'Are we still on for Thursday?',
  'Sounds good to me.',
  'I will check and get back to you.',
  'Ha, that is exactly what I thought.',
  'Running ten minutes late, sorry.',
  'Did you see the photos from the weekend?',
  'No rush at all.',
  'Can you send me the address again?',
  'That works. See you then.',
  'I finally finished the book, we need to talk about the ending.',
  'The train was cancelled so I am walking.',
  'Thanks for sorting that out.',
  'Let me know when you are free for a call.',
  'Ok.',
  'Not sure yet, maybe after lunch?',
  'I left the keys under the blue flowerpot.',
  'What time does the bakery close?',
  'Just landed, the flight was fine.',
  'Could you forward me the invoice?',
  'It is raining sideways here.',
  'Brilliant, thank you!',
  'I think the meeting moved to the third floor.',
  'Happy to help with the move on Saturday.',
  'Remind me to bring the charger.',
  'The cat knocked the plant over again.',
  'Yes, two tickets please.',
  'I will be offline for a couple of hours.',
  'That recipe needs more garlic.',
  'Agreed, let us keep it simple.',
  'On my way.',
] as const;

// ───────────────────────── builder ─────────────────────────

interface ChatOpts {
  id: string;
  net: Net;
  title: string;
  type: 'single' | 'group';
  /** Other people in the chat (the user is added automatically). */
  people: string[];
  capabilities?: BCapabilities | null;
  archived?: boolean;
  muted?: boolean;
  pinned?: boolean;
  lowPriority?: boolean;
  readOnly?: boolean;
  /** false: the chat has no picture (most have one). */
  avatar?: boolean;
  description?: string;
}

interface MsgOpts {
  /** null = the user. */
  from: string | null;
  text?: string;
  at: number;
  type?: BMessage['type'];
  attachments?: BAttachment[];
  replyTo?: string;
  reactions?: Array<{ by: string | null; key: string }>;
  editedAfterMs?: number;
  deleted?: boolean;
  seen?: BMessage['seen'];
  links?: NonNullable<BMessage['links']>;
}

class Builder {
  readonly chats: ChatRec[] = [];
  readonly assets: AssetRec[] = [];
  private msgCounter = 100_000;
  private readonly nets = new Map<string, Net>();

  constructor(readonly now: number) {}

  chat(o: ChatOpts): ChatRec {
    const n = NETWORKS[o.net];
    const index = this.chats.length;
    const items: BParticipant[] = [...o.people.map((p) => otherUser(p, o.net)), selfUser(o.net)];
    const chat: BChat = {
      id: o.id,
      accountID: n.accountID,
      network: n.network,
      title: o.title,
      type: o.type,
      unreadCount: 0,
      participants: { items, hasMore: false, total: items.length },
      isArchived: o.archived ?? false,
      isMuted: o.muted ?? false,
      isPinned: o.pinned ?? false,
      isLowPriority: o.lowPriority ?? false,
      isMarkedUnread: false,
      isReadOnly: o.readOnly ?? false,
      localChatID: String(1000 + index),
      draft: null,
      reminder: null,
      snooze: null,
    };
    if (o.description !== undefined) chat.description = o.description;
    // Every third chat has no picture, so a client's fallback is exercised too.
    if (o.avatar ?? index % 3 !== 0) {
      const url = `mxc://fake/avatar-${index}`;
      this.assets.push({ url, mime: 'image/png', fileName: `avatar-${index}.png`, color: [(index * 67 + 40) % 256, (index * 131 + 90) % 256, (index * 197 + 20) % 256] });
      chat.imgURL = url;
    }
    // People have pictures of their own too (two in three, by name; never the account itself).
    for (const person of items) {
      const hue = [...person.id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
      if (person.isSelf || hue % 3 === 0) continue;
      const url = `mxc://fake/person-${slug(person.fullName ?? person.id)}-${o.net}`;
      if (!this.assets.some((a) => a.url === url)) {
        this.assets.push({ url, mime: 'image/png', fileName: `${slug(person.fullName ?? person.id)}.png`, color: [(hue * 67 + 40) % 256, (hue * 131 + 90) % 256, (hue * 197 + 20) % 256] });
      }
      person.imgURL = url;
    }
    if (o.capabilities !== null) chat.capabilities = structuredClone(o.capabilities ?? FULL_CAPS);
    // Sort keys are fixed-width, unique and ordered WITHIN a chat only. Each chat
    // gets an unrelated base so keys of different chats say nothing about time.
    const sortBase = (((index * 7919) % 883) + 101) * 1_000_000;
    const rec: ChatRec = { chat, activityMs: 0, msgs: [], sortBase, sortNext: 1 };
    this.chats.push(rec);
    this.nets.set(o.id, o.net);
    return rec;
  }

  /** Messages must be added in time order per chat. Returns the message id. */
  msg(rec: ChatRec, o: MsgOpts): string {
    const net = this.nets.get(rec.chat.id)!;
    const isSender = o.from === null;
    const id = String(++this.msgCounter);
    const msg: BMessage = {
      id,
      accountID: rec.chat.accountID,
      chatID: rec.chat.id,
      senderID: isSender ? selfId(net) : userId(o.from!, net),
      senderName: isSender ? SEED.selfName : o.from!,
      sortKey: String(rec.sortBase + rec.sortNext++).padStart(12, '0'),
      timestamp: new Date(o.at).toISOString(),
      isSender,
      isUnread: false,
      type: o.type ?? 'TEXT',
    };
    if (o.deleted) {
      msg.isDeleted = true;
    } else {
      // As Beeper holds it: an HTML fragment. What someone typed as `<b>` is `&lt;b&gt;` here.
      if (o.text) msg.text = asHtml(o.text);
      if (o.attachments) msg.attachments = o.attachments;
      if (o.links) msg.links = o.links;
    }
    if (o.replyTo) msg.linkedMessageID = o.replyTo;
    if (o.reactions) {
      msg.reactions = o.reactions.map((r): BReaction => {
        const pid = r.by === null ? selfId(net) : userId(r.by, net);
        return { id: `${pid}${r.key}`, participantID: pid, reactionKey: r.key, emoji: true };
      });
    }
    if (o.editedAfterMs) msg.editedTimestamp = new Date(o.at + o.editedAfterMs).toISOString();
    if (isSender) {
      msg.sendStatus = { status: 'SUCCESS', timestamp: msg.timestamp };
      if (o.seen !== undefined) msg.seen = o.seen;
    }
    rec.msgs.push({ msg, pendingId: null, listed: true });
    rec.activityMs = Math.max(rec.activityMs, o.at);
    rec.chat.lastActivity = new Date(rec.activityMs).toISOString();
    return id;
  }

  /** `count` filler messages ending at `endAt`, alternating senders pseudo-randomly. */
  filler(rec: ChatRec, count: number, endAt: number, rnd: () => number, senders: Array<string | null>, maxGapMin = 240): void {
    const times: number[] = [];
    let t = endAt;
    for (let i = 0; i < count; i++) {
      times.push(t);
      t -= Math.floor((1 + rnd() * maxGapMin) * MIN);
    }
    times.reverse();
    const ids: string[] = [];
    times.forEach((at, i) => {
      const from = senders[Math.floor(rnd() * senders.length)] ?? null;
      const text = PHRASES[Math.floor(rnd() * PHRASES.length)]!;
      const o: MsgOpts = { from, text, at };
      if (from === null) o.seen = rnd() < 0.5 ? true : new Date(at + 5 * MIN).toISOString();
      // Some are replies, by position alone (the random sequence is left as it was): to the message
      // just before, to one a few back, and now and then to an earlier reply, which makes a longer thread.
      const back = i % 7 === 4 ? 1 : i % 11 === 9 ? 4 : i % 13 === 12 ? 2 : 0;
      const target = back > 0 ? ids[i - back] : undefined;
      if (target !== undefined) o.replyTo = target;
      ids.push(this.msg(rec, o));
    });
  }

  image(name: string, color: [number, number, number], w = 640, h = 480): BAttachment {
    const url = `mxc://fake/${name}`;
    const fileName = `${name}.png`;
    this.assets.push({ url, mime: 'image/png', fileName, color });
    return { type: 'img', id: url, srcURL: url, mimeType: 'image/png', fileName, fileSize: 1024 + name.length, size: { width: w, height: h } };
  }

  file(name: string, mime: string): BAttachment {
    const url = `mxc://fake/${name}`;
    this.assets.push({ url, mime, fileName: name, color: [0, 0, 0] });
    return { type: 'unknown', id: url, srcURL: url, mimeType: mime, fileName: name, fileSize: 2048 };
  }

  /** Mark the newest `n` inbound messages unread. */
  unread(rec: ChatRec, n: number): void {
    let left = n;
    for (let i = rec.msgs.length - 1; i >= 0 && left > 0; i--) {
      const m = rec.msgs[i]!.msg;
      if (!m.isSender) {
        m.isUnread = true;
        left--;
      }
    }
    rec.chat.unreadCount = n - left;
  }

  finish(): void {
    for (const rec of this.chats) {
      const lastRead = [...rec.msgs].reverse().find((m) => !m.msg.isUnread);
      if (lastRead) rec.chat.lastReadMessageSortKey = lastRead.msg.sortKey;
    }
  }
}

// ───────────────────────── the seeds ─────────────────────────

function accounts(): BAccount[] {
  return (Object.keys(NETWORKS) as Net[]).map((net): BAccount => {
    const n = NETWORKS[net];
    return {
      accountID: n.accountID,
      network: n.network,
      status: 'connected',
      statusText: 'Connected',
      bridge: { id: n.provider === 'local' ? `local-${n.bridgeType}` : n.bridgeType, provider: n.provider, type: n.bridgeType },
      user: { id: selfId(net), fullName: SEED.selfName, isSelf: true, username: 'sam.testerson' },
    };
  });
}

function seedDefault(now: number): SeedData {
  const b = new Builder(now);
  const C = SEED.chats;
  const rnd = mulberry32(0xbee9e5);

  // 1. The long DM: 230 messages, newest two minutes old.
  const long = b.chat({ id: C.long, net: 'signal', title: 'Milo Farrow', type: 'single', people: ['Milo Farrow'] });
  b.filler(long, 150, now - 3 * DAY, rnd, ['Milo Farrow', null], 300);
  b.msg(long, { from: 'Milo Farrow', text: SEED.search.messageText, at: now - 3 * DAY + 10 * MIN });
  b.filler(long, 79, now - 2 * MIN, rnd, ['Milo Farrow', 'Milo Farrow', null], 50);

  // 2. The big group: eight other senders, replies, reactions, an edit, a delete, a notice.
  const groupPeople = ['Thessaly Moon', 'Rufus Calloway', 'Ottoline Reyes', 'Percival Snow', 'Esme Larkspur', 'Fennimore Ash', 'Zadie Northcott', 'Marisol Vance'];
  const group = b.chat({
    id: C.bigGroup,
    net: 'whatsapp',
    title: 'Harbor Street Book Club',
    type: 'group',
    people: groupPeople,
    description: 'First Tuesday of the month. Bring snacks.',
  });
  b.filler(group, 120, now - 5 * HOUR, rnd, [...groupPeople, null], 200);
  {
    let t = now - 4 * HOUR;
    const step = () => (t += 7 * MIN);
    b.msg(group, { from: 'Marisol Vance', text: 'Marisol Vance joined the group', type: 'NOTICE', at: step() });
    const q = b.msg(group, {
      from: 'Thessaly Moon',
      text: 'Which book are we reading next month?',
      at: step(),
      reactions: [
        { by: 'Rufus Calloway', key: '👍' },
        { by: 'Ottoline Reyes', key: '👍' },
        { by: null, key: '👍' },
        { by: 'Percival Snow', key: '❤️' },
      ],
    });
    b.msg(group, { from: 'Rufus Calloway', text: 'I vote for the one about the octopus.', at: step(), replyTo: q });
    b.msg(group, { from: null, text: 'Octopus book gets my vote too.', at: step(), replyTo: q, seen: { [userId('Thessaly Moon', 'whatsapp')]: true } });
    b.msg(group, { from: 'Esme Larkspur', text: 'Meeting is at 7pm, not 6pm. Sorry!', at: step(), editedAfterMs: 2 * MIN });
    b.msg(group, { from: 'Fennimore Ash', at: step(), deleted: true });
    b.msg(group, {
      from: 'Zadie Northcott',
      text: 'Cover of the octopus book',
      type: 'IMAGE',
      at: step(),
      attachments: [b.image('octopus-book-cover', [38, 110, 160], 800, 1200)],
      reactions: [{ by: 'Marisol Vance', key: '🐙' }],
    });
    b.msg(group, { from: null, text: 'I will bring the lemon cake.', at: step(), editedAfterMs: MIN, seen: true });
    b.filler(group, 12, now - 9 * MIN, rnd, groupPeople, 12);
  }
  b.unread(group, 5);

  // 3. Merged chat: one person on WhatsApp and iMessage, interleaved in time.
  const wa = b.chat({ id: C.mergedWhatsApp, net: 'whatsapp', title: 'Dana Whitlock', type: 'single', people: ['Dana Whitlock'] });
  const im = b.chat({ id: C.mergedIMessage, net: 'imessage', title: 'Dana Whitlock', type: 'single', people: ['Dana Whitlock'], capabilities: null });
  {
    const total = 55;
    const times: number[] = [];
    let t = now - 14 * MIN;
    for (let i = 0; i < total; i++) {
      times.push(t);
      t -= Math.floor((2 + rnd() * 180) * MIN);
    }
    times.reverse();
    times.forEach((at, i) => {
      // Runs of two or three on one network, then switch: 30 on WhatsApp, 25 on iMessage.
      const onWa = i % 11 < 6;
      const from = rnd() < 0.55 ? 'Dana Whitlock' : null;
      const o: MsgOpts = { from, text: `${PHRASES[Math.floor(rnd() * PHRASES.length)]} (${onWa ? 'wa' : 'im'} ${i + 1})`, at };
      if (from === null) o.seen = true;
      b.msg(onWa ? wa : im, o);
    });
  }
  wa.chat.mergedIntoChatID = C.merged;
  im.chat.mergedIntoChatID = C.merged;
  const merged = b.chat({ id: C.merged, net: 'whatsapp', title: 'Dana Whitlock', type: 'single', people: ['Dana Whitlock'] });
  merged.chat.merge = { chatIDs: [C.mergedWhatsApp, C.mergedIMessage] };
  merged.activityMs = Math.max(wa.activityMs, im.activityMs);
  merged.chat.lastActivity = new Date(merged.activityMs).toISOString();

  // 4. Hostile and awkward text.
  const hostile = b.chat({ id: C.hostile, net: 'telegram', title: 'Ignatius Pell', type: 'single', people: ['Ignatius Pell'] });
  b.filler(hostile, 8, now - 2 * HOUR, rnd, ['Ignatius Pell', null], 90);
  {
    let t = now - 60 * MIN;
    const step = () => (t += 4 * MIN);
    const H = SEED.hostile;
    b.msg(hostile, { from: 'Ignatius Pell', text: H.html, at: step() });
    b.msg(hostile, { from: null, text: H.script, at: step(), seen: true });
    b.msg(hostile, { from: 'Ignatius Pell', text: 'long '.repeat(H.longLength / 5), at: step() });
    b.msg(hostile, { from: 'Ignatius Pell', text: H.emoji, at: step() });
    b.msg(hostile, { from: null, text: H.rtl, at: step(), seen: false });
    b.msg(hostile, { from: 'Ignatius Pell', text: H.url, at: step() });
    b.msg(hostile, { from: 'Ignatius Pell', text: H.multiline, at: step() });
    b.msg(hostile, { from: null, text: 'Noted. All of it.', at: now - 21 * MIN, seen: true });
  }

  // 5. Read-only channel.
  const ro = b.chat({ id: C.readOnly, net: 'telegram', title: 'Tidewater Transit Alerts', type: 'group', people: ['Tidewater Transit Bot', 'Tidewater Dispatcher'], readOnly: true });
  b.filler(ro, 25, now - 33 * MIN, rnd, ['Tidewater Transit Bot', 'Tidewater Dispatcher'], 400);
  b.unread(ro, 3);

  // 6. Muted Slack channel.
  const muted = b.chat({ id: C.muted, net: 'slack', title: '#random-fake', type: 'group', people: ['Bram Tindall', 'Wren Okafor', 'Odalys Ferreira', 'Leopold Brandt'], muted: true });
  b.filler(muted, 40, now - 47 * MIN, rnd, ['Bram Tindall', 'Wren Okafor', 'Odalys Ferreira', 'Leopold Brandt', null], 120);
  b.unread(muted, 12);

  // 7. Pinned iMessage DM without a capabilities object.
  const pinned = b.chat({ id: C.pinned, net: 'imessage', title: 'Priya Raman', type: 'single', people: ['Priya Raman'], pinned: true, capabilities: null });
  b.filler(pinned, 35, now - 61 * MIN, rnd, ['Priya Raman', null], 180);

  // 8. Capabilities forbid edit and react.
  const noEdit = b.chat({
    id: C.noEditNoReact,
    net: 'instagram',
    title: 'Casimir Vogt',
    type: 'single',
    people: ['Casimir Vogt'],
    capabilities: { ...FULL_CAPS, edit: 0, reaction: -2 },
  });
  b.filler(noEdit, 20, now - 2 * HOUR, rnd, ['Casimir Vogt', null], 200);
  b.msg(noEdit, { from: 'Casimir Vogt', text: 'You cannot react to this one.', at: now - 95 * MIN });
  b.msg(noEdit, { from: null, text: 'And I cannot edit this one.', at: now - 92 * MIN, seen: true });

  // 9, 10. Low priority.
  const low1 = b.chat({ id: C.lowPriority[0], net: 'slack', title: '#deploy-bot-fake', type: 'group', people: ['Deploy Bot (fake)', 'Bram Tindall'], lowPriority: true });
  b.filler(low1, 30, now - 2 * HOUR - 11 * MIN, rnd, ['Deploy Bot (fake)'], 90);
  const low2 = b.chat({ id: C.lowPriority[1], net: 'instagram', title: 'Brand Deals (fake)', type: 'single', people: ['Brand Deals (fake)'], lowPriority: true, capabilities: PARTIAL_CAPS });
  b.filler(low2, 18, now - 3 * HOUR - 4 * MIN, rnd, ['Brand Deals (fake)'], 600);

  // 11–14. Exactly one message each; the last two tie on lastActivity.
  const s1 = b.chat({ id: C.singles[0], net: 'whatsapp', title: 'Odalys Ferreira', type: 'single', people: ['Odalys Ferreira'] });
  b.msg(s1, { from: 'Odalys Ferreira', text: 'Hi! Is this still your number?', at: now - 3 * HOUR - 40 * MIN });
  b.unread(s1, 1);
  const s2 = b.chat({ id: C.singles[1], net: 'signal', title: 'Bram Tindall', type: 'single', people: ['Bram Tindall'] });
  b.msg(s2, { from: null, text: 'Testing, testing. Is this thing on?', at: now - 4 * HOUR - 5 * MIN });
  const tieAt = now - 5 * HOUR;
  const s3 = b.chat({ id: C.singles[2], net: 'telegram', title: 'Saoirse Quill', type: 'single', people: ['Saoirse Quill'] });
  b.msg(s3, { from: 'Saoirse Quill', text: 'Call me when you can.', at: tieAt });
  const s4 = b.chat({ id: C.singles[3], net: 'imessage', title: 'Tobias Lindqvist', type: 'single', people: ['Tobias Lindqvist'], capabilities: null });
  b.msg(s4, { from: 'Tobias Lindqvist', text: 'Call me when you can.', at: tieAt });

  // 15. Attachments: two images and a file.
  const att = b.chat({ id: C.attachments, net: 'whatsapp', title: 'Wren Okafor', type: 'single', people: ['Wren Okafor'] });
  b.filler(att, 24, now - 7 * HOUR, rnd, ['Wren Okafor', null], 150);
  b.msg(att, { from: 'Wren Okafor', type: 'IMAGE', at: now - 6 * HOUR - 30 * MIN, attachments: [b.image('harbor-at-dusk', [200, 90, 40])] });
  b.msg(att, { from: null, text: 'Here is the map', type: 'IMAGE', at: now - 6 * HOUR - 20 * MIN, attachments: [b.image('trail-map', [60, 150, 70], 1024, 768)], seen: true });
  b.msg(att, { from: 'Wren Okafor', text: 'And the tide tables', type: 'FILE', at: now - 6 * HOUR - 10 * MIN, attachments: [b.file('tide-tables-fake.pdf', 'application/pdf')] });
  b.msg(att, { from: null, text: 'Perfect, thanks.', at: now - 6 * HOUR, seen: true });
  b.assets.push({ url: 'mxc://fake/link-tides', mime: 'image/png', fileName: 'link-tides.png', color: [30, 110, 170] });
  b.msg(att, {
    from: 'Wren Okafor',
    text: 'Also this: https://www.example.com/tides/week-48',
    at: now - 5 * HOUR - 50 * MIN,
    links: [
      { url: 'https://www.example.com/tides/week-48', title: 'Tide tables, week 48', summary: 'High and low water for the fictional harbour of Tidewater.', img: 'mxc://fake/link-tides' },
      { url: 'javascript:alert(1)', title: 'not a web link' },
    ],
  });

  // 16. A plain quiet DM for write tests.
  const plain = b.chat({ id: C.plain, net: 'whatsapp', title: SEED.search.title, type: 'single', people: ['Juniper Hale'] });
  b.filler(plain, 30, now - 8 * HOUR, rnd, ['Juniper Hale', null], 240);
  b.msg(plain, { from: null, text: 'See you at the allotment on Sunday.', at: now - 7 * HOUR - 50 * MIN, seen: true });
  b.msg(plain, { from: 'Juniper Hale', text: 'Bring the big watering can!', at: now - 7 * HOUR - 45 * MIN });

  // 17–24. Eight archived chats.
  const archived: Array<[string, Net, string, 'single' | 'group', string[]]> = [
    [C.archived, 'signal', 'Leopold Brandt', 'single', ['Leopold Brandt']],
    [room('archived-flat-hunt-whatsapp'), 'whatsapp', 'Flat Hunt 2019', 'group', ['Esme Larkspur', 'Percival Snow', 'Rufus Calloway']],
    ['imsg##thread:archived-fennimore-ash-51aa', 'imessage', 'Fennimore Ash', 'single', ['Fennimore Ash']],
    [room('archived-zadie-northcott-telegram'), 'telegram', 'Zadie Northcott', 'single', ['Zadie Northcott']],
    [room('archived-marisol-vance-instagram'), 'instagram', 'Marisol Vance', 'single', ['Marisol Vance']],
    [room('archived-slack-dm-ottoline'), 'slack', 'Ottoline Reyes', 'single', ['Ottoline Reyes']],
    [C.archived2, 'whatsapp', 'Percival Snow', 'single', ['Percival Snow']],
    [room('archived-allotment-committee-signal'), 'signal', 'Allotment Committee', 'group', ['Juniper Hale', 'Thessaly Moon', 'Bram Tindall', 'Wren Okafor']],
  ];
  archived.forEach(([id, net, title, type, people], i) => {
    const rec = b.chat({ id, net, title, type, people, archived: true, ...(net === 'imessage' ? { capabilities: null } : {}) });
    b.filler(rec, 28 + Math.floor(rnd() * 16), now - (9 + i * 3) * HOUR - Math.floor(rnd() * 50) * MIN, rnd, [...people, null], 300);
  });

  // 25–39. Fifteen ordinary inbox chats; two of them unread.
  const fillers: Array<[string, Net, string, 'single' | 'group', string[]]> = [
    [C.quiet.esme, 'signal', 'Esme Larkspur', 'single', ['Esme Larkspur']],
    [C.quiet.rufus, 'telegram', 'Rufus Calloway', 'single', ['Rufus Calloway']],
    [C.quiet.football, 'whatsapp', 'Sunday Five-a-side', 'group', ['Bram Tindall', 'Leopold Brandt', 'Percival Snow', 'Rufus Calloway', 'Fennimore Ash']],
    [C.quiet.ottoline, 'instagram', 'Ottoline Reyes', 'single', ['Ottoline Reyes']],
    [C.quiet.design, 'slack', '#design-fake', 'group', ['Zadie Northcott', 'Marisol Vance', 'Esme Larkspur']],
    [C.quiet.thessaly, 'whatsapp', 'Thessaly Moon', 'single', ['Thessaly Moon']],
    [C.quiet.family, 'signal', 'The Testersons', 'group', ['Pat Testerson', 'Alex Testerson', 'Jo Testerson']],
    [C.quiet.percival, 'telegram', 'Percival Snow', 'single', ['Percival Snow']],
    [C.quiet.landlord, 'whatsapp', 'Mr. Aldous Finch (landlord)', 'single', ['Aldous Finch']],
    [C.quiet.zadie, 'signal', 'Zadie Northcott', 'single', ['Zadie Northcott']],
    [C.quiet.climbing, 'telegram', 'Climbing Crew', 'group', ['Wren Okafor', 'Odalys Ferreira', 'Saoirse Quill']],
    [C.quiet.fennimore, 'instagram', 'Fennimore Ash', 'single', ['Fennimore Ash']],
    [C.quiet.leopold, 'slack', 'Leopold Brandt', 'single', ['Leopold Brandt']],
    [C.quiet.marisol, 'whatsapp', 'Marisol Vance', 'single', ['Marisol Vance']],
    [C.quiet.neighbours, 'signal', 'Number 12 Neighbours', 'group', ['Aldous Finch', 'Esme Larkspur', 'Tobias Lindqvist', 'Priya Raman']],
  ];
  fillers.forEach(([id, net, title, type, people], i) => {
    const rec = b.chat({ id, net, title, type, people, ...(net === 'instagram' ? { capabilities: PARTIAL_CAPS } : {}) });
    b.filler(rec, 30 + Math.floor(rnd() * 18), now - (1 + i * 2) * DAY - Math.floor(rnd() * 600) * MIN, rnd, [...people, null], 360);
    if (i === 0) {
      b.msg(rec, { from: 'Esme Larkspur', text: 'Two things: the tickets, and the cake.', at: rec.activityMs + MIN });
      b.msg(rec, { from: 'Esme Larkspur', text: 'Did you get my last message?', at: rec.activityMs + MIN });
      b.unread(rec, 2);
    }
    if (i === 2) {
      b.msg(rec, { from: 'Bram Tindall', text: 'Who is bringing the bibs on Sunday?', at: rec.activityMs + MIN });
      b.unread(rec, 1);
    }
  });

  b.finish();
  return { accounts: accounts(), chats: b.chats, assets: b.assets };
}

export function buildSeed(name: SeedName, now: number): SeedData {
  if (name === 'empty') return { accounts: accounts(), chats: [], assets: [] };
  return seedDefault(now);
}
