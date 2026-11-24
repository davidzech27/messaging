/**
 * Scenario 8: live send. CONTRACT §4 "Identity" ("never two rows for one
 * network message: the echo of our own send must attach to the local row"),
 * "Lifecycle" (queued → sending → sent), and BEEPER_NOTES "Our own send, echoed
 * back": the echo may come under a pending id first or only under the final id,
 * before or after the POST response. All four combinations are run.
 */
import { describe, expect, test } from 'bun:test';
import { localMessageId, type Message } from '@bxs/contract';
import { SEED, type Config } from '@bxs/fake-beeper';
import { contractInvariants, deliverySteps, eventually, newClientId, rowsWithText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

const combos: Array<Pick<Config, 'echoMode' | 'eventBeforeResponse'>> = [
  { echoMode: 'final-only', eventBeforeResponse: false },
  { echoMode: 'final-only', eventBeforeResponse: true },
  { echoMode: 'pending-then-final', eventBeforeResponse: false },
  { echoMode: 'pending-then-final', eventBeforeResponse: true },
];

describe('§4 Lifecycle and Identity in live mode', () => {
  for (const combo of combos) {
    test(`echo ${combo.echoMode}, event ${combo.eventBeforeResponse ? 'BEFORE' : 'after'} the POST response: queued → sending → sent, exactly ONE send call, exactly ONE row, id stays local:<clientId>`, async () => {
      await withRig({ mode: 'live', fake: { ...combo, sendDelayMs: 250 } }, async (r) => {
        const chatId = await r.chatId(C.plain);
        const stream = await r.listen();
        const clientId = newClientId();
        const id = localMessageId(clientId);
        const text = uniqueText('live send');

        const { status, message } = await r.api.send(chatId, { clientId, text });
        expect(status).toBe(201);
        expect(message).toMatchObject({ id, chatId, text, delivery: 'queued', localOnly: false });

        const sent = await stream.message('our message is sent', chatId, (m) => m.id === id && m.delivery === 'sent', { timeoutMs: 8000 });
        expect(sent.event.message).toMatchObject({ id, text, delivery: 'sent', localOnly: false, sendAt: null, error: null, sender: { isMe: true } });
        expect(deliverySteps(stream, id)).toEqual(['queued', 'sending', 'sent']);

        // Let late echoes, late events and a few reconciles arrive: this is when a duplicate row would appear.
        await settle(4);

        // Exactly ONE send call at Beeper, carrying our text, and Beeper holds exactly one such message.
        const sends = await r.fake.sendCalls();
        expect(sends.map((c) => c.path)).toEqual([`/v1/chats/${C.plain}/messages`]);
        expect(sends[0]!.body).toMatchObject({ text });
        expect(await r.fake.delivered(text)).toHaveLength(1);

        // Exactly ONE row in the thread, still under local:<clientId>, and it is the newest.
        const rows = await rowsWithText(r, chatId, text);
        expect(rows.map((m) => m.id)).toEqual([id]);
        expect(rows[0]).toMatchObject({ delivery: 'sent', localOnly: false });
        expect((await r.api.messages(chatId, { limit: 1 })).items[0]!.id).toBe(id);
        expect(deliverySteps(stream, id)).toEqual(['queued', 'sending', 'sent']);

        // "Never two rows": at no point did the stream announce this text under any other id, nor remove our row.
        const seenIds = new Set(stream.ofType('message.upserted').filter((e) => e.message.text === text).map((e) => e.message.id));
        expect([...seenIds]).toEqual([id]);
        expect(stream.ofType('message.removed').filter((e) => e.chatId === chatId)).toEqual([]);

        // The chat previews it, once, as ours; it is not counted unread.
        const chat = await r.api.chat(chatId);
        expect(chat.preview).toMatchObject({ text, isMe: true });
        expect(chat.unreadCount).toBe(0);
        expect((await r.api.status()).pending).toEqual({ queued: 0, failed: 0 });
      });
    });
  }

  test('§4 Send: replaying the clientId in live returns 200 + the same message and sends nothing more', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const clientId = newClientId();
      const text = uniqueText('live replay');
      const first = await r.api.send(chatId, { clientId, text });
      expect(first.status).toBe(201);
      // Replay at once (possibly while still queued/sending) and again after it is sent.
      const early = await r.api.send(chatId, { clientId, text });
      expect(early.status).toBe(200);
      expect(early.message.id).toBe(first.message.id);
      const sent = await eventually('sent', async () => {
        const m = await r.api.findMessage(chatId, first.message.id);
        expect(m!.delivery).toBe('sent');
        return m!;
      });
      const late = await r.api.send(chatId, { clientId, text });
      expect(late.status).toBe(200);
      expect(late.message).toEqual(sent);
      await settle(2);
      expect(await r.fake.sendCalls()).toHaveLength(1);
      expect(await rowsWithText(r, chatId, text)).toHaveLength(1);
    });
  });

  test('three sends in a row keep their order, each exactly once, even with slow confirmation and pending echoes', async () => {
    await withRig({ mode: 'live', fake: { echoMode: 'pending-then-final', eventBeforeResponse: true, sendDelayMs: 300 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const texts = [uniqueText('burst 1'), uniqueText('burst 2'), uniqueText('burst 3')];
      const ids: string[] = [];
      for (const text of texts) ids.push((await r.api.send(chatId, { clientId: newClientId(), text })).message.id);
      await eventually(
        'all three sent',
        async () => {
          const tail = (await r.api.messages(chatId, { limit: 50 })).items.filter((m) => ids.includes(m.id));
          expect(tail.map((m) => m.delivery)).toEqual(['sent', 'sent', 'sent']);
        },
        { timeoutMs: 10_000 },
      );
      await settle(3);
      const tail: Message[] = (await r.api.messages(chatId, { limit: 3 })).items;
      expect(tail.map((m) => m.text)).toEqual(texts);
      expect(tail.map((m) => m.id)).toEqual(ids);
      expect((await r.fake.sendCalls()).map((c) => (c.body as { text: string }).text)).toEqual(texts);
      expect((await r.fake.messages(C.plain)).slice(-3).map((m) => m.text)).toEqual(texts);
    });
  });

  test('a live reply carries replyToMessageID to Beeper (the network id of the target)', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const target = (await r.api.messages(chatId)).items.find((m) => m.text === 'Bring the big watering can!')!;
      const beeperTarget = (await r.fake.messages(C.plain)).find((m) => m.text === 'Bring the big watering can!')!;
      const text = uniqueText('live reply');
      const msg = (await r.api.send(chatId, { clientId: newClientId(), text, replyToId: target.id })).message;
      expect(msg.replyToId).toBe(target.id);
      await eventually('sent', async () => expect((await r.api.findMessage(chatId, msg.id))!.delivery).toBe('sent'));
      expect((await r.fake.sendCalls())[0]!.body).toMatchObject({ text, replyToMessageID: beeperTarget.id });
      expect((await r.fake.delivered(text))[0]!.linkedMessageID).toBe(beeperTarget.id);
      await settle(2);
      expect((await rowsWithText(r, chatId, text))[0]).toMatchObject({ id: msg.id, replyToId: target.id });
    });
  });
});

contractInvariants();
