/**
 * Scenario 5: dry-run for every other write. CONTRACT §3 ("every write ...
 * follows the same path", the gate), §2 "Read-your-writes", §5 (Beeper-backed
 * flags, read state), §4 (edit, delete, reactions). Snooze was removed from the
 * contract by the 2026-11-24 amendment, so it is not here.
 *
 * Each write is applied to its own chat, checked at once (read-your-writes),
 * then all of them are checked again after three reconcile intervals, by which
 * time a core that let the mirrored Beeper state win would have lost them.
 */
import { describe, expect, test } from 'bun:test';
import type { Chat, ChatPatch, Message } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, settle, useRig, withRig } from '../harness/index.ts';

const rig = useRig();
const C = SEED.chats;

/** Re-checks to run after the reconcile intervals have passed. */
const later: Array<{ what: string; check: () => Promise<void> }> = [];

/** PATCH a chat; assert the response, an immediate GET and the list copy; queue the same assertion for later. */
async function patchAndVerify(beeperChatId: string, patch: ChatPatch, expected: Partial<Chat>, what: string): Promise<Chat> {
  const r = await rig();
  const chatId = await r.chatId(beeperChatId);
  const before = await r.api.chat(chatId);
  const res = await r.api.patchChat(chatId, patch);
  expect(res, `${what}: PATCH response`).toMatchObject(expected);
  expect(res.id).toBe(chatId);
  expect(res.rev).toBeGreaterThan(before.rev);
  const check = async () => {
    const got = await r.api.chat(chatId);
    expect(got, `${what}: GET chat`).toMatchObject(expected);
    const listed = (await r.api.allChats(got.view)).find((c) => c.id === chatId);
    expect(listed, `${what}: listed under view ${got.view}`).toMatchObject(expected);
  };
  await check();
  later.push({ what, check });
  return res;
}

async function verifyMessage(chatId: string, messageId: string, expected: Partial<Message>, what: string): Promise<void> {
  const r = await rig();
  const check = async () => {
    const got = await r.api.findMessage(chatId, messageId);
    expect(got, `${what}: message in thread`).toMatchObject(expected);
  };
  await check();
  later.push({ what, check });
}

