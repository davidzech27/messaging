import { afterEach, describe, expect, test } from 'bun:test';
import type { MessagesPage } from '@bxs/contract';
import { type StubBeeper, makeRig, sleep, stopAll, waitFor } from './helpers.ts';

afterEach(stopAll);

function seed(b: StubBeeper) {
  for (let c = 0; c < 40; c++) {
    b.addChat(`c${c}`, { unreadCount: c % 2 });
    for (let i = 0; i < 3; i++) b.addMessage(`c${c}`, `chat ${c} message ${i}`);
  }
  b.addChat('long', { unreadCount: 5 });
  for (let i = 0; i < 90; i++) b.addMessage('long', `long ${i} needle`);
}

describe('reading is free (contract section 5)', () => {
  test('live: sync, chat lists, GET chat, threads (lazy first load and paging), search and the stream cause zero writes', async () => {
    const rig = await makeRig({ seed });
    await rig.live();
    // c0 is older than the 30 most recent chats, so its thread is loaded lazily on first open.
    expect(rig.core.store.chat('c0')?.floor_key).toBeNull();
    for (const view of ['inbox', 'archive', 'low'] as const) await rig.chats(view);
    expect((await rig.chat('long')).unreadCount).toBe(5);
    await rig.chat('c0');
    expect((await rig.thread('c0')).map((m) => m.text)).toEqual(['chat 0 message 0', 'chat 0 message 1', 'chat 0 message 2']);

    let before: string | null = null;
    let total = 0;
    for (;;) {
      const page: MessagesPage = (await rig.call('GET', `/api/chats/long/messages?limit=40${before ? `&before=${encodeURIComponent(before)}` : ''}`)).body;
      total += page.items.length;
      if (!page.hasMore) break;
      before = page.items[0]!.sortKey;
    }
    expect(total).toBe(90);

    const found = (await rig.call('GET', '/api/search?q=needle')).body;
    expect(found.messages.length).toBeGreaterThan(0);
    await rig.call('GET', '/api/search?q=chat%203');
    rig.beeper.inbound('long', 'one more needle');
    await waitFor('inbound', async () => (await rig.chat('long')).unreadCount === 6);
    await rig.core.sync.reconcile(true);
    rig.core.outbox.tick();
    await sleep(50);

    expect(rig.beeper.writes).toEqual([]);
    expect(rig.core.status().pending).toEqual({ queued: 0, failed: 0 });
    expect(rig.core.store.sql.query('SELECT COUNT(*) AS n FROM ops').get()).toEqual({ n: 0 });
    // Nothing became read on our side either.
    expect((await rig.chat('long')).unreadCount).toBe(6);
    expect(rig.beeper.chats.get('long')?.unreadCount).toBe(6);
  });

  test('sending does not mark the chat read; only PATCH {unread:false} reaches Beeper\'s read endpoint, once', async () => {
    const rig = await makeRig({ seed });
    await rig.live();
    const message = await rig.send('long', 'reply without reading');
    await waitFor('sent', () => rig.core.store.localMessage(message.id)?.delivery === 'sent');
    await sleep(30);
    expect(rig.beeper.writes.map((w) => w.name)).toEqual(['sendMessage']);
    expect((await rig.chat('long')).unreadCount).toBe(5);

    const read = await rig.call('PATCH', '/api/chats/long', { unread: false });
    expect(read.body).toMatchObject({ unreadCount: 0, unread: false });
    await waitFor('read call', () => rig.beeper.writes.some((w) => w.name === 'markRead'));
    await sleep(30);
    expect(rig.beeper.writes.filter((w) => w.name === 'markRead')).toHaveLength(1);
  });

  test('dry: PATCH {unread:false} zeroes the count locally and Beeper is never told', async () => {
    const rig = await makeRig({ seed });
    expect((await rig.call('PATCH', '/api/chats/long', { unread: false })).body).toMatchObject({ unreadCount: 0, localOnly: true });
    await sleep(30);
    expect(rig.beeper.writes).toEqual([]);
    expect(rig.beeper.chats.get('long')?.unreadCount).toBe(5);
  });
});

describe('search (contract section 6)', () => {
  test('words are AND-ed, case-insensitive, forgiving of typing; chats come from the local store; one chat can be searched alone', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('dana', { title: 'Dana Whitlock' });
        b.addMessage('dana', 'Dinner at the harbor on Friday?');
        b.addChat('club', { title: 'Harbor Street Book Club', type: 'group' });
        b.addMessage('club', 'Next book: The Harbormaster');
      },
    });
    const search = async (q: string) => (await rig.call('GET', `/api/search?q=${encodeURIComponent(q)}`)).body;
    expect((await search('  ')).chats).toEqual([]);
    expect((await search('')).messages).toEqual([]);
    expect((await search('dan')).chats.map((c: { id: string }) => c.id)).toEqual(['dana']);
    expect((await search('harbor str')).chats.map((c: { id: string }) => c.id)).toEqual(['club']);
    expect((await search('street harbor')).chats).toHaveLength(1);
    expect((await search('harbo')).messages.map((h: { chat: { id: string } }) => h.chat.id).sort()).toEqual(['club', 'dana']);
    expect((await search('DINNER friday')).messages).toHaveLength(1);
    expect((await search('dinner har')).messages[0]).toMatchObject({ chat: { id: 'dana', title: 'Dana Whitlock' }, message: { chatId: 'dana' } });
    // Near misses: a word begun anywhere in the query, a typo, a word inside a word. They come after word-for-word matches.
    expect((await search('harb dinner')).messages.map((h: { message: { text: string } }) => h.message.text)).toEqual(['Dinner at the harbor on Friday?']);
    expect((await search('dinnr')).messages).toHaveLength(1);
    expect((await search('arbor')).messages.map((h: { chat: { id: string } }) => h.chat.id).sort()).toEqual(['club', 'dana']);
    expect((await search('zzzz dinner')).messages).toEqual([]);
    // Chats: a typo in the name, and initials.
    expect((await search('dnaa')).chats.map((c: { id: string }) => c.id)).toEqual([]);
    expect((await search('whitlcok')).chats.map((c: { id: string }) => c.id)).toEqual(['dana']);
    expect((await search('dw')).chats.map((c: { id: string }) => c.id)).toEqual(['dana']);
    // Within one chat: its messages only, and no chats.
    const inClub = (await rig.call('GET', '/api/search?q=harbo&chat=club')).body;
    expect(inClub).toMatchObject({ chats: [], messages: [{ chat: { id: 'club' } }] });
    expect(inClub.messages).toHaveLength(1);
    expect((await rig.call('GET', '/api/search?q=harbo&chat=nope')).status).toBe(404);
    expect((await rig.call('GET', '/api/search?q=x&limit=51')).status).toBe(400);
  });
});
