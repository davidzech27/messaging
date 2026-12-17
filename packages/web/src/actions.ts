/**
 * Everything the user can change. Each action paints its effect at once, then
 * reconciles with core's answer through the rev rule, or rolls back and says why.
 */
import { localMessageId, sameReaction } from '@bxs/contract';
import type { Chat, ChatPatch, Message, Mode, Status } from '@bxs/contract';
import { api, ApiError } from './api.ts';
import { keyAfter, oneLine, staysLocal, unsendable, type Sent } from './model.ts';
import {
  applyChats,
  applyMessages,
  applyStatus,
  chats,
  dropMessage,
  readyThread,
  getMessage,
  putChat,
  putMessage,
  status,
  threads,
} from './store.ts';
import { acted, box, draftMembers, fill, hush, isDraftChat, madeChat, pinned, primaryOf, say, shownChatId, tabsOf } from './ui/state.ts';

function fail(err: unknown): void {
  say(err instanceof Error ? err.message : String(err), true);
}

// ───────────────────────────── Chats ─────────────────────────────

/** What a ChatPatch from this UI will do to the chat (CONTRACT §5). */
function foresee(chat: Chat, patch: ChatPatch): Chat {
  const next = { ...chat };
  if (patch.unread === false) Object.assign(next, { unread: false, unreadCount: 0 });
  if (patch.unread === true) next.unread = true;
  if (patch.draft !== undefined) next.draft = patch.draft || null;
  if (patch.notes !== undefined) next.notes = patch.notes;
  if (patch.labels !== undefined) next.labels = patch.labels;
  if (patch.primary !== undefined) next.primary = patch.primary;
  return next;
}

/** Resolves to whether core took it. */
async function patchChat(chat: Chat, patch: ChatPatch): Promise<boolean> {
  const optimistic = foresee(chat, patch);
  putChat(optimistic);
  // A chat not made yet is held here only: core has nothing to change.
  if (isDraftChat(chat.id)) return true;
  try {
    applyChats([await api.patchChat(chat.id, patch)]);
    return true;
  } catch (err) {
    // Take back only what this patch painted, and only if core has not spoken since.
    const held = chats.get().get(chat.id);
    if (held && held.rev === chat.rev) {
      const reverted: Record<string, unknown> = { ...held };
      for (const key of Object.keys(chat) as Array<keyof Chat>) {
        if (optimistic[key] !== chat[key]) reverted[key] = chat[key];
      }
      putChat(reverted as unknown as Chat);
    }
    fail(err);
    return false;
  }
}

export function saveDraft(chatId: string, text: string): void {
  const chat = chats.get().get(chatId);
  const draft = text.trim() ? text : null;
  if (chat && chat.draft !== draft) void patchChat(chat, { draft });
}

/**
 * `u`: an unread chat becomes read, a read one unread. Marking read is, in live
 * mode, a read receipt: with sending, the only two things here that cause one.
 */
export function toggleUnread(chat: Chat): void {
  acted(chat.id);
  void patchChat(chat, { unread: !chat.unread });
}

// ───────────────────────────── People ─────────────────────────────
// What the user keeps about a person: notes, labels, and which chats are theirs.
// Core alone holds it; none of it is ever sent to a network. It is kept per chat,
// and a person's profile gathers it from all of their chats.

const personKey = (group: readonly Chat[]): string => group.reduce((least, c) => (c.id < least ? c.id : least), group[0]?.id ?? '');

/**
 * Notes, labels and which chat is primary show at once (the next key may
 * already depend on them) and are taken back if core refuses, as any patch is.
 * Who is the same person (linkWith, split) is core's to work out: nothing of
 * that shows until it answers.
 */
async function keep(chatId: string, patch: ChatPatch): Promise<boolean> {
  const held = chats.get().get(chatId);
  if (held) return patchChat(held, patch);
  try {
    applyChats([await api.patchChat(chatId, patch)]);
    return true;
  } catch (err) {
    fail(err);
    return false;
  }
}

