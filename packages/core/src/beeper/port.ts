/**
 * Everything core needs from Beeper Desktop, as one small interface so tests can stub it.
 * The B* types are the subset of the SDK's shapes that core reads. Fields the notes mark
 * UNVERIFIED are optional and typed loosely on purpose.
 */

export interface BUser {
  id: string;
  fullName?: string;
  username?: string;
  phoneNumber?: string;
  email?: string;
  isSelf?: boolean;
  imgURL?: string | null;
  /** Beeper cannot start a conversation with them. */
  cannotMessage?: boolean;
}

/** One of the user's accounts: a network they are signed in to. */
export interface BAccount {
  accountID: string;
  /** Display name of its network. */
  network?: string;
  status?: string;
  user?: BUser;
}

export interface BLink {
  title?: string;
  url?: string;
  originalURL?: string;
  summary?: string;
  img?: string;
}

export interface BAttachment {
  type?: string;
  id?: string;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  isGif?: boolean;
  isSticker?: boolean;
  isVoiceNote?: boolean;
  size?: { width?: number; height?: number };
  srcURL?: string;
}

export interface BReaction {
  id?: string;
  participantID: string;
  reactionKey: string;
  /** True if the key is an emoji. */
  emoji?: boolean;
  /** The reaction's picture, for a custom emoji. */
  imgURL?: string | null;
}

export interface BSendStatus {
  status?: string;
  message?: string;
  reason?: string;
}

export interface BMessage {
  id: string;
  chatID: string;
  senderID?: string;
  sortKey?: string;
  timestamp?: string;
  attachments?: BAttachment[];
  editedTimestamp?: string;
  isDeleted?: boolean;
  isHidden?: boolean;
  isSender?: boolean;
  linkedMessageID?: string;
  links?: BLink[];
  reactions?: BReaction[];
  seen?: boolean | string | Record<string, boolean | string>;
  senderName?: string;
  sendStatus?: BSendStatus;
  text?: string;
  type?: string;
}

export interface BCapabilities {
  allowedReactions?: string[];
  delete?: number;
  deleteForMe?: boolean;
  /** Seconds after sending in which a message can still be deleted for everyone. */
  deleteMaxAge?: number;
  edit?: number;
  reaction?: number;
  reply?: number;
}

export interface BChat {
  id: string;
  /** The account it is on. */
  accountID?: string;
  imgURL?: string | null;
  network?: string;
  title?: string;
  type?: string;
  unreadCount?: number;
  participants?: { items?: BUser[]; total?: number; hasMore?: boolean };
  capabilities?: BCapabilities;
  isArchived?: boolean;
  isLowPriority?: boolean;
  isMarkedUnread?: boolean;
  isMuted?: boolean;
  isPinned?: boolean;
  isReadOnly?: boolean;
  lastActivity?: string;
  merge?: { chatIDs?: string[]; defaultChatID?: string };
  mergedIntoChatID?: string;
  /** Only on list items. */
  preview?: BMessage;
}

export interface BPage<T> {
  items: T[];
  hasMore: boolean;
  /** Pass back to get the next older page. */
  oldestCursor: string | null;
}

export interface BChatPatch {
  isPinned?: boolean;
  isMuted?: boolean;
  isLowPriority?: boolean;
}

export type BStreamEvent =
  | { type: 'message.upserted'; chatID: string; ids: string[]; entries: BMessage[] }
  | { type: 'message.deleted'; chatID: string; ids: string[] }
  | { type: 'chat.upserted'; ids: string[] }
  | { type: 'chat.deleted'; ids: string[] };

export interface StreamHandlers {
  /** Subscribed and receiving. Called on every (re)connect. */
  onUp(): void;
  onDown(): void;
  onEvent(event: BStreamEvent): void;
}

export interface BeeperPort {
  /** GET /v1/info; works without auth. */
  version(): Promise<string | null>;
  /** Ids of the user's own identities across accounts (authenticated call). */
  selfIds(): Promise<string[]>;

