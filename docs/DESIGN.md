# UI design brief (revision 6, supersedes everything before it)

One user, one desktop browser window, keyboard first. The owner asked for a
minimalist frontend, ruthless about visual noise, that looks like the two
messaging apps he likes best:

- **Bubbles: Instagram on iOS is the reference** for shape, grouping, spacing
  and reactions (not for padding, which is tighter here, and not for colour).
- **Colour: iMessage's.** Blue for his own bubbles, grey for everyone else's.
- **Replies and threads: iMessage's**, measured from his screenshots, drawn
  with the bubble shape above (so no tails).
- **The chat list and the strip above the thread: Instagram's** (the web app),
  measure for measure.

Anything neither app has (focus, the status line, jumps) stays as quiet as it
can be. He will design the triage model himself: build no "done", no snooze,
no views. (Read and unread have one key, `u`, since revision 6.) The strip above the thread exists because
this is meant to grow into a light CRM: `i` lays a card over the thread with
who the person is and what the user keeps about them (labels, a note).

Framework: SolidJS 2.0.

## The model (owner's words, made precise)

- **Focusing a chat shows its messages.** There is no "open". The list and
  the focused chat's thread are both on screen; moving the focus swaps the
  thread instantly.
- **Three places, one step apart: `l` goes in, `h` goes out.** From the chat
  row `l` focuses the message focus was last on in that chat (the newest, the
  first time); on a message `l` opens the thread it is
  part of. `h` undoes each: out of the thread onto the same message, then out
  of the messages to the chat row. `r` is the only way from the chat row to
  the message box (Enter does nothing there); Esc leaves the box again.
- **Read receipts are caused by two things only: sending, and `u`.**
  Focusing, reading, scrolling and searching never mark anything read. The UI
  issues `PATCH {unread:false}` immediately after it POSTs a send in that
  chat, and when `u` is pressed on an unread chat (`u` on a read chat marks it
  unread, which sends nothing to anyone). There is no peek.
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
- **Scrolling follows focus, like vim's `scrolloff`.** With `j`/`k`, or a click, the focused
  message stays a quarter of the pane away from the top and bottom edges. With
  `J`/`K` the whole series is centred, and then the focused message is held to
  those same margins, so a series taller than the pane shows the end the focus
  is at. The chat list keeps three rows of context around the focused chat.
- **Ctrl+O / Ctrl+I jump back and forward, as in vim.** A jump point is
  somewhere you acted, or somewhere you leapt from:
  - **Every action** (send, react, edit, delete, retry, unsend, open in Beeper,
    a label or note changed, a merge, a split: at the chat split off),
    at the spot it happened. Each is a stop of its own.
  - **Where a burst of `J`/`K` began.** A burst is consecutive `J`/`K` presses
    with nothing else in between; it is one leap however long it is. Each is a
    stop of its own.
  - **Where `gg` or `G` was pressed,** among the messages or on the chat row.
  - **Where focus was resting when you stepped out:** `Esc` to the chat row, or
    leaving the chat, if anything was done in it. A chat keeps one such place
    inside it and one for its row, so `Esc` then Ctrl+O returns to the message
    just left and Ctrl+I goes back out to the row.

  Stepping with `j`/`k` is never a jump, and walking past chats in the list
  leaves no trail. Going back lands on the very message, or in the message box
  with the caret where it was. From the newest end, Ctrl+O first remembers where
  you are so Ctrl+I can return. They work from anywhere, including the message
  box and search; a jump puts the card (`i`) away and calls off a merge that was
  still looking for its other half. A message that has since gone (a cancelled send) falls back to its chat's message
  box. Every action reports itself through one hook (`acted` in `ui/state.ts`);
  any action added later must call it too.
- **A thread is a message and everything that replies to it,** directly or
  through another reply. `l` on any message of a thread focuses the thread:
  the transcript blurs away and the thread's messages stand alone, in order.
  `j`/`k`/`J`/`K` then move inside it only, and whatever is sent is a reply in
  it, to its newest message.
  - `r` on a message that is part of a thread replies to the thread, never to
    that one message: the thread opens, as `l` would open it, and the caret
    goes to the message box with no quote above it. Only a message that is in
    no thread is answered on its own (the quote above the box), which is what
    starts one.
  - `h` leaves the thread and stays on the same message.
  - `Esc` steps out one level at a time: from the thread's message box to the
    thread (the message `r` was pressed on, else its newest), from the thread to
    the message it was opened from, and from there to the chat row.
  - Jumps treat a thread as a chat within the chat. Opening one is a leap: the
    message it was opened from is a stop. Leaving with `h` records where focus
    was resting in the thread (one such place per thread), so Ctrl+O goes back
    in. Leaving with `Esc` records nothing. A send inside a thread is a stop
    like any other send, and returns to the thread's message box.
