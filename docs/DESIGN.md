# UI design brief (revision 3, supersedes everything before it)

One user, one desktop browser window, keyboard first. The owner asked for the
most minimalist frontend possible and to be ruthless about visual noise. He
does not want it to look like Beeper. Treat every pixel that is not his words
or the other person's words as a cost. He will design the triage model himself:
build no "done", no snooze, no views, no read/unread toggling.

Framework: SolidJS 2.0.

## The model (owner's words, made precise)

- **Selecting a chat shows its messages.** There is no "open". The list and
  the selected chat's thread are both on screen; moving the selection swaps the
  thread instantly.
- **Enter and Esc only move focus.** Enter: from the chat row to the message
  box. Esc: from the message box back to the chat row. Nothing else happens on
  either key in those two places.
- **No read receipts unless a message is sent.** Selecting, reading, scrolling
  and searching never mark anything read. The only time the UI issues
  `PATCH {unread:false}` is immediately after it POSTs a send in that chat.
  There is no key to mark read or unread, and no peek.
- **Undo send is the network's own unsend, with zero added latency.** Sends go
  out immediately (`settings.undoSendMs` is 0 and the UI offers no way to change it).
  Undo = `DELETE` the sent message (delete for everyone) and restore its text.

## Hard rules

- Two regions side by side, separated by whitespace only: the chat list
  (about 240px) and the thread (max about 640px). The pair is centred. Nothing else.
- No header bar, no titles, no divider lines, no avatars, no icons, no buttons,
  no borders, no cards, no shadows, no bubbles, no badges, no counts, no logos,
  no network colours, no spinners, no toasts, no tooltips, no previews in the list.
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

**List.** One line per chat: `name` then a muted relative time, right-aligned
(`now`, `5m`, `3h`, `Tue`, `12 Mar`). Name is heavier if `chat.unread`. The
selected row has a flat, barely-there tint; it keeps the tint while focus is in
the message box. The network name appears, muted, only on the selected row.
Ordered by `lastActivity`, newest first. No previews: the thread is the preview.

**Thread.** The selected chat's transcript, bottom-anchored, with the message
box under it. Plain left-aligned text, no bubbles. Consecutive messages from one
sender form a run. In a group, the sender's name appears once, muted, above each
run. In a DM, names are omitted and your own runs are distinguished by the muted
colour OR a `You` label: pick whichever reads cleaner and say which. A muted
time appears between runs only when more than about an hour has passed.
Reactions are a muted suffix on the line (`👍 2`). A reply shows the quoted text
as one muted truncated line above the message. An attachment is one muted line
(`image · photo.jpg`). A deleted message is a muted `deleted`. Notices are muted.
Delivery: `queued`/`sending` render muted; `failed` appends the accent-coloured
word `failed`; `sent` renders normally. In live mode a `localOnly` message
carries a muted `local` suffix; in dry mode local-only messages look exactly like sent ones.

**Message box.** A borderless auto-growing textarea under the transcript with
the muted placeholder `Message`. Draft saved to core (debounced) and restored per chat.

**Search** (`/` or `Cmd+K`). An input appears at the top of the list region and
results replace the rows: chats first, then message hits as one line each
(`name` then a muted snippet). Moving through results shows each thread, exactly
like the list. Enter focuses the message box for the selected result and closes
search; Esc closes search and restores the previous selection. Typing `>` turns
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
| `j` / `k`, `ArrowDown` / `ArrowUp` | move selection; the thread follows |
| `Enter` | focus the message box |
| `/`, `Cmd+K` | search |
| `o` | open the selected chat in Beeper Desktop |
| `?` | toggle the key list (plain muted text in the thread region) |

**Message box:**

| Key | Action |
|---|---|
| `Enter` | send (not during IME composition) |
| `Shift+Enter` | newline |
| `Esc` | focus the chat row |
| `ArrowUp` (box empty) | move focus into the transcript, newest message selected |
| `Cmd+Z` / `Ctrl+Z` (box empty, within 15 s of your last send in this chat) | unsend it and put its text back |

**Transcript** (a message is selected, marked by the same faint tint):

| Key | Action |
|---|---|
| `ArrowUp` / `ArrowDown`, `k` / `j` | move; reaching the top loads older messages; `ArrowDown` past the newest returns to the message box |
| `r` | reply to the selected message (focus the message box, quoted line above it) |
| `+` | react (status line prompts for one emoji; Enter on empty input = 👍) |
| `e` | edit your own message in the message box (Enter saves, Esc cancels) |
| `Backspace` | delete your own message (press twice), or discard a failed one |
| `Enter` | open the attachment, or retry a failed send |
| `Esc` | back to the message box |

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

Fast is the feature. Moving the selection must paint the new thread in the same
frame when it is cached, so keep every loaded thread in memory, fetch the
selected thread at once (abort the previous fetch), and prefetch the two chats
above and below after about 50 ms of rest. Sending paints in the same frame:
insert the optimistic row, then reconcile with the response by the rev rule.
Keep the transcript pinned to the bottom when new messages arrive only if it
was already at the bottom.
