import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import BeeperDesktop from '@beeper/desktop-api';
import { SEED, type Config } from '../src/index.ts';
import { rejection, sleep, startRig, waitFor, type Rig } from './helpers.ts';

let rig: Rig;
beforeEach(async () => {
  rig = await startRig();
});
afterEach(() => rig.stop());

const C = SEED.chats;
const chatID = C.plain;

const listed = async (id: string) => (await rig.client.messages.list(id)).items;

describe('send', () => {
  test("default ('final-only'): pending id at once, nothing listed until confirmed, then one final message", async () => {
    await rig.control.config({ sendDelayMs: 200 });
    const ws = await rig.ws();
    const t0 = Date.now();
    const res = await rig.client.messages.send(chatID, { text: 'hello from the test' });
    expect(Date.now() - t0).toBeLessThan(150);
    expect(res.chatID).toBe(chatID);
    expect(res.pendingMessageID).toBeString();

    // While pending: retrievable by pending id, not listed, no event yet.
    const pending = await rig.client.messages.retrieve(res.pendingMessageID, { chatID });
    expect(pending.id).toBe(res.pendingMessageID);
    expect(pending.sendStatus?.status).toBe('PENDING');
    expect((await listed(chatID)).some((m) => m.text === 'hello from the test')).toBe(false);
    expect(ws.events()).toEqual([]);

    const ev = await ws.event('message.upserted', chatID);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
    const final = ev.entries![0]!;
    expect(ev.ids).toEqual([final.id]);
    expect(final.id).not.toBe(res.pendingMessageID);
    expect(final).toMatchObject({ text: 'hello from the test', isSender: true, chatID, sendStatus: { status: 'SUCCESS' } });
    await ws.event('chat.upserted', chatID);
    // Exactly one message event for this send.
    expect(ws.events().filter((e) => e.type === 'message.upserted')).toHaveLength(1);

    // GET message resolves BOTH ids to the final message.
    expect(await rig.client.messages.retrieve(res.pendingMessageID, { chatID })).toEqual(final);
    expect(await rig.client.messages.retrieve(final.id, { chatID })).toEqual(final);
    const after = await listed(chatID);
    expect(after[0]).toEqual(final);
    expect(after.filter((m) => m.text === 'hello from the test')).toHaveLength(1);

    const chat = (await rig.client.chats.list({ limit: 1 })).items[0]!;
    expect(chat.id).toBe(chatID);
    expect(chat.preview?.id).toBe(final.id);
  });

  test("'pending-then-final': echo under the pending id first, then the final id replaces it", async () => {
    await rig.control.config({ echoMode: 'pending-then-final', sendDelayMs: 200 });
    const ws = await rig.ws();
    const res = await rig.client.messages.send(chatID, { text: 'two-step echo' });

    const first = await ws.event('message.upserted', chatID);
    expect(first.ids).toEqual([res.pendingMessageID]);
    expect(first.entries![0]!.sendStatus?.status).toBe('PENDING');
    const whilePending = await listed(chatID);
    expect(whilePending[0]!.id).toBe(res.pendingMessageID);

    const second = await ws.event('message.upserted', chatID);
    const final = second.entries![0]!;
    expect(final.id).not.toBe(res.pendingMessageID);
    expect(final.sendStatus?.status).toBe('SUCCESS');
    expect(final.sortKey > first.entries![0]!.sortKey).toBe(true);

    // The pending id is gone from the list; there is exactly one copy.
    const after = await listed(chatID);
    expect(after.filter((m) => m.text === 'two-step echo').map((m) => m.id)).toEqual([final.id]);
    expect(await rig.client.messages.retrieve(res.pendingMessageID, { chatID })).toEqual(final);
  });

  const order: Array<Pick<Config, 'echoMode' | 'eventBeforeResponse'>> = [
    { echoMode: 'final-only', eventBeforeResponse: true },
    { echoMode: 'pending-then-final', eventBeforeResponse: true },
    { echoMode: 'final-only', eventBeforeResponse: false },
    { echoMode: 'pending-then-final', eventBeforeResponse: false },
  ];
  for (const cfg of order) {
    test(`eventBeforeResponse=${cfg.eventBeforeResponse} with ${cfg.echoMode}: echo ${cfg.eventBeforeResponse ? 'precedes' : 'follows'} the POST response`, async () => {
      await rig.control.config({ ...cfg, sendDelayMs: 80 });
      const ws = await rig.ws();
      let eventsAtResponse = -1;
      const res = await rig.client.messages.send(chatID, { text: 'ordering' }).then((r) => {
        eventsAtResponse = ws.events().filter((e) => e.type === 'message.upserted').length;
        return r;
      });
      if (cfg.eventBeforeResponse) expect(eventsAtResponse).toBe(1);
      else if (cfg.echoMode === 'final-only') expect(eventsAtResponse).toBe(0);

      const expectedEvents = cfg.echoMode === 'final-only' ? 1 : 2;
      await waitFor('all echo events', () => ws.events().filter((e) => e.type === 'message.upserted').length === expectedEvents);
      const first = ws.events().find((e) => e.type === 'message.upserted')!;
      if (cfg.echoMode === 'final-only') expect(first.ids).not.toEqual([res.pendingMessageID]);
      else expect(first.ids).toEqual([res.pendingMessageID]);
      const final = await rig.client.messages.retrieve(res.pendingMessageID, { chatID });
      expect(final.sendStatus?.status).toBe('SUCCESS');
      expect((await listed(chatID)).filter((m) => m.text === 'ordering')).toHaveLength(1);
    });
  }

  test('replyToMessageID becomes linkedMessageID', async () => {
    await rig.control.config({ sendDelayMs: 0 });
    const target = (await listed(chatID))[0]!;
    const res = await rig.client.messages.send(chatID, { text: 'a reply', replyToMessageID: target.id });
    const final = await waitFor('confirmation', async () => {
      const m = await rig.client.messages.retrieve(res.pendingMessageID, { chatID });
      return m.sendStatus?.status === 'SUCCESS' ? m : null;
    });
    expect(final.linkedMessageID).toBe(target.id);
  });

  test('validation: empty text 400, read-only chat 403, unknown chat 404', async () => {
    expect(await rejection(() => rig.client.messages.send(chatID, { text: '   ' }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
    expect(await rejection(() => rig.client.messages.send(chatID, {}))).toBeInstanceOf(BeeperDesktop.BadRequestError);
    expect(await rejection(() => rig.client.messages.send(C.readOnly, { text: 'hi' }))).toBeInstanceOf(BeeperDesktop.PermissionDeniedError);
    expect(await rejection(() => rig.client.messages.send('!nope:fake', { text: 'hi' }))).toBeInstanceOf(BeeperDesktop.NotFoundError);
  });

  test('a pending message cannot be deleted; a pending id is never accepted by delete', async () => {
    await rig.control.config({ sendDelayMs: 150 });
    const res = await rig.client.messages.send(chatID, { text: 'cannot delete yet' });
    expect(await rejection(() => rig.client.messages.delete(res.pendingMessageID, { chatID, forEveryone: true }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
    const final = await waitFor('confirmation', async () => {
      const m = await rig.client.messages.retrieve(res.pendingMessageID, { chatID });
      return m.sendStatus?.status === 'SUCCESS' ? m : null;
    });
    expect(await rejection(() => rig.client.messages.delete(res.pendingMessageID, { chatID, forEveryone: true }))).toBeInstanceOf(BeeperDesktop.BadRequestError);
    await rig.client.messages.delete(final.id, { chatID, forEveryone: true });
    expect((await rig.client.messages.retrieve(final.id, { chatID })).isDeleted).toBe(true);
  });
});

describe('merged chat routing', () => {
  test('the merged chat lists no messages; members carry mergedIntoChatID', async () => {
    const merged = await rig.client.chats.retrieve(C.merged);
    expect(merged.merge?.chatIDs).toEqual([C.mergedWhatsApp, C.mergedIMessage]);
    expect((await rig.client.messages.list(C.merged)).items).toEqual([]);
    for (const id of merged.merge!.chatIDs) expect((await rig.client.chats.retrieve(id)).mergedIntoChatID).toBe(C.merged);
    // Both members have messages, interleaved in time.
    const { messages } = await rig.control.state();
    const timeline = messages.filter((m) => m.chatID === C.mergedWhatsApp || m.chatID === C.mergedIMessage).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    let switches = 0;
    for (let i = 1; i < timeline.length; i++) if (timeline[i]!.chatID !== timeline[i - 1]!.chatID) switches++;
    expect(switches).toBeGreaterThan(5);
  });

  test('a send to the merged id goes to the most recently active member', async () => {
    await rig.control.config({ sendDelayMs: 0 });
    const members = await Promise.all([C.mergedWhatsApp, C.mergedIMessage].map((id) => rig.client.chats.retrieve(id)));
    const mostRecent = members.sort((a, b) => Date.parse(b.lastActivity!) - Date.parse(a.lastActivity!))[0]!;
    const res = await rig.client.messages.send(C.merged, { text: 'to whichever is most recent' });
    expect(res.chatID).toBe(mostRecent.id);
    // The pending id resolves through the merged id as well as through the member id.
    const final = await waitFor('confirmation', async () => {
      const m = await rig.client.messages.retrieve(res.pendingMessageID, { chatID: C.merged });
      return m.sendStatus?.status === 'SUCCESS' ? m : null;
    });
    expect(final.chatID).toBe(mostRecent.id);
    expect((await listed(mostRecent.id))[0]!.id).toBe(final.id);
    expect((await listed(C.merged))).toEqual([]);
    const merged = (await rig.client.chats.list({ limit: 5 })).items.find((c) => c.id === C.merged)!;
    expect(merged.preview?.id).toBe(final.id);
  });

  test('after the other member becomes the most recent, sends follow it', async () => {
    await rig.control.config({ sendDelayMs: 0 });
    const first = (await rig.client.messages.send(C.merged, { text: 'one' })).chatID;
    const other = first === C.mergedWhatsApp ? C.mergedIMessage : C.mergedWhatsApp;
    await sleep(5);
    await rig.control.inbound({ chatID: other, text: 'I switched apps' });
    expect((await rig.client.messages.send(C.merged, { text: 'two' })).chatID).toBe(other);
  });
});

describe('failure modes', () => {
  for (const mode of ['retriable', 'permanent'] as const) {
    test(`failSends '${mode}': the POST is accepted, then the message fails under its pending id and is never listed`, async () => {
      await rig.control.config({ failSends: mode, sendDelayMs: 50 });
      const ws = await rig.ws();
      const res = await rig.client.messages.send(chatID, { text: 'doomed' });
      const ev = await ws.event('message.upserted', chatID);
      const expected = mode === 'retriable' ? 'FAIL_RETRIABLE' : 'FAIL_PERMANENT';
      expect(ev.ids).toEqual([res.pendingMessageID]);
      expect(ev.entries![0]!.sendStatus?.status).toBe(expected);
      const failed = await rig.client.messages.retrieve(res.pendingMessageID, { chatID });
      expect(failed.id).toBe(res.pendingMessageID);
      expect(failed.sendStatus).toMatchObject({ status: expected, message: expect.any(String), reason: expect.any(String) });
      expect((await listed(chatID)).some((m) => m.text === 'doomed')).toBe(false);

      // Clearing the fault only affects later sends.
      await rig.control.config({ failSends: 'none' });
      const retry = await rig.client.messages.send(chatID, { text: 'doomed' });
      await waitFor('confirmation', async () => (await rig.client.messages.retrieve(retry.pendingMessageID, { chatID })).sendStatus?.status === 'SUCCESS');
      expect((await listed(chatID)).filter((m) => m.text === 'doomed')).toHaveLength(1);
      expect((await rig.client.messages.retrieve(res.pendingMessageID, { chatID })).sendStatus?.status).toBe(expected);
    });
  }

  test("failSends with 'pending-then-final': the pending echo is withdrawn from the list on failure", async () => {
    await rig.control.config({ failSends: 'permanent', echoMode: 'pending-then-final', sendDelayMs: 120 });
    const res = await rig.client.messages.send(chatID, { text: 'briefly visible' });
    expect((await listed(chatID))[0]!.id).toBe(res.pendingMessageID);
    await waitFor('failure', async () => (await rig.client.messages.retrieve(res.pendingMessageID, { chatID })).sendStatus?.status === 'FAIL_PERMANENT');
    expect((await listed(chatID)).some((m) => m.text === 'briefly visible')).toBe(false);
  });

  test('failWrites: every non-send write answers 500 and changes nothing; sends and reads still work', async () => {
    await rig.control.config({ failWrites: true, sendDelayMs: 0 });
    const target = (await listed(chatID)).find((m) => m.isSender)!;
    const writes: Array<() => Promise<unknown>> = [
      () => rig.client.chats.archive(chatID, { archived: true }),
      () => rig.client.chats.update(chatID, { isPinned: true }),
      () => rig.client.chats.markRead(chatID),
      () => rig.client.chats.markUnread(chatID),
      () => rig.client.chats.reminders.create(chatID, { reminder: { remindAt: new Date(Date.now() + 1000).toISOString() } }),
      () => rig.client.chats.reminders.delete(chatID),
      () => rig.client.messages.update(target.id, { chatID, text: 'nope' }),
      () => rig.client.messages.delete(target.id, { chatID, forEveryone: true }),
      () => rig.client.chats.messages.reactions.add(target.id, { chatID, reactionKey: '👍' }),
      () => rig.client.chats.messages.reactions.delete('👍', { chatID, messageID: target.id }),
    ];
    for (const w of writes) {
      const err = await rejection(w);
      expect(err).toBeInstanceOf(BeeperDesktop.InternalServerError);
    }
    const chat = await rig.client.chats.retrieve(chatID);
    expect(chat).toMatchObject({ isArchived: false, isPinned: false, isMarkedUnread: false });
    expect(await rig.client.messages.retrieve(target.id, { chatID })).toEqual(target);
    // Not affected: send, focus, asset download.
    expect((await rig.client.messages.send(chatID, { text: 'still works' })).pendingMessageID).toBeString();
    expect(await rig.client.focus()).toEqual({ success: true });

    await rig.control.config({ failWrites: false });
    await rig.client.chats.archive(chatID, { archived: true });
    expect((await rig.client.chats.retrieve(chatID)).isArchived).toBe(true);
  });
});
