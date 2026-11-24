# UI design brief (revision 4, supersedes everything before it)

One user, one desktop browser window, keyboard first. The owner asked for the
most minimalist frontend possible and to be ruthless about visual noise. He
does not want it to look like Beeper. Treat every pixel that is not his words
or the other person's words as a cost. He will design the triage model himself:
build no "done", no snooze, no views, no read/unread toggling.

Framework: SolidJS 2.0.

## The model (owner's words, made precise)

- **Focusing a chat shows its messages.** There is no "open". The list and
  the focused chat's thread are both on screen; moving the focus swaps the
  thread instantly.
- **Enter and Esc only move focus.** Enter: from the chat row to the message
  box. Esc: from the message box back to the chat row. Nothing else happens on
  either key in those two places.
- **No read receipts unless a message is sent.** Focusing, reading, scrolling
  and searching never mark anything read. The only time the UI issues
  `PATCH {unread:false}` is immediately after it POSTs a send in that chat.
  There is no key to mark read or unread, and no peek.
- **Undo send is the network's own unsend, with zero added latency.** Sends go
  out immediately (`settings.undoSendMs` is 0 and the UI offers no way to change it).
  Undo = `DELETE` the sent message (delete for everyone) and restore its text.

- **Messages are reached from the chat row with `J` and `K`,** which move by
  series (a run of consecutive messages from one sender, also broken by an hour
  of silence), the way vim's word motions move by word:
  - `K` goes to the top of the series, then to the top of the one above.
  - `J` goes to the bottom of the series, then to the bottom of the one below.
  - From the chat row, `K` enters at the top of the newest series and `J` at the
    newest message (so `Esc` `J` `e` edits the message just sent).
  Lowercase `j`/`k` then step one message at a time. The arrow keys in the
  message box only move the caret; there is no other way into the messages.
- **Scrolling follows focus, like vim's `scrolloff`.** With `j`/`k` the focused
  message stays a quarter of the pane away from the top and bottom edges. With
  `J`/`K` the whole series is centred, and then the focused message is held to
  those same margins, so a series taller than the pane shows the end the focus
  is at. The chat list keeps three rows of context around the focused chat.
- **Ctrl+O / Ctrl+I jump back and forward, as in vim.** A jump point is
  somewhere you acted, or somewhere you leapt from:
  - **Every action** (send, react, edit, delete, retry, unsend, open in Beeper),
    at the spot it happened. Each is a stop of its own.
  - **Where a burst of `J`/`K` began.** A burst is consecutive `J`/`K` presses
    with nothing else in between; it is one leap however long it is. Each is a
    stop of its own.
  - **Where focus was resting when you stepped out:** `Esc` to the chat row, or
    leaving the chat, if anything was done in it. A chat keeps one such place
    inside it and one for its row, so `Esc` then Ctrl+O returns to the message
    just left and Ctrl+I goes back out to the row.

  Stepping with `j`/`k` is never a jump, and walking past chats in the list
  leaves no trail. Going back lands on the very message, or in the message box
  with the caret where it was. From the newest end, Ctrl+O first remembers where
  you are so Ctrl+I can return. They work from anywhere, including the message
  box and search. A message that has since gone falls back to its chat's message
  box. Every action reports itself through one hook (`acted` in `ui/state.ts`);
  any action added later must call it too. Threads inside a chat, when they
  exist, get entries of the same kind.
- **Vocabulary.** A chat or message is *focused*, never "selected". The three
  places focus can be are the chat row, the message box and the transcript.

## Hard rules

- The whole window is used: the chat list on the left edge (about 300px) and
  the thread across everything else, separated by whitespace only.
- Messages are bubbles: other people's on the left, yours on the right, each as
  wide as its words up to about 72% of the thread. Yours are ink with paper
  text; theirs are the faint tint. No tails, no colours.
- No header bar, no titles, no divider lines, no avatars, no icons, no buttons,
  no borders, no cards, no shadows, no logos, no network colours, no spinners,
  no toasts, no tooltips.
- One typeface (the system UI font), two sizes at most, two weights at most.
- Two text colours: ink and muted. One accent, used ONLY for errors.
- Light and dark from `prefers-color-scheme`. Backgrounds are flat.
- No motion. No transitions over 80ms.
- Empty states are empty.
- The mouse works (click a row to select it, click the message box to focus it,
  wheel scrolls) but nothing is designed for it. No hover-only affordances.
- Everything must be operable by keyboard alone.
- Text from the network is rendered as text nodes. Never innerHTML.

## Regions

