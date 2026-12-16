import { afterEach, describe, expect, test } from 'bun:test';
import { localMessageId } from '@bxs/contract';
import { BeeperError } from '../src/beeper/port.ts';
import { ME, makeRig, msgPath, ofType, sleep, stopAll, waitFor } from './helpers.ts';

afterEach(stopAll);

const delivery = (rig: Awaited<ReturnType<typeof makeRig>>, id: string) => rig.core.store.localMessage(id)?.delivery;

describe('send', () => {
  test('live: 201 queued, then sending, then sent; exactly one POST', async () => {
    const rig = await makeRig();
    await rig.live();
    const clientId = 'client-0001';
    const res = await rig.call('POST', '/api/chats/a/messages', { clientId, text: 'hi there' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: localMessageId(clientId), chatId: 'a', delivery: 'queued', localOnly: false, text: 'hi there' });
    await waitFor('sent', () => delivery(rig, res.body.id) === 'sent');
    expect(rig.beeper.writes.map((w) => w.name)).toEqual(['sendMessage']);
    const steps = ofType(rig.events, 'message.upserted').filter((e) => e.message.id === res.body.id).map((e) => e.message.delivery);
    expect(steps).toEqual(['queued', 'sending', 'sent']);
  });

  test('idempotent by clientId: the second POST answers 200 with the same message and sends nothing more', async () => {
    const rig = await makeRig();
    await rig.live();
    const body = { clientId: 'client-0002', text: 'once' };
    const first = await rig.call('POST', '/api/chats/a/messages', body);
    const again = await rig.call('POST', '/api/chats/a/messages', body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body.id).toBe(first.body.id);
    await waitFor('sent', () => delivery(rig, first.body.id) === 'sent');
    const third = await rig.call('POST', '/api/chats/b/messages', { ...body, text: 'different' });
    expect(third.status).toBe(200);
    expect(third.body).toMatchObject({ chatId: 'a', text: 'once', delivery: 'sent' });
    await sleep(30);
    expect(rig.beeper.writes.filter((w) => w.name === 'sendMessage')).toHaveLength(1);
    expect((await rig.thread('a')).filter((m) => m.text === 'once')).toHaveLength(1);
  });

  test('validation: 400 for bad clientId / empty / oversized text, 404 unknown chat, 422 read-only chat', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addChat('ro', { isReadOnly: true });
      },
    });
    const post = (chat: string, body: unknown) => rig.call('POST', `/api/chats/${chat}/messages`, body);
    expect((await post('a', { clientId: 'short', text: 'x' })).status).toBe(400);
    expect((await post('a', { clientId: 'has spaces in it', text: 'x' })).status).toBe(400);
    expect((await post('a', { clientId: 'client-0003', text: '   ' })).status).toBe(400);
    expect((await post('a', { clientId: 'client-0003', text: 'x'.repeat(20_001) })).status).toBe(400);
    expect((await post('nope', { clientId: 'client-0003', text: 'x' })).status).toBe(404);
    const ro = await post('ro', { clientId: 'client-0003', text: 'x' });
    expect([ro.status, ro.body.error.code]).toEqual([422, 'unsupported']);
  });

  test('undo-send: DELETE while queued is 204 + message.removed, and nothing is ever sent', async () => {
    const rig = await makeRig({ undoSendMs: 300 });
    await rig.live();
    const message = await rig.send('a', 'oops');
    expect(message.delivery).toBe('queued');
    expect(message.sendAt).toBeGreaterThan(Date.now() + 200);
    const res = await rig.call('DELETE', msgPath('a', message.id));
    expect(res.status).toBe(204);
    expect(ofType(rig.events, 'message.removed').at(-1)).toMatchObject({ chatId: 'a', messageId: message.id });
    rig.clock.offset += 1000;
    rig.core.outbox.tick();
    await sleep(40);
    expect(rig.beeper.writes).toEqual([]);
    expect((await rig.thread('a')).some((m) => m.id === message.id)).toBe(false);
    expect(rig.core.status().pending.queued).toBe(0);
    // The clientId stays spent: a stale retry of the POST must not resurrect the message.
    const replay = await rig.call('POST', '/api/chats/a/messages', { clientId: message.id.slice('local:'.length), text: 'oops' });
    expect(replay.status).toBe(409);
  });

  test('undo window holds in dry mode too: queued until sendAt, then sent and localOnly', async () => {
    const rig = await makeRig({ undoSendMs: 5000 });
    const message = await rig.send('a', 'dry later');
    rig.core.outbox.tick();
    expect(delivery(rig, message.id)).toBe('queued');
    rig.clock.offset += 4000;
    rig.core.outbox.tick();
    expect(delivery(rig, message.id)).toBe('queued');
    rig.clock.offset += 1100;
    rig.core.outbox.tick();
    expect((await rig.thread('a')).find((m) => m.id === message.id)).toMatchObject({ delivery: 'sent', localOnly: true, sendAt: null });
    expect(rig.beeper.writes).toEqual([]);
  });

  test('DELETE while sending is 409; editing a queued message changes what is sent', async () => {
    const rig = await makeRig({ undoSendMs: 200 });
    await rig.live();
    const message = await rig.send('a', 'frist');
    const edited = await rig.call('PATCH', msgPath('a', message.id), { text: 'first' });
    expect(edited.body).toMatchObject({ text: 'first', edited: false, delivery: 'queued' });
    rig.beeper.sendDelayMs = 150;
    rig.clock.offset += 300;
    rig.core.outbox.tick();
    await waitFor('sending', () => delivery(rig, message.id) === 'sending');
    expect((await rig.call('DELETE', msgPath('a', message.id))).status).toBe(409);
    await waitFor('sent', () => delivery(rig, message.id) === 'sent');
    expect(rig.beeper.writes[0]?.args[0]).toBe('first');
  });

  test('expiry: held past BXS_SEND_EXPIRY_MS => failed "expired, not sent", never sent late', async () => {
    const rig = await makeRig({ config: { sendExpiryMs: 60_000 } });
    await rig.live();
    rig.beeper.down = true;
    rig.core.sync.failure(new BeeperError('http', 'down', 503));
    const message = await rig.send('a', 'too late');
    rig.core.outbox.tick();
    await sleep(20);
    expect(delivery(rig, message.id)).toBe('queued');
    expect(rig.core.status().pending.queued).toBe(1);

    rig.clock.offset += 61_000;
    rig.core.outbox.tick();
    expect((await rig.thread('a')).find((m) => m.id === message.id)).toMatchObject({ delivery: 'failed', error: 'expired, not sent' });
    expect(rig.core.status().pending).toEqual({ queued: 0, failed: 1 });

    rig.beeper.down = false;
    await rig.core.sync.probe();
    rig.core.outbox.tick();
    await sleep(40);
    expect(rig.beeper.writes).toEqual([]);
  });

  test('expiry also applies when the mode was switched to dry; other ops expire and revert with a notice', async () => {
    const rig = await makeRig({ config: { sendExpiryMs: 60_000 } });
    await rig.live();
    rig.core.outbox.timers = false;
    await sleep(5);
    await rig.call('PATCH', '/api/chats/a', { archived: true });
    await rig.call('PUT', '/api/mode', { mode: 'dry' });
    expect((await rig.chat('a')).archived).toBe(true);
    rig.clock.offset += 61_000;
    rig.core.outbox.tick();
    expect((await rig.chat('a')).archived).toBe(false);
    expect(ofType(rig.events, 'notice').at(-1)?.notice).toMatchObject({ level: 'error', chatId: 'a' });
    await rig.live();
    rig.core.outbox.tick();
    await sleep(30);
    expect(rig.beeper.writes).toEqual([]);
  });

  test('retriable network failure: at most 3 attempts, then failed; retry puts it back to queued', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.beeper.failSends = 'retriable';
    const message = await rig.send('a', 'unlucky');
    await waitFor('failed', () => delivery(rig, message.id) === 'failed', 4000);
    expect(rig.beeper.writes.filter((w) => w.name === 'sendMessage')).toHaveLength(3);
    const failed = (await rig.thread('a')).filter((m) => m.text === 'unlucky');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ id: message.id, delivery: 'failed', error: 'network said no' });

    rig.beeper.failSends = 'none';
    const retried = await rig.call('POST', `${msgPath('a', message.id)}/retry`, {});
    expect(retried.body).toMatchObject({ delivery: 'queued', error: null });
    await waitFor('sent', () => delivery(rig, message.id) === 'sent');
    expect((await rig.thread('a')).filter((m) => m.text === 'unlucky')).toHaveLength(1);
    expect((await rig.call('POST', `${msgPath('a', message.id)}/retry`, {})).status).toBe(409);
  });

  test('permanent failure: one attempt, failed with the reason, no second row for the failed network copy', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.beeper.failSends = 'permanent';
    const message = await rig.send('a', 'rejected');
    await waitFor('failed', () => delivery(rig, message.id) === 'failed');
    await sleep(30);
    expect(rig.beeper.writes).toHaveLength(1);
    expect((await rig.thread('a')).filter((m) => m.text === 'rejected').map((m) => m.id)).toEqual([message.id]);
    // Discarding a failed message is a hard removal.
    expect((await rig.call('DELETE', msgPath('a', message.id))).status).toBe(204);
  });

  test('Beeper down: the write stays queued without burning attempts, and goes out on recovery', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.beeper.down = true;
    const message = await rig.send('a', 'patience');
    await waitFor('down noticed', () => rig.core.sync.beeper.state === 'down');
    expect(delivery(rig, message.id)).toBe('queued');
    rig.beeper.down = false;
    await rig.core.sync.probe();
    await waitFor('sent', () => delivery(rig, message.id) === 'sent');
    expect((await rig.thread('a')).filter((m) => m.text === 'patience')).toHaveLength(1);
  });
});

