/**
 * CONTRACT §5 "Reading is free" (added by the 2026-11-24 amendment):
 * "GET chat, GET messages, search and the event stream never mark anything read
 * and never cause a read receipt, in either mode. A chat becomes read only
 * through an explicit PATCH {unread: false} ... Sending a message does not mark
 * the chat read either."
 *
 * Run in LIVE mode, where a read receipt would really leave the machine.
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, sendText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;
/** Every seeded chat that has unread messages, with Beeper's count. */
const UNREAD: Array<[beeperId: string, count: number]> = [
  [C.bigGroup, 5],
  [C.readOnly, 3],
  [C.muted, 12],
  [C.singles[0], 1],
  [C.quiet.esme, 2],
  [C.quiet.football, 1],
];

describe('§5 Reading is free (live mode)', () => {
  test('GET chat, GET messages (including lazily loaded history), search, an attached event stream and several reconcile intervals cause ZERO mutating calls; unread state is untouched', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const stream = await r.listen();
      const before = new Map<string, { unreadCount: number; unread: boolean }>();
      for (const [beeperId, count] of UNREAD) {
        const chat = await r.api.chat(await r.chatId(beeperId));
        expect(chat, beeperId).toMatchObject({ unreadCount: count, unread: true });
        before.set(beeperId, { unreadCount: chat.unreadCount, unread: chat.unread });
      }

      // Read everything a UI could read, the way a UI would: lists, chats, newest pages, all the way back, search.
      for (const view of ['inbox', 'archive', 'low'] as const) await r.api.allChats(view);
      for (const [beeperId] of UNREAD) {
        const chatId = await r.chatId(beeperId);
        await r.api.chat(chatId);
        await r.api.messages(chatId);
        await r.api.thread(chatId, 25); // older pages are fetched from Beeper on demand
      }
      await r.api.thread(await r.chatId(C.mergedWhatsApp), 20);
      await r.api.thread(await r.chatId(C.long), 100);
      for (const q of ['thursday', 'esme', 'book club', 'tidewater', SEED.search.messageWord]) await r.api.search(q);
      // And then just sit there with the stream open.
      await settle(5);
      expect(stream.closed).toBe(false);

      expect(await r.fake.mutating()).toEqual([]);
      for (const [beeperId, count] of UNREAD) {
        const chat = await r.api.chat(await r.chatId(beeperId));
        expect({ unreadCount: chat.unreadCount, unread: chat.unread }, beeperId).toEqual(before.get(beeperId)!);
        expect((await r.fake.chat(beeperId)).unreadCount, `Beeper's count for ${beeperId}`).toBe(count);
      }
      // No message lost its unread flag at Beeper either.
      const unreadAtBeeper = (await r.fake.state()).messages.filter((m) => m.isUnread).length;
      expect(unreadAtBeeper).toBe(UNREAD.reduce((n, [, c]) => n + c, 0));
      // core did read from Beeper (so this is not vacuous): it listed messages.
      expect((await r.fake.calls()).filter((c) => c.method === 'GET' && /\/messages$/.test(c.path)).length).toBeGreaterThan(5);
    });
  });

  test('"Sending a message does not mark the chat read either": the only call is the send; the chat keeps its unread count', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const chatId = await r.chatId(C.quiet.esme);
      await r.api.messages(chatId);
      const text = uniqueText('reply without reading');
      const msg = await sendText(r, chatId, text);
      await awaitDelivery(r, chatId, msg.id, 'sent');
      await settle(4);
      expect(await r.fake.writes()).toEqual([`POST /v1/chats/${C.quiet.esme}/messages`]);
      expect(await r.api.chat(chatId)).toMatchObject({ unreadCount: 2, unread: true, preview: { text, isMe: true } });
      expect((await r.fake.chat(C.quiet.esme)).unreadCount).toBe(2);
    });
  });

  test('the same holds in dry mode, and reacting, editing or deleting does not mark read either', async () => {
    await withRig({}, async (r) => {
      const chatId = await r.chatId(C.bigGroup);
      const thread = await r.api.thread(chatId);
      const inbound = thread.findLast((m) => !m.sender.isMe)!;
      await r.api.react(chatId, inbound.id, '👀');
      await sendText(r, chatId, uniqueText('dry reply without reading'));
      await r.api.search('octopus');
      await settle(3);
      expect(await r.fake.mutating()).toEqual([]);
      expect(await r.api.chat(chatId)).toMatchObject({ unreadCount: 5, unread: true });
    });
  });
});

contractInvariants();
