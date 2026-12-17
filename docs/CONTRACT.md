# bxs contract v1 (normative)

> Amended 2026-11-24 before first release: snooze removed (no `snoozedUntil`, no
> `snoozed` view); reading made explicitly receipt-free; `undoSendMs` default is 0
> (the owner wants zero added send latency; undo is a network delete). See sections 4 and 5.
>
> Amended again the same day: `Chat.avatar`, `Chat.handle` and `Message.links` added
> (pictures, the DM counterpart's handle, link previews). Image urls are same-origin
> and proxied by core like attachments; only image types are ever served from them.

Types and URLs live in `packages/contract/src/index.ts`. This document says what
they mean. If the two disagree, stop and flag it; do not guess.

Two parties:

- **core**: local Bun process. Owns the SQLite store, the outbox, the dry-run
  gate, and the only connection to Beeper Desktop.
- **web**: browser UI. Talks to core only. Holds no durable state.

## 1. Transport and security

- core listens on `127.0.0.1` only. JSON over HTTP, UTF-8.
- core rejects with `403 forbidden` any request whose `Host` hostname is not
  `localhost`, `127.0.0.1` or `[::1]`, and any request carrying an `Origin`
  whose hostname is not one of those (any port is fine, so the Vite dev server works).
- Every non-GET request must send `Content-Type: application/json` and a JSON
  body (`{}` when there is nothing to say). Otherwise `400 bad_request`.
- core never sends CORS headers and never answers preflights successfully.
  Together these stop any other website open in the browser from sending
  messages through core.
- There is no auth. This is a single-user tool on loopback.
- Errors: non-2xx with body `ErrorBody`. The UI may show `error.message`.

## 2. Consistency model

One global, persisted, strictly increasing counter: **seq**. Every change core
commits to a chat or message stamps that object's `rev` with a fresh seq and
emits one event carrying that seq.

**The rev rule (web).** For any Chat or Message the UI already holds at rev R,
discard an incoming copy whose rev is <= R. Apply it otherwise, whole-object
replace (see the `participants` exception on the type). This single rule makes
HTTP responses, events, replays and duplicates safe in any arrival order.
Optimistic rows the UI invents carry `rev: 0`.

**Read-your-writes (core).** Every mutation returns the full updated object, and
any read issued after a 2xx reflects that mutation, whether or not Beeper has
seen it yet.

**Mutations never wait on the network.** core validates, commits locally,
answers. Target: mutation and read endpoints answer in under 20 ms from the
local store. The only read allowed to wait on Beeper is `GET messages` when
older history is not stored locally (bounded at 3 s).

**Events.** Emitted after commit, in commit order. A commit that touches a
message and its chat emits the message event first, then the chat event. Events
always carry full objects, never bare ids.

**Stream lifecycle.**
1. web opens `GET /api/events` first and waits for `hello`.
2. Then it fetches snapshots (`status`, the chat list, an open thread).
3. On reconnect it passes `since=<epoch>.<seq>` of the last event it applied
   (or relies on `Last-Event-ID`, same format).
4. core keeps at least the last 2000 events in memory. If `since` has the
   current epoch and is still covered, core sends `hello` then replays every
   event with a higher seq. Otherwise it sends `hello` then `reset`.
5. On `reset` web refetches what is on screen and drops everything else.
6. core sends a `: hb` comment frame at least every 15 s.

web applies `message.upserted` only for threads it has loaded; others are
dropped (they are fetched on open). web applies every `chat.upserted`: if
`chat.view` equals the view on screen the chat is inserted or updated, else it
is removed from the list.

## 3. Writes, the outbox and the dry-run gate

Every write (send, edit, delete, react, archive, read, unread, pin, mute, low
priority) follows the same path:

1. core validates and commits the effect to the local store as an **overlay**
   on top of the mirrored Beeper state, and records an outbox op.
2. core answers with the updated object.
3. The drainer later hands the op to Beeper. When Beeper's own state shows the
   effect, the overlay is retired.

**The gate.** An op leaves the machine only if the mode was `live` when it was
accepted AND is `live` at the moment it is drained. Specifically:

- Accepted in **dry**: the op is terminal at once. Its effect stays in the
  local store, flagged `localOnly`. It is never sent, including after a later
  switch to live. Sends still honour `sendAt`/undo timing so the UI behaves
  identically: `queued` then `sent` with `localOnly: true`.
- Accepted in **live**, mode switched to dry before draining: held, not
  converted. Resumes if mode returns to live; otherwise expires (below).
- If the stored mode cannot be read, core behaves as dry.
- `BXS_FORCE_DRY=1` pins dry; `PUT /api/mode` answers `409 mode_locked`.
- `BXS_LIVE_CHATS=id,id` limits live to those Beeper chat ids (`Status.liveChats`). A write to any other chat is accepted exactly as in dry mode, whatever the mode, and the fetch under the SDK refuses any write not addressed to a listed chat.

From web's point of view the two modes differ only in `Status.mode` and the
`localOnly` flags. Same requests, same responses, same events.

**Reads are not gated.** Syncing, searching and asset downloads talk to Beeper
in both modes. Marking a chat read IS a write (it sends read receipts) and is gated.

**Failure.** When Beeper rejects an op permanently, core reverts the overlay
(emitting the upsert that undoes it) and emits a `notice` of level `error`. A
failed send is not reverted; the message becomes `delivery: 'failed'`.

**Expiry.** A live send still not handed to Beeper 10 minutes after its
`sendAt` (Beeper was down, or mode was dry) becomes `failed` with error
"expired, not sent". It is never sent late on its own. Other ops expire the same
way and revert.

**Dry-run reset** (`POST /api/dry-run/reset`): removes every local-only message
(`message.removed`), reverts every local-only change (`*.upserted`), returns Status.

## 4. Messages

**Identity.** A message composed here has `id = localMessageId(clientId)` for
life. core binds the network's id to that row internally. core guarantees there
are never two rows for one network message: the echo of our own send must
attach to the local row, not appear as a second message.

**Send.** `POST messages` with a fresh `clientId`.
- `201` + Message (`delivery: 'queued'`, `sendAt` = requested time or now +
  `settings.undoSendMs`, default 0, so by default a send leaves at once). Until
  `sendAt` the message has not left the machine and `DELETE` cancels it. Same `clientId` again: `200` + the existing Message,
  nothing new is sent.
- `422 unsupported` if `chat.can.send` is false; `400` if text is empty after
  trim or longer than 20000 chars, or clientId is malformed.
- web inserts the optimistic row itself, at `rev: 0`, under the same id, before
  the response arrives.

**Lifecycle.**

```
queued ──(sendAt reached, gate open)──> sending ──> sent
   │                                        └────> failed ──(retry)──> queued
   └─(dry)──(sendAt reached)──> sent (localOnly)
```

**Delete** (`DELETE message`):
- `queued` or `failed`: hard removal. `204`, then `message.removed`. This is undo-send.
- `sending`: `409 conflict`.
- `sent` or inbound: network delete (for everyone when it is the user's own
  message, otherwise for-me), subject to `chat.can.delete`. `200` + tombstone
  (`deleted: true`, `text: ''`, `attachments: []`).
  One of the user's own messages older than `chat.can.deleteWithin` (when that is
  not null) is `422 unsupported`: the network would refuse it. A message that
  exists only here (`localOnly`) has no such limit.