**List.** Each chat is a name with its time on the right, and under it up to
two muted lines of what was said last (`You: ` for your own, the sender's first
name in a group, the media kind when there is no text, `Draft: ` when a draft is
held). Name is heavier if `chat.unread`, with a small dot on the right, or the
count when more than one is unread. Times read like a phone's message list:
`10:29 AM` today, `Yesterday`, the weekday within a week, then `11/17/26`. The
focused chat has a flat, barely-there tint; it keeps the tint while focus is in
the message box. Ordered by `lastActivity`,
newest first. No avatars and no network marks.

**Thread.** The shown chat's transcript, bottom-anchored, with the message box
under it. Consecutive messages from one sender form a run of bubbles. In a
group, the sender's name appears once, muted, above each run; your own runs and
DM runs carry no name. A muted time appears above a run only when more than
about an hour has passed. Reactions trail inside the bubble (`👍 2`). A reply
shows the quoted text as one dimmed truncated line at the top of its bubble. An
attachment is one line (`image · photo.jpg`). Someone else's deleted message is
a muted `deleted`; your own deleted messages are not shown at all. Notices are
muted, centred, without a bubble. Delivery: `queued`/`sending` dim the bubble;
`failed` appends the accent-coloured word `failed`; `sent` renders normally. In
live mode a `localOnly` message carries a dimmed `local` suffix. The focused
message has a thin outline.

**Message box.** An auto-growing textarea under the transcript, tinted like a
bubble, whose muted placeholder is the chat's network (`WhatsApp`): that is the
only place the network is named. Draft saved to core (debounced) and restored per chat.

**Search** (`/` or `Cmd+K`). An input appears at the top of the list region and
results replace the rows: chats first, then message hits as one line each
(`name` then a muted snippet). Moving through results shows each thread, exactly
like the list. Enter focuses the message box for the focused result and closes
search; Esc closes search and restores the previous focus. Typing `>` turns
the input into a command line: `>live` (press Enter again to confirm), `>dry`,
`>reset` (discard dry-run data; confirm the same way).

## Status line

A single muted word, fixed bottom-left, only when there is something to say:

- `dry` while `status.mode === 'dry'`.
- `offline` while `status.beeper.state !== 'connected'` (with dry: `offline · dry`).
- `syncing` during `status.sync.state === 'initial'`.
- In live mode with everything healthy it is empty.
- A `notice` event, or a UI error, replaces it for about 5 seconds (errors in the accent colour).

## Keys

Focus is always in exactly one of three places.

**Chat row** (default):

| Key | Action |
|---|---|
| `j` / `k`, `ArrowDown` / `ArrowUp` | move focus; the thread follows |
| `K` | into the messages: the top of the newest series |
| `J` | into the messages: the newest message |
| `Enter` | focus the message box |
| `/`, `Cmd+K` | search |
| `o` | open the focused chat in Beeper Desktop |
| `?` | toggle the key list (plain muted text in the thread region) |

**Message box:**

| Key | Action |
|---|---|
| `Enter` | send (not during IME composition) |
| `Shift+Enter` | newline |
| `Esc` | focus the chat row |
| `Cmd+Z` / `Ctrl+Z` (box empty, within 15 s of your last send in this chat) | unsend it and put its text back |

**Transcript** (a message is focused, marked by the same faint tint):

| Key | Action |
|---|---|
| `k` / `j`, `ArrowUp` / `ArrowDown` | previous / next message; reaching the top loads older messages |
| `K` | top of this series, then of the one above |
| `J` | bottom of this series, then of the one below |
| `r` | reply to the focused message (focus the message box, quoted line above it) |
| `+` | react (status line prompts for one emoji; Enter on empty input = 👍) |
| `e` | edit your own message in the message box (Enter saves, Esc cancels) |
| `Backspace` | delete your own message (press twice), or discard a failed one |
| `Enter` | open the attachment, or retry a failed send |
| `Esc` | back to the chat row (a jump point: Ctrl+O returns here) |

There is no key for read/unread, archive, done, snooze, pin, mute or views. Do not add any.

## Unsend details

- `Cmd+Z` in an empty message box, within 15 s of the last send from this
  session in this chat: `DELETE` that message, restore its text to the box.
- If the message is still `queued` or `failed`, DELETE cancels it (204).
  If it is `sending`, wait for the upsert that makes it `sent`, then DELETE.
- If `chat.can.delete` is false, do nothing to the message and show
  `can't unsend on <network>` in the status line.
- After 15 s, or after another send, `Cmd+Z` does nothing.

## Feel

Fast is the feature. Moving the focus must paint the new thread in the same
frame when it is cached, so keep every loaded thread in memory, fetch the
focused thread at once (abort the previous fetch), and prefetch the two chats
above and below after about 50 ms of rest. Sending paints in the same frame:
insert the optimistic row, then reconcile with the response by the rev rule.
Keep the transcript pinned to the bottom when new messages arrive only if it
was already at the bottom.