describe('non-send writes', () => {
  test('live archive: effect at once, one call to Beeper, overlay retired when the mirror shows it', async () => {
    const rig = await makeRig();
    await rig.live();
    const res = await rig.call('PATCH', '/api/chats/a', { archived: true });
    expect(res.body).toMatchObject({ archived: true, view: 'archive', localOnly: false });
    await waitFor('archive call', () => rig.beeper.writes.length === 1);
    await waitFor('overlay retired', () => rig.core.ops.chatOverlays('a').length === 0);
    expect(await rig.chat('a')).toMatchObject({ archived: true, view: 'archive' });
  });

  test('permanent failure: the overlay is reverted (undoing upsert) and a notice of level error is emitted', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.beeper.failWrites = new BeeperError('http', 'bridge exploded', 500);
    const res = await rig.call('PATCH', '/api/chats/a', { pinned: true });
    expect(res.body.pinned).toBe(true);
    await waitFor('notice', () => ofType(rig.events, 'notice').length > 0);
    const notice = ofType(rig.events, 'notice')[0]!;
    expect(notice.notice).toMatchObject({ level: 'error', chatId: 'a' });
    expect(notice.notice.text).toContain('bridge exploded');
    const upserts = ofType(rig.events, 'chat.upserted').filter((e) => e.chat.id === 'a').map((e) => e.chat.pinned);
    expect(upserts.slice(-2)).toEqual([true, false]);
    expect((await rig.chat('a')).pinned).toBe(false);
  });

  test('undo before it left: archive then unarchive sends nothing at all', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.core.outbox.timers = false;
    await sleep(5);
    await rig.call('PATCH', '/api/chats/a', { archived: true });
    const back = await rig.call('PATCH', '/api/chats/a', { archived: false });
    expect(back.body).toMatchObject({ archived: false, view: 'inbox' });
    rig.core.outbox.tick();
    await sleep(30);
    expect(rig.beeper.writes).toEqual([]);
    expect(rig.core.status().pending.queued).toBe(0);
  });

  test('PATCH chat rejects unknown keys (snoozedUntil included) and wrong types with 400', async () => {
    const rig = await makeRig();
    for (const body of [{ snoozedUntil: Date.now() + 1000 }, { archived: 'yes' }, { pinned: true, nonsense: 1 }, { draft: 5 }]) {
      const res = await rig.call('PATCH', '/api/chats/a', body);
      expect([res.status, res.body.error.code]).toEqual([400, 'bad_request']);
    }
    expect((await rig.chat('a')).pinned).toBe(false);
    expect((await rig.call('PATCH', '/api/chats/zzz', {})).status).toBe(404);
  });
});

