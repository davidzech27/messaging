/**
 * Scenario 3: thread paging. CONTRACT §4 "Paging" and "sortKey", the
 * MessagesPage and Message types, §2 (GET messages may wait on Beeper, bounded at 3 s).
 */
import { describe, expect, test } from 'bun:test';
import { routes, type Message, type MessagesPage } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, useRig, type BeeperMessage } from '../harness/index.ts';

const rig = useRig();
const C = SEED.chats;

/** What a message looks like from either side, ignoring ids (which are opaque). */
const fingerprint = (ts: number, text: string, isMe: boolean) => `${ts} ${isMe ? 'me' : 'them'} ${text}`;
const ofCore = (m: Message) => fingerprint(m.ts, m.text, m.sender.isMe);
const ofBeeper = (m: BeeperMessage) => fingerprint(Date.parse(m.timestamp), m.text ?? '', m.isSender === true);

const ascending = (items: Message[]) => items.every((m, i) => i === 0 || items[i - 1]!.sortKey < m.sortKey);

describe('§4 Paging', () => {
  test('"GET messages without before returns the newest limit messages, ascending" (default limit 50)', async () => {
    const r = await rig();
    const id = await r.chatId(C.long);
    const page = await r.api.messages(id);
    const beeper = await r.fake.messages(C.long);
    expect(page.items).toHaveLength(50);
    expect(ascending(page.items)).toBe(true);
    expect(page.items.map(ofCore)).toEqual(beeper.slice(-50).map(ofBeeper));
    expect(page.hasMore).toBe(true);
    expect(page.items.every((m) => m.chatId === id)).toBe(true);
  });

  test('"with before=<sortKey> it returns the limit messages just older": contiguous, no duplicates, hasMore false only at the true start', async () => {
    const r = await rig();
    const id = await r.chatId(C.long);
    const beeper = (await r.fake.messages(C.long)).map(ofBeeper);
    expect(beeper).toHaveLength(SEED.counts.longMessages);

    let all: Message[] = [];
    let before: string | null = null;
    let page: MessagesPage;
    let pages = 0;
    do {
      const t0 = performance.now();
      page = await r.api.messages(id, { before, limit: 30 });
      // §2: the only read allowed to wait on Beeper, "bounded at 3 s".
      expect(performance.now() - t0).toBeLessThan(3500);
      pages++;
      expect(page.items.length).toBeLessThanOrEqual(30);
      expect(ascending(page.items)).toBe(true);
      if (page.hasMore) {
        // Beeper is reachable, so a page that promises more must not be empty, and must be full.
        expect(page.items).toHaveLength(30);
      }
      if (page.items.length && all.length) {
        // Ends just before `before`.
        expect(page.items.at(-1)!.sortKey < all[0]!.sortKey).toBe(true);
      }
      all = [...page.items, ...all];
      // Contiguous: what we have so far is exactly the newest N of Beeper's history.
      expect(all.map(ofCore)).toEqual(beeper.slice(beeper.length - all.length));
      // hasMore must stay true while older history exists.
      if (all.length < beeper.length) expect(page.hasMore).toBe(true);
      before = all[0]?.sortKey ?? null;
    } while (page.hasMore && pages < 40);

    expect(page.hasMore).toBe(false);
    expect(all).toHaveLength(beeper.length);
    expect(new Set(all.map((m) => m.id)).size).toBe(all.length);
    expect(ascending(all)).toBe(true);

    // At the true start there is nothing older, and it says so.
    const beyond = await r.api.messages(id, { before: all[0]!.sortKey });
    expect(beyond).toMatchObject({ items: [], hasMore: false });
  });

  test('once loaded, the same pages come back identical and fast (served from the local store)', async () => {
    const r = await rig();
    const id = await r.chatId(C.long);
    const whole = await r.api.thread(id, 200);
    expect(whole).toHaveLength(SEED.counts.longMessages);
    const t0 = performance.now();
    const again = await r.api.thread(id, 200);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(again).toEqual(whole);
    // Any window of it can be asked for directly.
    const mid = whole[120]!;
    const window = await r.api.messages(id, { before: mid.sortKey, limit: 10 });
    expect(window.items).toEqual(whole.slice(110, 120));
    expect(window.hasMore).toBe(true);
  });

  test('lazily loaded threads: a chat never opened before serves its whole history on demand, in every view', async () => {
    const r = await rig();
    for (const beeperId of [C.archived2, C.lowPriority[0], C.quiet.neighbours, C.muted]) {
      const beeper = await r.fake.messages(beeperId);
      const t0 = performance.now();
      const first = await r.api.messages(await r.chatId(beeperId), { limit: 10 });
      expect(performance.now() - t0, `first page of ${beeperId}`).toBeLessThan(3500);
      expect(first.items.map(ofCore)).toEqual(beeper.slice(-10).map(ofBeeper));
      expect(first.hasMore).toBe(true);
      const whole = await r.api.thread(await r.chatId(beeperId), 50);
      expect(whole.map(ofCore)).toEqual(beeper.map(ofBeeper));
    }
  });

  test('a one-message thread: one item, then hasMore false', async () => {
    const r = await rig();
    for (const beeperId of C.singles) {
      const whole = await r.api.thread(await r.chatId(beeperId));
      expect(whole).toHaveLength(1);
    }
    const mine = (await r.api.thread(await r.chatId(C.singles[1])))[0]!;
    expect(mine).toMatchObject({ text: 'Testing, testing. Is this thing on?', delivery: 'sent', sender: { isMe: true }, localOnly: false });
  });

  test('routes.messages: "limit 1–200"; §7 GET messages → 400 for a bad limit, 404 for an unknown chat', async () => {
    const r = await rig();
    const id = await r.chatId(C.long);
    expect((await r.api.messages(id, { limit: 1 })).items).toHaveLength(1);
    expect((await r.api.messages(id, { limit: 200 })).items).toHaveLength(200);
    for (const bad of ['0', '201', 'abc', '-5']) {
      expect(await r.api.fail('GET', `${routes.messages(id)}?limit=${bad}`), `limit=${bad}`).toMatchObject({ status: 400, code: 'bad_request' });
    }
    expect(await r.api.fail('GET', routes.messages('!no-such-chat:nowhere'))).toMatchObject({ status: 404, code: 'not_found' });
  });
});