/** One label more for this chat's person. Returns false if it is not a label: one lower-case word. */
export function addLabel(chatId: string, label: string): boolean {
  const group = tabsOf(chatId);
  const home = group.find((c) => c.id === personKey(group));
  if (!home || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(label)) return false;
  acted(chatId);
  if (!group.some((c) => c.labels.includes(label))) void keep(home.id, { labels: [...home.labels, label] });
  return true;
}

export function removeLabel(chatId: string, label: string): void {
  acted(chatId);
  for (const c of tabsOf(chatId)) if (c.labels.includes(label)) void keep(c.id, { labels: c.labels.filter((l) => l !== label) });
}

/** The person's note, as one text: kept on one of their chats, and cleared from the others. */
export function saveNotes(chatId: string, text: string): void {
  const group = tabsOf(chatId);
  const home = personKey(group);
  acted(chatId);
  for (const c of group) {
    const next = c.id === home ? text : '';
    if (c.notes !== next) void keep(c.id, { notes: next });
  }
}

/** These two chats are the same person from now on. */
export async function mergePeople(chatId: string, withId: string): Promise<void> {
  const [a, b] = [chats.get().get(chatId), chats.get().get(withId)];
  if (!a || !b) return;
  if (tabsOf(chatId).some((c) => c.id === withId)) return void say('already the same person');
  if (a.kind !== 'dm' || b.kind !== 'dm') return void say('only two people can be merged, not a group', true);
  acted(chatId);
  // The one merged into stays who they are: its primary chat is the primary of both.
  const stays = primaryOf(a);
  const yields = tabsOf(withId).filter((c) => c.primary);
  await keep(chatId, { linkWith: withId });
  for (const c of yields) void keep(c.id, { primary: false });
  if (!stays.primary) void keep(stays.id, { primary: true });
  // The other chat changed too; core says so on the stream, and this does not wait for that.
  await api.chat(withId).then((chat) => applyChats([chat]), () => {});
  say(`merged with ${b.title}`);
}

/** Make this chat the primary one of its person: their name and picture in the list are its, and it leads the bar. */
export function makePrimary(chat: Chat): void {
  const group = tabsOf(chat.id);
  if (chat.kind !== 'dm' || group.length < 2) return void say('one platform: nothing to choose between');
  if (chat.primary) return void say(`${chat.network} is already primary`);
  acted(chat.id);
  say(`${chat.network} is primary`);
  // Both show at once. If core refuses the new one, the old one is made primary again: never nobody's choice lost.
  const made = keep(chat.id, { primary: true });
  for (const c of group) {
    if (c.id === chat.id || !c.primary) continue;
    void keep(c.id, { primary: false });
    void made.then((ok) => (ok ? undefined : keep(c.id, { primary: true })));
  }
}

/** This platform stands alone from now on: a person of its own. */
export async function splitOff(chat: Chat): Promise<void> {
  await keep(chat.id, { split: true });
  say(`${chat.network} split off`);
}

export function openInBeeper(chat: Chat): void {
  acted(chat.id);
  api.openInBeeper(chat.id).catch(fail);
}

// ───────────────────────────── Messages ─────────────────────────────

/**
 * Optimistic change to a held message. `paint` sees the message as it is now, not
 * as it was when the user picked it, and returns what to show (null = the row disappears).
 */
function change(
  target: Message,
  paint: (message: Message) => Partial<Message> | null,
  call: (message: Message) => Promise<Message | null>,
): Promise<void> {
  // Changes to one message go one at a time, each seeing what the one before it left.
  // Otherwise core's answer to an earlier change lands on top of a later one's paint,
  // and the next key decides from that (a reaction given twice instead of taken back).
  const key = `${target.chatId}\n${target.id}`;
  const before = writing.get(key);
  const run = before ? before.then(() => changeNow(target, paint, call)) : changeNow(target, paint, call);
  writing.set(key, run);
  void run.then(() => {
    if (writing.get(key) === run) writing.delete(key);
  });
  return run;
}

/** The change in flight for each message, by chat and id. */
const writing = new Map<string, Promise<void>>();

async function changeNow(
  { chatId, id }: Message,
  paint: (message: Message) => Partial<Message> | null,
  call: (message: Message) => Promise<Message | null>,
): Promise<void> {
  const message = getMessage(chatId, id);
  if (!message) return;
  const painted = paint(message);
  if (painted) putMessage({ ...message, ...painted });
  else dropMessage(chatId, id);
  try {
    const answer = await call(message);
    if (answer) applyMessages(chatId, [answer]);
  } catch (err) {
    const held = getMessage(chatId, id);
    if (!held || held.rev === message.rev) putMessage(message);
    fail(err);
  }
}

