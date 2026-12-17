/**
 * bxs contract v1: the ONLY interface between the web UI and the local core.
 *
 * The UI never talks to Beeper. The core never renders. Everything either side
 * needs from the other is in this file. Semantics that types cannot express are
 * in docs/CONTRACT.md, which is normative and must be read with this file.
 *
 * Conventions
 * - Transport: JSON over HTTP on http://127.0.0.1:<port>, plus one SSE stream.
 * - All times are unix epoch MILLISECONDS (type Ms). No ISO strings anywhere.
 * - All ids are opaque strings. Never parse them (one exception: localMessageId).
 * - Every field is always present. "No value" is null, never undefined/missing.
 * - Every text field is UNTRUSTED PLAIN TEXT. Render with textContent only.
 */

export const CONTRACT_VERSION = 1;
export const DEFAULT_PORT = 4747;

/** Unix epoch milliseconds. */
export type Ms = number;

// ───────────────────────────── Mode ─────────────────────────────

/**
 * dry  — every write is applied to the local store only. Nothing reaches Beeper.
 *        The UI behaves identically; messages end up delivery:'sent', localOnly:true.
 * live — writes go through the outbox to Beeper Desktop.
 * Default on first run, and whenever the stored mode cannot be read, is 'dry'.
 */
export type Mode = 'dry' | 'live';

// ───────────────────────────── Chat ─────────────────────────────

/**
 * Exactly one view per chat at any moment. Mirrors Beeper's own inbox split;
 * core derives it, the UI never does. There is no triage model in v1: the UI
 * shows 'inbox' and reaches the rest through search.
 */
export type View = 'inbox' | 'archive' | 'low';

export interface ChatPreview {
  /** Single-line plain text; '' for media-only (then `media` says what). */
  text: string;
  /** null for text; otherwise what kind of attachment the last message had. */
  media: AttachmentKind | null;
  senderName: string;
  isMe: boolean;
  ts: Ms;
}

/** What the current chat/network allows. Core flattens Beeper's capability levels. */
export interface ChatCan {
  send: boolean;
  reply: boolean;
  react: boolean;
  edit: boolean;
  delete: boolean;
  /**
   * How long (milliseconds) after it was sent one of the user's own messages can still be unsent for everyone.
   * null when the network sets no limit that is known. (iMessage: two minutes, which is Apple's rule.)
   */
  deleteWithin: number | null;
}

export interface Participant {
  id: string;
  name: string;
  isMe: boolean;
  /** Same-origin GET url of their picture, served by core. null if they have none. */
  avatar: string | null;
  /** The one-to-one chat with them on this chat's network, if core holds one. null for you, and when there is none. */
  chatId: string | null;
}

/** One of the people a group is pictured by when it has no picture of its own. */
export interface ChatFace {
  name: string;
  /** Same-origin GET url of their picture, served by core. null if they have none. */
  avatar: string | null;
}

export interface Chat {
  id: string;
  /** Global sequence number at which this object last changed. See "rev rule". */
  rev: number;
  title: string;
  kind: 'dm' | 'group';
  /** Display name of the network, e.g. 'WhatsApp'. For merged chats: joined with ' + '. */
  network: string;
  /** Same-origin GET url of the chat's picture (the other person's, in a DM), served by core. null if there is none. */
  avatar: string | null;
  /**
   * A group's faces, for a UI to draw when `avatar` is null: the last two other
   * people to have sent something, the latest first, made up to two from its
   * members when fewer have. Empty for a DM, and for a group nobody else is known in.
   */
  faces: ChatFace[];
  /** In a DM, how the other person is reached: their username, else phone number, else email. null for groups or when unknown. */
  handle: string | null;
  /**
   * What the other person in a DM is known by, as opaque keys: their phone
   * numbers and emails, and their full name when it is two words or more. Two
   * DMs that share any key are the same person on two networks, and the UI shows
   * them as one row. Empty for groups, when nothing is known, and for a DM the
   * user has split off. A link made by the user is one more key (`link:`).
   */
  identity: string[];
  view: View;
  /**
   * Sort key for lists: most recent first. Null for a chat nothing has ever happened in
   * (a workspace channel never used, say): it sorts after every other chat and shows no age.
   */
  lastActivity: Ms | null;
  preview: ChatPreview | null;
  unreadCount: number;
  /** True if unreadCount > 0 OR the chat was explicitly marked unread. Use this for styling. */
  unread: boolean;
  /** Mirrors Beeper's archive flag. */
  archived: boolean;
  pinned: boolean;
  muted: boolean;
  lowPriority: boolean;
  /** Composer draft, stored by core only (never sent to Beeper). */
  draft: string | null;
  /**
   * The user made this the primary chat of its person: the one whose name and
   * picture stand for them. Stored by core only; which chats are one person's
   * is the UI's to work out (see `identity`), so core does not keep it to one.
   */
  primary: boolean;
  /** The user's own note about this chat's person. Stored by core only. '' when there is none. */
  notes: string;
  /** The user's own labels: lower-case single words (letters, digits, hyphens). Stored by core only. */
  labels: string[];
  can: ChatCan;
  participantCount: number;
  /**
   * Populated only by GET /api/chats/:id. In list responses and events it is null.
   * The UI must not overwrite a non-null list it holds with null from an event.
   */
  participants: Participant[] | null;
  /** True while this chat carries state that exists only locally (dry-run changes). */
  localOnly: boolean;
}

