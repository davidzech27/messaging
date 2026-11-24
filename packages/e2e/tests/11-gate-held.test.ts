/**
 * Scenario 11. CONTRACT §3 "The gate": "Accepted in live, mode switched to dry
 * before draining: held, not converted. Resumes if mode returns to live;
 * otherwise expires", and "Expiry": "becomes failed with error 'expired, not
 * sent'. It is never sent late on its own."
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, eventually, rowsWithText, sendText, settle, sleep, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('§3 accepted in live, switched to dry before draining', () => {
  test('"held, not converted": stays queued past its sendAt with zero calls; "resumes if mode returns to live": then sent, once', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const text = uniqueText('held at the gate');
      const sendAt = Date.now() + 800;
      const msg = await sendText(r, chatId, text, { sendAt });
      expect((await r.api.setMode('dry')).mode).toBe('dry');

      await sleep(Math.max(0, sendAt - Date.now()));
      await settle(3);
      // Not sent, not turned into a local-only "sent", not failed: simply waiting.
      const held = (await r.api.findMessage(chatId, msg.id))!;
      expect(held).toMatchObject({ delivery: 'queued', localOnly: false, error: null });
      expect(await r.fake.mutating()).toEqual([]);
      expect((await r.api.status()).pending.queued).toBe(1);

      expect((await r.api.setMode('live')).mode).toBe('live');
      expect(await awaitDelivery(r, chatId, msg.id, 'sent')).toMatchObject({ localOnly: false });
      await settle(2);
      expect(await r.fake.sendCalls()).toHaveLength(1);
      expect(await r.fake.delivered(text)).toHaveLength(1);
      expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
      expect((await r.api.status()).pending.queued).toBe(0);
    });
  });

  test('other live writes are held the same way: an archive accepted live drains only after returning to live', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.rufus);
      // Make "accepted live, not yet drained" certain: Beeper is unreachable at the moment of the PATCH.
      await r.fake.config({ down: true });
      expect(await r.api.patchChat(chatId, { archived: true })).toMatchObject({ archived: true, view: 'archive' });
      await r.api.setMode('dry');
      await r.fake.config({ down: false });
      await settle(4);
      expect((await r.fake.chat(C.quiet.rufus)).isArchived).toBe(false);
      expect(await r.api.chat(chatId)).toMatchObject({ archived: true, view: 'archive' });

      await r.api.setMode('live');
      await eventually('Beeper receives the archive once mode is live again', async () => expect((await r.fake.chat(C.quiet.rufus)).isArchived).toBe(true), { timeoutMs: 8000 });
      expect(await r.api.chat(chatId)).toMatchObject({ archived: true, view: 'archive', localOnly: false });
    });
  });
});

describe('§3 Expiry (BXS_SEND_EXPIRY_MS=1500)', () => {
  test("a held send expires: 'failed' with error \"expired, not sent\", and it is never sent late, not even back in live", async () => {
    await withRig({ mode: 'live', env: { BXS_SEND_EXPIRY_MS: '1500' }, fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const text = uniqueText('will expire');
      const sendAt = Date.now() + 400;
      const msg = await sendText(r, chatId, text, { sendAt });
      await r.api.setMode('dry');

      const failed = await stream.message('failed', chatId, (m) => m.id === msg.id && m.delivery === 'failed', { timeoutMs: 8000 });
      // Not before sendAt + expiry.
      expect(failed.at).toBeGreaterThanOrEqual(sendAt + 1500 - 50);
      expect(failed.event.message.error).toMatch(/expired, not sent/i);
      expect(failed.event.message).toMatchObject({ localOnly: false, sendAt: null });
      expect((await r.api.status()).pending).toMatchObject({ failed: 1 });

      await r.api.setMode('live');
      await settle(4);
      expect(await r.fake.mutating()).toEqual([]);
      expect(await r.fake.delivered(text)).toEqual([]);
      expect((await r.api.findMessage(chatId, msg.id))!.delivery).toBe('failed');

      // It can still be retried by hand (it is a failed message like any other).
      await r.api.retry(chatId, msg.id);
      await awaitDelivery(r, chatId, msg.id, 'sent');
      expect(await r.fake.delivered(text)).toHaveLength(1);
    });
  });

  test('"other ops expire the same way and revert": a held archive is undone when it expires and is never sent', async () => {
    await withRig({ mode: 'live', env: { BXS_SEND_EXPIRY_MS: '1500' } }, async (r) => {
      const chatId = await r.chatId(C.quiet.rufus);
      const stream = await r.listen();
      await r.fake.config({ down: true });
      const mark = stream.mark();
      await r.api.patchChat(chatId, { archived: true });
      await r.api.setMode('dry');
      await r.fake.config({ down: false });

      const reverted = await stream.chat('archive reverted on expiry', chatId, (c) => !c.archived && c.view === 'inbox', { since: mark, timeoutMs: 8000 });
      expect(reverted.event.chat.localOnly).toBe(false);
      await r.api.setMode('live');
      await settle(4);
      expect((await r.fake.chat(C.quiet.rufus)).isArchived).toBe(false);
      expect(await r.api.chat(chatId)).toMatchObject({ archived: false, view: 'inbox' });
    });
  });
});

contractInvariants();