**Edit** (`PATCH message`): own messages only, `chat.can.edit`, non-empty
text. Editing a `queued` message just changes what will be sent. Sets `edited: true`
except while still queued.

**Text and formatting** (`Message.text`, `Message.rich`): the networks' text
reaches core as an HTML fragment. None of it is passed on as HTML. `text` is
always the whole message as plain text (a line per block, a list item led by
its indent, `•` or its number, and a space; a custom emoji as its name); it is
what previews, search, reply quotes and the message box use. `rich` is the same
message as blocks (`para`, `heading`, `quote`, `code`, `item`) of runs, each run
plain text with marks from a closed set (`bold`, `italic`, `strike`, `code`,
`small`, `href`, `mention`, `emoji`). It is null when the text has no formatting,
when the message is deleted, and for wording that exists only here. A run's
`href` is always absolute http(s); `emoji` is a same-origin url served by core
(`GET …/messages/:id/emoji/:n`, an image or 404). Search match positions are
positions in `text`. Everything sent from this app is plain text, so editing a
formatted message replaces it with plain text.

**Edit history** (`Message.history`): what an edited message said before, oldest
first. Beeper gives only a message's current wording, so core keeps the record
itself: whenever an edited copy of a message replaces one it already holds, the
wording it held is added (and while an edit made here is still on its way, the
wording it replaces is included). `[]` for a message that was never edited, for a
tombstone, and for a message core first saw after its edits.