// ───────────────────────────── Message ─────────────────────────────

export type AttachmentKind = 'image' | 'video' | 'audio' | 'file';

export interface Attachment {
  kind: AttachmentKind;
  name: string | null;
  mime: string | null;
  bytes: number | null;
  width: number | null;
  height: number | null;
  /** Same-origin GET url served by core (it proxies Beeper). null if not fetchable. */
  url: string | null;
}

/** What a link in the message points to, as the network previewed it. */
export interface LinkPreview {
  /** http(s) only. */
  url: string;
  title: string;
  summary: string | null;
  /** Host of the link without a leading www., for display. */
  domain: string;
  /** Same-origin GET url of the preview image, served by core. null if there is none. */
  image: string | null;
}

/** Someone who gave a reaction. */
export interface Reactor {
  name: string;
  /** Same-origin GET url of their picture, served by core. null if they have none. */
  avatar: string | null;
  isMe: boolean;
}

export interface Reaction {
  /** An emoji, or a network's own key or shortcode (a custom emoji). Display as text unless `image` is set. */
  key: string;
  count: number;
  /** True if the user reacted with this key. */
  mine: boolean;
  /**
   * Who reacted with this key, in the order core learned of them. The user is in
   * it (`isMe`) exactly when `mine` is true. It can be shorter than `count` when
   * someone is not known.
   */
  by: Reactor[];
  /** Same-origin GET url of the reaction's picture, served by core: a custom emoji. null for an ordinary emoji. */
  image: string | null;
}

/**
 * null     — not sent from this account by anyone we track (i.e. inbound).
 * queued   — accepted by core, not yet handed to Beeper (includes undo window / send-later).
 * sending  — handed to Beeper, network has not confirmed.
 * sent     — confirmed (or, in dry mode, finished locally).
 * failed   — will not be retried automatically. `error` says why. Retry or delete.
 */
export type Delivery = 'queued' | 'sending' | 'sent' | 'failed';

/**
 * A stretch of a message's text and how it was written. Only `text` is always there; a mark that
 * does not apply is absent. Core reads these out of what the network sent; none of it is HTML.
 */
export interface RichRun {
  /** Plain text. A line break inside a block is `\n`. */
  text: string;
  bold?: true;
  italic?: true;
  strike?: true;
  /** Fixed-width: code. */
  code?: true;
  /** Superscript, subscript or small print: drawn smaller. */
  small?: true;
  /** An absolute http(s) address: the text is a link to it. */
  href?: string;
  /** The text is the name of a person the message names. */
  mention?: true;
  /** A custom emoji: the same-origin GET url of its picture, served by core. `text` is its name, to show if the picture cannot be. */
  emoji?: string;
}

/** One block of a formatted message, top to bottom. A list is its items, each a block of its own. */
export type RichBlock =
  | { kind: 'para' | 'heading' | 'quote' | 'code'; runs: RichRun[] }
  | { kind: 'item'; ordered: boolean; /** Its number in an ordered list; counts from 1 in any list. */ number: number; /** 0 for a top-level list. */ depth: number; runs: RichRun[] };

