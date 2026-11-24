/**
 * Scenario 18: rev and seq. CONTRACT §2: "One global, persisted, strictly
 * increasing counter: seq. Every change core commits to a chat or message
 * stamps that object's rev with a fresh seq and emits one event carrying that
 * seq." Plus the rev rule, which only works if rev never goes backwards and
 * never runs ahead of seq.
 */
import { describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import type { Chat, Message } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, eventually, sendText, settle, uniqueText, useRig, withRig } from '../harness/index.ts';

const rig = useRig(); // dry
const C = SEED.chats;

describe('§2 rev and seq', () => {
  test('every chat change stamps a strictly higher rev, never above status.seq; the event carries that seq', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.zadie);
    const stream = await r.listen();
    let prev: Chat = await r.api.chat(chatId);
    expect(prev.rev).toBeLessThanOrEqual((await r.api.status()).seq);

    const patches = [{ pinned: true }, { muted: true }, { unread: true }, { archived: true }, { archived: false, pinned: false }, { draft: 'x' }, { lowPriority: true }, { lowPriority: false }];
    for (const patch of patches) {
      const mark = stream.mark();
      const next = await r.api.patchChat(chatId, patch);
      expect(next.rev, JSON.stringify(patch)).toBeGreaterThan(prev.rev);
      const status = await r.api.status();
      expect(next.rev).toBeLessThanOrEqual(status.seq);
      // The copy read back is the same object at the same rev.
      expect((await r.api.chat(chatId)).rev).toBe(next.rev);
      const ev = await stream.chat('upsert for this patch', chatId, (c) => c.rev === next.rev, { since: mark });
      expect(ev.event.seq).toBe(next.rev);
      expect(ev.event.chat).toEqual({ ...next, participants: null });
      prev = next;
    }
    stream.close();
  });

  test('every message change stamps a strictly higher rev: queued → sent → reacted → edited → deleted', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const stream = await r.listen();
    const steps: Message[] = [];
    steps.push(await sendText(r, chatId, uniqueText('rev walk')));
    const id = steps[0]!.id;
    steps.push(await awaitDelivery(r, chatId, id, 'sent'));
    steps.push(await r.api.react(chatId, id, '👍'));
    steps.push(await r.api.edit(chatId, id, uniqueText('rev walk, edited')));
    steps.push((await r.api.del(chatId, id))!);
    for (let i = 1; i < steps.length; i++) expect(steps[i]!.rev, `step ${i}`).toBeGreaterThan(steps[i - 1]!.rev);
    expect(steps.at(-1)!.rev).toBeLessThanOrEqual((await r.api.status()).seq);

    // Each of those revs was announced by exactly one event whose seq is that rev.
    await stream.message('the tombstone', chatId, (m) => m.id === id && m.deleted);
    const events = stream.ofType('message.upserted').filter((e) => e.message.id === id);
    for (const e of events) expect(e.seq).toBe(e.message.rev);
    const announced = events.map((e) => e.message.rev);
    expect(new Set(announced).size).toBe(announced.length);
    for (const s of steps) expect(announced).toContain(s.rev);
    stream.close();
  });

  test('page.seq bounds every item\'s rev; status.seq never decreases; every rev seen anywhere is <= the seq read afterwards', async () => {
    const r = await rig();
    let lastSeq = 0;
    for (let i = 0; i < 3; i++) {
      await r.fake.inbound({ chatID: C.quiet.rufus, text: uniqueText('seq traffic') });
      const chats = await r.api.chats({ view: 'inbox', limit: 200 });
      for (const c of chats.items) expect(c.rev).toBeLessThanOrEqual(chats.seq);
      const page = await r.api.messages(await r.chatId(C.quiet.rufus));
      for (const m of page.items) expect(m.rev).toBeLessThanOrEqual(page.seq);
      const seq = (await r.api.status()).seq;
      expect(seq).toBeGreaterThanOrEqual(lastSeq);
      expect(seq).toBeGreaterThanOrEqual(Math.max(chats.seq, page.seq));
      lastSeq = seq;
    }
  });

  test('an inbound message bumps the chat\'s rev and the new message\'s rev is a fresh seq', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.thessaly);
    const before = await r.api.chat(chatId);
    const seqBefore = (await r.api.status()).seq;
    const text = uniqueText('rev inbound');
    await r.fake.inbound({ chatID: C.quiet.thessaly, text });
    const after = await eventually('chat updated', async () => {
      const c = await r.api.chat(chatId);
      expect(c.preview?.text).toBe(text);
      return c;
    });
    expect(after.rev).toBeGreaterThan(before.rev);
    expect(after.rev).toBeGreaterThan(seqBefore);
    const msg = (await r.api.messages(chatId, { limit: 1 })).items[0]!;
    expect(msg.rev).toBeGreaterThan(seqBefore);
  });
});

describe('§2 "persisted" seq, Status.epoch "changes whenever core restarts"', () => {
  test('with a database file: after a restart the epoch is new, seq has not gone backwards, revs are still <= seq, mode and settings survive', async () => {
    const db = join(tmpdir(), `bxs-e2e-${crypto.randomUUID()}.sqlite`);
    try {
      await withRig({ env: { BXS_DB: db } }, async (r) => {
        const chatId = await r.chatId(C.plain);
        const text = uniqueText('before restart');
        const msg = await sendText(r, chatId, text);
        await awaitDelivery(r, chatId, msg.id, 'sent');
        await r.api.patchChat(chatId, { pinned: true, draft: 'kept across restarts' });
        await r.api.settings({ undoSendMs: 1234 });
        await r.api.setMode('live');
        const before = await r.api.status();
        const chatBefore = await r.api.chat(chatId);

        expect(await r.stopCore()).toBe(0);
        await r.startCore();
        const early = await r.api.status();
        expect(early.epoch).not.toBe(before.epoch);
        expect(early.seq).toBeGreaterThanOrEqual(before.seq);
        expect(early.mode).toBe('live');
        expect(early.settings.undoSendMs).toBe(1234);
        await r.synced();

        // The local-only artifacts of the dry session are still there, still local-only, still unsent.
        const chatAfter = await r.api.chat(chatId);
        expect(chatAfter).toMatchObject({ pinned: true, draft: 'kept across restarts', localOnly: true });
        expect(chatAfter.rev).toBeGreaterThanOrEqual(chatBefore.rev);
        expect(chatAfter.rev).toBeLessThanOrEqual((await r.api.status()).seq);
        const row = (await r.api.messages(chatId, { limit: 50 })).items.filter((m) => m.text === text);
        expect(row).toHaveLength(1);
        expect(row[0]).toMatchObject({ id: msg.id, delivery: 'sent', localOnly: true });
        await settle(3);
        expect(await r.fake.mutating()).toEqual([]);

        // New events continue above the old seq.
        const next = await r.api.patchChat(chatId, { muted: true });
        expect(next.rev).toBeGreaterThan(before.seq);
      });
    } finally {
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(db + suffix, { force: true });
    }
  });

  test('with :memory: every start is a fresh, dry core with a new epoch', async () => {
    await withRig({}, async (r) => {
      await r.api.setMode('live');
      const before = await r.api.status();
      await r.stopCore();
      await r.startCore();
      const after = await r.api.status();
      expect(after.epoch).not.toBe(before.epoch);
      expect(after.mode).toBe('dry');
    });
  });
});

contractInvariants();