/** Puts words that did not get sent back in the message box, or in the chat's draft if the box is busy. */
function giveBack(chatId: string, text: string): void {
  const el = box.el;
  if (el && shownChatId() === chatId && el.value === '') fill(el, text);
  else saveDraft(chatId, text);
}

/** The last send from this session in each chat, for unsend. */
const lastSent = new Map<string, Sent>();

/**
 * The first message in a chat not made yet: core is asked to make the chat
 * with it. The chat then takes the draft's place on screen (see madeChat).
 * Refused, the words go back into the message box and the draft stays.
 */
function sendFirst(draft: Chat, text: string): void {
  api.newChat({ clientId: crypto.randomUUID(), with: draftMembers.get(draft.id) ?? [], text }).then(
    ({ chat, message }) => {
      applyChats([chat]);
      readyThread(chat.id);
      applyMessages(chat.id, [message]);
      draftMembers.delete(draft.id);
      madeChat.set({ from: draft.id, to: chat.id });
    },
    (err: unknown) => {
      say(`the ${draft.kind === 'group' ? 'group' : 'chat'} was not made: ${err instanceof Error ? err.message : String(err)}`, true);
      giveBack(draft.id, text);
    },
  );
}

export function send(chat: Chat, text: string, reply: Message | null): void {
  if (isDraftChat(chat.id)) return sendFirst(chat, text);
  acted(chat.id);
  const clientId = crypto.randomUUID();
  const held = threads.get().get(chat.id)?.messages ?? [];
  const mine = [...held].reverse().find((m) => m.sender.isMe);
  const sentAt = Date.now();
  const row: Message = {
    id: localMessageId(clientId),
    chatId: chat.id,
    rev: 0,
    sortKey: keyAfter(held),
    ts: sentAt,
    sender: mine?.sender ?? { id: '', name: '', isMe: true },
    text,
    rich: null,
    kind: 'text',
    attachments: [],
    links: [],
    replyToId: reply?.id ?? null,
    replyToText: reply ? oneLine(reply.text) : null,
    reactions: [],
    edited: false,
    history: [],
    deleted: false,
    delivery: 'queued',
    error: null,
    sendAt: sentAt + (status.get()?.settings.undoSendMs ?? 0),
    seen: false,
    localOnly: staysLocal(status.get(), chat.id),
    network: null,
  };
  pinned.current = true;
  putMessage(row);
  lastSent.set(chat.id, { messageId: row.id, text, at: sentAt });
  api.send(chat.id, { clientId, text, replyToId: row.replyToId }).then(
    (message) => {
      applyMessages(chat.id, [message]);
      // The one place this UI marks anything read, and so the only read receipt it ever
      // causes: core has accepted an answer in this chat. The words are a message now,
      // so the same PATCH clears any draft of them.
      const now = chats.get().get(chat.id);
      if (now) void patchChat(now, now.draft === null ? { unread: false } : { unread: false, draft: null });
    },
    (err: unknown) => {
      if (getMessage(chat.id, row.id)?.rev === 0) dropMessage(chat.id, row.id);
      lastSent.delete(chat.id);
      giveBack(chat.id, text);
      fail(err);
    },
  );
}

/**
 * Cmd+Z in an empty message box: takes back the last send in this chat, if it is
 * recent enough, and puts its words back. False when there is nothing to take back.
 */
export function unsend(chat: Chat): boolean {
  const last = unsendable(lastSent.get(chat.id), Date.now());
  if (!last) return false;
  acted(chat.id);
  lastSent.delete(chat.id);
  void takeBack(chat, last);
  return true;
}

/**
 * Resolves once core knows the message and is not in the middle of sending it
 * (undefined: the message is gone). `after`: only a copy newer than this rev counts.
 */
