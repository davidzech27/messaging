/** Starting a chat: who search has gathered so far, and the chat that is not made until something is said in it. */
import type { Chat, Contact } from '@bxs/contract';
import { memberLine, platformRank } from './model.ts';
import { closeSearch, focusChat } from './nav.ts';
import { chats, putChat, readyThread, removeChat } from './store.ts';
import { arrival, draftMembers, grouping, isDraftChat, tabsOf } from './ui/state.ts';

/** A person's chats: the one given, and those on their other platforms. */
function chatsOf(person: Chat): Chat[] {
  const group = tabsOf(person.id);
  return group.length > 0 ? group : [person];
}

/** The platforms every one of these people is on, in the order of platforms (texting first). */
export function commonNetworks(people: readonly Chat[]): string[] {
  const [first, ...rest] = people.map((p) => new Set(chatsOf(p).map((c) => c.network)));
  if (!first) return [];
  return [...first].filter((n) => rest.every((nets) => nets.has(n))).sort((a, b) => platformRank(a) - platformRank(b));
}

/** What every chat not made yet starts as. */
function blank(like: Pick<Chat, 'id' | 'title' | 'network' | 'kind' | 'handle' | 'can'>): Omit<Chat, 'view' | 'archived' | 'lastActivity'> {
  return {
    ...like,
    rev: 0,
    avatar: null,
    faces: [],
    identity: [],
    preview: null,
    unreadCount: 0,
    unread: false,
    pinned: false,
    muted: false,
    lowPriority: false,
    draft: null,
    primary: false,
    notes: '',
    labels: [],
    participantCount: 2,
    participants: null,
    localOnly: false,
  };
}

const CAN: Chat['can'] = { send: true, reply: false, react: false, edit: false, delete: false, deleteWithin: null };

/** Drafts that are only something search found: nobody chose them, nothing is written in them. */
function unchosen(): Chat[] {
  return [...chats.get().values()].filter((c) => isDraftChat(c.id) && c.view === 'archive');
}

/**
 * Those found who can be started a chat with, as rows for search: someone there
 * is a chat with is that chat; someone there is none with is a draft of one,
 * held here until they are chosen and something is said (the same draft each
 * time they are found).
 */
export function foundPeople(contacts: readonly Contact[]): Chat[] {
  const out: Chat[] = [];
  const kept = new Set((grouping.get() ?? []).map((c) => c.id));
  for (const contact of contacts) {
    if (contact.chatId !== null) {
      const held = chats.get().get(contact.chatId);
      if (held) out.push(held);
      continue;
    }
    const id = `draft:${contact.account}:${contact.id}`;
    kept.add(id);
    const held = chats.get().get(id);
    if (held) {
      out.push(held);
      continue;
    }
    const draft: Chat = {
      ...blank({ id, title: contact.name, network: contact.network, kind: 'dm', handle: contact.handle, can: { ...CAN } }),
      view: 'archive',
      archived: true,
      lastActivity: 0,
    };
    draftMembers.set(id, [{ account: contact.account, id: contact.id }]);
    putChat(draft);
    readyThread(id);
    out.push(draft);
  }
  // Those found before and not now, and not chosen, are gone.
  for (const old of unchosen()) if (!kept.has(old.id)) removeChat(old.id);
  return out;
}

/** A draft that search found is chosen: it is in the list, on screen, the caret in its message box. */
function openDraft(draft: Chat): void {
  putChat({ ...draft, view: 'inbox', archived: false, lastActivity: Date.now() });
}

/**
 * Search, gathering a chat, chose this row: its person joins those chosen.
 * Returns why not, when they cannot: a chat has only people in it, each once,
 * and all of them on one platform.
 */
export function addToGroup(picked: Chat | undefined): string | null {
  const people = grouping.get();
  if (!people || !picked) return 'nobody to add';
  if (picked.kind !== 'dm') return 'a group is made of people, not of groups';
  const theirs = new Set(chatsOf(picked).map((c) => c.id));
  if (people.some((p) => theirs.has(p.id))) return `${picked.title} is already in it`;
  if (people.length > 0 && commonNetworks([...people, picked]).length === 0) return `${picked.title} is on no platform the others are all on`;
  grouping.set([...people, picked]);
  return null;
}

/** Backspace at the start of the bar: the last person chosen is taken out. */
export function dropFromGroup(): void {
  const people = grouping.get();
  if (people && people.length > 0) grouping.set(people.slice(0, -1));
}

/**
 * Enter on an empty bar. One person chosen: their chat is on screen, or, when
 * there is none yet, a draft of it. Two or more: a draft of a group. Either way
 * the caret is in the message box. A draft is held here only: the platform is
 * asked to make it when the first message is sent (see sendFirst), and one left
 * with nothing written in it is gone. Returns why not, when it cannot be.
 */
export function finishGroup(): string | null {
  const people = grouping.get() ?? [];
  if (people.length === 0) return 'choose someone first';
  let shown: string;
  if (people.length === 1) {
    const only = people[0]!;
    if (isDraftChat(only.id)) openDraft(only);
    shown = only.id;
  } else {
    const network = commonNetworks(people)[0];
    if (network === undefined) return 'no platform they are all on';
    const members = people.map((p) => chatsOf(p).find((c) => c.network === network)!);
    const participants = members.map((c) => ({ id: c.id, name: c.title, isMe: false, avatar: c.avatar, chatId: isDraftChat(c.id) ? null : c.id }));
    const draft: Chat = {
      ...blank({ id: `draft:${crypto.randomUUID()}`, title: memberLine(participants), network, kind: 'group', handle: null, can: members[0]!.can }),
      faces: members.slice(0, 2).map((c) => ({ name: c.title, avatar: c.avatar })),
      participantCount: participants.length + 1,
      participants,
      view: 'inbox',
      archived: false,
      lastActivity: Date.now(),
    };
    draftMembers.set(draft.id, members.map((c) => (isDraftChat(c.id) ? draftMembers.get(c.id)![0]! : { chatId: c.id })));
    putChat(draft);
    readyThread(draft.id);
    shown = draft.id;
  }
  closeSearch(false);
  arrival.box = true;
  focusChat(shown);
  return null;
}
