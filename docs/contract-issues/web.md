# Contract issues found while building `packages/web`

Nothing here changes the contract. Each item says what was unclear, and the
reading the web UI took. Line references are to `docs/CONTRACT.md` (as amended
2026-11-24) and `packages/contract/src/index.ts`.

## 1. An optimistic row needs a `sortKey`, and `sortKey` is opaque

§4 says web inserts the optimistic row itself at `rev: 0`, and also that
`sortKey` is opaque to web and built by core. The row has to sort last until
core answers.

**Reading taken:** the optimistic row's key is the greatest held key with
`￿` appended (`keyAfter` in `src/model.ts`). It is never sent to core, is
replaced by the POST response under the rev rule, and is skipped when choosing
the `before` cursor for paging (`oldestKey` uses the oldest row with `rev > 0`).
**Suggestion:** say in §4 that an optimistic row's `sortKey` is web's own and
must sort after every key core has issued, or reserve a prefix for it.

## 2. What `since` is before any event has been applied

§2 step 3: "passes `since=<epoch>.<seq>` of the last event it applied". After a
first `hello` with no event yet, there is no such event. `hello` is "not
sequenced" and may carry no SSE id.

**Reading taken:** after a `hello` on a connection opened without `since`, web
uses `<hello.status.epoch>.<hello.status.seq>` as its position. Snapshots are
fetched after `hello`, so they cover everything up to that seq; anything later
is streamed or replayed. On a connection opened with `since`, `hello` does not
move the position (the replay has not been applied yet), so a drop between
`hello` and the replay loses nothing. If core does not accept a `since` equal to
its newest seq with an empty replay buffer, it will answer `reset`, which web
handles; nothing breaks, it only refetches.

## 3. `Status` has no `rev`

Status arrives from `hello`, `status` events, and the answers to `GET status`,
`PUT mode`, `POST dry-run/reset`. They can cross.

**Reading taken:** within one `epoch`, a Status with a lower `seq` than the one
held is discarded. A different epoch always wins.

## 4. "web applies `message.upserted` only for threads it has loaded"

Two cases the sentence does not settle:

- **A fetch in flight.** If an event arrives after `GET messages` was issued but
  the response was computed before the event's commit, dropping the event loses
  the message. **Reading taken:** a thread counts as loaded from the moment its
  first fetch is issued; events from then on are kept and merged with the page
  by the rev rule.
- **An event older than the loaded window.** A thread holds its newest page and
  `hasMore` is true. An upsert arrives for a much older message (a reaction, an
  edit). Inserting it would make it the oldest row, and the next
  `before=<oldest sortKey>` would skip everything between it and the page.
  **Reading taken:** such an event is dropped unless the message is already held
  or `hasMore` is false; paging fetches the current copy later.

## 5. Unsend against a message core has just handed over

DESIGN.md: "If it is `sending`, wait for the upsert that makes it `sent`, then
DELETE." §4: DELETE on `sending` is `409 conflict`. With `undoSendMs` 0 the
`queued` window is close to zero, so web's copy can still say `queued` (from the
POST response) when core's is already `sending`, and the DELETE web believes is
a cancel is answered 409.

**Reading taken:** web treats 409 on unsend as "not yet": it waits for a copy
of the message with a higher `rev` that is not `sending`, then DELETEs again. It
shows no error for the 409. **Suggestion:** core could accept DELETE on
`sending` and perform the network delete once the send lands; then web needs no
retry and no request is wasted.

Related: `chat.can.delete === false` while the message is still
`queued`/`failed`. §4 makes the 204 cancel independent of `can.delete`, so web
still cancels in that case, and shows `can't unsend on <network>` only when the
message has left.

## 6. "immediately after it POSTs a send"

DESIGN.md says the only `PATCH {unread:false}` is "immediately after it POSTs a
send in that chat". §5 says sending does not mark the chat read and "web does
that with its own PATCH if it wants to".

**Reading taken:** web issues the PATCH when the POST is answered 2xx (some
milliseconds later), not in the same tick, so a send that core refuses (400,
422) causes no read receipt. Exactly one PATCH with `unread:false` per send, and
no other code path sends that key. If the chat has a stored draft, the same
PATCH carries `draft: null`.

## 7. `Content-Type` on DELETE

§1 requires `Content-Type: application/json` and a JSON body on every non-GET;
§7 says DELETE carries no body and needs no Content-Type. Web sends the header
on DELETE and no body, which satisfies both.

## 8. The undo-send window is no longer reachable from the UI

`Settings.undoSendMs`, `PATCH /api/settings` and `routes.settings` remain in the
contract. Web never calls them (DESIGN.md revision 3 removes `>undo`). The
optimistic row still honours a non-zero value when computing `sendAt`.

## 9. Leftovers of the removed triage model in the text

§2 still describes list membership as "if `chat.view` equals the view on screen
... else it is removed from the list". Web shows only `inbox` and reaches
`archive` and `low` chats through search, so this reads fine, but "the view on
screen" now has one possible value.

## 10. Things the contract carries that the UI does not show

Not ambiguities, listed so nobody assumes they are rendered: `Message.edited`,
`Message.seen`, `Message.error` (only the word `failed` is shown),
`Message.network` (merged chats), `Chat.pinned`, `Chat.muted`,
`Chat.participants` (fetched only when a chat is reached through a message hit),
`Status.pending`, `Status.dryRun`, `Notice.chatId` / `messageId`.