export interface Message {
  /**
   * Stable for the life of the message. For messages composed in this app it is
   * exactly localMessageId(clientId) forever, even after the network assigns its
   * own id. The UI can therefore insert an optimistic row under the final id.
   */
  id: string;
  chatId: string;
  rev: number;
  /**
   * Lexicographic order within a chat == display order (ascending = oldest first).
   * May change ONCE for an app-sent message, when the network timestamp arrives.
   * Always re-sort on upsert.
   */
  sortKey: string;
  ts: Ms;
  sender: { id: string; name: string; isMe: boolean };
  /**
   * The message as plain text: '' when there is none. Always complete, whatever `rich` is: it is
   * what a preview, a search, a reply's quote and the message box (on edit) use.
   */
  text: string;
  /**
   * The same message with its formatting, when it has any: links whose words are not their address,
   * bold, lists, quotes, people named, custom emoji. null when the text is all there is to it
   * (most messages), when the message is deleted, and for wording that exists only here (an
   * unsent message, an edit not yet confirmed). When not null, draw this instead of `text`.
   */
  rich: RichBlock[] | null;
  /** 'notice' = system/state line ("X joined"); render muted. */
  kind: 'text' | 'media' | 'notice';
  attachments: Attachment[];
  /** Link previews, in the order the network gives them. [] when there are none or the message is deleted. */
  links: LinkPreview[];
  /** id of the message this replies to (may not be loaded), else null. */
  replyToId: string | null;
  /** Short plain-text quote of the replied-to message when core has it, else null. */
  replyToText: string | null;
  reactions: Reaction[];
  edited: boolean;
  /**
   * What an edited message said before, oldest first: each wording core saw it
   * replace. [] when it was never edited, when it is deleted, or when core first
   * saw it after its edits (Beeper gives only the current wording).
   */
  history: string[];
  /** Tombstone. Text is '' and attachments are []. Keep its place in the thread or hide it. */
  deleted: boolean;
  delivery: Delivery | null;
  /** Human-readable, only when delivery === 'failed'. */
  error: string | null;
  /** Only while delivery === 'queued': when core will hand it to Beeper. */
  sendAt: Ms | null;
  /** For own messages: true once someone else has read it, when the network reports it. */
  seen: boolean;
  /** True if this message, or a change to it, exists only locally (dry-run). */
  localOnly: boolean;
  /**
   * Network label, only set when the chat is a merged chat and so the thread mixes
   * networks; otherwise null.
   */
  network: string | null;
}

/** The id core assigns to a message composed in this app. */
export function localMessageId(clientId: string): string {
  return `local:${clientId}`;
}

// ───────────────────────────── Status ─────────────────────────────

export interface Settings {
  /**
   * Delay between pressing send and handing the message to Beeper, during which
   * DELETE on the message cancels it. 0 = send immediately.
   * Default 0 (no added latency). Range 0–60000.
   */
  undoSendMs: number;
}

export interface Status {
  contract: number;
  mode: Mode;
  /** True when the environment forces dry mode; PUT /api/mode will 409. */
  modeLocked: boolean;
  /**
   * null = live mode writes to any chat. A list = live mode only writes to these Beeper chat ids
   * (BXS_LIVE_CHATS); every other chat behaves as dry-run whatever the mode.
   */
  liveChats: string[] | null;
  beeper: {
    /** 'down' = REST unreachable or unauthorized. Writes stay queued. */
    state: 'connected' | 'connecting' | 'down';
    /** True while the live event stream from Beeper is up. False = polling only. */
    live: boolean;
    version: string | null;
    error: string | null;
  };
  sync: {
    /** 'initial' until the first full chat sync finishes. */
    state: 'initial' | 'idle' | 'reconciling';
    lastReconcileAt: Ms | null;
  };
  /** Writes waiting to reach Beeper, and writes that gave up. */
  pending: { queued: number; failed: number };
  /** Local-only artifacts currently in the store. */
  dryRun: { messages: number; changes: number };
  settings: Settings;
  /** Highest sequence number emitted so far. */
  seq: number;
  /** Changes whenever core restarts. */
  epoch: string;
}