- **Times are a key away.** Separators give the time of a series; `t` shows
  every message's own time in a column on the right, as Instagram's swipe does.
  The times appear on key-down. Released within 200 ms it was a tap and they
  stay until `t` is pressed again; held longer it was a peek and they go on
  release. (`PEEK_MS` in `keys.ts`.)
- **Vocabulary.** A chat or message is *focused*, never "selected". The three
  places focus can be are the chat row, the message box and the transcript; in
  the last two a thread may be focused as well.

## People

A row in the list is a person, not a chat. DMs that share an identity key (a
phone number, an email, or a full name of two words or more; see
`Chat.identity`) are one person reached on several networks, and are one row.
First names alone never join two chats: they stay two rows, each saying its
network.

- **The row** speaks for all of the person's platforms: the newest message of
  any, the time of that, and unread if any is. It sits where the most recently
  active of them would.
- **The bar** above the thread is the only header: picture, name, and under
  the name one muted line; at the right, an info mark (a bold serif i in a
  heavy ring, as Instagram heads a chat: 20px, half the width of the picture, in the ink) that opens
  the person's labels and notes by mouse, as a tap of `i` does, and closes them
  again. Nothing floats over the messages.
- **Platforms in the bar.** A person is shown in the bar as they are on a
  platform: the picture and name they have there, and under the name the
  platform's icon, in its own colours, and how they are reached there (the
  network in words where there is no handle or no icon, or where two of the
  person's platforms have the same name and handle and only the icon would
  tell them apart). Someone on several
  networks has one such block per platform, from the left: the primary one
  first, a thin vertical line after it, then the rest, the most recently active
  first. The one showing is on the grey of a focused row; nothing is faded. A
  platform with something unread has the unread dot at the right end of its name's line. `Shift+H` /
  `Shift+L` and a click move between them, in that order.
- **The primary chat.** One of a person's platforms is the primary one: its
  name and picture are what their row in the list says and shows, and it leads
  the bar and the card. When two people are merged, the one merged into (the
  one `m` was pressed on) keeps its primary chat for both. `p` makes the
  platform showing (in the card, the one focus is on) primary instead. Someone
  nobody merged by hand (Beeper did, or core recognised them) has as primary
  the platform highest in a fixed order, until `p` says otherwise: iMessage and
  SMS, Google Messages, Google Voice, WhatsApp, Signal, Telegram, Instagram,
  Messenger, Discord, X, LinkedIn, Slack, Google Chat, Line, then anything else. Core keeps it
  (`Chat.primary`), so it is the same in every browser. A row says a
  platform in two cases. Someone on several platforms: before the time, on the
  line under the name, the one what was said last is on (its name, after a
  dot, and the handle if they have two chats on it), so the line says where it comes
  from. Someone on one: after the name, only when another row has the same
  name, and the handle too when that row is on the same platform.
