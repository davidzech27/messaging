import { asHtml } from '../src/html.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import BeeperDesktop from '@beeper/desktop-api';
import { SEED } from '../src/index.ts';
import { PNG_SIGNATURE } from '../src/png.ts';
import { rejection, startRig, type Message, type Rig } from './helpers.ts';

let rig: Rig;
beforeAll(async () => {
  rig = await startRig();
});
afterAll(() => rig.stop());

const C = SEED.chats;

describe('info and auth', () => {
  test('GET /v1/info works without a token and describes the server', async () => {
    const res = await fetch(`${rig.fake.url}/v1/info`);
    expect(res.status).toBe(200);
    const info = await rig.client.info.retrieve();
    expect(info.app.version).toBeString();
    expect(info.server.port).toBe(rig.fake.port);
    expect(info.endpoints.ws_events).toBe(`ws://127.0.0.1:${rig.fake.port}/v1/ws`);
  });

  test('everything else needs the bearer token: 401 in the SDK error shape', async () => {
    const anon = new BeeperDesktop({ baseURL: rig.fake.url, accessToken: 'wrong', maxRetries: 0, logLevel: 'off' });
    const err = await rejection(() => anon.accounts.list());
    expect(err).toBeInstanceOf(BeeperDesktop.AuthenticationError);
    expect((err as InstanceType<typeof BeeperDesktop.AuthenticationError>).status).toBe(401);
    const raw = await fetch(`${rig.fake.url}/v1/chats`);
    expect(raw.status).toBe(401);
    expect(await raw.json()).toEqual({ code: 'UNAUTHORIZED', message: expect.any(String) });
  });

  test('unknown chat → NotFoundError; unknown route → 404', async () => {
    expect(await rejection(() => rig.client.chats.retrieve('!nope:fake'))).toBeInstanceOf(BeeperDesktop.NotFoundError);
    const res = await fetch(`${rig.fake.url}/v1/nope`, { headers: { authorization: `Bearer ${rig.fake.token}` } });
    expect(res.status).toBe(404);
  });
});

describe('accounts', () => {
  test('one connected account per network', async () => {
    const accounts = await rig.client.accounts.list();
    expect(accounts.map((a) => a.network).sort()).toEqual(['Instagram', 'Signal', 'Slack', 'Telegram', 'WhatsApp', 'iMessage']);
    for (const a of accounts) {
      expect(a.status).toBe('connected');
      expect(a.user.isSelf).toBe(true);
      expect((await rig.client.accounts.retrieve(a.accountID)).accountID).toBe(a.accountID);
    }
  });
});