// ───────────────────────────── Requests / responses ─────────────────────────────

export interface ChatsPage {
  /** lastActivity descending. */
  items: Chat[];
  /** Pass back as ?cursor= to continue. null = end. */
  nextCursor: string | null;
  seq: number;
  /**
   * The other chats of the people in `items` (see Chat.identity), whatever view
   * they are in: a person's chats always arrive together. Never one of `items`.
   */
  people: Chat[];
}

/**
 * Someone a chat can be started with: a contact on one of the user's accounts,
 * as Beeper finds them (its contacts there, and for a phone number, an email
 * address or an @username, a lookup on the network itself).
 */
export interface Contact {
  /** The account they were found on. With `id`, who they are: see NewChatMember. */
  account: string;
  /** Their id on that account. */
  id: string;
  name: string;
  /** Display name of the account's network, e.g. 'WhatsApp'. */
  network: string;
  /** How they are reached: their username, else phone number, else email. null when unknown. */
  handle: string | null;
  /** The one-to-one chat with them on that account, if core holds one. */
  chatId: string | null;
}

/** GET /api/contacts?q=: who a chat can be started with. Asks Beeper, account by account, so it is slower than search. */
export interface ContactsResponse {
  /** Best first within an account; accounts in no particular order. An account that did not answer is left out. */
  contacts: Contact[];
}

/** One of the people of a new chat: the one-to-one chat held with them, or a contact (see Contact). */
export type NewChatMember = { chatId: string } | { account: string; id: string };

/**
 * POST /api/chats: a new chat, made with its first message (a chat nothing has
 * been said in is never made). One person: a one-to-one chat with them. Two or
 * more: a group.
 */
export interface NewChatRequest {
  /** As SendMessageRequest.clientId, for the first message: the same id asked again makes nothing new. */
  clientId: string;
  /** Who is in it besides the user, all on one account. */
  with: NewChatMember[];
  /** The first message. Non-empty after trim. */
  text: string;
}

export interface NewChatResponse {
  /** The chat, its participants populated. If Beeper already had the one-to-one chat, that chat. */
  chat: Chat;
  /** The first message, as POST …/messages would answer. */
  message: Message;
}

/** GET /api/chats/{id}/person: every chat of this chat's person, itself included. */
export interface PersonResponse {
  chats: Chat[];
}

export interface MessagesPage {
  /** sortKey ASCENDING (oldest first), contiguous, ending just before `before`. */
  items: Message[];
  /** False only when there is no older history anywhere (local or Beeper). */
  hasMore: boolean;
  seq: number;
}

/** PATCH /api/chats/:id — any subset. Omitted keys are untouched. */
export interface ChatPatch {
  archived?: boolean;
  /**
   * false = mark read through the latest message (in live mode this sends read
   * receipts). true = mark unread. This is the ONLY way a chat becomes read:
   * core never marks anything read on its own, so fetching and displaying a
   * thread is always receipt-free.
   */
  unread?: boolean;
  pinned?: boolean;
  muted?: boolean;
  lowPriority?: boolean;
  /** '' and null both clear. */
  draft?: string | null;
  /** '' clears. Never leaves core. */
  notes?: string;
  /** Replaces the labels. Each is a lower-case single word: letters, digits, hyphens. Never leaves core. */
  labels?: string[];
  /** Whether this is the primary chat of its person (Chat.primary). Never leaves core. */
  primary?: boolean;
  /**
   * The id of another DM: the two are from now on the same person (they share
   * an identity key of core's making), whatever else is known. Never leaves core.
   */
  linkWith?: string;
  /**
   * true: this DM stands alone, sharing no identity key with any other (its
   * identity is empty), until it is linked again or this is set false.
   */
  split?: boolean;
}

/** GET /api/labels: every label in use, the most used first. */
export interface LabelsResponse {
  labels: string[];
}

