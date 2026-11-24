/**
 * Scenario 14: lost events. BEEPER_NOTES: "An event is a hint. No entries?
 * Fetch by id." / "Events can be lost." / "There is no replay after reconnect"
 * / "Reconcile over REST on every (re)connect and on a timer".
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, eventually, RECONCILE_MS, rowsWithText, sendText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;
/** "Within a few reconcile intervals." */
const FEW_RECONCILES = { timeoutMs: 8 * RECONCILE_MS };

describe('Beeper events are hints, not truth', () => {
  test('dropEvents: with no WebSocket events at all, an inbound message still appears within a few reconcile intervals, once', async () => {
    await withRig({ fake: { dropEvents: true } }, async (r) => {
      const chatId = await r.chatId(C.quiet.zadie);
      const before = await r.api.chat(chatId);
      const stream = await r.listen();
      const mark = stream.mark();
      const text = uniqueText('nobody announced me');
      await r.fake.inbound({ chatID: C.quiet.zadie, text });
      // Wait on core's own stream ONLY: no GET from the test may be what makes core look at Beeper.
      const m = await stream.message('upsert found by the timed reconcile', chatId, (x) => x.text === text, { since: mark, ...FEW_RECONCILES });
      const c = await stream.chat('chat upsert', chatId, (x) => x.preview?.text === text, { since: mark, ...FEW_RECONCILES });
      expect(m.index).toBeLessThan(c.index);
      expect(c.event.chat).toMatchObject({ preview: { text, isMe: false }, unreadCount: before.unreadCount + 1, unread: true });

      expect(await rowsWithText(r, chatId, text)).toHaveLength(1);
      expect((await r.api.chats({ view: 'inbox', limit: 1 })).items[0]!.id).toBe(chatId);
      await settle(3);
      expect(await rowsWithText(r, chatId, text)).toHaveLength(1);
      expect(stream.ofType('message.upserted', mark).filter((e) => e.message.text === text && e.message.id !== m.event.message.id)).toEqual([]);
    });
  });

  test('dropEvents: an inbound message to an archived chat still brings it back to the inbox', async () => {
    await withRig({ fake: { dropEvents: true } }, async (r) => {
      const chatId = await r.chatId(C.archived);
      const stream = await r.listen();
      const text = uniqueText('silent wake up');
      await r.fake.inbound({ chatID: C.archived, text });
      const back = await stream.chat('back in the inbox', chatId, (c) => c.view === 'inbox' && c.preview?.text === text, FEW_RECONCILES);
      expect(back.event.chat).toMatchObject({ archived: false, unread: true });
      expect(await r.api.chat(chatId)).toMatchObject({ view: 'inbox', archived: false, preview: { text } });
    });
  });

  test('dropEvents: a live send is still confirmed (by asking for the pending id), one call, one row', async () => {
    await withRig({ mode: 'live', fake: { dropEvents: true, sendDelayMs: 100 } }, async (r) => {
      const chatId = await r.chatId(C.plain);
      const text = uniqueText('unannounced echo');
      const msg = await sendText(r, chatId, text);
      await awaitDelivery(r, chatId, msg.id, 'sent', 8000);
      await settle(4);
      expect(await r.fake.sendCalls()).toHaveLength(1);
      expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
    });
  });

  test('omitEntries: events carry ids only, yet messages arrive complete (text, sender, attachment)', async () => {
    await withRig({ fake: { omitEntries: true } }, async (r) => {
      const chatId = await r.chatId(C.quiet.climbing);
      const stream = await r.listen();
      const who = (await r.fake.chat(C.quiet.climbing)).participants.items.find((p) => p.fullName === 'Odalys Ferreira')!;
      const text = uniqueText('ids only');
      const beeper = await r.fake.inbound({ chatID: C.quiet.climbing, text, senderID: who.id, attachment: true });
      const m = await stream.message('the complete message', chatId, (x) => x.text === text, FEW_RECONCILES);
      expect(m.event.message).toMatchObject({ text, kind: 'media', ts: Date.parse(beeper.timestamp), sender: { name: 'Odalys Ferreira', isMe: false }, delivery: null });
      expect(m.event.message.attachments).toHaveLength(1);
      expect(m.event.message.attachments[0]).toMatchObject({ kind: 'image', mime: 'image/png' });
      await settle(2);
      expect(await rowsWithText(r, chatId, text)).toHaveLength(1);
    });
  });

  test('omitEntries: a live send in both echo modes still ends as one row', async () => {
    for (const echoMode of ['final-only', 'pending-then-final'] as const) {
      await withRig({ mode: 'live', fake: { omitEntries: true, echoMode, sendDelayMs: 150 } }, async (r) => {
        const chatId = await r.chatId(C.plain);
        const text = uniqueText(`ids only, ${echoMode}`);
        const msg = await sendText(r, chatId, text);
        await awaitDelivery(r, chatId, msg.id, 'sent', 8000);
        await settle(4);
        expect(await r.fake.sendCalls()).toHaveLength(1);
        expect((await rowsWithText(r, chatId, text)).map((m) => m.id)).toEqual([msg.id]);
      });
    }
  });

  test('after /__control/ws/disconnect core reconnects and catches up on what it missed', async () => {
    await withRig({}, async (r) => {
      const chatId = await r.chatId(C.quiet.zadie);
      const stream = await r.listen();
      await eventually('live stream up', async () => expect((await r.api.status()).beeper.live).toBe(true));
      const upgradesBefore = (await r.fake.calls()).filter((c) => c.path === '/v1/ws').length;
      expect(upgradesBefore).toBeGreaterThanOrEqual(1);

      // Cut the socket and, in the same breath, deliver a message nobody will announce again.
      await r.fake.disconnectSockets();
      const missed = uniqueText('sent during the gap');
      await r.fake.inbound({ chatID: C.quiet.zadie, text: missed });

      await eventually('core reconnected', async () => {
        expect((await r.fake.calls()).filter((c) => c.path === '/v1/ws').length).toBeGreaterThan(upgradesBefore);
        expect((await r.api.status()).beeper).toMatchObject({ state: 'connected', live: true });
      }, { timeoutMs: 10_000 });
      await stream.message('caught up on the missed message', chatId, (m) => m.text === missed, FEW_RECONCILES);

      // And the new connection delivers events again.
      const after = uniqueText('sent after reconnect');
      await r.fake.inbound({ chatID: C.quiet.zadie, text: after });
      await stream.message('new events flow', chatId, (m) => m.text === after, FEW_RECONCILES);
      expect(await rowsWithText(r, chatId, missed)).toHaveLength(1);
      expect(await rowsWithText(r, chatId, after)).toHaveLength(1);
      const tail = (await r.api.messages(chatId, { limit: 2 })).items.map((m) => m.text);
      expect(tail).toEqual([missed, after]);
    });
  });
});

contractInvariants();