describe('DELETE of a sent own message (the UI\'s undo)', () => {
  async function sentMessage(live: boolean) {
    const rig = await makeRig();
    if (live) await rig.live();
    const message = await rig.send('a', 'take it back');
    await waitFor('sent', () => delivery(rig, message.id) === 'sent');
    return { rig, message };
  }

  test('live: tombstone at once, exactly one Beeper delete with forEveryone=true against the bound network id', async () => {
    const { rig, message } = await sentMessage(true);
    const remoteId = rig.core.store.localMessage(message.id)?.remote_id;
    expect(remoteId).toBeTruthy();
    const res = await rig.call('DELETE', msgPath('a', message.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: message.id, deleted: true, text: '', attachments: [], localOnly: false });
    // Answered from the local store: Beeper has not been asked yet.
    expect(rig.beeper.writes.filter((w) => w.name === 'deleteMessage')).toEqual([]);
    await waitFor('delete call', () => rig.beeper.writes.some((w) => w.name === 'deleteMessage'));
    // Idempotent: a second DELETE changes nothing and sends nothing.
    expect((await rig.call('DELETE', msgPath('a', message.id))).body.deleted).toBe(true);
    await sleep(60);
    const deletes = rig.beeper.writes.filter((w) => w.name === 'deleteMessage');
    expect(deletes).toEqual([{ name: 'deleteMessage', chatId: 'a', args: [remoteId, true] }]);
    await waitFor('overlay retired', () => rig.core.ops.messageOverlays('a', message.id).length === 0);
    const rows = (await rig.thread('a')).filter((m) => m.id === message.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ deleted: true, text: '' });
  });

  test('dry: the tombstone is local only; nothing reaches Beeper, not even after switching to live', async () => {
    const { rig, message } = await sentMessage(false);
    const res = await rig.call('DELETE', msgPath('a', message.id));
    expect(res.body).toMatchObject({ deleted: true, localOnly: true });
    await rig.live();
    rig.core.outbox.tick();
    await sleep(40);
    expect(rig.beeper.writes).toEqual([]);
  });

  test('dry delete of a message that really is on the network: local tombstone, reverted by dry-run reset', async () => {
    const rig = await makeRig();
    const [inbound] = await rig.thread('a');
    const res = await rig.call('DELETE', msgPath('a', inbound!.id));
    expect(res.body).toMatchObject({ deleted: true, localOnly: true });
    expect(rig.core.status().dryRun).toEqual({ messages: 0, changes: 1 });
    await rig.call('POST', '/api/dry-run/reset', {});
    expect((await rig.thread('a'))[0]).toMatchObject({ deleted: false, localOnly: false, text: 'hello from a' });
    expect(rig.beeper.writes).toEqual([]);
  });

  test('an inbound message is deleted for the user only (forEveryone=false)', async () => {
    const rig = await makeRig();
    await rig.live();
    const [inbound] = await rig.thread('a');
    await rig.call('DELETE', msgPath('a', inbound!.id));
    await waitFor('delete call', () => rig.beeper.writes.length === 1);
    expect(rig.beeper.writes[0]).toEqual({ name: 'deleteMessage', chatId: 'a', args: [inbound!.id, false] });
  });
});