export interface SendMessageRequest {
  /**
   * Client-generated, unique forever (use crypto.randomUUID()). Idempotency key:
   * re-POSTing the same clientId returns the existing message and sends nothing.
   * Allowed chars: [A-Za-z0-9_-], length 8–64.
   */
  clientId: string;
  /** Non-empty after trim. */
  text: string;
  replyToId?: string | null;
  /** Send later. Omit/null = now (+ settings.undoSendMs). */
  sendAt?: Ms | null;
}

export interface EditMessageRequest {
  text: string;
}

export interface ModeRequest {
  mode: Mode;
}

export type SettingsPatch = Partial<Settings>;

export interface SearchHit {
  message: Message;
  chat: { id: string; title: string; network: string };
}

/**
 * Two searches share this shape and are never mixed: chats by who is in them
 * (`messages` is empty), and the messages of one chat (`chats` is empty).
 */
export interface SearchResponse {
  /** Chats whose title, participants or handle match. Best first. Max `limit`. */
  chats: Chat[];
  /** The other chats of the people in `chats`, as in ChatsPage.people. Never one of `chats`. */
  people: Chat[];
  /**
   * The chat's messages whose text matches. Those that match word for word come first,
   * newest first; then the near misses (see `fuzzyMatch`), best first. Max `limit`.
   */
  messages: SearchHit[];
}

// ───────────────────────────── Errors ─────────────────────────────

export type ErrorCode =
  | 'bad_request' // 400  malformed body / params
  | 'forbidden' // 403  Origin or Host not allowed
  | 'not_found' // 404
  | 'conflict' // 409  e.g. cancelling a message that already left
  | 'mode_locked' // 409  mode forced by environment
  | 'unsupported' // 422  chat.can.* is false for this action
  | 'internal'; // 500

export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}

// ───────────────────────────── Events (SSE) ─────────────────────────────

export interface Notice {
  level: 'error' | 'info';
  /** Short, user-facing. e.g. "Couldn't archive Dana: WhatsApp disconnected". */
  text: string;
  chatId: string | null;
  messageId: string | null;
}

/**
 * GET /api/events. Each SSE frame is:  id: <epoch>.<seq>\n data: <ServerEvent JSON>\n\n
 * No `event:` field is used; switch on `type`. Comment frames (": hb") are heartbeats.
 */
export type ServerEvent =
  /** First frame on every (re)connect. Not sequenced. */
  | { type: 'hello'; status: Status }
  | { type: 'chat.upserted'; seq: number; chat: Chat }
  /** The chat no longer exists as a list entry (deleted, or merged into another). */
  | { type: 'chat.removed'; seq: number; chatId: string }
  | { type: 'message.upserted'; seq: number; message: Message }
  /** Hard removal: a cancelled queued message, or dry-run reset. Not a network delete. */
  | { type: 'message.removed'; seq: number; chatId: string; messageId: string }
  | { type: 'status'; seq: number; status: Status }
  | { type: 'notice'; seq: number; notice: Notice }
  /** Core cannot replay what you missed. Drop caches, refetch what is on screen. */
  | { type: 'reset'; seq: number };

// ───────────────────────────── Icons ─────────────────────────────

/**
 * Which of the owner's own icon files core can serve (Beeper's platform tiles,
 * Messages' tapback pictures). They are kept out of the repository, so both
 * lists are empty when they are absent, and the UI then draws its own.
 * Both are file names without their extension, as Beeper's export names them
 * (`imessage`, `facebook`, `gmessages`, ...; `heart`, `thumbsUp`, `haha`, ...):
 * core does not know which file is for what; the UI does.
 */
export interface IconsResponse {
  platforms: string[];
  tapbacks: string[];
}

// ───────────────────────────── Routes ─────────────────────────────

const e = encodeURIComponent;

/**
 * A reaction key with its emoji variation selectors (U+FE0F) taken out. Keys
 * that differ only in those are one reaction: networks write a thumbs up as 👍
 * or as 👍️ (iMessage's tapbacks come with the selector), and the two must not
 * show as two reactions, nor fail to take each other back.
 */
export function reactionBase(key: string): string {
  return key.replace(/\uFE0F/g, '');
}

export function sameReaction(a: string, b: string): boolean {
  return reactionBase(a) === reactionBase(b);
}