  listChats(cursor: string | null, limit: number): Promise<BPage<BChat>>;
  /** null = Beeper says it does not exist. */
  getChat(chatId: string): Promise<BChat | null>;
  listMessages(chatId: string, cursor: string | null): Promise<BPage<BMessage>>;
  /** Accepts a final id or a pendingMessageID. null = not retrievable (yet). */
  getMessage(chatId: string, messageId: string): Promise<BMessage | null>;
  searchMessages(query: string, limit: number): Promise<BMessage[]>;
  listAccounts(): Promise<BAccount[]>;
  /**
   * Who Beeper finds on this account for these words. A read: but for a phone number,
   * an email address or an @username Beeper also looks the person up on the network.
   */
  searchContacts(accountId: string, query: string): Promise<BUser[]>;

  // Writes. Every one of these passes through the gated fetch.
  /** Starts a chat on this account with these users: one is a one-to-one chat (the one Beeper has, if it has one), more are a group. */
  createChat(accountId: string, userIds: string[]): Promise<BChat>;
  sendMessage(chatId: string, text: string, replyToId: string | null): Promise<{ chatID: string; pendingMessageID: string }>;
  editMessage(chatId: string, messageId: string, text: string): Promise<BMessage | null>;
  deleteMessage(chatId: string, messageId: string, forEveryone: boolean): Promise<void>;
  addReaction(chatId: string, messageId: string, key: string): Promise<void>;
  removeReaction(chatId: string, messageId: string, key: string): Promise<void>;
  archiveChat(chatId: string, archived: boolean): Promise<void>;
  markRead(chatId: string, throughMessageId: string | null): Promise<BChat | null>;
  markUnread(chatId: string): Promise<BChat | null>;
  updateChat(chatId: string, patch: BChatPatch): Promise<BChat | null>;

  // Never gated.
  focus(chatId: string | null): Promise<void>;
  serveAsset(url: string, range: string | null): Promise<Response>;
  /** Local file path of the downloaded asset, or null. */
  downloadAsset(url: string): Promise<string | null>;

  /** Opens the live stream and keeps it open (reconnecting) until the returned function is called. */
  stream(handlers: StreamHandlers): () => void;
}

export type BeeperErrorKind =
  /** No response: connection refused, reset, timed out. Whether the request arrived is unknown. */
  | 'transport'
  /** Beeper answered with a non-2xx status. */
  | 'http'
  /** Refused locally by the dry-run gate; nothing was sent. */
  | 'gate'
  /** No access token configured. */
  | 'no_token';

export class BeeperError extends Error {
  /** The connection was refused: the request certainly never arrived. */
  refused = false;

  constructor(
    readonly kind: BeeperErrorKind,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'BeeperError';
  }

  /** Beeper itself is unreachable or rejects us, as opposed to rejecting this one request. */
  get unreachable(): boolean {
    if (this.kind === 'transport' || this.kind === 'no_token') return true;
    return this.kind === 'http' && [401, 403, 502, 503, 504].includes(this.status ?? 0);
  }

  /** Beeper answered, and the answer says the request was not processed because Beeper is not serving. */
  get notProcessed(): boolean {
    return this.refused || this.kind === 'gate' || this.kind === 'no_token' || (this.kind === 'http' && this.unreachable);
  }
}

export function toBeeperError(err: unknown): BeeperError {
  if (err instanceof BeeperError) return err;
  return new BeeperError('transport', err instanceof Error ? err.message : String(err));
}

/** Stands in when no token is configured: every call fails, nothing is attempted. */
export function noTokenPort(): BeeperPort {
  const fail = () => Promise.reject(new BeeperError('no_token', 'BEEPER_ACCESS_TOKEN is not set'));
  return {
    version: fail, selfIds: fail, listChats: fail, getChat: fail, listMessages: fail, getMessage: fail,
    searchMessages: fail, listAccounts: fail, searchContacts: fail, createChat: fail, sendMessage: fail, editMessage: fail, deleteMessage: fail, addReaction: fail,
    removeReaction: fail, archiveChat: fail, markRead: fail, markUnread: fail, updateChat: fail, focus: fail,
    serveAsset: fail, downloadAsset: fail,
    stream: () => () => {},
  };
}