describe('§3 dry-run writes: read-your-writes, local only', () => {
  test('ChatPatch.archived: view "archive", localOnly', async () => {
    const chat = await patchAndVerify(C.quiet.rufus, { archived: true }, { archived: true, view: 'archive', localOnly: true }, 'archive');
    const r = await rig();
    expect((await r.api.allChats('inbox')).some((c) => c.id === chat.id)).toBe(false);
  });

  test('§5 "PATCH {unread: true} marks unread without changing unreadCount"', async () => {
    await patchAndVerify(C.quiet.thessaly, { unread: true }, { unread: true, unreadCount: 0, localOnly: true }, 'mark unread');
  });

  test('§5 "explicit PATCH {unread: false} ... zeroes unreadCount"', async () => {
    const r = await rig();
    expect((await r.api.chat(await r.chatId(C.quiet.esme))).unreadCount).toBe(2);
    await patchAndVerify(C.quiet.esme, { unread: false }, { unread: false, unreadCount: 0, localOnly: true }, 'mark read');
  });

  test('ChatPatch.pinned', async () => {
    await patchAndVerify(C.quiet.zadie, { pinned: true }, { pinned: true, view: 'inbox', localOnly: true }, 'pin');
  });

  test('ChatPatch.muted', async () => {
    await patchAndVerify(C.quiet.marisol, { muted: true }, { muted: true, view: 'inbox', localOnly: true }, 'mute');
  });

  test('ChatPatch.lowPriority: view "low"', async () => {
    await patchAndVerify(C.quiet.landlord, { lowPriority: true }, { lowPriority: true, view: 'low', localOnly: true }, 'low priority');
  });

  test('ChatPatch: several keys at once, "omitted keys are untouched"', async () => {
    const r = await rig();
    const before = await r.api.chat(await r.chatId(C.quiet.leopold));
    await patchAndVerify(C.quiet.leopold, { pinned: true, muted: true }, { pinned: true, muted: true, archived: before.archived, lowPriority: before.lowPriority, unreadCount: before.unreadCount, title: before.title }, 'pin + mute');
  });

  test('§4 Reactions: PUT adds the user\'s reaction (idempotent), returns the Message', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.climbing);
    const target = (await r.api.messages(chatId)).items.findLast((m) => !m.sender.isMe)!;
    const res = await r.api.react(chatId, target.id, '🔥');
    expect(res).toMatchObject({ id: target.id, reactions: [{ key: '🔥', count: 1, mine: true }], localOnly: true });
    expect(res.rev).toBeGreaterThan(target.rev);
    const again = await r.api.react(chatId, target.id, '🔥');
    expect(again.reactions).toEqual([{ key: '🔥', count: 1, mine: true, by: [], image: null }]);
    await verifyMessage(chatId, target.id, { reactions: [{ key: '🔥', count: 1, mine: true, by: [], image: null }], localOnly: true }, 'react add');
  });

  test('§4 Reactions: DELETE removes the user\'s reaction (idempotent), others\' reactions stay', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.bigGroup);
    const target = (await r.api.thread(chatId)).find((m) => m.text === 'Which book are we reading next month?')!;
    expect(target.reactions.find((x) => x.key === '👍')).toMatchObject({ key: '👍', count: 3, mine: true });
    const res = await r.api.unreact(chatId, target.id, '👍');
    const expected = [
      { key: '👍', count: 2, mine: false },
      { key: '❤️', count: 1, mine: false },
    ];
    const sorted = (m: Message) => m.reactions.map(({ key, count, mine }) => ({ key, count, mine })).sort((a, b) => a.key.localeCompare(b.key));
    expect(sorted(res)).toEqual([...expected].sort((a, b) => a.key.localeCompare(b.key)));
    expect(res.localOnly).toBe(true);
    expect(sorted(await r.api.unreact(chatId, target.id, '👍'))).toEqual(sorted(res));
    const check = async () => expect(sorted((await r.api.thread(chatId)).find((m) => m.id === target.id)!)).toEqual(sorted(res));
    await check();
    later.push({ what: 'react remove', check });
  });

  test('§4 Edit: own message, new text, edited:true', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.family);
    const mine = (await r.api.messages(chatId)).items.findLast((m) => m.sender.isMe && m.kind === 'text')!;
    const res = await r.api.edit(chatId, mine.id, 'edited in dry-run');
    expect(res).toMatchObject({ id: mine.id, text: 'edited in dry-run', edited: true, localOnly: true, delivery: 'sent' });
    // What it said before is kept: Beeper gives only the current wording, so core remembers.
    expect(res.history).toEqual([...mine.history, mine.text]);
    expect(res.sortKey).toBe(mine.sortKey);
    await verifyMessage(chatId, mine.id, { text: 'edited in dry-run', edited: true, localOnly: true }, 'edit');
  });

  test('§4 Delete of a sent message: 200 + tombstone (deleted:true, text "", attachments [])', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.design);
    const mine = (await r.api.messages(chatId)).items.findLast((m) => m.sender.isMe)!;
    const res = await r.api.del(chatId, mine.id);
    expect(res).toMatchObject({ id: mine.id, deleted: true, text: '', attachments: [], localOnly: true });
    await verifyMessage(chatId, mine.id, { deleted: true, text: '', attachments: [], localOnly: true }, 'delete own');
  });

  test('§4 Delete of an inbound message ("otherwise for-me"): 200 + tombstone', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.neighbours);
    const theirs = (await r.api.messages(chatId)).items.findLast((m) => !m.sender.isMe)!;
    const res = await r.api.del(chatId, theirs.id);
    expect(res).toMatchObject({ id: theirs.id, deleted: true, text: '', attachments: [] });
    await verifyMessage(chatId, theirs.id, { deleted: true, text: '' }, 'delete inbound');
  });

  test('§3 the effects survive three reconcile intervals, Beeper never changed, and calls?mutating=1 is EMPTY', async () => {
    const r = await rig();
    expect(later.length).toBeGreaterThanOrEqual(11);
    const beeperBefore = await r.fake.state();
    await settle(3);
    for (const { what, check } of later) {
      try {
        await check();
      } catch (err) {
        if (err instanceof Error) err.message = `after 3 reconcile intervals, "${what}" no longer holds:\n${err.message}`;
        throw err;
      }
    }
    expect(await r.fake.mutating()).toEqual([]);
    // Beeper's own state is untouched: same chats, same flags, same messages.
    const beeperAfter = await r.fake.state();
    expect(beeperAfter).toEqual(beeperBefore);
    // And core knows these are local-only artifacts.
    const status = await r.api.status();
    expect(status.mode).toBe('dry');
    expect(status.dryRun.changes).toBeGreaterThan(0);
    expect(status.pending).toEqual({ queued: 0, failed: 0 });
  });
});

describe('§5 Draft: "stored by core, local only, never sent to Beeper, not gated"', () => {
  test('ChatPatch.draft: set, read back, "\'\' and null both clear"', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.fennimore);
    expect((await r.api.patchChat(chatId, { draft: 'half a thought' })).draft).toBe('half a thought');
    expect((await r.api.chat(chatId)).draft).toBe('half a thought');
    expect((await r.api.allChats('inbox')).find((c) => c.id === chatId)!.draft).toBe('half a thought');
    expect((await r.api.patchChat(chatId, { draft: '' })).draft).toBeNull();
    expect((await r.api.patchChat(chatId, { draft: 'again' })).draft).toBe('again');
    expect((await r.api.patchChat(chatId, { draft: null })).draft).toBeNull();
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('a draft typed in LIVE mode is stored and survives reconciles, yet Beeper sees no write', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.fennimore);
      expect((await r.api.patchChat(chatId, { draft: 'typed while live' })).draft).toBe('typed while live');
      await settle(2);
      expect((await r.api.chat(chatId)).draft).toBe('typed while live');
      expect(await r.fake.mutating()).toEqual([]);
      expect((await r.fake.chat(C.quiet.fennimore)).draft ?? null).toBeNull();
    });
  });
});

contractInvariants();
