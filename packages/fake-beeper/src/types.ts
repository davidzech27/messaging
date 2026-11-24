/**
 * Shapes used by the fake. Beeper's own shapes are taken straight from the
 * official SDK's type declarations (type-only imports, erased at runtime) so
 * that `tsc` fails here the moment the fake drifts from the real API.
 */
import type BeeperDesktop from '@beeper/desktop-api';

export type BChat = BeeperDesktop.Chat;
export type BChatListItem = BeeperDesktop.ChatListResponse;
export type BMessage = BeeperDesktop.Message;
export type BAttachment = BeeperDesktop.Attachment;
export type BReaction = BeeperDesktop.Reaction;
export type BUser = BeeperDesktop.User;
export type BAccount = BeeperDesktop.Account;
export type BCapabilities = BeeperDesktop.ChatCapabilities;
export type BInfo = BeeperDesktop.InfoRetrieveResponse;
export type BSendResponse = BeeperDesktop.MessageSendResponse;
export type BUpdateResponse = BeeperDesktop.MessageUpdateResponse;
export type BReactionAddResponse = BeeperDesktop.Chats.Messages.ReactionAddResponse;
export type BReactionDeleteResponse = BeeperDesktop.Chats.Messages.ReactionDeleteResponse;
export type BSearchResponse = BeeperDesktop.SearchResponse;
export type BFocusResponse = BeeperDesktop.FocusResponse;
export type BAssetDownloadResponse = BeeperDesktop.AssetDownloadResponse;
export type BError = BeeperDesktop.APIError;
export type BParticipant = BChat['participants']['items'][number];

/** Cursor page, as in the SDK's `core/pagination`. */
export interface Page<T> {
  items: T[];
  hasMore: boolean;
  oldestCursor: string | null;
  newestCursor: string | null;
}

// ───────────────────────── control API (docs/FAKE_BEEPER.md) ─────────────────────────

export interface Call {
  n: number;
  ts: number;
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  mutating: boolean;
}

export interface Config {
  /** true: every Beeper-surface request → 503, WS upgrades refused, open sockets closed */
  down: boolean;
  /** true: state changes still happen but no WS events are emitted */
  dropEvents: boolean;
  /** true: message.upserted events carry ids only */
  omitEntries: boolean;
  echoMode: 'final-only' | 'pending-then-final';
  /** true: the echo event for a send is emitted before the POST response is written */
  eventBeforeResponse: boolean;
  /** default 150 */
  sendDelayMs: number;
  failSends: 'none' | 'retriable' | 'permanent';
  /** true: non-send writes (archive, react, edit, ...) answer 500 */
  failWrites: boolean;
}

export const DEFAULT_CONFIG: Readonly<Config> = Object.freeze({
  down: false,
  dropEvents: false,
  omitEntries: false,
  echoMode: 'final-only',
  eventBeforeResponse: false,
  sendDelayMs: 150,
  failSends: 'none',
  failWrites: false,
});

export type SeedName = 'default' | 'empty';

export interface InboundRequest {
  chatID: string;
  text: string;
  senderID?: string;
  attachment?: boolean;
}

/** `GET /__control/state`. */
export interface StateDump {
  /** Every chat (merged chat and its members included), most recent activity first. */
  chats: BChatListItem[];
  /**
   * Every message the fake holds, per chat oldest first. Includes sends that are
   * still pending or that failed (look at `sendStatus`); those may not be listed
   * by `GET /v1/chats/{id}/messages`.
   */
  messages: BMessage[];
}

// ───────────────────────── WebSocket frames ─────────────────────────

export type DomainEventType = 'chat.upserted' | 'chat.deleted' | 'message.upserted' | 'message.deleted';

export interface DomainEvent {
  type: DomainEventType;
  /** Per connection, starts at 1. */
  seq: number;
  ts: number;
  chatID: string;
  ids: string[];
  /** Best effort, only on `message.upserted`. */
  entries?: BMessage[];
}

export type ServerFrame =
  | { type: 'ready'; version: 1; chatIDs: string[] }
  | { type: 'subscriptions.updated'; requestID?: string; chatIDs: string[] }
  | { type: 'error'; requestID?: string; code: 'INVALID_PAYLOAD'; message: string }
  | DomainEvent;
