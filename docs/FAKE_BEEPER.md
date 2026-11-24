# fake-beeper: a stand-in for Beeper Desktop's local API

Purpose: let core be tested end to end, and let the whole app run as a demo,
with no real accounts. It also provides the proof that dry-run never reaches
the network: it logs every request it receives.

Package: `packages/fake-beeper`. Runtime: Bun. No dependencies beyond Bun
(the SDK is a devDependency, for its types only).

## Programmatic interface (fixed; e2e and scripts depend on it)

```ts
import { startFakeBeeper } from '@bxs/fake-beeper';

const fake = await startFakeBeeper({ port: 0, token: 'test-token', seed: 'default' });
fake.url;        // 'http://127.0.0.1:<port>'
fake.token;
await fake.stop();
```

- `port: 0` picks a free port. `seed`: `'default'` (rich, deterministic) or `'empty'`.
- CLI: `bun packages/fake-beeper/src/main.ts` with env `FAKE_BEEPER_PORT` (default 23373),
  `FAKE_BEEPER_TOKEN` (default `test-token`), `FAKE_BEEPER_SEED`. Prints
  `fake-beeper listening http://127.0.0.1:<port>` when ready.
- State is in memory. Deterministic: same seed, same ids, same timestamps
  relative to a fixed "now" captured at start (so the newest messages are minutes old).

## Beeper surface to implement

Exactly the routes and shapes in docs/BEEPER_NOTES.md, verified against the SDK
`.d.ts`/`.js` files. Use the real SDK in fake-beeper's own tests as the client,
so shape drift is caught. Requirements:

- Bearer auth on everything except `GET /v1/info`; wrong/missing → 401 with the SDK's error shape.
- Cursor pagination with `{items, hasMore, oldestCursor, newestCursor}`.
  `GET /v1/chats/{id}/messages` pages 20 at a time, newest page first, and within a page newest first.
- Send: returns `{chatID, pendingMessageID}` at once; after `sendDelayMs` the message
  becomes final. `GET message` resolves both the pending id and the final id.
- Sending to a merged chat routes to `merge.defaultChatID` or the most recently active member.
- An inbound message to an archived chat unarchives it. Mark read zeroes `unreadCount`.
- Reactions, edit (`editedTimestamp`), delete (`isDeleted: true`), archive, read/unread, PATCH chat.
- `GET /v1/messages/search`, `GET /v1/chats/search`, `GET /v1/search`: simple literal matching.
- `POST /v1/focus` → `{success: true}`.
- Assets: seed a few image attachments whose `srcURL` is an `mxc://fake/...` id;
  `POST /v1/assets/download {url}` returns a real temp file path; `GET /v1/assets/serve?url=` streams a tiny generated PNG.
- WebSocket `/v1/ws`: `ready`, `subscriptions.set` → `subscriptions.updated` / `error INVALID_PAYLOAD`,
  domain events with per-connection `seq`, respecting subscriptions.

## Control API (not part of Beeper; under `/__control`, no auth)

| Method | Path | Body | Effect |
|---|---|---|---|
| GET | `/__control/calls` | | `{calls: Call[]}` every Beeper-surface request so far, oldest first. `?mutating=1` keeps only writes. |
| POST | `/__control/calls/clear` | `{}` | Empty the log. |
| POST | `/__control/reset` | `{seed?}` | Reseed state, clear log, reset config, close sockets. |
| POST | `/__control/inbound` | `{chatID, text, senderID?, attachment?: boolean}` | Someone else sends a message: store it, bump the chat, emit events. Returns the Beeper `Message`. |
| POST | `/__control/config` | `Partial<Config>` | Merge into config, return it. |
| GET | `/__control/state` | | `{chats, messages}` raw dump for assertions. |
| POST | `/__control/ws/disconnect` | `{}` | Drop every WebSocket connection. |

```ts
interface Call { n: number; ts: number; method: string; path: string; query: Record<string,string>; body: unknown; mutating: boolean }

interface Config {
  down: boolean;            // true: every Beeper-surface request → 503, WS upgrades refused, open sockets closed
  dropEvents: boolean;      // true: state changes still happen but no WS events are emitted
  omitEntries: boolean;     // true: message.upserted events carry ids only
  echoMode: 'final-only' | 'pending-then-final';
  eventBeforeResponse: boolean; // true: the echo event for a send is emitted before the POST response is written
  sendDelayMs: number;      // default 150
  failSends: 'none' | 'retriable' | 'permanent';
  failWrites: boolean;      // true: non-send writes (archive, react, edit, ...) answer 500
}
```

`mutating` is true for every non-GET Beeper-surface request EXCEPT
`POST /v1/assets/download` and `POST /v1/focus`. The dry-run tests assert
`calls?mutating=1` is empty.

## Seed 'default'

About 40 chats and 1500 messages, deterministic, covering:

- Networks: WhatsApp, Signal, iMessage, Telegram, Instagram, Slack. Three or four accounts.
- DMs and groups (one group with 8 senders), one read-only chat, one muted, one pinned, two low priority.
- 6 chats with unread counts, 8 archived.
- One merged chat: the same person on WhatsApp and iMessage, both members with messages interleaved in time.
- Replies (`linkedMessageID`), reactions from several people, an edited message, a deleted message.
- Three image attachments, one file attachment.
- Hostile and awkward text: `<img src=x onerror=alert(1)>`, a 3000-char message, emoji-only, RTL text, a URL, multi-line.
- One chat with 200+ messages so paging is exercised; several chats with exactly 1 message.
- A chat whose capabilities forbid edit and react.

Names are obviously fictional. No real people.
