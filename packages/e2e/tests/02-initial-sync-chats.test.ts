/**
 * Scenario 2: initial sync, views, ChatsPage order and paging, and the strict
 * shape check on every Chat and Message.
 * CONTRACT §5 (chats and triage), §7 (GET chats, GET chat), the Chat type.
 */
import { describe, expect, test } from 'bun:test';
import { routes, type Chat, type View } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, useRig, violations } from '../harness/index.ts';

const rig = useRig();
const C = SEED.chats;
const VIEWS: View[] = ['inbox', 'archive', 'low'];

/** How a chat is recognised on both sides without assuming anything about ids. */
const label = (title: string, network: string) => `${title} · ${network}`;

describe('§5 views after the initial sync', () => {
  test('§5 "view mirrors Beeper\'s own split: archive if archived; else low if lowPriority; else inbox", for every seeded chat', async () => {
    const { api, fake } = await rig();
    const expected: Record<View, string[]> = { inbox: [], archive: [], low: [] };
    for (const c of (await fake.state()).chats) {
      if (c.merge) continue; // a merged chat is not presented; its members are, each as itself
      expected[c.isArchived ? 'archive' : c.isLowPriority ? 'low' : 'inbox'].push(label(c.title, c.network));
    }
    for (const view of VIEWS) {
      const got = await api.allChats(view);
      expect(got.map((c) => label(c.title, c.network)).sort()).toEqual(expected[view].sort());
      expect(got.every((c) => c.view === view)).toBe(true);
    }
    expect(expected.archive).toHaveLength(SEED.counts.archived);
    expect(expected.low).toHaveLength(SEED.counts.lowPriority);
  });

  test('§5 "lists are ordered by lastActivity descending, ties by id ascending"', async () => {
    const { api } = await rig();
    for (const view of VIEWS) {
      const items = await api.allChats(view);
      for (let i = 1; i < items.length; i++) {
        const [a, b] = [items[i - 1]!, items[i]!];
        const [at, bt] = [a.lastActivity ?? 0, b.lastActivity ?? 0];
        const inOrder = at > bt || (at === bt && a.id < b.id);
        expect(inOrder, `${view}[${i - 1}] (${a.title}, ${a.lastActivity}) before ${view}[${i}] (${b.title}, ${b.lastActivity})`).toBe(true);
      }
    }
    // The seed has two chats with the very same lastActivity: they must sit together, lower id first.
    const inbox = await api.allChats('inbox');
    const [x, y] = [await (await rig()).chatId(C.singles[2]), await (await rig()).chatId(C.singles[3])];
    const [ix, iy] = [inbox.findIndex((c) => c.id === x), inbox.findIndex((c) => c.id === y)];
    expect(inbox[ix]!.lastActivity).toBe(inbox[iy]!.lastActivity);
    expect(Math.abs(ix - iy)).toBe(1);
    expect(ix < iy).toBe(x < y);
  });

  test('§5 "pinned chats are NOT floated; pinned is just a field"', async () => {
    const r = await rig();
    const inbox = await r.api.allChats('inbox');
    const id = await r.chatId(C.pinned);
    const index = inbox.findIndex((c) => c.id === id);
    expect(inbox[index]!.pinned).toBe(true);
    // An hour old, with several more recent chats: it must not be first.
    expect(index).toBeGreaterThan(3);
  });
});

describe('§7 GET chats paging', () => {
  test('ChatsPage: "pass nextCursor back to continue, null = end": pages of 7 cover the inbox with no gaps and no duplicates', async () => {
    const { api } = await rig();
    const whole = (await api.chats({ view: 'inbox', limit: 200 })).items.map((c) => c.id);
    expect(whole.length).toBeGreaterThan(21);

    const paged: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await api.chats({ view: 'inbox', limit: 7, cursor });
      pages++;
      expect(page.items.length).toBeLessThanOrEqual(7);
      // Only the last page may be short.
      if (page.nextCursor !== null) expect(page.items).toHaveLength(7);
      paged.push(...page.items.map((c) => c.id));
      cursor = page.nextCursor;
    } while (cursor !== null && pages < 50);
    expect(cursor).toBeNull();
    expect(paged).toEqual(whole);
    expect(new Set(paged).size).toBe(paged.length);
    expect(pages).toBe(Math.ceil(whole.length / 7));
  });

  test('routes.chats: "limit 1–200, default 50"; a single page ends with nextCursor null', async () => {
    const { api } = await rig();
    const def = await api.chats({ view: 'inbox' });
    expect(def.items.length).toBeLessThanOrEqual(50);
    expect(def.nextCursor).toBeNull(); // the seeded inbox is smaller than 50
    expect((await api.chats({ view: 'inbox', limit: 1 })).items).toHaveLength(1);
  });

  test('§7 GET chats → 400 for a bad view, limit or cursor', async () => {
    const { api } = await rig();
    for (const path of [
      '/api/chats',
      '/api/chats?view=everything',
      '/api/chats?view=snoozed', // removed from the contract with the 2026-11-24 amendment
      '/api/chats?view=inbox&limit=0',
      '/api/chats?view=inbox&limit=201',
      '/api/chats?view=inbox&limit=abc',
      '/api/chats?view=inbox&cursor=definitely-not-a-cursor',
    ]) {
      expect(await api.fail('GET', path), path).toMatchObject({ status: 400, code: 'bad_request' });
    }
  });
});

