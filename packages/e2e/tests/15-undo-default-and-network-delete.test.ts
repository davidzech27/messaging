/**
 * Takes the place of the snooze scenario, which the 2026-11-24 amendment
 * removed from the contract. What the amendment says instead:
 *
 * Settings.undoSendMs: "Default 0 (no added latency). Range 0–60000."
 * CONTRACT §4 Send: "sendAt = requested time or now + settings.undoSendMs,
 * default 0, so by default a send leaves at once. Until sendAt the message has
 * not left the machine and DELETE cancels it."
 * Amendment note: "undo is a network delete", i.e. §4 Delete of a `sent`
 * message: "network delete (for everyone when it is the user's own message ...).
 * 200 + tombstone (deleted: true, text: '', attachments: [])".
 *
 * (An explicit undo window in live mode is covered in 09-undo-send.)
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, deliverySteps, eventually, rowsWithText, sendText, settle, sleep, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('Settings.undoSendMs: "Default 0 (no added latency). Range 0–60000"', () => {
  test('a fresh core reports undoSendMs 0; 60000 is accepted; 60001, -1, 1.5 and "5s" are 400 and change nothing', async () => {
    await withRig({}, async (r) => {
      expect((await r.api.status()).settings).toEqual({ undoSendMs: 0 });
      for (const bad of [60_001, -1, 1.5, '5s']) {
        expect(await r.api.fail('PATCH', routes.settings(), { body: { undoSendMs: bad } }), `undoSendMs: ${JSON.stringify(bad)}`).toMatchObject({ status: 400, code: 'bad_request' });
      }
      expect((await r.api.status()).settings.undoSendMs).toBe(0);
      expect((await r.api.settings({ undoSendMs: 60_000 })).settings.undoSendMs).toBe(60_000);
      expect((await r.api.settings({ undoSendMs: 0 })).settings.undoSendMs).toBe(0);
    });
  });

  test('"by default a send leaves at once": with the default, a live send has sendAt = now and reaches Beeper promptly', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const text = uniqueText('no added latency');
      const t0 = Date.now();
      const msg = await sendText(r, chatId, text);
      expect(Math.abs(msg.sendAt! - t0)).toBeLessThan(250);
      const call = await eventually('the send call reaches Beeper', async () => {
        const sends = await r.fake.sendCalls();
        expect(sends).toHaveLength(1);
        return sends[0]!;
      }, { timeoutMs: 1500 });
      // Handed to Beeper within half a second of the POST being accepted.
      expect(call.ts - t0).toBeLessThan(500);
      expect(call.body).toMatchObject({ text });
      await awaitDelivery(r, chatId, msg.id, 'sent', 3000);
    });
  });

  test('dry, explicit undoSendMs 1500: queued for the window, DELETE inside it → 204 + message.removed, zero mutating calls ever', async () => {
    await withRig({ undoSendMs: 1500 }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const text = uniqueText('dry undo window');
      const t0 = Date.now();
      const msg = await sendText(r, chatId, text);
      expect(msg.sendAt!).toBeGreaterThanOrEqual(t0 + 1500 - 50);
      expect(msg.sendAt!).toBeLessThanOrEqual(Date.now() + 1500 + 50);
      await sleep(600);
      expect(await r.api.findMessage(chatId, msg.id)).toMatchObject({ delivery: 'queued', sendAt: msg.sendAt });

      const res = await r.api.raw('DELETE', routes.message(chatId, msg.id));
      expect(res.status).toBe(204);
      const removed = await stream.waitFor('message.removed', (e) => e.type === 'message.removed' && e.messageId === msg.id);
      expect(removed.event).toMatchObject({ chatId, messageId: msg.id });
      await sleep(Math.max(0, msg.sendAt! - Date.now()));
      await settle(3);
      expect(await rowsWithText(r, chatId, text)).toEqual([]);
      expect(deliverySteps(stream, msg.id)).toEqual(['queued']);
      expect(await r.fake.mutating()).toEqual([]);
    });
  });

  test('dry, explicit undoSendMs 1500, left alone: sent (localOnly) only after the window', async () => {
    await withRig({ undoSendMs: 1500 }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const msg = await sendText(r, chatId, uniqueText('dry window, left alone'));
      const sent = await stream.message('sent', chatId, (m) => m.id === msg.id && m.delivery === 'sent', { timeoutMs: 4000 });
      expect(sent.at).toBeGreaterThanOrEqual(msg.sendAt! - 20);
      expect(sent.event.message.localOnly).toBe(true);
      expect(await r.fake.mutating()).toEqual([]);
    });
  });

  test('an explicit sendAt is "the requested time": the undo window is not added on top of it', async () => {
    await withRig({ mode: 'live', undoSendMs: 5000, fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const sendAt = Date.now() + 700;
      const msg = await sendText(r, chatId, uniqueText('explicit time'), { sendAt });
      expect(msg.sendAt).toBe(sendAt);
      const sent = await stream.message('sent', chatId, (m) => m.id === msg.id && m.delivery === 'sent', { timeoutMs: 3500 });
      expect(sent.at).toBeGreaterThanOrEqual(sendAt);
      expect(sent.at).toBeLessThan(sendAt + 3000);
    });
  });
});

describe('§4 Delete of a sent message: "undo is a network delete"', () => {
  test('live: once a send is `sent`, DELETE answers 200 with a tombstone at once, and Beeper receives exactly ONE message DELETE, with forEveryone=true', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const text = uniqueText('sent, then taken back');
      const msg = await sendText(r, chatId, text);
      await awaitDelivery(r, chatId, msg.id, 'sent');
      const beeperId = (await r.fake.delivered(text))[0]!.id;
      await r.fake.clearCalls();

      const mark = stream.mark();
      const t0 = performance.now();
      const res = await r.api.raw('DELETE', routes.message(chatId, msg.id));
      // "Mutations never wait on the network."
      expect(performance.now() - t0).toBeLessThan(250);
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({ id: msg.id, chatId, deleted: true, text: '', attachments: [], sender: { isMe: true } });
      // Read-your-writes, and the event that tells every client.
      expect(await r.api.findMessage(chatId, msg.id)).toMatchObject({ deleted: true, text: '' });
      await stream.message('tombstone upsert', chatId, (m) => m.id === msg.id && m.deleted && m.text === '', { since: mark });
      expect(stream.ofType('message.removed', mark)).toEqual([]); // a network delete is not a hard removal

      // Exactly one DELETE reaches Beeper, for the network id of that message, for everyone.
      await eventually('Beeper deleted it', async () => expect((await r.fake.state()).messages.find((m) => m.id === beeperId)?.isDeleted).toBe(true));
      await settle(3);
      const writes = await r.fake.mutating();
      expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE /v1/chats/${C.plain}/messages/${beeperId}`]);
      expect(writes[0]!.query).toEqual({ forEveryone: 'true' });
      // Still one row, still under its local id, still a tombstone after reconciles.
      const rows = (await r.api.messages(chatId, { limit: 50 })).items.filter((m) => m.id === msg.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ deleted: true, text: '', localOnly: false });
      expect(await rowsWithText(r, chatId, text)).toEqual([]);
    });
  });

  test('dry: the same DELETE on a (locally) sent message answers 200 with a tombstone and produces ZERO mutating calls', async () => {
    await withRig({}, async (r) => {
      const chatId = await r.chatId(C.plain);
      const text = uniqueText('dry, sent, then taken back');
      const msg = await sendText(r, chatId, text);
      await awaitDelivery(r, chatId, msg.id, 'sent');
      const res = await r.api.raw('DELETE', routes.message(chatId, msg.id));
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({ id: msg.id, deleted: true, text: '', attachments: [], localOnly: true });
      await settle(3);
      expect(await r.api.findMessage(chatId, msg.id)).toMatchObject({ deleted: true, text: '', localOnly: true });
      expect(await r.fake.mutating()).toEqual([]);
    });
  });

  test('live: deleting someone else\'s message is a for-me delete (forEveryone is not true), one call, tombstone kept', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const theirs = (await r.api.messages(chatId)).items.find((m) => m.text === 'Bring the big watering can!')!;
      const beeperId = (await r.fake.messages(C.plain)).find((m) => m.text === 'Bring the big watering can!')!.id;
      const tomb = await r.api.del(chatId, theirs.id);
      expect(tomb).toMatchObject({ id: theirs.id, deleted: true, text: '', attachments: [] });
      await eventually('Beeper removed it for me', async () => expect((await r.fake.state()).messages.some((m) => m.id === beeperId)).toBe(false));
      await settle(3);
      const writes = await r.fake.mutating();
      expect(writes.map((c) => `${c.method} ${c.path}`)).toEqual([`DELETE /v1/chats/${C.plain}/messages/${beeperId}`]);
      expect(writes[0]!.query.forEveryone ?? 'false').toBe('false');
      // "Deletes become tombstones": the row keeps its place.
      expect(await r.api.findMessage(chatId, theirs.id)).toMatchObject({ deleted: true, text: '' });
    });
  });

  test('live: delete is "subject to chat.can.delete"; where the chat allows it for an own seeded message, the edit/delete pair reaches Beeper once each', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.family);
      expect((await r.api.chat(chatId)).can.delete).toBe(true);
      const mine = (await r.api.messages(chatId)).items.filter((m) => m.sender.isMe && m.kind === 'text').slice(-2);
      const edited = await r.api.edit(chatId, mine[0]!.id, 'edited for real');
      expect(edited).toMatchObject({ text: 'edited for real', edited: true, history: [mine[0]!.text] });
      await r.api.del(chatId, mine[1]!.id);
      await eventually('Beeper has both', async () => {
        const beeper = await r.fake.messages(C.quiet.family);
        expect(beeper.some((m) => m.text === 'edited for real' && m.editedTimestamp)).toBe(true);
        expect(beeper.filter((m) => m.isDeleted)).toHaveLength(1);
      });
      await settle(3);
      const writes = (await r.fake.mutating()).map((c) => c.method).sort();
      expect(writes).toEqual(['DELETE', 'PUT']);
      // Once Beeper's own edited copy has replaced ours, the earlier wording is still on record, once.
      expect(await r.api.findMessage(chatId, mine[0]!.id)).toMatchObject({ text: 'edited for real', edited: true, localOnly: false, history: [mine[0]!.text] });
      // An unsent message keeps no history.
      expect((await r.api.findMessage(chatId, mine[1]!.id))?.history).toEqual([]);
      expect(await r.api.findMessage(chatId, mine[1]!.id)).toMatchObject({ deleted: true, text: '', localOnly: false });
    });
  });
});

contractInvariants();