describe('Message fields mirror Beeper', () => {
  test('Message: sender, kind notice, reply, reactions (count + mine), edited, tombstone, seen', async () => {
    const r = await rig();
    const id = await r.chatId(C.bigGroup);
    const thread = await r.api.thread(id);
    const byText = (text: string) => {
      const found = thread.filter((m) => m.text === text);
      expect(found, `messages with text ${JSON.stringify(text)}`).toHaveLength(1);
      return found[0]!;
    };

    const notice = byText('Marisol Vance joined the group');
    expect(notice.kind).toBe('notice');

    const question = byText('Which book are we reading next month?');
    expect(question).toMatchObject({ kind: 'text', sender: { name: 'Thessaly Moon', isMe: false }, delivery: null, edited: false, deleted: false, network: null });
    const bare = (rs: Message['reactions']) => rs.map(({ key, count, mine }) => ({ key, count, mine }));
    expect(bare([...question.reactions].sort((a, b) => a.key.localeCompare(b.key)))).toEqual(
      [
        { key: '👍', count: 3, mine: true },
        { key: '❤️', count: 1, mine: false },
      ].sort((a, b) => a.key.localeCompare(b.key)),
    );

    const reply = byText('I vote for the one about the octopus.');
    expect(reply.replyToId).toBe(question.id);
    if (reply.replyToText !== null) expect(question.text.startsWith(reply.replyToText.replace(/(\.\.\.|…)$/, ''))).toBe(true);
    const myReply = byText('Octopus book gets my vote too.');
    expect(myReply).toMatchObject({ replyToId: question.id, delivery: 'sent', seen: true, sender: { isMe: true, name: SEED.selfName } });

    expect(byText('Meeting is at 7pm, not 6pm. Sorry!').edited).toBe(true);
    expect(byText('I will bring the lemon cake.')).toMatchObject({ edited: true, seen: true, delivery: 'sent' });

    const tombstones = thread.filter((m) => m.deleted);
    expect(tombstones).toHaveLength(1);
    expect(tombstones[0]).toMatchObject({ text: '', attachments: [], sender: { name: 'Fennimore Ash' } });

    const cover = byText('Cover of the octopus book');
    expect(cover.kind).toBe('media');
    expect(cover.attachments).toHaveLength(1);
    expect(cover.attachments[0]).toMatchObject({ kind: 'image', name: 'octopus-book-cover.png', mime: 'image/png', width: 800, height: 1200 });
    expect(bare(cover.reactions)).toEqual([{ key: '🐙', count: 1, mine: false }]);
    // Who reacted is named, the user among them when it is theirs, and no picture for an ordinary emoji.
    const names = new Set(thread.map((m) => m.sender.name));
    const thumbs = question.reactions.find((x) => x.key === '👍')!;
    expect(thumbs.by).toHaveLength(3);
    for (const x of [...question.reactions, ...cover.reactions]) {
      expect(x.image).toBeNull();
      expect(x.by).toHaveLength(x.count);
      expect(x.by.filter((p) => p.isMe)).toHaveLength(x.mine ? 1 : 0);
      for (const p of x.by) expect(names.has(p.name)).toBe(true);
    }
  });

  test('Message.seen: false when the network says so; true for a timestamp or a per-user map', async () => {
    const r = await rig();
    const hostile = await r.api.thread(await r.chatId(C.hostile));
    expect(hostile.find((m) => m.text === SEED.hostile.rtl)!.seen).toBe(false);
    expect(hostile.find((m) => m.text === SEED.hostile.script)!.seen).toBe(true);
    const inbound = hostile.find((m) => m.text === SEED.hostile.html)!;
    expect(inbound.seen).toBe(false);
    expect(inbound.delivery).toBeNull();
  });

  test('"every text field is untrusted plain text": hostile, long, emoji, RTL, URL and multi-line texts come back verbatim', async () => {
    const r = await rig();
    const texts = (await r.api.thread(await r.chatId(C.hostile))).map((m) => m.text);
    const H = SEED.hostile;
    for (const expected of [H.html, H.script, H.emoji, H.rtl, H.url, H.multiline, 'long '.repeat(H.longLength / 5)]) {
      expect(texts).toContain(expected);
    }
  });
});

contractInvariants();