- **Icons.** Each platform in the bar has its icon before how they are reached, as does a row
  that says its network. The icons are Beeper's own tiles, in their own
  colours, where the owner has put them in `local/icons` (gitignored: they are
  Beeper's artwork; core serves them, see CONTRACT); a platform Beeper has no
  tile for is named in words alone. Without that folder (a fresh clone, the
  `?mock` UI) they fall back to Simple Icons (CC0), and svg-logos (CC0) for
  Slack and LinkedIn, vendored in `ui/icons.gen.ts`, in the colour of the words
  (in the bar, in the brand's own colour).
- **A group with no picture** is pictured by two of its people, as Instagram
  does it: the latest other person to send in front at the bottom right, the
  one before behind at the top left (core says who: `Chat.faces`), on its row
  and in the bar alike.
- **A group has no tabs.** The line under its name is the network and who is
  in it, as Messages heads a group: everyone but you, by first name (the full
  name where two share one), "Kenji, Sofia, Oskar and Rhea", ending in an
  ellipsis when it runs out of room (the whole list on hover). With no tabs in
  the middle, the line may run up to the info mark. The members come
  with the chat itself (`GET chat`), fetched the first time the group is shown;
  until then the line says how many people.
- **A platform tab is one chat.** The thread shows that platform's messages
  alone, the header says how the person is reached there, and everything done
  (send, react, `u`, read receipts) touches that platform only.
- **Shift+H / Shift+L** go to the previous / next platform, round and round,
  from the row or from among the messages (between platforms, focus then stays
  among the messages, on the one it was last on there, else the newest). A click on a tab does the same.
- **Remembered.** Each person keeps the platform they were left on (kept in
  this browser); the first time it is the most recently active one.
- **Search within the chat** covers every platform of the person. Its field
  takes the bar's place and the tabs move to its right: on something it found,
  they say which platform that message is on, without switching; back in the
  field (Esc) they are back where they were; Enter on it goes there, switching
  platform if need be.

### The card (`i`)

Who the person (or group) on screen is, and what the user keeps about them,
which no network ever sees (core alone holds it, per chat; a person's card
gathers it from all their chats). `i` lays it over the thread in a card hanging
from the bar, made of frosted glass; the transcript stays readable behind it,
darkened as it is behind a message being reacted to. There is no separate page
for it.

- **Hold `i` to peek**, tap it to keep it up, as `t` does for times. Held, the
  card shows and goes again on release; nothing in it is focused and it takes
  no keys, so `j` `k` still move through the chats, and the card goes along:
  hold `i` and step down the list to read what is kept about each. Tapped, it
  stays and takes the keys until it is put away (Esc, `h`, or `i` again; a
  click outside it, or on the info mark, does the same). Tapped, focus is on
  the part it was last left on (the labels the first time), never in a field:
  so `i` again always puts it away. A click on the info mark opens it as a tap
  does. Moving to another person puts it away; another of the same person's
  platforms (`H` `L`) keeps it.
- **Who**, at the top, one to a line. A person's platforms: icon, network,
  how they are reached there; the one showing in ink, the others muted. A
  group's people, yourself left out: picture (initials where there is none)
  and name. Each is a stop for `j` `k`. Enter (or a click) on a platform goes
  to it, the card staying; on a person goes to the one-to-one chat with them
  on that network (a leap: Ctrl+O comes back), or says there is none.
- **Labels**: chips in the grey of a received bubble. A label is one
  lower-case word (letters, digits, hyphens). Typing offers the labels in use
  that start that way (the first in the grey of a focused bubble; Tab takes
  it); Enter or a space makes what was typed a label; Backspace in the empty
  field takes the last one off.
- **Notes**: one plain note, under a hairline, saved as it is typed; the card
  grows with it.
- **Empty**, a part says so ("No labels", "No notes"); the part focus is on
  invites instead ("Add a label", "Anything worth remembering"). In a peek
  nothing is focused, so both say they are empty.
- **Keys, once tapped.** `j` `k` move through it, top to bottom: each platform
  or person, the labels, the note; what focus is on is in the row grey. Enter
  (or `l`) goes to the platform or person, or starts typing in the labels or
  the note (Esc stops). `m` and `x` do what they do without the card (below),
  `x` on the platform focus is on if it is on one. The card says none of its
  keys: like everything else, they are in the key list (`?`).
- **A new chat** (`n`): search opens ("New chat with…"). Besides the chats
  search always finds, it finds people there is no chat with yet: Beeper's
  contacts on every connected account, each a row saying "No chat yet", the
  platform and how they are reached there (someone on two platforms is two
  rows). They come a moment after the chats, under them. Only `n` asks for
  them: `/` stays a search of what is held. Looking is a read, but for a phone
  number, an email address or an @username Beeper also asks the platform
  whether that person is on it.
  Enter on someone found puts them in the bar as a chip and empties it for the
  next; Backspace at the start takes the last one out. Enter on an empty bar:
  with one person chosen, their chat is on screen (a draft of it, when there is
  none yet); with two or more, a draft of a group. Either way the caret is in
  the message box. A group is on one platform: the first, in the order of
  platforms, that everyone chosen is on, and someone on none of those is
  refused, with why. A draft is held by the browser alone: its row and header
  say "no chat yet" or "new group", and the platform is asked to make it only
  when its first message is sent (`POST /api/chats`). Left with nothing written
  in it, it is gone.
  **A chat is made in live mode only.** A dry run has no chat to try the
  message on, so core refuses, the header of the draft says "in live mode"
  beforehand, and the words go back into the message box. With live kept to a
  list of chats (`BXS_LIVE_CHATS`) it is refused too: a chat that does not
  exist yet is on no list.
- **Merge and split** (`m`, `x`): on the chat row, among the messages, and in
  the card alike. `m` merges this person with another: search opens ("Merge
  with…") and Enter on whoever is found makes the two one person. `x` splits
  the platform showing off as a person of its own (in the card, the platform
  focus is on); what is left stays on screen, and so does the card if it was
  up. Neither for a group.

### Labels in search

In the search bar, `label:` starts a label: the labels in use that go on from
what is typed are offered under the bar, and Tab or Enter takes the first (a
label typed in full becomes one at the space). A label written is a chip at the
start of the bar, and only people carrying every chip are found; a name typed
after narrows within them. The chip the caret is right after is the focused
one (the grey of a focused bubble): a letter makes it text again and edits it,
Backspace erases it, a space moves past it. Backspace or Left at the very start
of the text goes back onto the last chip; Left and Right then move the caret
from chip to chip (Right past the last is the text again), and a click on a
chip puts the caret on it.

- Chats Beeper itself has merged are that person's platforms too: core lists
  each member as its own chat and ties them with a `merge:` identity key.
- Who is the same person is worked out in core, over every chat it holds, and
  a list page or a search result always comes with the other chats of the
  people in it: a row is the whole person however far the list has been paged.
- Unverified against
  a real Beeper: whether a merged person's member chats carry their own
  archive and unread state, and whether Beeper accepts a send to a member.

## Hard rules

- The whole window is used: the chat list on the left (397px, narrowing with
  the window down to 300) and the chat across everything else, on one
  background with a hairline between them. Hairlines are Instagram's as it
  draws them on a Retina screen: `#dcdfe4`, one device pixel (`--hair`, half a
  CSS pixel, which browsers draw as one device pixel at any zoom). The line
  under the strip above the thread and the outline of the message box are the
  same line.
- No buttons, no logos, no network colours or badges, no shadows, no
  spinners, no toasts, no tooltips. No icons either, with one exception taken
  from Instagram: the magnifier and the back chevron of the search field. The only lines are the hairline under the
  strip above the thread, the outline of the message box, and the outlines and
  connector of a quoted reply. Rows in the list have no dividers.
- One typeface (the system UI font). Sizes: 16/20 in bubbles and the message
  box, 15 for names, 13 for previews and reply counts, 12 for times and labels,
  10 in quotes. Two weights.
- Colours: ink, muted, the bubble grey, one blue (own bubbles, unread dot,
  reply counts) and one red used ONLY for errors. All of them, and
  the bubble measures, are variables at the top of `styles.css`.
- Light and dark from `prefers-color-scheme`.
- Two things move: times sliding in and out (200ms), and the ring that fills
  while a message is being unsent (one second). Nothing else.
- Nothing rubber-bands: `overscroll-behavior: none` everywhere, and the page
  itself never scrolls.
- Empty states are empty.
- The mouse works (click a row or a message to focus it, click a reply count or
  a quote to open its thread, wheel scrolls) but nothing is designed for it. No
  hover-only affordances.
- Everything must be operable by keyboard alone.
- Text from the network is rendered as text nodes. Never innerHTML. Images are
  only ever loaded from core's own origin (or inline `data:image`); links only
  ever go to http(s).

## Regions

**List.** Instagram's, measure for measure. A search field, always there (40px
tall, a pill, 16px in from the edges), then one row per chat. Rows are 72px
tall with 24px either side: a round picture (56px; initials on grey when there
is none), 12px, then the name (14/18) over one line (12/16, 4px below) of what
was said last followed by how long ago: `we're otw · 4d`. The words give way
with an ellipsis; the time never does. Times are relative because exact ones
are in the thread: `now`, `5m`, `4h`, `3d`, `2w`, `1y`. The line is `You: ` for
your own message, the sender's first name in a group, the media kind when there
is no text, `Draft: ` when a draft is held. An unread chat has a heavier name,
its line in ink and heavier too, and an 8px blue dot at the far right; with
more than one unread the line is the count, `2 new messages`. When two rows
share a name, each also says its network in muted text after the name. The
focused chat is tinted from edge to edge, square, and keeps the tint while
focus is in the message box. Ordered by `lastActivity`, newest first.

**Above the thread.** Picture (36px), name, and a muted second line that fits
within the picture's height: the network and how the person is reached
(`WhatsApp · +1 555…`), or for a group the network and how many people. No
buttons yet.

**Thread.** The shown chat's transcript, bottom-anchored.

- *Series.* Consecutive messages from one sender are a series: 2px apart, 10px
  from the next series. More than an hour of silence also starts a new one and
  puts its time above it, centred and muted: `2:48 PM` today, `Tue 2:48 PM`
  within a week, `Oct 26, 2026, 3:41 PM` before that. In a group, each series
  from someone else has their name above it, small and muted.
- *Bubbles.* Theirs on the left in grey, yours on the right in blue with white
  text, each as wide as its words up to 72% of the pane (640px at most). The
  corner radius is 18px, which makes a one-line bubble a pill. Inside a series
  the corners on the sender's side close up to 4px where two bubbles meet,
  unless something sits between them (a reaction, a line of state, a quote).
  The blue is one gradient laid over the whole window
  (`background-attachment: fixed`), so a bubble's shade depends on where it is
  on screen. No tails.
- *Reactions* hang off the bubble's bottom left corner as chips, overlapping
  it by 8px, on both sides of the conversation (`😂 2`).
- *Under a bubble,* small: `Edited`, `Not Delivered` in red, `local` (live mode,
  for leftovers of dry-run), and a thread's reply count in blue, `2 Replies`.
- *Edit history.* When core knows what an edited message said before,
  `Edited` is blue; `e` on the message (see Keys: on one of yours it also
  starts editing it), or a click on the word, shows the
  earlier wordings as paler bubbles above it, oldest first, and the word
  becomes `Hide Edits`, as in Messages. Beeper gives only a message's current
  wording, so the history is what core itself saw replaced: edits made here,
  and edits that arrived while core held the earlier wording. A message first
  seen after it was edited says `Edited` in grey and has nothing to show.
- *Reacting* (`f`, a left-hand key so the right hand is free for `h j k l`).
  Laid out as Messages does it: everything but the message darkens (in light
  mode only to a light grey, #e5e5e5 over white), and one bubble opens over the message, on its
  side, in the received-bubble grey, with room around what is in it:
  - *the six to give.* On iMessage they are its own six,
    drawn as Messages draws them (a heart, thumbs up, thumbs down, HA HA, !!,
    ?) though they travel as ❤️ 👍 👎 😂 ‼️ ❓; elsewhere the six used most
    recently (kept in this browser), starting from 👍 ❤️ 😂 😮 😢 🙏. Under
    each, whoever has already given it: up to three small overlapping
    pictures (initials where there is no picture; `+n` if there are more
    people than pictures). On the one the selection is on they spread out,
    everyone, each with their first name under their picture, and the option
    widens to hold them. One at a time;
  - *then, after a hairline,* any reaction on the message that is not among
    the six (a custom emoji, say), with its people drawn the same way.
  The chips under the message stay where they are.
  On iMessage a tapback is drawn the same way wherever it shows (the bubble,
  chips under the message): Messages' own pictures, in their own colours,
  from `local/icons` (gitignored, as the platform tiles), on a chip of yours as
  on any other; a chip of yours is blue. Only the six classic tapbacks, and only
  on iMessage, are drawn so. Without the pictures they are drawn in the ink
  around them, white on a chip of yours: heart, thumbs up and down filled, in
  the app's own glyphs (`ui/Glyph.tsx`), HA HA, !! and ? in letters; any other emoji, and every reaction on other networks, is the
  emoji itself. Keys that differ only in an emoji variation selector (👍 and
  👍️; iMessage's come with one) are one reaction everywhere: shown once, and
  given or taken back with the key already there.
  The bubbles open the moment `f` goes down, with nothing focused; once `f`
  has been down 200ms (`HOLD_MS`: from then on letting go gives), the
  selection appears on the leftmost of the six, in the grey of a
  focused bubble; nothing is blue. Anything you have given has a thin ring.
  `h` `l` (or the arrows) move along the row, past the hairline too; `j` and
  `k` do nothing. Giving a reaction you have already given takes it
  back; picking one someone else gave gives that same reaction from you, which
  is also how a network's custom emoji is used (there is no browsing them).
  - *Held:* press `f`, move, let go: what the selection is on is given. Any
    key other than the movement keys calls it off, and letting go then gives
    nothing. Under 200ms is not a hold (`HOLD_MS`).
  - *Tapped:* the bubbles stay open. Enter gives what is selected, `1` to `6`
    give one of the six directly, any emoji typed is used as it is, Esc or a
    second `f` closes.
  A custom emoji (Slack's, say) is drawn as its picture, in chips and in the
  lower bubble, wherever Beeper supplies one; otherwise its key is shown as
  text.
- *A reply* is drawn iMessage's way, measured from the owner's screenshots of
  Messages on the Mac and on iOS.
  - *The quote.* Above the first of a group of consecutive replies sits the
    message it answers: small and outlined (10px text on 11px lines, 1px
    outline, 10px corners, three lines at most, up to 65% of the pane), on that
    message's side of the pane and flush with the bubbles there, grey for
    someone else's message and Messages' two blues for your own. A quote is
    22px from what is above it.
  - *The count.* If the thread has more than one reply, `3 Replies` (14px,
    blue) sits under the quote: beside the line under a quote on the left,
    right-aligned under one on the right. That row is 34px tall, as in
    Messages. One reply is the one right there, so nothing is said (the row is
    then 24px under a quote on the left, 12px under one on the right).
  - *The line* is Messages' own, measured from three of his screenshots: 3px
    thick, `#ebebeb` (dark `#424242`), round at every free end, its middle
    14px in from the bubbles' left edge. Five rules make every shape:
    1. *Under a quote on the left* it runs straight down beside the count,
       starting 8px under the quote.
    2. *From a quote on the right* it comes round a 20px corner from an arm
       28px long, level with the quote's middle.
    3. *Where it ends at a reply on the right* (yours) it turns in with the
       same corner and arm, level with the reply's middle.
    4. *Where it passes a reply on the right and carries on* to more of the
       thread below, it makes a small loop there instead (a 14px ring on its
       right, the line leaning 2px into it; `svg.loop`). With several of your
       replies in a row it passes the earlier ones unmarked and loops, or
       turns in, at the last.
    5. *Beside bubbles on the left* it never touches them: it stops 7.5px
       above a reply on the left, and where it sets off downward from under
       one it starts 7.5px below.
    Replies on the left are never indented.
  - *What follows a group of replies* from the same sender but is not itself a
    reply in that thread stands apart from it (10px, corners not joined), so
    it is plain which bubbles `l` and `r` will treat as the thread.
  - *Straight under another message of its thread* (what it answers, or an
    earlier reply), with nothing between them but perhaps the sender's name, a
    reply needs no quote: the line ties the two bubbles themselves. Across the
    pane they are 10px apart, like any two series, and the line runs beside
    the one on the right; on the same side they are 18px apart (26px for two
    on the left with no name between, so the line, clear of both, is still a
    line). In a group the
    name stays, stepping aside for the line. A message whose replies all
    follow it this way shows no reply count. So a thread taken in turns reads
    as in Messages: one quote, one count, then bubbles left and right with the
    line looping past each of yours.
- *What search within the chat found* is shown the same way as a focused
  thread, below.
- *A focused thread* is the same bubbles with no quotes, lines or counts, over
  the transcript blurred (18px) and faded. Other people's bubbles there are a
  little see-through, as in Messages.
- *Pictures* are shown in the bubble, at most 320 by 360, sized before they
  load when the network said how large they are. Other attachments are one
  line (`video · clip.mp4`), a link when they can be fetched.
- *A link* the network previewed shows as a card filling the bubble: picture,
  title, a line of summary, the site. If the message is nothing but that link,
  the text is left out.
- *One to three emoji and nothing else* are drawn large with no bubble.
- An unsent message leaves a line where it was, as a notice is drawn: `You
  unsent a message`, or `Mara unsent a message`. Notices are small, muted,
  centred, without a bubble. `queued` and
  `sending` dim the bubble.
- The focused message is a darker bubble, as Messages shows the one being
  acted on: a darkening laid over the bubble's colour and under its words,
  which stay as they were (grey goes a step darker, blue goes deep blue; `--veil`, `--veil-mine`).
  Pictures are dimmed; a notice or a lone emoji, having no bubble, gains one.
  No ring.
- With times on (`t`), everything of yours slides 86px to the left and each
  message's time slides in from the right edge with it, as one piece (same
  distance, 200ms, same curve), level with its bubble. Nothing changes size on
  the way, so no text rewraps; other people's bubbles stay where they are.

**Message box.** Messages' own, measured from it and scaled to this text size:
an auto-growing textarea in a pill a line and a bit tall (31px), outlined one
full pixel in grey (not a hairline), clear inside, 12px in from the pane's
edges, text 10px in. The caret is blue. The placeholder is the chat's network,
in Messages' faint placeholder grey. No buttons. While replying, the message
being answered sits above it as the small outlined pill; while editing, the
word `Editing`. Draft saved to core (debounced) and restored per chat.

**Two searches, never mixed,** both after Instagram's and both forgiving of
typing (see CONTRACT §6): finding a chat by who is in it, and searching the
messages of the chat you are in. There is no search of messages across chats.
`/` is whichever one fits where focus is: on the chat row it finds a chat;
with a message focused it searches this chat. `Cmd+K` and `Cmd+F` do the same
two things from anywhere, the message box included.

**Finding a chat** (`/` on the chat row, `Cmd+K`). The field is Instagram's,
measure for measure: a 40px pill; idle, a 16px magnifier 16px in and the word
`Search` 16px after it; in use the magnifier goes, a 24px chevron stands
where the pill began and leads back, and the pill starts 8px after it with
the words 16px in. The two glyphs are in Instagram's shapes (inline SVG,
`ui/Glyph.tsx`). Every glyph of the app's own is drawn there in that manner: a
2px line with round ends, shapes that fill their box (the magnifier, the
chevron, the info mark, the fallback tapbacks); platform icons are the only
ones from elsewhere. A chat's row is the same row in
and out of search: picture, name, what was said last and when, the unread dot.

- *With the bar empty the chats stay:* the same rows in the same order at the
  same scroll position, the focused chat still the focused one, its thread
  still there. The arrows walk the list; emptying the bar again returns focus
  to where it was when search opened.
- *Typing* replaces the rows with the chats found, best first. A chat is found
  by its title, the names of the people in it, and a person's handle: typos, a
  word begun, letters in order and initials all count.
- Moving through results shows each thread, exactly like the list. Enter
  closes search with the focused result as the focused chat, on its row. Pressed
  before the answer to what was typed has arrived, Enter waits for it. Esc
  closes search and restores the previous focus.
- Typing `>` turns the field into a command line: `>live` (press Enter again
  to confirm), `>dry`, `>reset` (discard dry-run data; confirm the same way).

**Searching this chat's messages** (`/` with a message focused, `Cmd+F`). The
same field, in place of the strip above the thread and exactly as tall. With
the bar empty nothing changes. Once something is typed, the transcript blurs
away as it does behind a focused thread, and the messages found stand alone
over it, in order, centred, with the time above each stretch; every place the
query matched is marked inside the bubbles.

It has two stages, each one key from the next. *Typing:* the caret is in the
field and nothing found is focused; the newest of what was found are in view.
*Enter* moves the focus onto what was found, on the newest, and from there
the found messages are walked as messages are anywhere (`j` `k`, the arrows,
`J` `K`). *Enter again* closes the search and goes to that message where it
stands in the transcript, paging back to it if it is from long ago; that is
a leap, so Ctrl+O returns to where the search was opened. Esc (or `/`) among
the found messages goes back to the field; Esc in the field closes the
search with focus where it was (the caret back in the message box, if that is
where it was). Core does the matching, over everything it holds of the chat.

## Status line

A single muted word in a small frosted pill that floats over the bottom left
corner, only when there is something to say. No strip is set aside for it: the
list runs to the bottom of the window and scrolls beneath it (with room at its
very end so the last chat can clear the pill).

- `dry` while `status.mode === 'dry'`.
- `offline` while `status.beeper.state !== 'connected'` (with dry: `offline · dry`).
- `syncing` during `status.sync.state === 'initial'`.
- In live mode with everything healthy it is empty.
- A `notice` event, or a UI error, replaces it for about 5 seconds (errors in the accent colour).

The key list (`?`) stands where the thread was: a small muted heading per place
(Chats, Anywhere, Writing, Messages, Commands in find), each key drawn as a
keycap, what it does in ink and the fine print muted after it; two columns
when the pane is wide enough, one when it is not. Its foot says that `?` or Esc
closes it, and when the build on screen was made, to tell a window that has
not been reloaded from one that has.

## Keys

Focus is always in exactly one of three places.

**Chat row** (default):

| Key | Action |
|---|---|
| `j` / `k`, `ArrowDown` / `ArrowUp` | move focus; the thread follows |
| `gg` `G` | the first, the last chat (a jump point) |
| `K` | into the messages: the top of the newest series |
| `J` | into the messages: the newest message |
| `l` | into the messages: the message focus was last on there, else the newest |
| `r` | focus the message box |
| `u` | mark read (a read receipt, in live mode) or unread |
| `t` | message times: tap to keep them on, hold to peek |
| `/`, `Cmd+K` | find a chat by who is in it |
| `Cmd+F` | search this chat's messages |
| `o` | open the focused chat in Beeper Desktop |
| `?` | toggle the key list (in the thread region; Esc also closes it) |

**Message box:**

| Key | Action |
|---|---|
| `Enter` | send (not during IME composition) |
| `Shift+Enter` | newline |
| `Esc` | focus the chat row; with a thread focused, the thread's messages |
| `Cmd+Z` / `Ctrl+Z` (box empty, within 15 s of your last send in this chat) | unsend it and put its text back |

**Transcript** (a message is focused: its bubble is darker):

| Key | Action |
|---|---|
| `k` / `j`, `ArrowUp` / `ArrowDown` | previous / next message; reaching the top loads older messages |
| `gg` `G` | the oldest message held (older ones are asked for), the newest; in a thread, its first and last (a jump point) |
| `K` | top of this series, then of the one above |
| `J` | bottom of this series, then of the one below |
| `/`, `Cmd+F` | search this chat's messages (Enter: onto what was found; Enter again: go there) |
| `l` | into the thread this message is part of |
| `h` | one step out: of the thread, staying on the message (a jump point: Ctrl+O goes back in); otherwise to the chat row, as Esc |
| `t` | message times: tap to keep them on, hold to peek |
| `r` | reply: to the thread the message is part of (it opens); to the message itself if it is in none (the quote above the box) |
| `H` `L` | the previous, next platform of the person on screen, round and round |
| `i` | the card (platforms or people, labels, notes), over the thread: tap to keep it up (then `j` `k` move, Enter types, Esc closes), hold to peek |
| `n` | a new chat (search finds who is in it, also people with no chat yet; one is a chat, more a group; made when its first message is sent, in live mode) |
| `m` `x` | merge this person with another (search finds who); split the platform showing off as a person of its own |
| `f` | react. Tap: the choices open (`h` `l` move, `k` goes up to who reacted, `j` back down, Enter gives, `1`-`6`, or type any emoji). Hold: move, and letting go gives |
| `e` | edits. On a message of yours that can be edited: edit it in the message box (Enter saves, Esc cancels), with what it said before shown above it meanwhile. On any other message: what it said before, above it; again, or Esc, to put it away |
| `u` | mark the chat read or unread |
| `Backspace` | unsend your own message: hold for one second while the ring beside it fills (letting go early does nothing); a failed one is discarded at once |
| `Enter` | open the attachment or the link, or retry a failed send |
| `Esc` | back to the chat row (a jump point: Ctrl+O returns here); in a thread, back to the message it was opened from (not a jump) |

There is no key for archive, done, snooze, pin, mute or views. Do not add any.

## To revisit

Things the owner asked to be reminded of. Raise them when the area comes up.

- **Esc and threads.** Esc currently steps out one level at a time (thread's
  message box, thread, the message it was opened from, chat row). He called
  this "not ideal" and wants to think about it again.
- **iMessage tapbacks through Beeper**: the keys come from the source of
  Beeper's iMessage bridges (mautrix-imessage, beeper-imessage), which turn
  tapbacks into ❤️ 👍️ 👎️ 😂 ‼️ ❓️ and back. Not yet seen in a real Beeper
  Desktop answer; core's port also knows `allowedReactions` per chat, which is
  not used yet.
- **Two bubbles on the left joined directly** (a reply straight under what it
  answers, both from other people, as in a group) is the one reply shape not in
  any reference he sent. By his word (Dec 2) the line between them is as clear
  of the bubble above as of the one below, 7.5px each, round at both ends; the
  name beside it stays stepped aside. The rest of that shape is still a guess. Everything
  else about the line is measured (references of Nov 25: quote right with reply
  left; quote left with a thread taken in turns; and the earlier iOS one).
- **Your own unsent messages** now leave `You unsent a message`, as in the
  Messages screenshot he sent with the unsend request. Before revision 6 they
  left no trace; he has not said in words which he wants.
- **Enter after finding a chat** lands on the chat row (since only `r` opens
  the message box). If search-then-type turns out to want one key fewer, this
  is the place.

## Unsend details

- `Cmd+Z` in an empty message box, within 15 s of the last send from this
  session in this chat: `DELETE` that message, restore its text to the box.
- If the message is still `queued` or `failed`, DELETE cancels it (204).
  If it is `sending`, wait for the upsert that makes it `sent`, then DELETE.
- If `chat.can.delete` is false, do nothing to the message and show
  `can't unsend on <network>` in the status line.
- After 15 s, or after another send, `Cmd+Z` does nothing.
- Any message of yours can be unsent later from the transcript: Backspace held
  for one second (`UNSEND_HOLD_MS`), a red ring filling beside the bubble.
  Released early, or any other key pressed, and nothing happens. It is the
  same `DELETE`, subject to `chat.can.delete`.

## Feel

Fast is the feature. Moving the focus must paint the new thread in the same
frame when it is cached, so keep every loaded thread in memory, fetch the
focused thread at once (abort the previous fetch), and prefetch the two chats
above and below after about 50 ms of rest. Sending paints in the same frame:
insert the optimistic row, then reconcile with the response by the rev rule.
Keep the transcript pinned to the bottom when new messages arrive only if it
was already at the bottom.