**Reactions**: `PUT` adds the user's reaction with that key, `DELETE` removes
it. Both idempotent, both return the Message. `422` if `chat.can.react` is false.
The key is an emoji or whatever key the network uses for a custom emoji.

Each `Reaction` on a Message says who gave it: `by` lists them (`name`,
`avatar`, `isMe`) in the order core learned of them; the user is in it exactly
when `mine` is true, and it can fall short of `count` when someone is not
known. A reactor's `avatar` is a same-origin url
(`/api/chats/{id}/participants/{participantId}/avatar`) or null. A custom emoji has `image`: `GET` on the same path
(`.../reactions/{key}`) returns its picture, proxied from Beeper like every other
picture; `404` for a key with none.

**Retry**: `POST retry` on a `failed` message puts it back to `queued` with
`sendAt` = now. `409` otherwise.

**sortKey.** core builds it so that plain string comparison orders a thread. It
is opaque to web.

**Paging.** `GET messages` without `before` returns the newest `limit`
messages, ascending. With `before=<sortKey>` it returns the `limit` messages
just older. `items` may be empty with `hasMore: true` only when older history
exists but Beeper is unreachable right now; web must not auto-retry in a loop.

## 5. Chats

There is no triage model in v1 (no "done", no snooze). core exposes Beeper's
facts and stays out of the way; the owner will design that layer later.

`view` mirrors Beeper's own split: `archive` if `archived`; else `low` if
`lowPriority`; else `inbox`.

- `archived`, `pinned`, `muted`, `lowPriority` are Beeper-backed flags. They can
  be PATCHed (through the outbox and the gate like any write) but no UI is bound to them in v1.
- An archived chat returns to the inbox when a new inbound message arrives, in
  both modes (Beeper does this itself; core does it for a dry-run archive).
- **Reading is free.** `GET chat`, `GET messages`, search and the event stream
  never mark anything read and never cause a read receipt, in either mode. A
  chat becomes read only through an explicit `PATCH {unread: false}`, which zeroes
  `unreadCount` and, in live mode, sends read receipts. `PATCH {unread: true}`
  marks unread without changing `unreadCount`. Sending a message does not mark
  the chat read either; web does that with its own PATCH if it wants to.
- **Draft**: stored by core, local only, never sent to Beeper, not gated.
- Lists are ordered by `lastActivity` descending, ties by `id` ascending.
  `lastActivity` is null for a chat nothing has ever happened in; such a chat
  sorts after all the others (as if 0) and shows no age.
  Pinned chats are NOT floated; `pinned` is just a field.

**People.** `Chat.identity` lists what the other person in a DM is known by, as
opaque keys: `phone:` (last ten digits), `email:` (lower case), and `name:` (the
folded full name, only when it is two words or more). Two DMs sharing any key
are the same person on two networks; web shows them as one row with a tab per
chat. It is a property of the chat alone, so it changes only when that chat
does. Empty for groups.

**A person's chats arrive together.** core works out who is the same person
(DMs sharing any identity key, through each other too) over every listed chat,
whatever its view. `ChatsPage.people` and `SearchResponse.people` carry the
other chats of the people in `items` / `chats`, never one of those; `GET
/api/chats/{id}/person` gives every chat of one person, itself included. A UI
that has just learned of a chat from the stream asks that once.

**Contacts.** `GET /api/contacts?q=` answers `ContactsResponse`: who a chat can
be started with, as Beeper finds them on each connected account (`Contact`:
`account` and `id`, which together say who they are; `name`, `network`,
`handle`; `chatId`, the one-to-one chat core holds with them there, else null).
Yourself and people who cannot be messaged are left out. Fewer than two
characters, Beeper unreachable, or an account that fails or takes more than a
few seconds: fewer contacts, never an error. It only reads, but for a phone
number, an email address or an @username Beeper also asks the network whether
that person is on it.