describe('chats', () => {
  test('list: most recent first, previews attached, default limit 25', async () => {
    const page = await rig.client.chats.list();
    expect(page.items).toHaveLength(25);
    expect(page.hasMore).toBe(true);
    expect(page.items[0]!.id).toBe(C.long);
    const times = page.items.map((c) => Date.parse(c.lastActivity!));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    for (const c of page.items) {
      expect(c.preview).toBeDefined();
      expect(c.participants.items.length).toBeLessThanOrEqual(20);
    }
  });

  test('paging: cursor pages cover every chat exactly once; `after` walks back up', async () => {
    const ids: string[] = [];
    let page = await rig.client.chats.list({ limit: 7 });
    const firstPage = page;
    for (;;) {
      ids.push(...page.items.map((c) => c.id));
      if (!page.hasNextPage()) break;
      page = await page.getNextPage();
    }
    expect(ids).toHaveLength(SEED.counts.chatsListed);
    expect(new Set(ids).size).toBe(ids.length);
    expect(page.hasMore).toBe(false);

    // Auto-pagination sees the same sequence.
    const auto: string[] = [];
    for await (const chat of rig.client.chats.list({ limit: 200 })) auto.push(chat.id);
    expect(auto).toEqual(ids);

    // From the oldest cursor of page 2, `after` returns page 1's tail.
    const second = await rig.client.chats.list({ limit: 7, cursor: firstPage.oldestCursor });
    const back = await rig.client.chats.list({ limit: 7, cursor: second.newestCursor, direction: 'after' });
    expect(back.items.map((c) => c.id)).toEqual(ids.slice(0, 7));
    expect(back.hasMore).toBe(false);
  });

  test('limit outside 1–200 and bad cursors are 400', async () => {
    expect(await rejection(() => rig.client.chats.list({ limit: 201 }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
    expect(await rejection(() => rig.client.chats.list({ limit: 0 }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
    expect(await rejection(() => rig.client.chats.list({ cursor: 'garbage' }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
  });

  test('accountIDs filter (repeated query keys)', async () => {
    const accounts = await rig.client.accounts.list();
    const slack = accounts.find((a) => a.network === 'Slack')!;
    const page = await rig.client.chats.list({ accountIDs: [slack.accountID], limit: 200 });
    expect(page.items.length).toBeGreaterThan(2);
    expect(page.items.every((c) => c.network === 'Slack')).toBe(true);
  });

  test('retrieve: ids with ! : and # survive the URL; maxParticipantCount limits participants', async () => {
    const pinned = await rig.client.chats.retrieve(C.pinned);
    expect(pinned.id).toBe(C.pinned);
    expect(pinned.isPinned).toBe(true);
    expect(pinned.capabilities).toBeUndefined();

    const group = await rig.client.chats.retrieve(C.bigGroup, { maxParticipantCount: 3 });
    expect(group.participants.items).toHaveLength(3);
    expect(group.participants.total).toBe(9);
    expect(group.participants.hasMore).toBe(true);
    const all = await rig.client.chats.retrieve(C.bigGroup, { maxParticipantCount: -1 });
    expect(all.participants.items).toHaveLength(9);
    expect(all.participants.items.filter((p) => p.isSelf)).toHaveLength(1);
  });

  test('archive, PATCH flags, read/unread, reminders', async () => {
    const id = C.plain;
    expect(await rig.client.chats.archive(id, { archived: true })).toBeNull();
    expect((await rig.client.chats.retrieve(id)).isArchived).toBe(true);
    await rig.client.chats.archive(id, { archived: false });
    expect((await rig.client.chats.retrieve(id)).isArchived).toBe(false);

    const patched = await rig.client.chats.update(id, { isPinned: true, isMuted: true, isLowPriority: true, isArchived: true });
    expect(patched).toMatchObject({ isPinned: true, isMuted: true, isLowPriority: true, isArchived: true });
    const restored = await rig.client.chats.update(id, { isPinned: false, isMuted: false, isLowPriority: false, isArchived: false });
    expect(restored).toMatchObject({ isPinned: false, isMuted: false, isLowPriority: false, isArchived: false });

    const unread = await rig.client.chats.markUnread(id);
    expect(unread.isMarkedUnread).toBe(true);
    expect(unread.unreadCount).toBe(0);
    const read = await rig.client.chats.markRead(id);
    expect(read.isMarkedUnread).toBe(false);

    const withUnread = await rig.client.chats.retrieve(C.readOnly);
    expect(withUnread.unreadCount).toBe(3);
    const cleared = await rig.client.chats.markRead(C.readOnly);
    expect(cleared.unreadCount).toBe(0);
    const msgs = await rig.client.messages.list(C.readOnly);
    expect(msgs.items.some((m) => m.isUnread)).toBe(false);

    const remindAt = new Date(Date.now() + 3_600_000).toISOString();
    await rig.client.chats.reminders.create(id, { reminder: { remindAt } });
    expect((await rig.client.chats.retrieve(id)).reminder?.remindAt).toBe(remindAt);
    await rig.client.chats.reminders.delete(id);
    expect((await rig.client.chats.retrieve(id)).reminder).toBeNull();
  });

  test('PATCH with a wrong type is a 400', async () => {
    const res = await fetch(`${rig.fake.url}/v1/chats/${encodeURIComponent(C.plain)}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${rig.fake.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ isPinned: 'yes' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('messages', () => {
  test('list pages 20 at a time, newest page first, newest first within a page; no gaps, no duplicates', async () => {
    const all: Message[] = [];
    let page = await rig.client.messages.list(C.long);
    let pages = 0;
    for (;;) {
      pages++;
      expect(page.items.length).toBeLessThanOrEqual(20);
      const keys = page.items.map((m) => m.sortKey);
      expect(keys).toEqual([...keys].sort().reverse());
      if (all.length) expect(keys[0]! < all[all.length - 1]!.sortKey).toBe(true);
      all.push(...page.items);
      if (!page.hasNextPage()) break;
      page = await page.getNextPage();
    }
    expect(all).toHaveLength(SEED.counts.longMessages);
    expect(pages).toBe(Math.ceil(SEED.counts.longMessages / 20));
    expect(new Set(all.map((m) => m.id)).size).toBe(all.length);
    const state = await rig.control.state();
    const expected = state.messages.filter((m) => m.chatID === C.long).map((m) => m.id);
    expect(all.map((m) => m.id).reverse()).toEqual(expected);
  });

  test('direction=after from a cursor returns the next newer page; empty page has null cursors', async () => {
    const newest = await rig.client.messages.list(C.long);
    const older = await rig.client.messages.list(C.long, { cursor: newest.oldestCursor, direction: 'before' });
    const forward = await rig.client.messages.list(C.long, { cursor: older.newestCursor, direction: 'after' });
    expect(forward.items.map((m) => m.id)).toEqual(newest.items.map((m) => m.id));
    expect(forward.hasMore).toBe(false);

    const nothingNewer = await rig.client.messages.list(C.long, { cursor: newest.newestCursor, direction: 'after' });
    expect(nothingNewer.items).toEqual([]);
    expect(nothingNewer.hasMore).toBe(false);
    expect(nothingNewer.oldestCursor).toBeNull();
    expect(nothingNewer.newestCursor).toBeNull();
  });

  test('a chat with one message: one item, hasMore false', async () => {
    const page = await rig.client.messages.list(C.singles[3]);
    expect(page.items).toHaveLength(1);
    expect(page.hasMore).toBe(false);
  });

  test('retrieve returns the same object the list does', async () => {
    const page = await rig.client.messages.list(C.bigGroup);
    const one = page.items[3]!;
    expect(await rig.client.messages.retrieve(one.id, { chatID: C.bigGroup })).toEqual(one);
    expect(await rejection(() => rig.client.messages.retrieve('nope', { chatID: C.bigGroup }))).toBeInstanceOf(BeeperDesktop.NotFoundError);
  });

  test('seed has replies, reactions from several people, an edit, a tombstone, a notice, attachments', async () => {
    const { messages } = await rig.control.state();
    const group = messages.filter((m) => m.chatID === C.bigGroup);
    const ids = new Set(group.map((m) => m.id));
    const replies = group.filter((m) => m.linkedMessageID);
    expect(replies.length).toBeGreaterThanOrEqual(2);
    expect(replies.every((m) => ids.has(m.linkedMessageID!))).toBe(true);
    const reacted = group.find((m) => (m.reactions?.length ?? 0) >= 4)!;
    expect(new Set(reacted.reactions!.map((r) => r.participantID)).size).toBeGreaterThanOrEqual(4);
    expect(group.some((m) => m.editedTimestamp)).toBe(true);
    const tomb = group.find((m) => m.isDeleted)!;
    expect(tomb.text).toBeUndefined();
    expect(group.some((m) => m.type === 'NOTICE')).toBe(true);

    const withAttachments = messages.filter((m) => m.attachments?.length);
    expect(withAttachments.filter((m) => m.attachments![0]!.type === 'img')).toHaveLength(3);
    expect(withAttachments.filter((m) => m.type === 'FILE')).toHaveLength(1);
    for (const m of withAttachments) expect(m.attachments![0]!.srcURL).toStartWith('mxc://fake/');

    // Held as Beeper holds text: an HTML fragment, so what was typed as `<img …>` is escaped.
    const hostile = messages.filter((m) => m.chatID === C.hostile).map((m) => m.text);
    expect(hostile).toContain(asHtml(SEED.hostile.html));
    expect(hostile).toContain(asHtml(SEED.hostile.emoji));
    expect(hostile).toContain(asHtml(SEED.hostile.rtl));
    expect(hostile).toContain(asHtml(SEED.hostile.url));
    expect(hostile).toContain(asHtml(SEED.hostile.multiline));
    expect(hostile.some((t) => t?.length === SEED.hostile.longLength)).toBe(true);
  });

  test('reactions: add is idempotent, remove is idempotent, the message carries them', async () => {
    const target = (await rig.client.messages.list(C.plain)).items[0]!;
    const added = await rig.client.chats.messages.reactions.add(target.id, { chatID: C.plain, reactionKey: '🔥', transactionID: 'txn-1' });
    expect(added).toEqual({ chatID: C.plain, messageID: target.id, reactionKey: '🔥', success: true, transactionID: 'txn-1' });
    await rig.client.chats.messages.reactions.add(target.id, { chatID: C.plain, reactionKey: '🔥' });
    let msg = await rig.client.messages.retrieve(target.id, { chatID: C.plain });
    expect(msg.reactions).toHaveLength(1);
    expect(msg.reactions![0]).toMatchObject({ reactionKey: '🔥', emoji: true });
    const self = (await rig.client.chats.retrieve(C.plain)).participants.items.find((p) => p.isSelf)!;
    expect(msg.reactions![0]!.participantID).toBe(self.id);

    const removed = await rig.client.chats.messages.reactions.delete('🔥', { chatID: C.plain, messageID: target.id });
    expect(removed).toEqual({ chatID: C.plain, messageID: target.id, reactionKey: '🔥', success: true });
    await rig.client.chats.messages.reactions.delete('🔥', { chatID: C.plain, messageID: target.id });
    msg = await rig.client.messages.retrieve(target.id, { chatID: C.plain });
    expect(msg.reactions ?? []).toEqual([]);
  });

  test('edit sets text and editedTimestamp; only own text messages can be edited', async () => {
    const page = await rig.client.messages.list(C.plain);
    const mine = page.items.find((m) => m.isSender)!;
    const theirs = page.items.find((m) => !m.isSender)!;
    const edited = await rig.client.messages.update(mine.id, { chatID: C.plain, text: 'edited by the test' });
    expect(edited.text).toBe('edited by the test');
    expect(edited.editedTimestamp).toBeString();
    expect(edited.messageID).toBe(mine.id);
    expect(edited.success).toBe(true);
    expect((await rig.client.messages.retrieve(mine.id, { chatID: C.plain })).text).toBe('edited by the test');
    expect(await rejection(() => rig.client.messages.update(theirs.id, { chatID: C.plain, text: 'no' }))).toBeInstanceOf(BeeperDesktop.PermissionDeniedError);
    expect(await rejection(() => rig.client.messages.update(mine.id, { chatID: C.plain, text: '  ' }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
  });

  test('capabilities are enforced: no edit and no react where the chat forbids them', async () => {
    const page = await rig.client.messages.list(C.noEditNoReact);
    const mine = page.items.find((m) => m.isSender)!;
    expect(await rejection(() => rig.client.messages.update(mine.id, { chatID: C.noEditNoReact, text: 'x' }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
    expect(await rejection(() => rig.client.chats.messages.reactions.add(mine.id, { chatID: C.noEditNoReact, reactionKey: '👍' }))).toBeInstanceOf(
      BeeperDesktop.BadRequestError,
    );
  });

  test('delete for everyone leaves a tombstone; delete for me removes the message', async () => {
    const chatID = C.attachments;
    const page = await rig.client.messages.list(chatID);
    const mine = page.items.find((m) => m.isSender && !m.attachments)!;
    const theirs = page.items.find((m) => !m.isSender)!;
    expect(await rig.client.messages.delete(mine.id, { chatID, forEveryone: true })).toBeNull();
    const tomb = await rig.client.messages.retrieve(mine.id, { chatID });
    expect(tomb.isDeleted).toBe(true);
    expect(tomb.text).toBeUndefined();

    await rig.client.messages.delete(theirs.id, { chatID });
    expect(await rejection(() => rig.client.messages.retrieve(theirs.id, { chatID }))).toBeInstanceOf(BeeperDesktop.NotFoundError);
    const after = await rig.client.messages.list(chatID);
    expect(after.items.some((m) => m.id === theirs.id)).toBe(false);
    expect(after.items.some((m) => m.id === mine.id)).toBe(true);
  });
});

describe('search', () => {
  test('messages: literal words in any order, newest first, at most 20 per page', async () => {
    const hit = await rig.client.messages.search({ query: `sandwich ${SEED.search.messageWord.toUpperCase()}` });
    expect(hit.items).toHaveLength(1);
    expect(hit.items[0]!.text).toBe(SEED.search.messageText);
    expect(hit.items[0]!.chatID).toBe(C.long);

    const common = await rig.client.messages.search({ query: 'thursday' });
    expect(common.items).toHaveLength(20);
    expect(common.hasMore).toBe(true);
    const times = common.items.map((m) => Date.parse(m.timestamp));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    const next = await common.getNextPage();
    expect(next.items.length).toBeGreaterThan(0);
    const seen = new Set(common.items.map((m) => `${m.chatID} ${m.id}`));
    expect(next.items.some((m) => seen.has(`${m.chatID} ${m.id}`))).toBe(false);
    expect(await rejection(() => rig.client.messages.search({ query: 'x', limit: 21 }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
  });

  test('messages: chatIDs, sender and low-priority filters', async () => {
    const inChat = await rig.client.messages.search({ chatIDs: [C.plain], sender: 'me', limit: 20 });
    expect(inChat.items.length).toBeGreaterThan(0);
    expect(inChat.items.every((m) => m.chatID === C.plain && m.isSender)).toBe(true);
    const viaMerged = await rig.client.messages.search({ chatIDs: [C.merged], limit: 20 });
    expect(new Set(viaMerged.items.map((m) => m.chatID))).toEqual(new Set([C.mergedWhatsApp, C.mergedIMessage]));
    const low = await rig.client.messages.search({ chatIDs: [C.lowPriority[0]] });
    expect(low.items).toEqual([]);
    const lowIncluded = await rig.client.messages.search({ chatIDs: [C.lowPriority[0]], excludeLowPriority: false });
    expect(lowIncluded.items.length).toBeGreaterThan(0);
  });

  test('chats: by title, by participant, by inbox', async () => {
    const byTitle = await rig.client.chats.search({ query: 'juniper hale', scope: 'titles' });
    expect(byTitle.items.map((c) => c.id)).toEqual([C.plain]);
    const byPerson = await rig.client.chats.search({ query: 'thessaly', scope: 'participants', type: 'group' });
    expect(byPerson.items.map((c) => c.id)).toContain(C.bigGroup);
    const archive = await rig.client.chats.search({ inbox: 'archive', limit: 50 });
    expect(archive.items).toHaveLength(SEED.counts.archived);
    const low = await rig.client.chats.search({ inbox: 'low-priority' });
    expect(low.items.map((c) => c.id).sort()).toEqual([...C.lowPriority].sort());
  });

  test('GET /v1/search bundles chats, groups and messages', async () => {
    const res = await rig.client.search({ query: 'thessaly' });
    expect(res.results.chats.some((c) => c.title === 'Thessaly Moon')).toBe(true);
    expect(res.results.in_groups.some((c) => c.id === C.bigGroup)).toBe(true);
    const msgs = await rig.client.search({ query: SEED.search.messageWord });
    expect(msgs.results.messages.items).toHaveLength(1);
    expect(msgs.results.messages.chats[C.long]!.id).toBe(C.long);
  });
});

describe('assets and focus', () => {
  test('serve streams a real PNG for an image attachment', async () => {
    const { messages } = await rig.control.state();
    const img = messages.find((m) => m.attachments?.[0]?.type === 'img')!.attachments![0]!;
    const res = await rig.client.assets.serve({ url: img.srcURL! });
    expect(res.headers.get('content-type')).toBe('application/octet-stream'); // as Beeper Desktop: the bytes are the only witness
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.subarray(0, 8)]).toEqual([...PNG_SIGNATURE]);
    expect(await rejection(() => rig.client.assets.serve({ url: 'mxc://fake/nope' }))).toBeInstanceOf(BeeperDesktop.NotFoundError);
  });

  test('download writes a real temp file and returns its file:// URL, which serve also accepts', async () => {
    const res = await rig.client.assets.download({ url: 'mxc://fake/trail-map' });
    expect(res.srcURL).toStartWith('file:///');
    const file = Bun.file(res.srcURL!.slice('file://'.length));
    expect(await file.exists()).toBe(true);
    expect([...new Uint8Array(await file.arrayBuffer()).subarray(0, 8)]).toEqual([...PNG_SIGNATURE]);
    const served = await rig.client.assets.serve({ url: res.srcURL! });
    expect(served.headers.get('content-type')).toBe('application/octet-stream');
    expect((await rig.client.assets.download({ url: 'mxc://fake/nope' })).error).toBeString();
  });

  test('focus answers {success: true}', async () => {
    expect(await rig.client.focus({ chatID: C.plain })).toEqual({ success: true });
  });
});
