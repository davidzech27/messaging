/**
 * Scenario 21: validation and capabilities. CONTRACT §4 ("422 unsupported if
 * chat.can.send is false; 400 if text is empty after trim or longer than 20000
 * chars, or clientId is malformed"), §7 error columns, ErrorCode, ChatPatch.
 * Everything here runs in dry mode and nothing may reach Beeper.
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, newClientId, rowsWithText, useRig } from '../harness/index.ts';

const rig = useRig();
const C = SEED.chats;
const NOWHERE = '!no-such-chat:nowhere';
const BAD = { status: 400, code: 'bad_request' };
const MISSING = { status: 404, code: 'not_found' };
const UNSUPPORTED = { status: 422, code: 'unsupported' };

describe('§4 Send validation', () => {
  test('"400 if text is empty after trim"', async () => {
    const r = await rig();
    const path = routes.messages(await r.chatId(C.plain));
    for (const text of ['', ' ', '\n\t  \n', '      ']) {
      expect(await r.api.fail('POST', path, { body: { clientId: newClientId(), text } }), JSON.stringify(text)).toMatchObject(BAD);
    }
    expect(await r.api.fail('POST', path, { body: { clientId: newClientId() } })).toMatchObject(BAD);
    expect(await r.api.fail('POST', path, { body: { clientId: newClientId(), text: 42 } })).toMatchObject(BAD);
    expect(await r.api.fail('POST', path, { body: { clientId: newClientId(), text: null } })).toMatchObject(BAD);
  });

  test('"400 if ... longer than 20000 chars": 20001 is rejected, exactly 20000 is accepted', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.rufus);
    expect(await r.api.fail('POST', routes.messages(chatId), { body: { clientId: newClientId(), text: 'x'.repeat(20_001) } })).toMatchObject(BAD);
    const ok = await r.api.send(chatId, { clientId: newClientId(), text: 'y'.repeat(20_000) });
    expect(ok.status).toBe(201);
    expect(ok.message.text).toHaveLength(20_000);
  });

  test('"400 if ... clientId is malformed": allowed chars [A-Za-z0-9_-], length 8–64', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.rufus);
    const path = routes.messages(chatId);
    const bad = ['', 'short7c', 'x'.repeat(65), 'has space1', 'semi;colon1', 'dot.dot.dot', 'slash/slash', 'ünïcödé-id', 'local:abcdefgh', 12345678, null, { id: 'abcdefgh' }];
    for (const clientId of bad) {
      expect(await r.api.fail('POST', path, { body: { clientId, text: 'hello' } }), `clientId ${JSON.stringify(clientId)}`).toMatchObject(BAD);
    }
    expect(await r.api.fail('POST', path, { body: { text: 'hello' } })).toMatchObject(BAD);
    for (const clientId of ['abcdefgh', 'A_b-9'.padEnd(8, 'z'), 'Z'.repeat(64), crypto.randomUUID()]) {
      const ok = await r.api.send(chatId, { clientId, text: `valid clientId ${clientId.length}` });
      expect(ok.status, clientId).toBe(201);
      expect(ok.message.id).toBe(`local:${clientId}`);
    }
  });

  test('a malformed sendAt or replyToId is 400', async () => {
    const r = await rig();
    const path = routes.messages(await r.chatId(C.quiet.rufus));
    expect(await r.api.fail('POST', path, { body: { clientId: newClientId(), text: 'x', sendAt: 'tomorrow' } })).toMatchObject(BAD);
    expect(await r.api.fail('POST', path, { body: { clientId: newClientId(), text: 'x', replyToId: 17 } })).toMatchObject(BAD);
  });

  test('§7 POST messages → 404 for an unknown chat', async () => {
    const r = await rig();
    expect(await r.api.fail('POST', routes.messages(NOWHERE), { body: { clientId: newClientId(), text: 'hello?' } })).toMatchObject(MISSING);
  });

  test('"422 unsupported if chat.can.send is false": a read-only chat', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.readOnly);
    expect((await r.api.chat(chatId)).can.send).toBe(false);
    expect(await r.api.fail('POST', routes.messages(chatId), { body: { clientId: newClientId(), text: 'let me in' } })).toMatchObject(UNSUPPORTED);
    expect(await rowsWithText(r, chatId, 'let me in')).toEqual([]);
  });
});

describe('§4 Reactions, Edit, Delete: capabilities and ownership', () => {
  test('"422 if chat.can.react is false", for PUT and for DELETE', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.noEditNoReact);
    expect((await r.api.chat(chatId)).can).toMatchObject({ react: false, edit: false });
    const target = (await r.api.messages(chatId)).items.find((m) => m.text === 'You cannot react to this one.')!;
    expect(await r.api.fail('PUT', routes.reaction(chatId, target.id, '👍'), { body: {} })).toMatchObject(UNSUPPORTED);
    expect(await r.api.fail('DELETE', routes.reaction(chatId, target.id, '👍'))).toMatchObject(UNSUPPORTED);
    expect((await r.api.findMessage(chatId, target.id))!.reactions).toEqual([]);
  });

  test('Edit needs chat.can.edit: 422 where the chat forbids it', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.noEditNoReact);
    const mine = (await r.api.messages(chatId)).items.find((m) => m.text === 'And I cannot edit this one.')!;
    expect(mine.sender.isMe).toBe(true);
    expect(await r.api.fail('PATCH', routes.message(chatId, mine.id), { body: { text: 'oh yes I can' } })).toMatchObject(UNSUPPORTED);
    expect((await r.api.findMessage(chatId, mine.id))!).toMatchObject({ text: 'And I cannot edit this one.', edited: false });
  });

  test('Edit: "own messages only": editing someone else\'s message is refused (4xx) and changes nothing', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const theirs = (await r.api.messages(chatId)).items.find((m) => m.text === 'Bring the big watering can!')!;
    const failure = await r.api.fail('PATCH', routes.message(chatId, theirs.id), { body: { text: 'words in your mouth' } });
    // §7 lists 400, 404 and 422 for PATCH message; the contract does not say which one this is.
    expect([400, 422]).toContain(failure.status);
    expect((await r.api.findMessage(chatId, theirs.id))!).toMatchObject({ text: 'Bring the big watering can!', edited: false });
  });

  test('Edit: "non-empty text": empty, blank, missing or non-string text is 400', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const mine = (await r.api.messages(chatId)).items.find((m) => m.text === 'See you at the allotment on Sunday.')!;
    for (const body of [{ text: '' }, { text: '   ' }, {}, { text: 7 }]) {
      expect(await r.api.fail('PATCH', routes.message(chatId, mine.id), { body }), JSON.stringify(body).slice(0, 40)).toMatchObject(BAD);
    }
    expect((await r.api.findMessage(chatId, mine.id))!.text).toBe('See you at the allotment on Sunday.');
  });

  test('a tombstone cannot be edited or reacted to; deleting it again is harmless or refused, never a 5xx', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.bigGroup);
    const tomb = (await r.api.thread(chatId)).find((m) => m.deleted)!;
    const edit = await r.api.raw('PATCH', routes.message(chatId, tomb.id), { body: { text: 'rise again' } });
    expect(edit.status).toBeGreaterThanOrEqual(400);
    expect(edit.status).toBeLessThan(500);
    const again = await r.api.raw('DELETE', routes.message(chatId, tomb.id));
    expect(again.status).toBeLessThan(500);
    expect((await r.api.thread(chatId)).find((m) => m.id === tomb.id)).toMatchObject({ deleted: true, text: '' });
  });

  test('§7 404 for an unknown message or chat on PATCH, DELETE, retry and reactions', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const ghost = 'local:no-such-message';
    const real = (await r.api.messages(chatId)).items.at(-1)!.id;
    expect(await r.api.fail('PATCH', routes.message(chatId, ghost), { body: { text: 'x' } })).toMatchObject(MISSING);
    expect(await r.api.fail('DELETE', routes.message(chatId, ghost))).toMatchObject(MISSING);
    expect(await r.api.fail('POST', routes.retry(chatId, ghost), { body: {} })).toMatchObject(MISSING);
    expect(await r.api.fail('PUT', routes.reaction(chatId, ghost, '👍'), { body: {} })).toMatchObject(MISSING);
    expect(await r.api.fail('DELETE', routes.reaction(chatId, ghost, '👍'))).toMatchObject(MISSING);
    expect(await r.api.fail('PATCH', routes.message(NOWHERE, real), { body: { text: 'x' } })).toMatchObject(MISSING);
    expect(await r.api.fail('DELETE', routes.message(NOWHERE, real))).toMatchObject(MISSING);
    expect(await r.api.fail('PUT', routes.reaction(NOWHERE, real, '👍'), { body: {} })).toMatchObject(MISSING);
    // A message id is only valid within its own chat.
    const other = await r.chatId(C.quiet.zadie);
    expect(await r.api.fail('PATCH', routes.message(other, real), { body: { text: 'x' } })).toMatchObject(MISSING);
    expect(await r.api.fail('PUT', routes.reaction(other, real, '👍'), { body: {} })).toMatchObject(MISSING);
  });
});

describe('§7 PATCH chat, GET chat, open-in-beeper', () => {
  test('PATCH chat → 400 for wrong types; 404 for an unknown chat; {} changes nothing', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.zadie);
    const before = await r.api.chat(chatId);
    for (const body of [{ archived: 'yes' }, { pinned: 1 }, { muted: null }, { lowPriority: 'true' }, { unread: 0 }, { draft: 5 }, { draft: { text: 'x' } }]) {
      expect(await r.api.fail('PATCH', routes.chat(chatId), { body }), JSON.stringify(body)).toMatchObject(BAD);
    }
    expect(await r.api.fail('PATCH', routes.chat(NOWHERE), { body: { pinned: true } })).toMatchObject(MISSING);
    const same = await r.api.patchChat(chatId, {});
    expect({ ...same, participants: null, rev: 0 }).toEqual({ ...before, participants: null, rev: 0 });
  });

  test('amendment 2026-11-24: there is no snooze. A PATCH containing snoozedUntil, or any other unknown key, is 400 and changes nothing', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.zadie);
    const before = await r.api.chat(chatId);
    for (const body of [
      { snoozedUntil: Date.now() + 3_600_000 },
      { snoozedUntil: null },
      { pinned: true, snoozedUntil: Date.now() + 3_600_000 },
      { title: 'renamed' },
      { view: 'archive' },
      { unreadCount: 0 },
      { pinned: true, nonsense: 1 },
    ]) {
      expect(await r.api.fail('PATCH', routes.chat(chatId), { body }), JSON.stringify(body)).toMatchObject(BAD);
    }
    const after = await r.api.chat(chatId);
    expect(after).toEqual(before);
    expect('snoozedUntil' in after).toBe(false);
    expect((await r.api.allChats('inbox')).some((c) => c.id === chatId)).toBe(true);
  });

  test('routes.openInBeeper: "POST {} → {ok:true} ... Never gated": Beeper is asked to focus the chat even in dry mode; 404 for an unknown chat', async () => {
    const r = await rig();
    expect((await r.api.status()).mode).toBe('dry');
    await r.fake.clearCalls();
    expect(await r.api.openInBeeper(await r.chatId(C.plain))).toEqual({ ok: true });
    const focus = (await r.fake.calls()).filter((c) => c.method === 'POST' && c.path === '/v1/focus');
    expect(focus).toHaveLength(1);
    expect(focus[0]!.body).toMatchObject({ chatID: C.plain });
    expect(await r.api.fail('POST', routes.openInBeeper(NOWHERE), { body: {} })).toMatchObject(MISSING);
  });

  test('unknown /api route → 404 not_found; a wrong method on a known route is a 4xx, never a 5xx', async () => {
    const r = await rig();
    expect(await r.api.fail('GET', '/api/no-such-endpoint')).toMatchObject(MISSING);
    const wrong = await r.api.raw('DELETE', routes.status());
    expect(wrong.status).toBeGreaterThanOrEqual(400);
    expect(wrong.status).toBeLessThan(500);
  });

  test('none of the rejected requests above reached Beeper', async () => {
    const r = await rig();
    expect(await r.fake.mutating()).toEqual([]);
  });
});

contractInvariants();