/** Build every URL from here so the two sides cannot drift. */
export const routes = {
  /** GET → Status */
  status: () => '/api/status',
  /** PUT ModeRequest → Status */
  mode: () => '/api/mode',
  /** PATCH SettingsPatch → Status */
  settings: () => '/api/settings',
  /** POST {} → Status. Discards every local-only message and change. */
  dryRunReset: () => '/api/dry-run/reset',
  /** GET (SSE). ?since=<epoch>.<seq> or the Last-Event-ID header. */
  events: (since?: string | null) => (since ? `/api/events?since=${e(since)}` : '/api/events'),

  /** GET → ChatsPage. limit 1–200, default 50. */
  chats: (q: { view: View; limit?: number; cursor?: string | null }) => {
    const p = new URLSearchParams({ view: q.view });
    if (q.limit) p.set('limit', String(q.limit));
    if (q.cursor) p.set('cursor', q.cursor);
    return `/api/chats?${p}`;
  },
  /** GET → Chat (participants populated) · PATCH ChatPatch → Chat */
  chat: (chatId: string) => `/api/chats/${e(chatId)}`,
  /** POST {} → {ok:true}. Brings Beeper Desktop to the front on this chat. Never gated. */
  openInBeeper: (chatId: string) => `/api/chats/${e(chatId)}/open-in-beeper`,

  /** GET → MessagesPage (limit 1–200, default 50; before = a sortKey) · POST SendMessageRequest → Message */
  messages: (chatId: string, q?: { before?: string | null; limit?: number }) => {
    const p = new URLSearchParams();
    if (q?.before) p.set('before', q.before);
    if (q?.limit) p.set('limit', String(q.limit));
    const s = p.toString();
    return `/api/chats/${e(chatId)}/messages${s ? `?${s}` : ''}`;
  },
  /** PATCH EditMessageRequest → Message · DELETE → Message (tombstone) or 204 (cancelled while queued/failed) */
  message: (chatId: string, messageId: string) => `/api/chats/${e(chatId)}/messages/${e(messageId)}`,
  /** POST {} → Message. Only when delivery === 'failed'. */
  retry: (chatId: string, messageId: string) => `/api/chats/${e(chatId)}/messages/${e(messageId)}/retry`,
  /** PUT → Message (add, idempotent) · DELETE → Message (remove, idempotent) */
  reaction: (chatId: string, messageId: string, key: string) =>
    `/api/chats/${e(chatId)}/messages/${e(messageId)}/reactions/${e(key)}`,

  /**
   * GET → SearchResponse. limit 1–50, default 20. Empty q → empty result.
   * Without `chatId`: chats, by who is in them; a word `label:xxx` narrows them
   * to chats carrying that label (every such word), and may stand alone. With
   * `chatId`: that chat's messages.
   */
  /**
   * POST NewChatRequest → NewChatResponse (201). 422 `unsupported` when the people are not all on one account.
   * A new chat is a write to Beeper that cannot be kept local: 409 `conflict` unless the mode is live
   * (and, with BXS_LIVE_CHATS set, always: a chat that does not exist yet is on no list).
   */
  newChat: () => '/api/chats',
  /** GET → ContactsResponse. Empty q → empty. */
  contacts: (q: string) => `/api/contacts?q=${e(q)}`,
  /** GET → PersonResponse. */
  person: (chatId: string) => `/api/chats/${encodeURIComponent(chatId)}/person`,
  /** GET → LabelsResponse. */
  labels: () => '/api/labels',
  /** GET → IconsResponse. */
  icons: () => '/api/icons',
  /** GET → image/svg+xml: a platform tile listed in IconsResponse.platforms. */
  platformIcon: (name: string) => `/api/icons/platforms/${e(name)}.svg`,
  /** GET → image/png: a tapback picture listed in IconsResponse.tapbacks. */
  tapbackIcon: (name: string) => `/api/icons/tapbacks/${e(name)}.png`,
  search: (q: string, limit?: number, chatId?: string) => {
    const p = new URLSearchParams({ q });
    if (limit) p.set('limit', String(limit));
    if (chatId) p.set('chat', chatId);
    return `/api/search?${p}`;
  },
} as const;

export { fuzzyMatch, fuzzyQuery, type FuzzyMatch, type FuzzyQuery } from './fuzzy.ts';
