/**
 * Scenario 22: search. CONTRACT §6: "q is trimmed; words are AND-ed; case and
 * accents do not count. ... There are two searches, never mixed. Without chat,
 * chats are searched by who is in them, and messages is empty. With
 * chat=<chat id>, the messages of that chat are searched ... and chats is empty
 * ... Matching is forgiving of typing. ... Empty q returns empty lists."
 * SearchResponse: chats "Best first. Max limit"; messages word for word first,
 * newest first, then near misses, best first. "Max limit".
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, sendText, uniqueText, useRig } from '../harness/index.ts';

const rig = useRig(); // dry
const C = SEED.chats;

describe('§6 Search: chats', () => {
  test('finds a chat by its title: whole word, prefix of the last word, any case, surrounding spaces trimmed', async () => {
    const r = await rig();
    const id = await r.chatId(C.plain);
    for (const q of ['juniper', 'Juniper Hale', 'JUNIPER', 'jun', 'juniper ha', '  juniper  ', 'hale juniper']) {
      const res = await r.api.search(q);
      expect(res.chats.map((c) => c.id), `q=${JSON.stringify(q)}`).toContain(id);
    }
    const exact = await r.api.search('juniper hale');
    expect(exact.chats.find((c) => c.id === id)).toMatchObject({ title: 'Juniper Hale', participants: null });
  });

  test('"words are AND-ed": a second word that matches nothing empties the result', async () => {
    const r = await rig();
    expect((await r.api.search('juniper zzzzqqqq')).chats).toEqual([]);
    expect((await r.api.search('zzzzqqqq')).chats).toEqual([]);
  });

  test('finds a chat by a participant who is not in its title; archived and low-priority chats are found too', async () => {
    const r = await rig();
    const byPerson = await r.api.search('thessaly');
    const ids = byPerson.chats.map((c) => c.id);
    expect(ids).toContain(await r.chatId(C.bigGroup)); // participant only
    expect(ids).toContain(await r.chatId(C.quiet.thessaly)); // title
    const group = byPerson.chats.find((c) => c.title === 'Harbor Street Book Club')!;
    expect(group.kind).toBe('group');

    expect((await r.api.search('leopold')).chats.map((c) => c.id)).toContain(await r.chatId(C.archived));
    expect((await r.api.search('deploy')).chats.map((c) => c.id)).toContain(await r.chatId(C.lowPriority[0]));
  });

  test('"Max limit": limit caps both lists; routes.search "limit 1–50" → 400 outside it', async () => {
    const r = await rig();
    const one = await r.api.search('a', 1);
    expect(one.chats.length).toBeLessThanOrEqual(1);
    expect(one.messages.length).toBeLessThanOrEqual(1);
    const three = await r.api.search('s', 3);
    expect(three.chats.length).toBeLessThanOrEqual(3);
    expect(three.messages.length).toBeLessThanOrEqual(3);
    const dflt = await r.api.search('e');
    expect(dflt.chats.length).toBeLessThanOrEqual(20);
    expect(dflt.messages.length).toBeLessThanOrEqual(20);
    for (const bad of ['0', '51', 'abc']) {
      expect(await r.api.fail('GET', `/api/search?q=x&limit=${bad}`), `limit=${bad}`).toMatchObject({ status: 400, code: 'bad_request' });
    }
  });

  test('chat search is "fast enough for type-ahead": answers from the local store in well under 250 ms', async () => {
    const r = await rig();
    const times: number[] = [];
    for (const q of ['j', 'ju', 'jun', 'juni', 'junip', 'junipe', 'juniper']) {
      const t0 = performance.now();
      await r.api.search(q);
      times.push(performance.now() - t0);
    }
    expect(Math.max(...times)).toBeLessThan(250);
  });
});

describe('§6 Search: messages', () => {
  test('finds a message that is in the local store (its thread was opened): text verbatim, the right chat, newest first', async () => {
    const r = await rig();
    const id = await r.chatId(C.plain);
    await r.api.messages(id);
    const res = await r.api.search('watering', undefined, id);
    expect(res.chats).toEqual([]);
    const hit = res.messages.find((h) => h.message.text === 'Bring the big watering can!')!;
    expect(hit).toBeDefined();
    expect(hit.chat).toEqual({ id, title: 'Juniper Hale', network: 'WhatsApp' });
    expect(hit.message).toMatchObject({ chatId: id, sender: { name: 'Juniper Hale', isMe: false } });
    // Prefix on the last word, AND across words, any case.
    for (const q of ['wateri', 'big WATERING', 'watering ca']) {
      expect((await r.api.search(q, undefined, id)).messages.map((h) => h.message.text), q).toContain('Bring the big watering can!');
    }
    expect((await r.api.search('watering zzzzqqqq', undefined, id)).messages).toEqual([]);
    // "There is no search of messages across chats."
    expect((await r.api.search('watering')).messages).toEqual([]);
  });

  test('finds seeded text deep in a long history once that history is loaded; "Newest first"', async () => {
    const r = await rig();
    const id = await r.chatId(C.long);
    await r.api.thread(id, 200); // pull the whole thread into the local store
    const res = await r.api.search(SEED.search.messageWord, undefined, id);
    expect(res.messages.map((h) => h.message.text)).toEqual([SEED.search.messageText]);
    expect(res.messages[0]!.chat).toMatchObject({ id, title: 'Milo Farrow', network: 'Signal' });

    const many = await r.api.search('thursday', 50, id);
    expect(many.messages.length).toBeGreaterThanOrEqual(3);
    const ts = many.messages.map((h) => h.message.ts);
    expect(ts).toEqual([...ts].sort((a, b) => b - a));
    for (const h of many.messages) expect(h.message.text.toLowerCase()).toContain('thursday');
  });

  test('a message composed here is searchable too (it lives in the local store)', async () => {
    const r = await rig();
    const id = await r.chatId(C.plain);
    const word = `xylograph${crypto.randomUUID().slice(0, 8)}`;
    const msg = await sendText(r, id, `please find the ${word} later`);
    await awaitDelivery(r, id, msg.id, 'sent');
    const res = await r.api.search(word, undefined, id);
    expect(res.messages.map((h) => h.message.id)).toEqual([msg.id]);
    expect(res.messages[0]!.message.localOnly).toBe(true);
  });

  test('hostile HTML-like text comes back verbatim as plain text, never escaped, stripped or interpreted', async () => {
    const r = await rig();
    const id = await r.chatId(C.hostile);
    await r.api.thread(id);
    const H = SEED.hostile;
    const html = await r.api.search('onerror', undefined, id);
    expect(html.messages.map((h) => h.message.text)).toContain(H.html);
    const script = await r.api.search('pwned', undefined, id);
    expect(script.messages.map((h) => h.message.text)).toContain(H.script);
    for (const h of [...html.messages, ...script.messages]) {
      expect(h.message.text).not.toContain('&lt;');
      expect(h.message.text).not.toContain('&amp;');
    }
    // The response is JSON, not markup.
    const raw = await r.api.raw('GET', routes.search('onerror', undefined, id));
    expect(raw.headers.get('content-type')).toStartWith('application/json');
  });

  test('hostile QUERIES are just text: markup, quotes and full-text operators never cause an error', async () => {
    const r = await rig();
    const queries = ['<img src=x onerror=alert(1)>', '"', "'", '""', '"unterminated', 'AND', 'OR NOT', 'NEAR(a b)', 'a* OR b*', '*', '-', '^', 'foo:bar', '(', ')', "'; DROP TABLE messages; --", '%', '_', '\\', '🎉', 'שלום', 'a'.repeat(500)];
    const inChat = await r.chatId(C.hostile);
    await r.api.thread(inChat);
    for (const q of queries) {
      // Both searches: chats, and one chat's messages.
      for (const url of [routes.search(q), routes.search(q, undefined, inChat)]) {
        const res = await r.api.raw('GET', url);
        expect(res.status, `q=${JSON.stringify(q)}`).toBe(200);
        const body = res.json as { chats: unknown[]; messages: unknown[] };
        expect(Array.isArray(body.chats) && Array.isArray(body.messages), `q=${JSON.stringify(q)}`).toBe(true);
      }
    }
    // SQL wildcards are literal: they do not match everything.
    expect((await r.api.search('%')).chats).toEqual([]);
    expect((await r.api.search('_')).chats).toEqual([]);
  });

  test('"Empty q returns empty lists"; so does a q of only spaces', async () => {
    const r = await rig();
    expect(await r.api.search('')).toEqual({ chats: [], messages: [], people: [] });
    expect(await r.api.search('   ')).toEqual({ chats: [], messages: [], people: [] });
  });

  test('"reads are not gated": searching sends nothing to Beeper that changes anything', async () => {
    const r = await rig();
    expect(await r.fake.mutating()).toEqual([]);
  });
});


describe('§6 Search: "Matching is forgiving of typing"', () => {
  test('a chat is found through a typo, letters in order, the inside of a word, and its initials; nonsense finds nothing', async () => {
    const r = await rig();
    const id = await r.chatId(C.plain);
    for (const q of ['junpier', 'jnpr', 'uniper', 'jh', 'hale junipr']) {
      expect((await r.api.search(q)).chats.map((c) => c.id), `q=${JSON.stringify(q)}`).toContain(id);
    }
    // "for a chat with one person their handle": the phone number or username finds them too.
    const chat = await r.api.chat(id);
    if (chat.handle) expect((await r.api.search(chat.handle)).chats.map((c) => c.id), chat.handle).toContain(id);
    // Chats only: "Without chat ... messages is empty".
    expect((await r.api.search('juniper')).messages).toEqual([]);
    // The name itself outranks everything it merely resembles.
    expect((await r.api.search('juniper')).chats[0]!.id).toBe(id);
    expect((await r.api.search('zqxj')).chats).toEqual([]);
  });

  test('"Those that match word for word come first ... near misses follow": a typo still finds the message', async () => {
    const r = await rig();
    const id = await r.chatId(C.plain);
    await r.api.messages(id);
    for (const q of ['watring', 'big wtaering', 'atering']) {
      expect((await r.api.search(q, undefined, id)).messages.map((h) => h.message.text), q).toContain('Bring the big watering can!');
    }
    const res = await r.api.search('watering', undefined, id);
    expect(res.messages[0]!.message.text).toBe('Bring the big watering can!');
  });

  test('"chat=<chat id> searches within that chat only ... chats is then empty. An unknown chat is 404"', async () => {
    const r = await rig();
    const id = await r.chatId(C.plain);
    const other = await r.chatId(C.long);
    await r.api.messages(id);
    await r.api.thread(other, 200);
    const inChat = await r.api.search('watring', 50, id);
    expect(inChat.chats).toEqual([]);
    expect(inChat.messages.map((h) => h.message.text)).toContain('Bring the big watering can!');
    expect(inChat.messages.every((h) => h.chat.id === id)).toBe(true);
    // The same words in another chat are not found there, and that chat's words are not found here.
    expect((await r.api.search('watring', 50, other)).messages.map((h) => h.message.text)).not.toContain('Bring the big watering can!');
    expect((await r.api.search(SEED.search.messageWord, 50, id)).messages).toEqual([]);
    expect((await r.api.search(SEED.search.messageWord, 50, other)).messages.map((h) => h.message.text)).toEqual([SEED.search.messageText]);
    expect(await r.api.fail('GET', '/api/search?q=watering&chat=nope')).toMatchObject({ status: 404 });
  });
});

contractInvariants();
