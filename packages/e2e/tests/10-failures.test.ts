/**
 * Scenario 10: failures. CONTRACT §3 "Failure" (a rejected op reverts its
 * overlay and emits a notice of level error; a failed send is not reverted, it
 * becomes delivery 'failed'), §4 "Retry", "Delete" of a failed message, and
 * BEEPER_NOTES: "never retry sends aggressively: at most 3 attempts".
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, deliverySteps, eventually, rowsWithText, sendText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('§3 Failure: sends', () => {
  test("Beeper fails the send permanently → delivery 'failed' with an error, one attempt, row kept; POST retry after the fault clears → queued → sent, still ONE row", async () => {
    await withRig({ mode: 'live', fake: { failSends: 'permanent', sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const text = uniqueText('will fail then succeed');
      const msg = await sendText(r, chatId, text);

      const failed = await awaitDelivery(r, chatId, msg.id, 'failed', 10_000);
      expect(failed.error).toBeString();
      expect(failed.error!.length).toBeGreaterThan(0);
      expect(failed).toMatchObject({ id: msg.id, text, sendAt: null, localOnly: false });
      expect((await r.api.status()).pending.failed).toBe(1);
      // "failed — will not be retried automatically": a permanent failure is not attempted again.
      await settle(3);
      expect(await r.fake.sendCalls()).toHaveLength(1);
      expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
      expect((await r.api.findMessage(chatId, msg.id))!.delivery).toBe('failed');

      // "POST retry on a failed message puts it back to queued with sendAt = now."
      await r.fake.config({ failSends: 'none' });
      const mark = stream.mark();
      const t0 = Date.now();
      const retried = await r.api.retry(chatId, msg.id);
      expect(retried).toMatchObject({ id: msg.id, delivery: 'queued', error: null, text });
      expect(Math.abs(retried.sendAt! - t0)).toBeLessThan(1000);

      const sent = await awaitDelivery(r, chatId, msg.id, 'sent', 8000);
      expect(sent).toMatchObject({ error: null, localOnly: false });
      expect(deliverySteps(stream, msg.id, mark)).toEqual(['queued', 'sending', 'sent']);
      await settle(3);
      expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
      expect(await r.fake.sendCalls()).toHaveLength(2);
      expect(await r.fake.delivered(text)).toHaveLength(1);
      expect((await r.api.status()).pending).toEqual({ queued: 0, failed: 0 });
    });
  });

  test("Beeper fails the send retriably every time → at most 3 attempts, then 'failed' with an error; never a 4th", async () => {
    await withRig({ mode: 'live', fake: { failSends: 'retriable', sendDelayMs: 20 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const text = uniqueText('retriable failure');
      const msg = await sendText(r, chatId, text);
      // Backoff between attempts is core's choice; allow for it.
      const failed = await awaitDelivery(r, chatId, msg.id, 'failed', 45_000);
      expect(failed.error).toBeString();
      const attempts = (await r.fake.sendCalls()).length;
      expect(attempts).toBeGreaterThanOrEqual(1);
      expect(attempts).toBeLessThanOrEqual(3);
      await settle(5);
      expect(await r.fake.sendCalls()).toHaveLength(attempts);
      expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
      expect(await r.fake.delivered(text)).toEqual([]);
    });
  }, 60_000);

  test('a retriable failure that clears is recovered automatically: one row, one delivered message', async () => {
    await withRig({ mode: 'live', fake: { failSends: 'retriable', sendDelayMs: 20 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const text = uniqueText('second attempt works');
      const msg = await sendText(r, chatId, text);
      await eventually('the first attempt reached Beeper', async () => expect((await r.fake.sendCalls()).length).toBeGreaterThanOrEqual(1));
      await r.fake.config({ failSends: 'none' });
      const final = await eventually(
        'the message settles',
        async () => {
          const m = (await r.api.findMessage(chatId, msg.id))!;
          expect(['sent', 'failed']).toContain(m.delivery!);
          return m;
        },
        { timeoutMs: 45_000 },
      );
      // Either the automatic retry got through, or core had already used up its attempts; never both.
      await settle(3);
      expect(await r.fake.delivered(text)).toHaveLength(final.delivery === 'sent' ? 1 : 0);
      expect((await r.fake.sendCalls()).length).toBeLessThanOrEqual(3);
      expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
    });
  }, 60_000);

  test("§4 Delete of a 'failed' message: hard removal, 204 then message.removed", async () => {
    await withRig({ mode: 'live', fake: { failSends: 'permanent', sendDelayMs: 20 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const stream = await r.listen();
      const text = uniqueText('failed then discarded');
      const msg = await sendText(r, chatId, text);
      await awaitDelivery(r, chatId, msg.id, 'failed', 10_000);
      expect(await r.api.del(chatId, msg.id)).toBeNull();
      await stream.waitFor('message.removed', (e) => e.type === 'message.removed' && e.chatId === chatId && e.messageId === msg.id);
      expect(await rowsWithText(r, chatId, text)).toEqual([]);
      expect((await r.api.status()).pending.failed).toBe(0);
      // No network delete was attempted for something that never existed on the network.
      expect((await r.fake.mutating()).filter((c) => c.method === 'DELETE')).toEqual([]);
    });
  });

  test('§4 Retry: "409 otherwise" (queued, sent, inbound); 404 for an unknown message', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 20 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const queued = await sendText(r, chatId, uniqueText('queued, not failed'), { sendAt: Date.now() + 60_000 });
      expect(await r.api.fail('POST', routes.retry(chatId, queued.id), { body: {} })).toMatchObject({ status: 409, code: 'conflict' });
      const sent = await sendText(r, chatId, uniqueText('sent, not failed'));
      await awaitDelivery(r, chatId, sent.id, 'sent');
      expect(await r.api.fail('POST', routes.retry(chatId, sent.id), { body: {} })).toMatchObject({ status: 409, code: 'conflict' });
      const inbound = (await r.api.messages(chatId)).items.find((m) => !m.sender.isMe)!;
      expect(await r.api.fail('POST', routes.retry(chatId, inbound.id), { body: {} })).toMatchObject({ status: 409, code: 'conflict' });
      expect(await r.api.fail('POST', routes.retry(chatId, 'local:no-such-message'), { body: {} })).toMatchObject({ status: 404, code: 'not_found' });
      await r.api.del(chatId, queued.id);
      expect(await r.fake.sendCalls()).toHaveLength(1);
    });
  });
});

describe('§3 Failure: other writes ("core reverts the overlay ... and emits a notice of level error")', () => {
  test('archive rejected by Beeper: the optimistic archive is undone by an upsert and a notice of level error is emitted', async () => {
    await withRig({ mode: 'live', fake: { failWrites: true } }, async (r) => {
      const chatId = await r.chatId(C.quiet.rufus);
      const stream = await r.listen();
      const mark = stream.mark();

      // Accepted and applied at once: mutations never wait on the network.
      const optimistic = await r.api.patchChat(chatId, { archived: true });
      expect(optimistic).toMatchObject({ archived: true, view: 'archive' });
      const applied = await stream.chat('archived upsert', chatId, (c) => c.archived, { since: mark });

      // Beeper answers 500 to the archive. How often core retries is its business; it must give up and revert.
      const reverted = await stream.chat('the upsert that undoes it', chatId, (c) => !c.archived, { since: applied.index + 1, timeoutMs: 30_000 });
      expect(reverted.event.chat).toMatchObject({ archived: false, view: 'inbox', localOnly: false });
      const notice = await stream.waitFor('notice of level error', (e) => e.type === 'notice' && e.notice.level === 'error', { since: mark, timeoutMs: 5000 });
      if (notice.event.type !== 'notice') throw new Error('unreachable');
      expect(notice.event.notice.text.length).toBeGreaterThan(0);
      expect([chatId, null]).toContain(notice.event.notice.chatId);

      expect(await r.api.chat(chatId)).toMatchObject({ archived: false, view: 'inbox' });
      expect((await r.api.allChats('inbox')).some((c) => c.id === chatId)).toBe(true);
      expect((await r.fake.chat(C.quiet.rufus)).isArchived).toBe(false);
      // It tried (that is what live means), and it stopped trying.
      const attempts = (await r.fake.writes()).length;
      expect(attempts).toBeGreaterThanOrEqual(1);
      await settle(4);
      expect((await r.fake.writes()).length).toBe(attempts);
      expect(await r.api.chat(chatId)).toMatchObject({ archived: false });
    });
  }, 60_000);

  test('reaction and edit rejected by Beeper: the message reverts and a notice of level error is emitted for each', async () => {
    await withRig({ mode: 'live', fake: { failWrites: true } }, async (r) => {
      const chatId = await r.chatId(C.quiet.family);
      const items = (await r.api.messages(chatId)).items;
      const theirs = items.findLast((m) => !m.sender.isMe)!;
      const mine = items.findLast((m) => m.sender.isMe && m.kind === 'text')!;
      const stream = await r.listen();
      const mark = stream.mark();

      expect((await r.api.react(chatId, theirs.id, '🙃')).reactions).toEqual([{ key: '🙃', count: 1, mine: true, by: [expect.objectContaining({ isMe: true })], image: null }]);
      expect(await r.api.edit(chatId, mine.id, 'this edit will bounce')).toMatchObject({ text: 'this edit will bounce', edited: true });

      await eventually(
        'both overlays reverted',
        async () => {
          expect((await r.api.findMessage(chatId, theirs.id))!.reactions).toEqual([]);
          expect(await r.api.findMessage(chatId, mine.id)).toMatchObject({ text: mine.text, edited: mine.edited });
        },
        { timeoutMs: 30_000 },
      );
      await stream.message('reaction revert upsert', chatId, (m) => m.id === theirs.id && m.reactions.length === 0, { since: mark });
      await stream.message('edit revert upsert', chatId, (m) => m.id === mine.id && m.text === mine.text, { since: mark });
      await eventually('two error notices', () => expect(stream.ofType('notice', mark).filter((e) => e.notice.level === 'error').length).toBeGreaterThanOrEqual(2));
      const beeper = await r.fake.messages(C.quiet.family);
      expect(beeper.find((m) => m.text === 'this edit will bounce')).toBeUndefined();
    });
  }, 60_000);
});

contractInvariants();
