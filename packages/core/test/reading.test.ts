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

    const found = (await rig.call('GET', '/api/search?q=needle&chat=long')).body;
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
  test('two searches, never mixed: chats by who is in them, and one chat\'s messages; both forgiving of typing', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('dana', { title: 'Dana Whitlock' });
        b.addMessage('dana', 'Dinner at the harbor on Friday?');
        b.addChat('club', { title: 'Harbor Street Book Club', type: 'group' });
        b.addMessage('club', 'Next book: The Harbormaster');
      },
    });
    const search = async (q: string, chat?: string) =>
      (await rig.call('GET', `/api/search?q=${encodeURIComponent(q)}${chat ? `&chat=${chat}` : ''}`)).body;
    const texts = async (q: string, chat: string) => (await search(q, chat)).messages.map((h: { message: { text: string } }) => h.message.text);
    const ids = async (q: string) => (await search(q)).chats.map((c: { id: string }) => c.id);
    expect(await search('  ')).toEqual({ chats: [], messages: [], people: [] });
    expect(await search('', 'dana')).toEqual({ chats: [], messages: [], people: [] });

    // Without a chat: chats, by who is in them. Never messages.
    expect(await ids('dan')).toEqual(['dana']);
    expect(await ids('harbor str')).toEqual(['club']);
    expect(await ids('street harbor')).toEqual(['club']);
    expect((await search('dinner')).messages).toEqual([]);
    expect(await search('dinner')).toEqual({ chats: [], messages: [], people: [] });
    // A typo in the name, and initials; nonsense finds nothing.
    expect(await ids('whitlcok')).toEqual(['dana']);
    expect(await ids('dw')).toEqual(['dana']);
    expect(await ids('dnaa')).toEqual([]);

    // With a chat: its messages, and no chats.
    expect(await texts('DINNER friday', 'dana')).toEqual(['Dinner at the harbor on Friday?']);
    expect((await search('dinner har', 'dana')).messages[0]).toMatchObject({ chat: { id: 'dana', title: 'Dana Whitlock' }, message: { chatId: 'dana' } });
    expect((await search('dinner har', 'dana')).chats).toEqual([]);
    // Near misses: a word begun anywhere in the query, a typo, a word inside a word.
    expect(await texts('harb dinner', 'dana')).toEqual(['Dinner at the harbor on Friday?']);
    expect(await texts('dinnr', 'dana')).toEqual(['Dinner at the harbor on Friday?']);
    expect(await texts('arbor', 'dana')).toEqual(['Dinner at the harbor on Friday?']);
    expect(await texts('zzzz dinner', 'dana')).toEqual([]);
    // Another chat's messages are not found here.
    expect(await texts('harbo', 'club')).toEqual(['Next book: The Harbormaster']);
    expect(await texts('dinner', 'club')).toEqual([]);
    expect((await rig.call('GET', '/api/search?q=harbo&chat=nope')).status).toBe(404);
    expect((await rig.call('GET', '/api/search?q=x&limit=51')).status).toBe(400);
  });
});
