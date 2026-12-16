/** Making a group: who search has gathered so far, and the group that is not made until something is said in it. */
import type { Chat } from '@bxs/contract';
import { memberLine, platformRank } from './model.ts';
import { closeSearch, focusChat } from './nav.ts';
import { putChat, readyThread } from './store.ts';
import { arrival, grouping, tabsOf } from './ui/state.ts';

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

/**
 * Search, gathering a group, chose this chat: its person joins those chosen.
 * Returns why not, when they cannot: a group has only people in it, each once,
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
 * Enter on an empty bar: those chosen become a group on screen, with the caret
 * in its message box. It is a draft, held here only: the platform is asked to
 * make it when the first message is sent (see sendFirst), and one left with
 * nothing written in it is gone. Returns why not, when it cannot be.
 */
export function finishGroup(): string | null {
  const people = grouping.get() ?? [];
  if (people.length < 2) return 'choose two people or more';
  const network = commonNetworks(people)[0];
  if (network === undefined) return 'no platform they are all on';
  const members = people.map((p) => chatsOf(p).find((c) => c.network === network)!);
  const participants = members.map((c) => ({ id: c.id, name: c.title, isMe: false, avatar: c.avatar, chatId: c.id }));
  const draft: Chat = {
    ...members[0]!,
    id: `draft:${crypto.randomUUID()}`,
    rev: 0,
    title: memberLine(participants),
    kind: 'group',
    avatar: null,
    faces: members.slice(0, 2).map((c) => ({ name: c.title, avatar: c.avatar })),
    handle: null,
    identity: [],
    view: 'inbox',
    lastActivity: Date.now(),
    preview: null,
    unreadCount: 0,
    unread: false,
    archived: false,
    pinned: false,
    muted: false,
    lowPriority: false,
    draft: null,
    primary: false,
    notes: '',
    labels: [],
    participantCount: participants.length + 1,
    participants,
    localOnly: false,
  };
  putChat(draft);
  readyThread(draft.id);
  closeSearch(false);
  arrival.box = true;
  focusChat(draft.id);
  return null;
}
