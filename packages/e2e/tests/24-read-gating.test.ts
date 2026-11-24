/**
 * Scenario 24: read gating. CONTRACT §3: "Marking a chat read IS a write (it
 * sends read receipts) and is gated." §5: "A chat becomes read only through an
 * explicit PATCH {unread: false}, which zeroes unreadCount and, in live mode,
 * sends read receipts. PATCH {unread: true} marks unread without changing
 * unreadCount."
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, eventually, settle, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('§3/§5 marking read is a gated write', () => {
  test('dry: opening the thread and PATCH {unread:false} zero unreadCount locally; no read receipt, zero mutating calls; the overlay outlives reconciles', async () => {
    await withRig({}, async (r) => {
      const chatId = await r.chatId(C.quiet.esme);
      expect(await r.api.chat(chatId)).toMatchObject({ unreadCount: 2, unread: true });
      await r.api.messages(chatId);
      expect(await r.api.chat(chatId)).toMatchObject({ unreadCount: 2, unread: true }); // opening alone marks nothing

      const read = await r.api.patchChat(chatId, { unread: false });
      expect(read).toMatchObject({ unreadCount: 0, unread: false, localOnly: true });
      await settle(3);
      expect(await r.api.chat(chatId)).toMatchObject({ unreadCount: 0, unread: false, localOnly: true });
      expect(await r.fake.mutating()).toEqual([]);
      expect((await r.fake.chat(C.quiet.esme)).unreadCount).toBe(2); // Beeper still thinks it is unread

      // And back: mark unread, still local.
      expect(await r.api.patchChat(chatId, { unread: true })).toMatchObject({ unread: true, unreadCount: 0 });
      await settle(2);
      expect(await r.fake.mutating()).toEqual([]);
    });
  });

  test('live: PATCH {unread:false} sends exactly ONE read call for that chat, and Beeper zeroes its count', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.esme);
      await r.api.chat(chatId);
      await r.api.messages(chatId);
      expect(await r.fake.mutating()).toEqual([]);

      expect(await r.api.patchChat(chatId, { unread: false })).toMatchObject({ unreadCount: 0, unread: false });
      await eventually('Beeper received the read', async () => expect((await r.fake.chat(C.quiet.esme)).unreadCount).toBe(0));
      await settle(3);
      expect(await r.fake.writes()).toEqual([`POST /v1/chats/${C.quiet.esme}/read`]);
      expect(await r.api.chat(chatId)).toMatchObject({ unreadCount: 0, unread: false, localOnly: false });
    });
  });

  test('live: PATCH {unread:true} sends exactly ONE unread call and leaves unreadCount alone', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.zadie);
      expect(await r.api.patchChat(chatId, { unread: true })).toMatchObject({ unread: true, unreadCount: 0 });
      await eventually('Beeper received the unread mark', async () => expect((await r.fake.chat(C.quiet.zadie)).isMarkedUnread).toBe(true));
      await settle(3);
      expect(await r.fake.writes()).toEqual([`POST /v1/chats/${C.quiet.zadie}/unread`]);
      expect(await r.api.chat(chatId)).toMatchObject({ unread: true, unreadCount: 0 });
    });
  });

  test('live: a chat marked unread in Beeper elsewhere shows unread:true with unreadCount 0; marking it read clears it with one call', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.marisol);
      // "Elsewhere" = straight at the fake, as another Beeper client would.
      await fetch(`${r.fake.url}/v1/chats/${encodeURIComponent(C.quiet.marisol)}/unread`, {
        method: 'POST',
        headers: { authorization: `Bearer ${r.fake.token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      await r.fake.clearCalls();
      await eventually('core mirrors the unread mark', async () => expect(await r.api.chat(chatId)).toMatchObject({ unread: true, unreadCount: 0 }));
      await r.api.patchChat(chatId, { unread: false });
      await eventually('Beeper cleared the mark', async () => expect((await r.fake.chat(C.quiet.marisol)).isMarkedUnread).toBe(false));
      await settle(2);
      expect(await r.fake.writes()).toEqual([`POST /v1/chats/${C.quiet.marisol}/read`]);
      expect(await r.api.chat(chatId)).toMatchObject({ unread: false, unreadCount: 0 });
    });
  });

  test('live: an inbound message after marking read makes the chat unread again (the read overlay does not swallow it)', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.esme);
      await r.api.patchChat(chatId, { unread: false });
      await eventually('Beeper received the read', async () => expect((await r.fake.chat(C.quiet.esme)).unreadCount).toBe(0));
      await r.fake.inbound({ chatID: C.quiet.esme, text: 'one more thing' });
      await eventually('unread again', async () => expect(await r.api.chat(chatId)).toMatchObject({ unreadCount: 1, unread: true }));
    });
  });

  test('dry: an inbound message after a local-only "read" makes the chat unread again', async () => {
    await withRig({}, async (r) => {
      const chatId = await r.chatId(C.quiet.esme);
      await r.api.patchChat(chatId, { unread: false });
      await r.fake.inbound({ chatID: C.quiet.esme, text: 'one more thing' });
      const chat = await eventually('unread again', async () => {
        const c = await r.api.chat(chatId);
        expect(c.unread).toBe(true);
        expect(c.preview?.text).toBe('one more thing');
        return c;
      });
      // Beeper says 3 (it never saw the read); the user read two of them here. Whether core shows 1 or 3 is not
      // specified (see docs/contract-issues/e2e.md); that it is unread, with a count, is.
      expect(chat.unreadCount).toBeGreaterThanOrEqual(1);
      expect(chat.unreadCount).toBeLessThanOrEqual(3);
      expect(await r.fake.mutating()).toEqual([]);
    });
  });
});

contractInvariants();