describe('dry-run reset', () => {
  test('removes local-only messages (message.removed) and reverts local-only changes; held live ops survive', async () => {
    const rig = await makeRig();
    const message = await rig.send('a', 'dry one');
    await rig.call('PATCH', '/api/chats/b', { archived: true });
    await waitFor('local send', () => delivery(rig, message.id) === 'sent');
    expect(rig.core.status().dryRun).toEqual({ messages: 1, changes: 1 });
    const res = await rig.call('POST', '/api/dry-run/reset', {});
    expect(res.body.dryRun).toEqual({ messages: 0, changes: 0 });
    expect(ofType(rig.events, 'message.removed').at(-1)).toMatchObject({ chatId: 'a', messageId: message.id });
    expect(await rig.chat('b')).toMatchObject({ archived: false, localOnly: false });
    expect((await rig.thread('a')).map((m) => m.text)).toEqual(['hello from a']);
    expect(rig.beeper.writes).toEqual([]);
  });
});

describe('unsend has a window on some networks', () => {
  test('iMessage: two minutes, though Beeper reports no capabilities there; a network that states one is believed; none known is no limit', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('im', { network: 'iMessage' });
        b.addChat('li', { network: 'LinkedIn', capabilities: { delete: 2, deleteMaxAge: 3600 } });
        b.addChat('free', { network: 'Slack' });
        for (const id of ['im', 'li', 'free']) {
          b.addMessage(id, 'mine', { isSender: true, senderID: ME, timestamp: new Date(Date.now() - 60_000).toISOString() });
          b.addMessage(id, 'theirs', { timestamp: new Date(Date.now() - 60_000).toISOString() });
        }
      },
    });
    await rig.live();
    expect((await rig.chat('im')).can.deleteWithin).toBe(120_000);
    expect((await rig.chat('li')).can.deleteWithin).toBe(3_600_000);
    expect((await rig.chat('free')).can.deleteWithin).toBeNull();
    const mine = async (id: string) => (await rig.thread(id)).find((m) => m.sender.isMe)!;

    // A minute old: inside every window.
    expect((await rig.call('DELETE', msgPath('li', (await mine('li')).id))).status).toBe(200);
    // Three minutes old: too late on iMessage, and nothing is asked of Beeper.
    await rig.ready();
    rig.clock.offset = 2 * 60_000;
    const before = rig.beeper.writes.length;
    const late = await rig.call('DELETE', msgPath('im', (await mine('im')).id));
    expect(late.status).toBe(422);
    expect(late.body.error.message).toContain('within 2 minutes');
    expect((await mine('im')).deleted).toBe(false);
    await rig.ready();
    expect(rig.beeper.writes.length).toBe(before);
    // Someone else's message is only removed for the user, which has no window; nor has a network that states none.
    const theirs = (await rig.thread('im')).find((m) => !m.sender.isMe)!;
    expect((await rig.call('DELETE', msgPath('im', theirs.id))).status).toBe(200);
    rig.clock.offset = 400 * 24 * 3_600_000;
    expect((await rig.call('DELETE', msgPath('free', (await mine('free')).id))).status).toBe(200);
  });
});
