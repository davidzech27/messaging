/**
 * Scenario 6: dry, then PUT mode live. CONTRACT §3 "The gate":
 * "Accepted in dry: ... It is never sent, including after a later switch to live."
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, rowsWithText, sendText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('§3 "accepted in dry ... never sent, including after a later switch to live"', () => {
  test('a dry send, a dry send still queued, a dry archive, pin, read, reaction, edit and delete: none reaches Beeper after PUT mode live; all remain, localOnly', async () => {
    await withRig({}, async (r) => {
      expect((await r.api.status()).mode).toBe('dry');
      const plain = await r.chatId(C.plain);
      const rufus = await r.chatId(C.quiet.rufus);
      const esme = await r.chatId(C.quiet.esme);
      const family = await r.chatId(C.quiet.family);

      // Everything below is accepted in dry.
      const sentText = uniqueText('dry, already sent');
      const sent = await sendText(r, plain, sentText);
      await awaitDelivery(r, plain, sent.id, 'sent');
      const queuedText = uniqueText('dry, still queued at the switch');
      const queued = await sendText(r, plain, queuedText, { sendAt: Date.now() + 1500 });
      await r.api.patchChat(rufus, { archived: true, pinned: true });
      await r.api.patchChat(esme, { unread: false });
      const inbound = (await r.api.messages(family)).items.findLast((m) => !m.sender.isMe)!;
      const mine = (await r.api.messages(family)).items.filter((m) => m.sender.isMe && m.kind === 'text').slice(-2);
      expect(mine).toHaveLength(2);
      await r.api.react(family, inbound.id, '👀');
      await r.api.edit(family, mine[0]!.id, 'edited while dry');
      await r.api.del(family, mine[1]!.id);
      const beeperBefore = await r.fake.state();

      // The switch.
      const status = await r.api.setMode('live');
      expect(status.mode).toBe('live');
      expect((await r.api.status()).mode).toBe('live');

      // The queued one reaches its sendAt while live. It was accepted in dry: it finishes locally.
      expect(await awaitDelivery(r, plain, queued.id, 'sent', 5000)).toMatchObject({ localOnly: true });
      await settle(4);

      expect(await r.fake.mutating()).toEqual([]);
      expect(await r.fake.state()).toEqual(beeperBefore);

      // "Its effect stays in the local store, flagged localOnly."
      expect((await rowsWithText(r, plain, sentText))[0]).toMatchObject({ id: sent.id, delivery: 'sent', localOnly: true });
      expect((await rowsWithText(r, plain, queuedText))[0]).toMatchObject({ id: queued.id, delivery: 'sent', localOnly: true });
      expect(await r.api.chat(rufus)).toMatchObject({ archived: true, pinned: true, view: 'archive', localOnly: true });
      expect(await r.api.chat(esme)).toMatchObject({ unreadCount: 0, unread: false, localOnly: true });
      expect(await r.api.findMessage(family, inbound.id)).toMatchObject({ reactions: [{ key: '👀', count: 1, mine: true }], localOnly: true });
      expect(await r.api.findMessage(family, mine[0]!.id)).toMatchObject({ text: 'edited while dry', edited: true, localOnly: true });
      expect(await r.api.findMessage(family, mine[1]!.id)).toMatchObject({ deleted: true, text: '', localOnly: true });
      const after = await r.api.status();
      expect(after.dryRun.messages).toBe(2);
      expect(after.dryRun.changes).toBeGreaterThan(0);
      expect(after.pending).toEqual({ queued: 0, failed: 0 });

      // Live really is live: the next send is the first and only thing Beeper receives.
      const liveText = uniqueText('first live send');
      const live = await sendText(r, plain, liveText);
      expect(await awaitDelivery(r, plain, live.id, 'sent')).toMatchObject({ localOnly: false });
      await settle(2);
      expect((await r.fake.mutating()).map((c) => `${c.method} ${c.path}`)).toEqual([`POST /v1/chats/${C.plain}/messages`]);
      expect((await r.fake.sendCalls())[0]!.body).toMatchObject({ text: liveText });
      expect(await r.fake.delivered(sentText)).toEqual([]);
      expect(await r.fake.delivered(queuedText)).toEqual([]);
    });
  });

  test('back and forth: dry → live → dry → live never releases what dry accepted', async () => {
    await withRig({}, async (r) => {
      const plain = await r.chatId(C.plain);
      const text = uniqueText('dry forever');
      const msg = await sendText(r, plain, text);
      await r.api.patchChat(plain, { muted: true });
      for (const mode of ['live', 'dry', 'live'] as const) {
        expect((await r.api.setMode(mode)).mode).toBe(mode);
        await settle(1);
      }
      await settle(3);
      expect(await r.fake.mutating()).toEqual([]);
      expect(await r.api.findMessage(plain, msg.id)).toMatchObject({ delivery: 'sent', localOnly: true });
      expect(await r.api.chat(plain)).toMatchObject({ muted: true, localOnly: true });
    });
  });
});

contractInvariants();
