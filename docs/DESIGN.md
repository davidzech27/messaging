# UI design brief

One user, one desktop browser window, keyboard first. The owner asked for the
most minimalist frontend possible and to be ruthless about visual noise. He
does not want it to look like Beeper. Treat every pixel that is not his words
or the other person's words as a cost.

## Hard rules

- One column of text, centred, max width about 640px. Nothing else on screen.
- No header bar, no sidebar, no split pane, no avatars, no icons, no buttons,
  no borders, no cards, no shadows, no bubbles, no badges, no counts, no logos,
  no network colours, no spinners, no toasts stacked in corners, no tooltips.
- One typeface (the system UI font), two sizes at most, two weights at most.
- Two text colours: ink and muted. One accent, used ONLY for errors.
- Light and dark from `prefers-color-scheme`. Backgrounds are flat.
- Motion: none, except instant state changes. No transitions over 80ms.
- Empty states are empty. An empty inbox shows nothing at all (or one muted word).
- The mouse works (click a row to open, click a message to select) but nothing
  is designed for it. No hover-only affordances.
- Everything on screen must be reachable and operable by keyboard alone.
- Text from the network is rendered with textContent. Never innerHTML.

## Screens (one at a time, full replace)

**List** (inbox by default). Each row is one line:
`name` · `preview` · `time`. Name in ink (heavier weight if `chat.unread`),
preview muted and truncated with an ellipsis, relative time muted and right-aligned
(`now`, `5m`, `3h`, `Tue`, `12 Mar`). The selected row is marked by a flat,
barely-there background tint and nothing else. The network name appears, muted,
only on the selected row, after the time. Preview shows `You: ` when `isMe`,
and the media kind (`image`, `file`...) when there is no text. A chat with a
draft shows the draft as its preview, prefixed `Draft: `.

**Thread.** Title line (name, muted network), then the transcript, then the
composer. Transcript is plain text, left-aligned, no bubbles. Consecutive
messages from one sender are a run: the sender's name appears once, muted,
above the run (in a DM, omit the other person's name entirely and label only
your own runs `You`, or distinguish your runs by a muted colour shift: pick
whichever reads cleaner and say which you chose). A muted time appears between
runs only when more than about an hour has passed. Reactions are a muted
suffix on the message line (`👍 2`). A reply shows the quoted text as one muted,
truncated line above the message. Attachments are one muted line
(`image · photo.jpg`); Enter or click opens `attachment.url` in a new tab.
Deleted messages render as a muted `deleted`. Notices render muted.
Delivery: `queued` and `sending` render the message muted; `failed` appends
the accent-coloured word `failed` (Enter retries, Backspace discards); `sent` renders normally.

**Composer.** A borderless auto-growing textarea at the bottom of the thread
with the muted placeholder `Reply`. Focused as soon as a thread opens. Enter
sends, Shift+Enter is a newline. Draft is saved to core (debounced) and restored.

**Search / jump** (`/` or `Cmd+K`). The list is replaced by one input and
results under it: chats first, then message hits (chat name, muted snippet).
Enter opens. Typing `>` turns the input into a command line (see below).

## Status line

A single muted word, fixed bottom-left, and only when there is something to say:

- `dry` while `status.mode === 'dry'`.
- `offline` while `status.beeper.state !== 'connected'` (takes precedence, shown with dry as `offline · dry`).
- `syncing` during `status.sync.state === 'initial'`.
- In live mode with everything healthy, the status line is empty.
- A `notice` event replaces the status line with its text for about 5 seconds (errors in the accent colour).
- After an undoable action it shows e.g. `done · z to undo` for about 5 seconds.

Local-only messages look exactly like sent messages while in dry mode. In live
mode, a message with `localOnly: true` carries a muted `local` suffix so
leftovers from testing are never mistaken for real sends.

## Keys

Navigation mode (list, or thread with composer blurred):

| Key | Action |
|---|---|
| `j` / `k`, arrows | move selection |
| `Enter` | list: open chat. thread: act on selected message (open attachment / retry failed) |
| `Esc` | thread: back to list. search: close |
| `e` | done (archive); selection advances to the next chat |
| `u` | toggle unread |
| `h` | snooze: status line becomes a prompt `snooze until: ` accepting `1h`, `3h`, `tonight`, `tomorrow`, `mon`..`sun`, `next week` |
| `z` | undo the last done / snooze / unread / send (if still queued) |
| `/`, `Cmd+K` | search / jump |
| `g i`, `g d`, `g s`, `g l` | views: inbox, done, snoozed, low priority |
| `r` | thread: focus composer; with a message selected, reply to it |
| `+` | thread: react to selected message (prompt takes one emoji; Enter with empty input = 👍) |
| `Backspace` | thread: delete selected own message (press twice to confirm), or discard a failed one |
| `o` | open this chat in Beeper Desktop |
| `?` | toggle the key list (rendered as plain muted text in the column) |

In the composer: `Enter` send, `Shift+Enter` newline, `Esc` blur to navigation
mode (second `Esc` returns to the list), `ArrowUp` in an empty composer edits
your last message (Enter saves, Esc cancels).

Commands in the search input (prefix `>`): `>live` (asks to press Enter again
to confirm), `>dry`, `>reset` (discard dry-run data, confirm the same way),
`>undo 5` (set undo-send seconds; `>undo 0` turns it off).

Opening a thread marks it read (`PATCH {unread:false}`).

## Feel

Fast is the feature. Opening a thread, sending and marking done must each
paint in the same frame as the key press: apply optimistically, then reconcile
with the response using the rev rule. Keep previously opened threads in memory
so reopening is instant. Prefetch the thread under the selection after ~120ms of rest.