**A new chat.** `POST /api/chats` with `NewChatRequest` (`clientId`; `with`: one
person or more, each `{chatId}` (the one-to-one chat held with them) or
`{account, id}` (a contact), all on one account; `text`: the first message)
makes the chat and sends the message like any other: 201 with `NewChatResponse`
(the chat, participants populated, and the message). One person is a one-to-one
chat (the one Beeper already has, if it has one); more are a group. The same
`clientId` again answers the same, 200, and makes nothing. 422 `unsupported`
when the people are not all on one account, or a `chatId` is not a one-to-one
chat. **Live only:** a chat that does not exist cannot be shadowed locally, so
in dry mode, and whenever live is kept to a list of chats, it is `409 conflict`
and Beeper is asked for nothing. If Beeper refuses, `500 internal` with what it
said, and nothing is made.

**Reaction keys.** Two keys that differ only in emoji variation selectors
(U+FE0F) are one reaction (`reactionBase`, `sameReaction` in the contract
package): core shows them as one `Reaction` under the key first seen, and a
`PUT`/`DELETE` naming either goes to Beeper as the key already on the message,
the user's own first.

**What the user keeps.** `Chat.notes` and `Chat.labels` are the user's own,
set with `PATCH` (`notes`, `labels`) and kept by core alone: like `draft` they
never reach a network and never make a chat `localOnly`. `linkWith` (another
DM's id) gives the two chats a shared `link:` identity key; `split: true`
empties a DM's identity until it is linked again or `split: false`. `GET
/api/labels` lists the labels in use, most used first. In chat search a word
`label:xxx` narrows to chats carrying that label.

**A person's primary chat.** `Chat.primary` (set with `PATCH` `primary`) says
the user made this chat the primary one of its person: the one whose name and
picture stand for them in a list. Like notes and labels it is kept by core
alone. Core does not keep it to one chat per person (who is one person is
worked out from `identity`, which merges and splits change): a UI clears it on
the person's other chats when it sets it, and takes the first if it finds two.

**A group's faces.** `Chat.faces` is what a UI draws for a group with no
picture (`avatar` null): the last two other people to have sent something (the
latest first; from the 40 newest messages core holds), made up to two from the
group's members. Empty for a DM.

**A group's people.** Each `Participant` of a chat read whole (`GET chat`)
carries `chatId`: the one-to-one chat with that person on the same network, if
core holds one (matched by the person's id there), else null. It is how a UI
goes from a group's member to the chat with them.

**The owner's icons.** `GET /api/icons` says which of the owner's own icon
files core can serve (`IconsResponse`): Beeper's platform tiles and the
pictures Messages draws iMessage's six tapbacks with. They are other people's
artwork, so they live outside the repository, in a gitignored folder
(`BXS_ICONS_DIR`, default `local/icons`, laid out as Beeper's export is:
`platform-icons/*.svg`, `imessage-reactions/*.png`). Both lists are the
files' own names without the extension; which file is for which platform or
tapback is the UI's to know. Each listed file is served
same-origin (`routes.platformIcon`, `routes.tapbackIcon`), sandboxed, read
afresh on every request. With no folder both lists are empty and the UI draws
its own icons.

**Merged chats.** Beeper can group one person's chats across networks into a
merged chat. core presents each member as its own chat, with its own thread,
flags and sends (a send goes to the member it was written on), and never
presents the merged chat itself, which holds nothing. The members share a
`merge:` key in `Chat.identity`, so web shows them as one person with a tab per
network. `Message.network` is no longer set. Rule: `Message.chatId` is always
the id of a chat that can appear in a list.

## 6. Search

`GET /api/search?q=`. q is trimmed; words are AND-ed; case and accents do not
count. Empty q returns empty lists.

**There are two searches, never mixed.** Without `chat`, chats are searched by
who is in them, and `messages` is empty. With `chat=<chat id>`, the messages of
that chat are searched (all members of a merged chat), and `chats` is empty; an
unknown chat is 404. There is no search of messages across chats.

**Matching is forgiving of typing.** What a match is, is defined once, by
`fuzzyMatch` in the contract package, which core, the mock and the UI all use
(the UI to mark what matched). A query word matches a word of the text when it
is that word, begins it, or is inside it; from five letters, when it is one
edit away from it or from its beginning (two edits from nine letters; an edit
is an insertion, a deletion, a change, or two neighbours swapped; the first
letter must be right); from three letters, when its letters appear in the word
in order. For chat titles a query word may also be the initials of the title's
words. Better matches score higher.

- `chats` must come from the local store and be fast enough for type-ahead (it
  powers jump-to-chat). A chat is found by its title, the names of the people
  in it, and for a chat with one person their handle (username, phone or
  email). Best first: a match in the title outranks one among the rest; within
  a score, most recent first.
- `messages` come from the local full-text index and may be topped up from
  Beeper's search. Those that match word for word (whole words, the last as a
  prefix) come first, newest first, from everything stored of the chat. If
  they do not fill `limit`, near misses follow, best first: for these core
  reads the chat's newest 50,000 stored messages.

## 7. Endpoints

| Method | URL (see `routes`) | Body | Success | Errors |
|---|---|---|---|---|
| GET | status | | 200 Status | |
| PUT | mode | ModeRequest | 200 Status | 400, 409 mode_locked |
| PATCH | settings | SettingsPatch | 200 Status | 400 |
| POST | dryRunReset | {} | 200 Status | |
| GET | events | | SSE | |
| GET | chats | | 200 ChatsPage | 400 |
| GET | chat | | 200 Chat (participants set) | 404 |
| PATCH | chat | ChatPatch | 200 Chat | 400, 404 |
| POST | openInBeeper | {} | 200 {ok:true} | 404 |
| GET | messages | | 200 MessagesPage | 400, 404 |
| POST | messages | SendMessageRequest | 201 Message / 200 replay | 400, 404, 422 |
| PATCH | message | EditMessageRequest | 200 Message | 400, 404, 422 |
| DELETE | message | | 200 Message / 204 | 404, 409, 422 |
| POST | retry | {} | 200 Message | 404, 409 |
| PUT | reaction | {} | 200 Message | 404, 422 |
| DELETE | reaction | | 200 Message | 404, 422 |
| GET | search | | 200 SearchResponse | 400 |
| GET | Attachment.url | | bytes | 404 |
| GET | Chat.avatar, Reactor.avatar, LinkPreview.image | | image bytes | 404 |

DELETE requests carry no body and need no Content-Type.

Anything not under `/api/` is the built web app (static files, SPA fallback to `index.html`).

## 8. Process interface (how core is started)

`bun packages/core/src/main.ts`

| Env | Default | Meaning |
|---|---|---|
| `BXS_PORT` | 4747 | HTTP port on 127.0.0.1 |
| `BXS_DB` | `~/.bxs/bxs.sqlite` | SQLite path; `:memory:` allowed |
| `BEEPER_BASE_URL` | `http://localhost:23373` | Beeper Desktop API |
| `BEEPER_ACCESS_TOKEN` | (none) | Bearer token from Beeper Desktop settings |
| `BXS_WEB_DIST` | `packages/web/dist` | Built UI to serve at `/` |
| `BXS_FORCE_DRY` | unset | `1` pins dry mode |
| `BXS_LIVE_CHATS` | unset | comma-separated Beeper chat ids; live writes go only to these |
| `BXS_RECONCILE_MS` | 30000 | REST reconcile interval |
| `BXS_SEND_EXPIRY_MS` | 600000 | Outbox expiry |
| `BXS_LOG` | `info` | `debug`, `info` or `silent` |

- Once HTTP is serving, core prints exactly one line to stdout:
  `bxs listening http://127.0.0.1:<port>`.
- `GET /api/status` works at once, even with Beeper down or no token
  (`beeper.state: 'down'`, `beeper.error` explains).
- core exits cleanly on SIGTERM/SIGINT.

## 9. Not in v1

Any triage model (done, snooze, reminders), starting new chats, sending
attachments, typing indicators, labels, multi-select, jumping to an old message from a search hit, email. Leave room; do not build.