function landed(chatId: string, messageId: string, after: number): Promise<Message | undefined> {
  return new Promise((resolve) => {
    const look = (): boolean => {
      const message = getMessage(chatId, messageId);
      if (message && (message.rev <= after || message.delivery === 'sending')) return false;
      resolve(message);
      return true;
    };
    if (look()) return;
    const stop = threads.watch(() => {
      if (look()) stop();
    });
  });
}

/**
 * Unsend is the network's own delete, so the message has to have left first: a
 * message that is `sending` is waited for. Nothing is painted ahead of core's
 * answer here; taking words back is not something to get wrong for a frame.
 */
async function takeBack(chat: Chat, sent: Sent): Promise<void> {
  let stale = 0;
  for (;;) {
    const message = await landed(chat.id, sent.messageId, stale);
    if (!message) return;
    if (!cancels(message) && !chat.can.delete) return say(`can't unsend on ${chat.network}`, true);
    try {
      const tombstone = await api.remove(chat.id, message.id);
      if (tombstone) applyMessages(chat.id, [tombstone]);
      else dropMessage(chat.id, message.id);
      return giveBack(chat.id, sent.text);
    } catch (err) {
      // 409: it was handed to the network after our copy was made. Wait for news of it and try again.
      if (!(err instanceof ApiError && err.code === 'conflict')) return fail(err);
      stale = message.rev;
    }
  }
}

export function saveEdit(message: Message, text: string): void {
  acted(message.chatId, message.id);
  void change(
    message,
    // What a sent message said before stays on record; one still waiting to leave is simply reworded.
    (m) => (m.delivery === 'queued' ? { text, rich: null } : { text, rich: null, edited: true, history: [...m.history, m.text] }),
    (m) => api.edit(m.chatId, m.id, text),
  );
}

/** Adds the user's reaction with this key, or removes it if it is already there. */
export function toggleReaction(message: Message, asked: string): void {
  acted(message.chatId, message.id);
  // The reaction already there, however its key is written (👍 or 👍️), is the one given or taken back.
  const key = message.reactions.find((r) => sameReaction(r.key, asked))?.key ?? asked;
  const isMine = (m: Message): boolean => m.reactions.some((r) => sameReaction(r.key, key) && r.mine);
  void change(
    message,
    (m) => {
      // In place: a reaction keeps its position, its picture and whoever else gave it.
      const step = isMine(m) ? -1 : 1;
      const had = m.reactions.some((r) => sameReaction(r.key, key));
      const me = { name: chats.get().get(m.chatId)?.participants?.find((p) => p.isMe)?.name ?? 'You', avatar: null, isMe: true };
      const next = m.reactions
        .map((r) => (sameReaction(r.key, key) ? { ...r, count: r.count + step, mine: step > 0, by: step > 0 ? [...r.by, me] : r.by.filter((p) => !p.isMe) } : r))
        .filter((r) => r.count > 0);
      return { reactions: had ? next : [...next, { key, count: 1, mine: true, by: [me], image: null }] };
    },
    (m) => (isMine(m) ? api.unreact(m.chatId, m.id, key) : api.react(m.chatId, m.id, key)),
  );
}

const cancels = (m: Message): boolean => m.delivery === 'queued' || m.delivery === 'failed';

/** Cancels a queued or failed message outright; anything else becomes a tombstone. */
export function remove(message: Message): void {
  acted(message.chatId, message.id);
  void change(
    message,
    (m) => (cancels(m) ? null : { deleted: true, text: '', rich: null, attachments: [], links: [], reactions: [], history: [], edited: false }),
    (m) => api.remove(m.chatId, m.id),
  );
}

export function retry(message: Message): void {
  acted(message.chatId, message.id);
  void change(
    message,
    () => ({ delivery: 'queued', error: null }),
    (m) => api.retry(m.chatId, m.id),
  );
}

// ───────────────────────────── Commands ─────────────────────────────

/** `done` replaces the status line for a moment; without it the line shows the new state at once. */
function command(call: () => Promise<Status>, done: string | null): void {
  call().then((s) => {
    applyStatus(s);
    if (done) say(done);
    else hush();
  }, fail);
}

export function setMode(mode: Mode): void {
  command(() => api.setMode(mode), null);
}

export function resetDryRun(): void {
  command(api.dryRunReset, 'dry-run data discarded');
}
