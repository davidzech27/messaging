# Contract issues found while building fake-beeper and the e2e suite

Recorded by the test-infrastructure work (`packages/fake-beeper`, `packages/e2e`).
Nothing here was "fixed" in a spec. Each entry says what was unclear, which
reading the fake or the suite took, and where that reading is asserted, so the
owner can overrule it in one place.

## 0. The contract changed while the suite was being written

`docs/CONTRACT.md` and `packages/contract/src/index.ts` were described as frozen
and were amended twice on 2026-11-24 (10:21 and 10:33). The suite follows the
files as they are on disk now:

- Snooze is gone (`snoozedUntil`, the `snoozed` view). Scenario 15 of the
  original test plan ("Snooze") and the snooze halves of scenarios 5 and 13
  could not be kept. `tests/15-*` now covers the undo-send default and network
  delete instead; `tests/21` asserts that `view=snoozed` and a PATCH with
  `snoozedUntil` are 400; the shape checker rejects a `snoozedUntil` key.
- `Settings.undoSendMs` defaults to 0 (it was 0, then 5000, then 0 again).
- "Reading is free" (section 5) is new; `tests/26` covers it.

## 1. Things the contract does not say, and what the suite assumes

| # | Clause | Unclear | Reading taken | Asserted in |
|---|---|---|---|---|
| 1 | §7 PATCH chat "400" | Is an unknown key in `ChatPatch` an error or ignored? | 400, nothing changes. (Instruction from the coordinator, not from the contract text.) | `21` "there is no snooze ..." |
| 2 | §3 Failure: "when Beeper rejects an op permanently" | Which Beeper answers are "permanent"? The fake's `failWrites` answers HTTP 500, its `down` answers 503. | 500 on a non-send write ends, after however many retries core likes (the tests allow 30 s), in a revert plus a `notice` of level error. 503 / unreachable means "hold the op". | `10` (failWrites), `12` (down) |
| 3 | BEEPER_NOTES "at most 3 attempts ... with backoff" | Only in BEEPER_NOTES, not in CONTRACT; backoff unspecified. | At most 3 `POST .../messages` per message; the test waits up to 45 s for `failed`. | `10` |
| 4 | §3 Expiry: error "expired, not sent" | Exact string or just the meaning? | Matched as `/expired, not sent/i`. | `11`, `12` |
| 5 | §2 "stamps that object's rev with a fresh seq and emits one event carrying that seq" | Must `event.seq === object.rev`? | Yes, for `chat.upserted` and `message.upserted`. | `18` |
| 6 | ServerEvent `hello`: "Not sequenced" | Does the `hello` frame carry an `id:` line? | Not asserted either way. Every sequenced frame must have `id: <epoch>.<its seq>`. | `17` |
| 7 | §2 Stream lifecycle | Is a `status` event emitted when the mode or Beeper state changes? | Not asserted (the type exists, no sentence promises it). | — |
| 8 | Chat.participants "populated only by GET /api/chats/:id" | What does the PATCH chat response carry? | Either null or a list is accepted for PATCH. Lists, search results and events must be null; GET chat must be a list. | shape checker |
| 9 | Chat.participantCount | Does it count the user? | Only bounded (8 or 9 for the 8-member seed group). | `02` |
| 10 | §4 Edit "own messages only" | Status for editing someone else's message (§7 lists 400, 404, 422). | 400 or 422 accepted; the message must be unchanged. | `21` |
| 11 | §1 Origin | An `Origin: null` (sandboxed iframe, file://) has no hostname. | 403. | `19` |
| 12 | §1 "Content-Type: application/json" | With parameters (`; charset=utf-8`)? | Accepted. `text/json`, `text/plain`, form types and a missing header are 400. | `19` |
| 13 | §1 "a JSON body" | Is a JSON array/string/number/null a body? | 400: every request type is an object. | `19` |
| 14 | Settings | Do settings survive a restart with a file database? | Yes (mode explicitly does: "the stored mode"). | `18` |
| 15 | §5 unread in dry | After a local-only `unread:false`, an inbound message arrives; Beeper's count never dropped. Is `unreadCount` 1 or Beeper's 3? | Not decided: asserted `unread: true` and a count of 1–3. | `24` |
| 16 | Chat.localOnly / Message.localOnly | Is a chat that merely contains a local-only message `localOnly`? Is a dry message `localOnly` already while `queued`? | Not asserted. Asserted: a dry message is `localOnly` once `sent`; a chat with a dry PATCH is `localOnly`. | `04`, `05` |
| 17 | §6 "the last word matches as a prefix" | Do the other words match whole words only? What is "Best first"? | Neither asserted. AND, case-insensitivity, trimming and the last-word prefix are. | `22` |
| 18 | §6 "may be topped up from Beeper's search" | Must a message that was never loaded locally be found? | Only asserted after its thread has been loaded. | `22` |
| 19 | "All ids are opaque" | May the suite assume `Chat.id` is Beeper's chat id? | No. Seeded chats are matched by title + network (`Rig.chatId`). Two places do rely on Beeper ids: merged member ids must not appear anywhere, and `open-in-beeper` must pass Beeper's chat id to `/v1/focus`. | harness, `16`, `21` |
| 20 | "Every field is always present" | Are keys that are NOT in the contract type allowed? | No. The shape checker reports unexpected keys ("the ONLY interface"). | shape checker |
| 21 | §5 "ties by id ascending" | Which string order? | JavaScript `<` (UTF-16 code units). | `02` |
| 22 | §4 Paging | May a page be short, or empty, with `hasMore: true` while Beeper is reachable? | No: a page that promises more must be full; an empty page with `hasMore: true` is only legal while Beeper is unreachable. | `03`, `12` |
| 23 | §7 GET chats "400" | Is an undecodable `cursor` a 400? | Yes. | `02` |
| 24 | §4 Delete | Does a second DELETE of a tombstone succeed? Can a tombstone be edited? | Only "not a 5xx" / "a 4xx" asserted. | `21` |
| 25 | The rev rule | May the same object be served with two different contents at one rev (e.g. `replyToText` filled in later)? | No. The harness remembers every (object, rev) it sees and reports a contradiction. | shape checker |

## 2. docs/FAKE_BEEPER.md

- **"Networks: WhatsApp, Signal, iMessage, Telegram, Instagram, Slack. Three or
  four accounts."** Six networks cannot hang off three or four accounts without
  chats pointing at accounts that `/v1/accounts` does not list. The seed has
  six accounts, one per network.
- **`failSends`** is specified by name only. Implemented as Beeper would report
  it: the POST is accepted and returns a `pendingMessageID`; after `sendDelayMs`
  the message gets `sendStatus.status` `FAIL_RETRIABLE` / `FAIL_PERMANENT`, keeps
  its pending id, is retrievable by it, is announced by one `message.upserted`,
  and is not listed in the chat. The mode is captured when the POST arrives, so
  clearing the fault affects later sends only.
- **`eventBeforeResponse` with `echoMode: 'final-only'`** can only be honoured by
  holding the POST response until the message is confirmed (`sendDelayMs`), so in
  that combination send does not "return at once".
- **`down`**: requests are still logged in `/__control/calls` (the fake did
  receive them). Tests that count sends across an outage therefore look at
  Beeper's state (`/__control/state`), not at the call log.
- **`Call.path`** is the percent-decoded path (`/v1/chats/!room:host/messages`).
- **`/__control/reset`** without `seed` reuses the current seed and captures a
  new "now".
- Additions that are not in the spec and do not change it: `GET /__control/config`;
  `port` on the handle returned by `startFakeBeeper`; exports `SEED` (well-known
  ids and texts of the default seed), `DEFAULT_CONFIG` and the control/WS types.

## 3. Guesses about real Beeper built into the fake (all UNVERIFIED)

Nobody could reach a real Beeper Desktop. Where the SDK types and BEEPER_NOTES
are silent the fake does the following; core should not depend on any of it
being true of the real thing.

- Endpoints the SDK types as `void` (archive, reminders, message delete) answer
  `204` with no body. Errors are `{code, message}` with a matching HTTP status.
- An empty page has `oldestCursor` and `newestCursor` null. Without `direction`
  a cursor means "before" (older). `GET /v1/chats?limit` outside 1–200 is 400.
- `GET /v1/chats` lists a merged chat AND its members (members carry
  `mergedIntoChatID`). The merged chat has no messages, a `preview` (its newest
  member message), `lastActivity` = newest member, `unreadCount` = sum of the
  members. Archive/read/unread/PATCH on the merged id fan out to the members.
- `sortKey` is a fixed-width decimal string, ordered within one chat only (bases
  differ per chat, so keys of two chats say nothing about time). A sent message
  gets a NEW `sortKey` and timestamp when it is confirmed.
- Pending ids look like `pending-<n>-<t>`; final ids are decimal strings. In
  `final-only` mode a pending message is retrievable by id but not listed.
  No `message.deleted` is emitted for a pending id when it becomes final.
- Delete with `forEveryone=true` leaves a tombstone (`isDeleted: true`, no text)
  and emits `message.upserted`; otherwise the message disappears and
  `message.deleted` is emitted. A pending message or pending id cannot be
  deleted (400).
- `markUnread` sets `isMarkedUnread` and leaves `unreadCount`; `markRead` clears
  both. Sending does not unarchive a chat or mark it read; an inbound message
  unarchives it.
- Capabilities are enforced: edit/react/delete below level 1 are 400; sending to
  a read-only chat is 403; editing someone else's message is 403.
- `GET /v1/messages/search` hides low-priority chats unless
  `excludeLowPriority=false` (the SDK documents that default); limit 1–20.
  `GET /v1/chats/search` without `scope` matches title, network and participants.
- The WebSocket upgrade needs the `Authorization` header (no query-string token).
  `chat.upserted` carries ids only. A member-chat event is followed by a
  `chat.upserted` for its merged chat.
- "Beeper down" is HTTP 503 on a listening port, not a refused connection.
- iMessage chat ids contain `#` (`imsg##thread:...`), the others `!` and `:`.
- `Message.seen` appears as `true`, `false`, an ISO string and a per-user map.
- Not implemented (not in BEEPER_NOTES): creating/starting chats,
  `notify-anyway`, uploads, labels, contacts, bridges, app setup, Range requests
  on `/v1/assets/serve`. They answer 404 and are still logged.
- `merge.defaultChatID` routing is implemented but no seed chat sets it, so only
  "most recently active member" routing is exercised by tests.