describe('Chat fields mirror Beeper', () => {
  test('Chat: title, kind, network, unread, flags and lastActivity agree with Beeper for every chat', async () => {
    const r = await rig();
    const state = await r.fake.state();
    const all = (await Promise.all(VIEWS.map((v) => r.api.allChats(v)))).flat();
    expect(all).toHaveLength(state.chats.filter((c) => !c.merge).length);
    for (const b of state.chats) {
      if (b.merge) continue;
      const id = await r.chatId(b.id);
      const c = all.find((x) => x.id === id)!;
      const where = `${b.title} (${b.network})`;
      expect(c.title, where).toBe(b.title);
      expect(c.kind, where).toBe(b.type === 'single' ? 'dm' : 'group');
      expect(c.unreadCount, where).toBe(b.unreadCount);
      expect(c.unread, where).toBe(b.unreadCount > 0);
      expect(c.archived, where).toBe(b.isArchived === true);
      expect(c.pinned, where).toBe(b.isPinned === true);
      expect(c.muted, where).toBe(b.isMuted === true);
      expect(c.lowPriority, where).toBe(b.isLowPriority === true);
      expect(c.lastActivity, where).toBe(Date.parse(b.lastActivity!));
      expect(c.draft, where).toBeNull();
      expect(c.localOnly, where).toBe(false);
      expect(c.participants, where).toBeNull();
      expect(c.rev, where).toBeGreaterThan(0);
      expect(c.network, where).toBe(b.network);
    }
  });

  test('ChatPreview: single-line text, sender, isMe and ts of the last message', async () => {
    const r = await rig();
    const state = await r.fake.state();
    for (const beeperId of [C.plain, C.attachments, C.long, C.bigGroup, C.singles[1]]) {
      const last = state.messages.filter((m) => m.chatID === beeperId).at(-1)!;
      const chat = await r.api.chat(await r.chatId(beeperId));
      expect(chat.preview, beeperId).toEqual({ text: last.text!, media: null, senderName: last.senderName!, isMe: last.isSender === true, ts: Date.parse(last.timestamp) });
    }
  });

  test('ChatCan: "treat >= 1 as allowed"; isReadOnly → cannot send; absent capabilities → everything allowed', async () => {
    const r = await rig();
    const can = async (beeperId: string) => (await r.api.chat(await r.chatId(beeperId))).can;
    const everything = { send: true, reply: true, react: true, edit: true, delete: true, deleteWithin: null };
    expect(await can(C.plain)).toEqual(everything); // levels 2
    expect(await can(C.quiet.ottoline)).toEqual(everything); // levels 1 ("partially supported")
    expect(await can(C.pinned)).toEqual({ ...everything, deleteWithin: 120_000 }); // no capabilities object at all; it is iMessage, where Apple allows an unsend for two minutes
    expect(await can(C.noEditNoReact)).toMatchObject({ send: true, edit: false, react: false });
    expect((await can(C.readOnly)).send).toBe(false);
  });

  test('§7 GET chat → "Chat (participants set)": names, exactly one isMe; 404 for an unknown chat', async () => {
    const r = await rig();
    const group = await r.api.chat(await r.chatId(C.bigGroup));
    expect(group.participants).not.toBeNull();
    const names = group.participants!.map((p) => p.name);
    for (const who of ['Thessaly Moon', 'Rufus Calloway', 'Ottoline Reyes', 'Percival Snow', 'Esme Larkspur', 'Fennimore Ash', 'Zadie Northcott', 'Marisol Vance']) {
      expect(names).toContain(who);
    }
    expect(group.participants!.filter((p) => p.isMe)).toHaveLength(1);
    // Whether participantCount counts the user is not specified; it must at least cover the eight others.
    expect(group.participantCount).toBeGreaterThanOrEqual(8);
    expect(group.participantCount).toBeLessThanOrEqual(9);
    expect(group.kind).toBe('group');

    const dm = await r.api.chat(await r.chatId(C.plain));
    expect(dm.participants!.filter((p) => !p.isMe).map((p) => p.name)).toEqual(['Juniper Hale']);
    // The list copy is the same object at the same rev, minus participants.
    const listed = (await r.api.allChats('inbox')).find((c) => c.id === dm.id)!;
    expect<Chat>({ ...dm, participants: null }).toEqual(listed);

    expect(await r.api.fail('GET', routes.chat('!no-such-chat:nowhere'))).toMatchObject({ status: 404, code: 'not_found' });
  });
});

describe('contract types, exhaustively', () => {
  test('"every field is always present": every Chat in every view, every GET chat and the first page of every thread pass the strict shape check', async () => {
    const r = await rig();
    const before = violations.length;
    const chats: Chat[] = (await Promise.all(VIEWS.map((v) => r.api.allChats(v)))).flat();
    let messages = 0;
    for (const c of chats) {
      await r.api.chat(c.id);
      messages += (await r.api.messages(c.id)).items.length;
    }
    expect(chats.length).toBeGreaterThan(30);
    expect(messages).toBeGreaterThan(500);
    expect(violations.slice(before)).toEqual([]);
  });
});

contractInvariants();
