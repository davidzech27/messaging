/**
 * Scenario 9: undo send, send later, cancel while sending.
 * CONTRACT §4 "Send" (sendAt = requested time or now + settings.undoSendMs),
 * "Delete" (queued → 204 + message.removed; sending → 409), "Edit" (queued),
 * Settings.undoSendMs, PATCH settings.
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, deliverySteps, rowsWithText, sendText, settle, sleep, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('Settings.undoSendMs and §4 Delete', () => {
  test('undoSendMs 1500, DELETE inside the window → 204 + message.removed, and zero send calls ever', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const before = await r.api.chat(chatId);
      expect((await r.api.settings({ undoSendMs: 1500 })).settings).toEqual({ undoSendMs: 1500 });
      expect((await r.api.status()).settings.undoSendMs).toBe(1500);

      const stream = await r.listen();
      const text = uniqueText('undo me');
      const t0 = Date.now();
      const msg = await sendText(r, chatId, text);
      // "sendAt = ... now + settings.undoSendMs"
      expect(msg.sendAt!).toBeGreaterThanOrEqual(t0 + 1500 - 50);
      expect(msg.sendAt!).toBeLessThanOrEqual(Date.now() + 1500 + 50);

      await sleep(300); // well inside the window
      expect(await r.api.findMessage(chatId, msg.id)).toMatchObject({ delivery: 'queued' });
      const res = await r.api.raw('DELETE', routes.message(chatId, msg.id));
      expect(res.status).toBe(204);
      expect(res.text).toBe('');
      const removed = await stream.waitFor('message.removed', (e) => e.type === 'message.removed' && e.messageId === msg.id);
      expect(removed.event).toMatchObject({ type: 'message.removed', chatId, messageId: msg.id });
      expect(await rowsWithText(r, chatId, text)).toEqual([]);

      // Wait until well after it would have gone out.
      await sleep(Math.max(0, msg.sendAt! - Date.now()));
      await settle(3);
      expect(await r.fake.sendCalls()).toEqual([]);
      expect(await r.fake.mutating()).toEqual([]);
      expect(await r.fake.delivered(text)).toEqual([]);
      expect(deliverySteps(stream, msg.id)).toEqual(['queued']);
      // The chat is as it was: the cancelled message no longer previews.
      expect((await r.api.chat(chatId)).preview).toEqual(before.preview);
      expect((await r.api.status()).pending).toEqual({ queued: 0, failed: 0 });
      // A second DELETE finds nothing.
      expect(await r.api.fail('DELETE', routes.message(chatId, msg.id))).toMatchObject({ status: 404, code: 'not_found' });
    });
  });

  test('undoSendMs 1500, left alone: handed to Beeper only once the window has passed, then sent', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      await r.api.settings({ undoSendMs: 1500 });
      const stream = await r.listen();
      const text = uniqueText('not undone');
      const msg = await sendText(r, chatId, text);
      await sleep(1000);
      expect(await r.fake.sendCalls()).toEqual([]);
      expect(await r.api.findMessage(chatId, msg.id)).toMatchObject({ delivery: 'queued', sendAt: msg.sendAt });
      await awaitDelivery(r, chatId, msg.id, 'sent');
      const sends = await r.fake.sendCalls();
      expect(sends).toHaveLength(1);
      expect(sends[0]!.ts).toBeGreaterThanOrEqual(msg.sendAt! - 20);
      expect(deliverySteps(stream, msg.id)).toEqual(['queued', 'sending', 'sent']);
    });
  });

  test('PATCH settings: undoSendMs 0 sends immediately again; a negative or non-numeric value is 400', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      await r.api.settings({ undoSendMs: 1500 });
      expect((await r.api.settings({ undoSendMs: 0 })).settings.undoSendMs).toBe(0);
      const t0 = Date.now();
      const msg = await sendText(r, chatId, uniqueText('immediate'));
      expect(Math.abs(msg.sendAt! - t0)).toBeLessThan(500);
      await awaitDelivery(r, chatId, msg.id, 'sent', 3000);

      expect(await r.api.fail('PATCH', routes.settings(), { body: { undoSendMs: -1 } })).toMatchObject({ status: 400, code: 'bad_request' });
      expect(await r.api.fail('PATCH', routes.settings(), { body: { undoSendMs: 'soon' } })).toMatchObject({ status: 400, code: 'bad_request' });
      expect((await r.api.status()).settings.undoSendMs).toBe(0);
      // An empty patch changes nothing.
      expect((await r.api.settings({})).settings.undoSendMs).toBe(0);
    });
  });
});

describe('SendMessageRequest.sendAt: send later', () => {
  test('a future sendAt is honoured exactly: queued until then, no call before it, then sent', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const sendAt = Date.now() + 1300;
      const text = uniqueText('send later');
      const msg = await sendText(r, chatId, text, { sendAt });
      expect(msg.sendAt).toBe(sendAt);
      await sleep(900);
      expect(await r.fake.sendCalls()).toEqual([]);
      expect(await r.api.findMessage(chatId, msg.id)).toMatchObject({ delivery: 'queued', sendAt });
      expect((await r.api.status()).pending.queued).toBe(1);

      const sent = await stream.message('sent', chatId, (m) => m.id === msg.id && m.delivery === 'sent');
      const sends = await r.fake.sendCalls();
      expect(sends).toHaveLength(1);
      expect(sends[0]!.ts).toBeGreaterThanOrEqual(sendAt - 20);
      expect(sent.at).toBeGreaterThanOrEqual(sendAt);
      expect(sent.event.message.sendAt).toBeNull();
      expect((await r.api.status()).pending.queued).toBe(0);
    });
  });

  test('§4 Edit: "editing a queued message just changes what will be sent" and does not set edited', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const first = uniqueText('first draft');
      const second = uniqueText('second thoughts');
      const msg = await sendText(r, chatId, first, { sendAt: Date.now() + 1200 });
      const edited = await r.api.edit(chatId, msg.id, second);
      expect(edited).toMatchObject({ id: msg.id, text: second, edited: false, delivery: 'queued', sendAt: msg.sendAt });
      const sent = await awaitDelivery(r, chatId, msg.id, 'sent');
      expect(sent).toMatchObject({ text: second, edited: false });
      const sends = await r.fake.sendCalls();
      expect(sends.map((c) => (c.body as { text: string }).text)).toEqual([second]);
      expect(await r.fake.delivered(first)).toEqual([]);
      // No edit call: the text simply went out as edited.
      expect((await r.fake.mutating()).filter((c) => c.method === 'PUT')).toEqual([]);
    });
  });

  test('§4 Delete: a queued send-later message can be cancelled at any time before it leaves', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const text = uniqueText('cancelled later');
      const msg = await sendText(r, chatId, text, { sendAt: Date.now() + 1000 });
      expect(await r.api.del(chatId, msg.id)).toBeNull();
      await sleep(1000);
      await settle(2);
      expect(await r.fake.sendCalls()).toEqual([]);
      expect(await rowsWithText(r, chatId, text)).toEqual([]);
    });
  });
});

describe('§4 Delete while sending', () => {
  test('DELETE while delivery is "sending" → 409 conflict; the message still goes out, once', async () => {
    // 'final-only' + eventBeforeResponse makes Beeper hold the POST response for
    // sendDelayMs, so core is unmistakably in 'sending' for more than a second.
    await withRig({ mode: 'live', fake: { echoMode: 'final-only', eventBeforeResponse: true, sendDelayMs: 1200 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const text = uniqueText('too late to cancel');
      const msg = await sendText(r, chatId, text);
      await stream.message('sending', chatId, (m) => m.id === msg.id && m.delivery === 'sending');

      expect(await r.api.fail('DELETE', routes.message(chatId, msg.id))).toMatchObject({ status: 409, code: 'conflict' });
      expect(await r.api.findMessage(chatId, msg.id)).not.toBeNull();

      await awaitDelivery(r, chatId, msg.id, 'sent');
      await settle(2);
      expect(await r.fake.sendCalls()).toHaveLength(1);
      expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
      expect(stream.ofType('message.removed')).toEqual([]);
    });
  });
});

contractInvariants();
