# Beeper Desktop API: what we know (and what we don't)

Source of truth for shapes: the official SDK types in
`node_modules/@beeper/desktop-api` (v6). Read these before writing code:

- `resources/shared.d.ts` — `Message`, `Reaction`, `Attachment`, `SendStatus`, `User`, `ChatCapabilities`
- `resources/chats/chats.d.ts` — `Chat`, list/search/update/archive/read params
- `resources/messages.d.ts` — send/edit/delete/list/retrieve/search
- `resources/chats/messages/reactions.d.ts`, `resources/chats/reminders.d.ts`
- `resources/accounts/accounts.d.ts`, `resources/info.d.ts`, `resources/assets.d.ts`, `resources/top-level.d.ts`
- `core/pagination.d.ts` — `{items, hasMore, oldestCursor, newestCursor}`; params `cursor`, `direction`
- The `.js` next to each `.d.ts` shows the exact HTTP method and path.

Nobody on this project can reach a real Beeper Desktop from the build
environment. Everything below marked UNVERIFIED is an assumption; code
defensively around it.

## REST (base `http://localhost:23373`, `Authorization: Bearer <token>`)

- `GET /v1/info` — app version, endpoints. Works before auth.
- `GET /v1/accounts`
- `GET /v1/chats` — all accounts, last activity desc, `limit` 1–200, cursor paging. Items carry `preview` (last message).
- `GET /v1/chats/{id}` (`maxParticipantCount`), `PATCH /v1/chats/{id}` (isArchived, isMuted, isPinned, isLowPriority, draft, ...)
- `POST /v1/chats/{id}/archive {archived}`, `/read {messageID?}`, `/unread {messageID?}`
- `POST|DELETE /v1/chats/{id}/reminders`
- `GET /v1/chats/{id}/messages` — cursor paging, NO limit param. Order within a page is UNVERIFIED: sort by `sortKey` yourself and dedupe by id.
- `POST /v1/chats/{id}/messages {text, replyToMessageID?}` → `{chatID, pendingMessageID}`
- `GET /v1/chats/{id}/messages/{messageID}` — accepts a final id OR a pendingMessageID.
- `PUT /v1/chats/{id}/messages/{messageID} {text}`, `DELETE ...?forEveryone=`
- `POST /v1/chats/{id}/messages/{messageID}/reactions {reactionKey, transactionID?}`, `DELETE .../reactions/{reactionKey}`
- `GET /v1/messages/search` (max 20 per page), `GET /v1/chats/search`, `GET /v1/search?query=`
- `POST /v1/focus {chatID?}` — brings Beeper Desktop forward.
- `POST /v1/assets/download {url}` → local file path; `GET /v1/assets/serve?url=` → bytes.

Facts worth designing around:

- `Message.sortKey` is "unique, sortable" but its format is undocumented. Do not mix it with our own keys except as a tie-breaker.
- `Message.text` is described as "rich-text body". Treat as untrusted plain text.
- `Message.seen` is `boolean | string | {userID: boolean|string}`.
- `Message.sendStatus.status`: `SUCCESS | PENDING | FAIL_RETRIABLE | FAIL_PERMANENT`.
- `Chat.capabilities.*` use levels `-2..2`; treat `>= 1` as allowed. Absent capability object: assume text send/reply/react allowed, edit/delete allowed for own messages.
- `Chat.isReadOnly` → cannot send.
- **Merged chats**: a chat with `merge.chatIDs` holds no messages itself; members carry `mergedIntoChatID`. Read from members, send to the merged id (response `chatID` says where it went).
- `Chat.snooze` and `Chat.reminder` exist as read fields. We do NOT use Beeper's snooze/reminders in v1; core owns snooze.
- History may be partial right after an account is added; Beeper indexes in the background.
- Heavy automated sending can get the underlying network account suspended. Never retry sends aggressively: at most 3 attempts, only for `FAIL_RETRIABLE`/transport errors, with backoff.

## WebSocket (experimental) `ws://localhost:23373/v1/ws`

- Same bearer token, sent as an `Authorization` header on the upgrade.
- Server first sends `{"type":"ready","version":1,"chatIDs":[]}`.
- Client sends `{"type":"subscriptions.set","requestID":"r1","chatIDs":["*"]}`; server answers `subscriptions.updated` or `{"type":"error","requestID","code":"INVALID_PAYLOAD","message"}`.
- Domain events, one flat shape:
  `{"type":"message.upserted","seq":42,"ts":1739320000000,"chatID":"...","ids":["..."],"entries":[{...full message...}]}`
  Types: `chat.upserted`, `chat.deleted`, `message.upserted`, `message.deleted`.
- `entries` is best-effort and only on `message.upserted`. Deletes carry ids only. `chat.upserted` carries ids only (UNVERIFIED) so fetch the chat.
- **If a message is not retrievable yet, its event is skipped entirely.** Events can be lost.
- `seq` is per connection. There is no replay after reconnect.

Consequences (already on the design board):

1. An event is a hint. No `entries`? Fetch by id.
2. Reconcile over REST on every (re)connect and on a timer with a per-chat cursor.
3. Upserts keyed by `(chatID, messageID)` so replays are harmless.
4. Deletes become tombstones.
5. Beeper down: report it, hold the outbox.

## Our own send, echoed back (UNVERIFIED ordering)

After `POST send` we hold a `pendingMessageID`. The network-confirmed message
may then show up (a) first under the pending id and later under a final id, or
(b) only under the final id, and its WebSocket event may arrive before or after
the POST response. Resolve by calling `GET message` with the pending id until it
returns a message whose `sendStatus` is terminal; that message's `id` is the
final id. The fake Beeper server can do either ordering (see FAKE_BEEPER.md).
