# Contract issues found while building core

Nothing here changed the contract. Each item is a place where the contract (as
amended 2026-11-24: no snooze, `undoSendMs` default 0, reading is free) left room,
with the reading core took. Ordered by how likely they are to matter.

## Readings that affect behaviour the UI will see

1. **`Chat.localOnly` scope.** "Carries state that exists only locally (dry-run
   changes)" could include a chat whose thread holds a local-only message. Core
   takes the narrow reading: true only while a chat-level change (archive, read
   state, pin, mute, low priority) exists only locally. Local-only messages are
   flagged on the message. This matches `Status.dryRun`, which counts
   `messages` and `changes` separately.

2. **`unreadCount` after a local read.** `PATCH {unread:false}` "zeroes
   unreadCount", but in dry mode Beeper's own count keeps the old value and
   keeps growing. Core shows `max(0, Beeper's count - Beeper's count when the
   user read the chat)`, so messages that arrive afterwards count again. The
   same rule covers the moment in live mode between the PATCH and Beeper's
   confirmation.

3. **"An archived chat returns to the inbox on a new inbound message."** Core
   only ever withdraws its own archive that Beeper has not confirmed (a dry-run
   archive, or a live one still queued or not yet shown by Beeper). It never
   sends an unarchive of its own. For a chat Beeper itself holds archived, core
   follows Beeper. If real Beeper does not unarchive on inbound, such chats stay
   in `archive` in live mode.

4. **`POST open-in-beeper` and "mutations never wait on the network".** The
   answer `{ok:true}` reads as "Beeper was asked", so this one route waits for
   Beeper's answer (at most 2 s) and returns `500 internal` if Beeper did not
   answer. The endpoint table lists only 404 for it.

5. **A `clientId` whose message was removed.** "Unique forever" plus "returns
   the existing message" does not say what a re-POST should do after undo-send
   or dry-run reset removed the message. Re-creating it would undo the undo, so
   core answers `409 conflict`. The table lists 400/404/422 for this route.

6. **Own messages that failed on another Beeper client.** They project as
   `delivery: 'failed'` (truthful), but core has nothing to retry and nothing
   local to discard: `POST retry` is `409`, and `DELETE` is a network delete
   (`200` + tombstone) rather than the `204` the lifecycle gives for `failed`.

7. **`sync.state: 'initial'`.** "Until the first full chat sync finishes." Core
   stays `initial` until the chat list AND the newest messages of the ~30 most
   recent chats are stored, so that `idle` means the store is quiet.

## SSE details

8. **First connect without `since`.** Core sends `hello` only. `reset` is sent
   only when a `since` / `Last-Event-ID` was given and cannot be honoured.

9. **Ids on unsequenced frames.** `hello` is "not sequenced" but every frame is
   described as `id: <epoch>.<seq>`. Core gives `hello` the id
   `<epoch>.<status.seq>`, so a browser that reconnects having seen only `hello`
   replays from the right place. `reset` carries the current seq and does not
   allocate a new one (it is per connection, not a committed change).

10. **Status events.** Core emits `status` whenever any Status field other than
    `seq` changes, which includes `sync.lastReconcileAt` (so about two status
    events per reconcile interval).

## Validation and status codes the table does not spell out

11. `PATCH message` on a message that is not the user's own, is deleted, or has
    attachments: `422 unsupported`. Reactions on a deleted or failed message: `422`.
12. `PATCH chat` rejects unknown keys with 400 (per the amendment). `PATCH settings`
    ignores unknown keys; `undoSendMs` must be an integer 0-60000.
13. A wrong method on a known route, and `OPTIONS` anywhere under `/api/`: a 4xx
    (`404 not_found`, or `400` for the missing JSON content type). Never CORS headers.
14. `GET search` without `q` is treated like an empty `q` (empty lists, 200).
15. An explicit `sendAt` in the past is clamped to now. A `replyToId` core does
    not hold is accepted and passed to Beeper as a network message id.
16. A non-send op that expires emits an error `notice` like any other permanent
    failure (the contract says "expire the same way and revert").
17. `GET Attachment.url`: any upstream failure is `404`. Responses carry
    `Content-Security-Policy: sandbox`, `nosniff`, and anything that is not an
    image, video or audio type is sent as a download, because the file's type is
    chosen by whoever sent the message and the URL is same-origin with the API.

## Identity

18. **Message ids in merged chats.** Contract ids of network messages are
    Beeper's ids unchanged. Two member chats of one merged chat holding the
    same message id would collide under the merged id. Nothing suggests Beeper
    ids collide across chats, so core does not namespace them.
19. **`Message.ts` of a dry-run send** stays the time it was composed, also for
    a scheduled send. `sortKey` changes once, when the final network id is known
    (not when a pending echo shows up).
20. **Search top-up.** "May be topped up from Beeper's search" conflicts with
    "read endpoints answer from the local store". Core never waits: it asks
    Beeper in the background and the results are in the local index for the next
    request (the next keystroke).
