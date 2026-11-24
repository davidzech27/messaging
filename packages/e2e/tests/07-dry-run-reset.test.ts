/**
 * Scenario 7: POST /api/dry-run/reset. CONTRACT §3 "Dry-run reset":
 * "removes every local-only message (message.removed), reverts every local-only
 * change (*.upserted), returns Status."
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, rowsWithText, sendText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('§3 Dry-run reset', () => {
  test('removes local-only messages (message.removed), reverts local-only chat and message changes (*.upserted), returns Status', async () => {
    await withRig({}, async (r) => {
      const plain = await r.chatId(C.plain);
      const rufus = await r.chatId(C.quiet.rufus);
      const esme = await r.chatId(C.quiet.esme);
      const family = await r.chatId(C.quiet.family);
      const original = {
        plain: await r.api.chat(plain),
        rufus: await r.api.chat(rufus),
        esme: await r.api.chat(esme),
        thread: (await r.api.messages(family)).items,
      };
      const inbound = original.thread.findLast((m) => !m.sender.isMe)!;
      const [toEdit, toDelete] = original.thread.filter((m) => m.sender.isMe && m.kind === 'text').slice(-2);

      // Local-only artifacts of every kind.
      const sentText = uniqueText('to be discarded (sent)');
      const sent = await sendText(r, plain, sentText);
      await awaitDelivery(r, plain, sent.id, 'sent');
      const queuedText = uniqueText('to be discarded (queued)');
      const queued = await sendText(r, plain, queuedText, { sendAt: Date.now() + 60_000 });
      await r.api.patchChat(rufus, { archived: true, pinned: true, muted: true, lowPriority: true });
      await r.api.patchChat(esme, { unread: false });
      await r.api.patchChat(plain, { unread: true });
      await r.api.react(family, inbound.id, '🎈');
      await r.api.edit(family, toEdit!.id, 'this edit will be reverted');
      await r.api.del(family, toDelete!.id);
      const dirty = await r.api.status();
      expect(dirty.dryRun.messages).toBe(2);
      expect(dirty.dryRun.changes).toBeGreaterThan(0);

      const stream = await r.listen();
      const mark = stream.mark();
      const status = await r.api.dryRunReset();
      expect(status.dryRun).toEqual({ messages: 0, changes: 0 });
      expect(status.mode).toBe('dry');

      // Events: one message.removed per local-only message...
      for (const m of [sent, queued]) {
        const removed = await stream.waitFor(`message.removed for ${m.id}`, (e) => e.type === 'message.removed' && e.messageId === m.id, { since: mark });
        expect(removed.event).toMatchObject({ chatId: plain, messageId: m.id });
      }
      // ...and upserts that undo each change.
      await stream.chat('rufus reverted', rufus, (c) => !c.archived && !c.pinned && !c.muted && !c.lowPriority && c.view === 'inbox' && !c.localOnly, { since: mark });
      await stream.chat('esme unread again', esme, (c) => c.unreadCount === 2 && c.unread && !c.localOnly, { since: mark });
      await stream.chat('plain no longer marked unread', plain, (c) => !c.unread && c.preview?.text === original.plain.preview!.text && !c.localOnly, { since: mark });
      await stream.message('reaction reverted', family, (m) => m.id === inbound.id && m.reactions.length === 0 && !m.localOnly, { since: mark });
      await stream.message('edit reverted', family, (m) => m.id === toEdit!.id && m.text === toEdit!.text && !m.edited && !m.localOnly, { since: mark });
      await stream.message('delete reverted', family, (m) => m.id === toDelete!.id && !m.deleted && m.text === toDelete!.text && !m.localOnly, { since: mark });

      // Reads agree: everything is as Beeper has it. (rev moved on; compare the rest.)
      const sameAs = <T extends { rev: number }>(o: T) => ({ ...o, rev: expect.any(Number) });
      expect(await rowsWithText(r, plain, sentText)).toEqual([]);
      expect(await rowsWithText(r, plain, queuedText)).toEqual([]);
      expect(await r.api.chat(plain)).toEqual(sameAs(original.plain));
      expect(await r.api.chat(rufus)).toEqual(sameAs(original.rufus));
      expect(await r.api.chat(esme)).toEqual(sameAs(original.esme));
      expect((await r.api.messages(family)).items).toEqual(original.thread.map(sameAs));
      expect((await r.api.status()).dryRun).toEqual({ messages: 0, changes: 0 });

      await settle(3);
      expect(await r.fake.mutating()).toEqual([]);
      expect(await r.api.chat(rufus)).toEqual(sameAs(original.rufus));
      expect(await rowsWithText(r, plain, sentText)).toEqual([]);
    });
  });

  test('reset with nothing to discard: 200 Status, zeros, no events about chats or messages', async () => {
    await withRig({}, async (r) => {
      const stream = await r.listen();
      const mark = stream.mark();
      expect((await r.api.dryRunReset()).dryRun).toEqual({ messages: 0, changes: 0 });
      await settle(1);
      const noise = stream.sequenced(mark).filter((f) => ['message.removed', 'message.upserted', 'chat.upserted', 'chat.removed'].includes(f.event.type));
      expect(noise).toEqual([]);
    });
  });

  test('reset in live mode discards the leftovers of an earlier dry session and leaves live data alone', async () => {
    await withRig({}, async (r) => {
      const plain = await r.chatId(C.plain);
      const dryText = uniqueText('leftover from dry');
      const dry = await sendText(r, plain, dryText);
      await awaitDelivery(r, plain, dry.id, 'sent');
      await r.api.setMode('live');
      const liveText = uniqueText('really sent');
      const live = await sendText(r, plain, liveText);
      await awaitDelivery(r, plain, live.id, 'sent');

      expect((await r.api.dryRunReset()).dryRun).toEqual({ messages: 0, changes: 0 });
      expect(await rowsWithText(r, plain, dryText)).toEqual([]);
      expect((await rowsWithText(r, plain, liveText)).map((m) => m.id)).toEqual([live.id]);
      expect(await r.fake.delivered(liveText)).toHaveLength(1);
      expect(await r.fake.delivered(dryText)).toEqual([]);
    });
  });
});

contractInvariants();
