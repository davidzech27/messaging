# bxs

A keyboard-first, single-user front end for all your chats, built on Beeper
Desktop's local API. Beeper holds the connections; this owns speed.

```
chat networks ⇄ Beeper Desktop ⇄ core (Bun + SQLite) ⇄ web (SolidJS 2)
                 localhost:23373    localhost:4747
```

## Try it first, with fake data

```sh
bun install
bun run demo        # http://localhost:4747, fictional chats, touches nothing real
```

Needs Bun 1.4 or newer (`bun upgrade`). The UI ships prebuilt in
`packages/web/dist`; rebuilding it (`bun run build`) also needs Node 22.12+.

## Run it on your real chats

1. Beeper Desktop → Settings → Developers → turn on **Beeper Desktop API** and create a token.
2. `cp .env.example .env` and paste the token.
3. `bun start`, then open http://localhost:4747. Beeper Desktop must be running.

It starts in **dry-run**: everything looks sent but nothing leaves your machine
(the word `dry` floats bottom-left). To go live: `/`, type `>live`, Enter, Enter.
`>dry` goes back. `>reset` discards dry-run leftovers. Set `BXS_LIVE_CHATS` to a
comma-separated list of Beeper chat ids and live only ever writes to those chats (your notes to
yourself, say); every other chat stays dry. Set `BXS_FORCE_DRY=1` in
`.env` to make live impossible.

## How it behaves

- Focusing a chat shows its messages. `j`/`k` or arrows move focus.
- `l` goes in and `h` comes out: from the chat row `l` is the message you were last on there (the newest, the first time), on a message `l` is
  its thread. `r` puts the caret in the message box (the only key that does); `Esc` leaves it.
- Nothing is marked read, and no read receipt is sent, unless you send a message in that chat
  or press `u`, which marks the chat read or unread.
- Sends leave immediately. `Cmd+Z` in an empty message box within 15 s unsends
  your last message (the network's own delete-for-everyone) and gives you the text back.
- From the chat row, `K` and `J` step into the messages and move by series (consecutive messages
  from one sender): `K` to the top of a series then the one above, `J` to the bottom then the one
  below. `j`/`k` move one message. On a message: `r` reply (to its thread, if it is in one),
  `f` react (tap for the choices, or hold, move with `h` `l` and let go; who reacted shows under each), `e` edit (or, on a message you cannot edit, show what it
  said before), hold `Backspace` for a second to unsend, `Enter` to open an attachment or retry
  a failed send.
- `Ctrl+O` / `Ctrl+I` jump back and forward through where you worked: every send, reaction,
  edit and the like; the message a run of `J`/`K` started from; and the place you stepped out of
  with `Esc` or left a chat from. Single `j`/`k` steps and chats you only passed are not stops.
- Replies form threads. `l` on a message opens the thread it belongs to: the rest blurs away,
  `j`/`k` stay inside it and what you send is a reply in it. `h` steps out on the same
  message; `Esc` steps out one level at a time, ending on the message you opened it from.
- `gg` and `G` go to the top and bottom: of the messages when among them, else of the chats.
- `t` shows each message's time: tap to keep them on, hold to peek.
- `i` shows a person's platforms (a group's people), labels and notes over the thread: hold
  to peek (and `j`/`k` to flip through people), tap to keep them up and edit them. `m` merges
  the person with another, `x` splits the platform showing off.
- `/` searches where you are. On the chat row it finds a chat by who is in it (the chats
  stay put until you type). With a message focused it searches that chat's messages: those
  found are laid over the blurred transcript; Enter moves onto them, Enter again goes to one. `Cmd+K` and
  `Cmd+F` do the same two things from anywhere. Both forgive typos.
- `o` opens the chat in Beeper. `?` lists the keys.

There is deliberately no done, snooze or views. The backend
exposes Beeper's archive, pin, mute and low-priority flags (`PATCH /api/chats/:id`)
with nothing bound to them, ready for whatever model you design.

## Layout

| Path | What |
|---|---|
| `packages/contract` | The only interface between UI and backend: types + URLs |
| `docs/CONTRACT.md` | What those types mean (consistency, the dry-run gate, lifecycle) |
| `packages/core` | Backend: Beeper connector, SQLite mirror, outbox, gate, HTTP + SSE |
| `packages/web` | UI. `docs/DESIGN.md` is its brief |
| `packages/fake-beeper` | Stand-in for Beeper Desktop's API, with a request log |
| `packages/e2e` | Black-box tests of core against the contract |
| `docs/BEEPER_NOTES.md` | What is known and unverified about Beeper's API |
| `docs/contract-issues/` | Ambiguities found while building, and the reading taken |

## Commands

```sh
bun run dev          # core with reload + Vite dev server (hot reload)
bun run test         # core + fake-beeper unit tests
bun run e2e          # 252 contract tests, about 3 minutes
bun run check        # whole app in a real browser against the fake (needs Chrome)
bun run typecheck
```

`http://localhost:4747/?mock` runs the UI alone against an in-browser fake.

## Verify on your machine

Nothing here has touched a real Beeper Desktop. The fake was built from the
official SDK's types, but these are assumptions until you see them hold:

1. The live event stream connects (status line is not `offline`) and a message
   sent to you from another device appears without a reload.
2. Your own sent message appears once, not twice.
3. Unsend actually deletes on each network you care about.
4. Older history loads when you scroll or arrow to the top of a long chat.
5. A person Beeper has merged across networks, or one bxs recognises on two networks (same phone, email or full name) shows as one row, with each network's picture, name and handle side by side in the bar (`Shift+H` / `Shift+L`); `p` makes the one showing the primary chat, whose name and picture the row takes; `i` lays their labels and a note over the thread, kept by bxs alone (`label:xxx` in search finds by label). A group lists who is in it under its name.
6. Search works (on macOS, Bun may use a SQLite without FTS5; it falls back to a slower scan).

If something is off, `BXS_LOG=debug bun start` shows what Beeper returned.

## Your own icons

Beeper's platform tiles and Messages' tapback pictures are other people's
artwork, so they are not in this repository. Put Beeper's export in
`local/icons` (gitignored), as `platform-icons/*.svg` and
`imessage-reactions/*.png`, and core serves them; no rebuild needed. Without
them the UI draws open-licence platform icons and its own tapbacks instead. `BXS_ICONS_DIR` points elsewhere.
