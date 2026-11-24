import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { SEED, type ServerFrame } from '../src/index.ts';
import { sleep, startRig, waitFor, type Rig } from './helpers.ts';

let rig: Rig;
beforeEach(async () => {
  rig = await startRig();
});
afterEach(() => rig.stop());

const C = SEED.chats;

/** Long enough for a frame on loopback to have arrived, used only to assert that NOTHING arrived. */
const QUIET_MS = 120;

describe('WebSocket protocol', () => {
  test('ready first; subscriptions.set is acknowledged; bad payloads get error INVALID_PAYLOAD', async () => {
    const ws = await rig.ws({ subscribe: false });
    expect(ws.frames[0]).toEqual({ type: 'ready', version: 1, chatIDs: [] });

    ws.send({ type: 'subscriptions.set', requestID: 'r1', chatIDs: ['*'] });
    expect(await ws.take((f) => f.type === 'subscriptions.updated')).toEqual({ type: 'subscriptions.updated', requestID: 'r1', chatIDs: ['*'] });

    ws.send({ type: 'subscriptions.set', requestID: 'r2', chatIDs: 'everything' });
    expect(await ws.take((f) => f.type === 'error')).toEqual({ type: 'error', requestID: 'r2', code: 'INVALID_PAYLOAD', message: expect.any(String) });
    ws.send({ type: 'subscriptions.set', requestID: 'r3', chatIDs: [1, 2] });
    expect(await ws.take<Extract<ServerFrame, { type: 'error' }>>((f) => f.type === 'error')).toMatchObject({ requestID: 'r3', code: 'INVALID_PAYLOAD' });
    ws.send('this is not json');
    expect(await ws.take((f) => f.type === 'error')).toMatchObject({ code: 'INVALID_PAYLOAD' });
    ws.send({ type: 'no.such.frame', requestID: 'r4' });
    expect(await ws.take((f) => f.type === 'error')).toMatchObject({ requestID: 'r4', code: 'INVALID_PAYLOAD' });
  });

  test('the upgrade needs the bearer token', async () => {
    await expect(rig.ws({ token: 'wrong' })).rejects.toThrow();
  });

  test('no events before subscribing; specific subscriptions filter by chat', async () => {
    const silent = await rig.ws({ subscribe: false });
    const only = await rig.ws({ subscribe: [C.plain] });
    const all = await rig.ws();
    await rig.control.inbound({ chatID: C.pinned, text: 'not for `only`' });
    await rig.control.inbound({ chatID: C.plain, text: 'for everyone subscribed' });
    await all.event('chat.upserted', C.plain);
    await only.event('chat.upserted', C.plain);
    await sleep(QUIET_MS);
    expect(silent.events()).toEqual([]);
    expect(only.events().map((e) => e.chatID)).toEqual([C.plain, C.plain]);
    expect(all.events().map((e) => e.chatID)).toEqual([C.pinned, C.pinned, C.plain, C.plain]);
  });

  test('seq is per connection, starts at 1 and counts only what that connection received', async () => {
    const a = await rig.ws();
    await rig.control.inbound({ chatID: C.plain, text: 'one' });
    await a.event('chat.upserted', C.plain);
    const b = await rig.ws();
    await rig.control.inbound({ chatID: C.plain, text: 'two' });
    await a.event('chat.upserted', C.plain);
    await b.event('chat.upserted', C.plain);
    expect(a.events().map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(b.events().map((e) => e.seq)).toEqual([1, 2]);
  });

  test('event shapes: message.upserted carries entries; chat.upserted and message.deleted carry ids only', async () => {
    const ws = await rig.ws();
    const msg = await rig.control.inbound({ chatID: C.plain, text: 'shape check' });
    const up = await ws.event('message.upserted', C.plain);
    expect(up).toEqual({ type: 'message.upserted', seq: 1, ts: expect.any(Number), chatID: C.plain, ids: [msg.id], entries: [msg] });
    const chat = await ws.event('chat.upserted', C.plain);
    expect(chat).toEqual({ type: 'chat.upserted', seq: 2, ts: expect.any(Number), chatID: C.plain, ids: [C.plain] });

    await rig.client.messages.delete(msg.id, { chatID: C.plain });
    const del = await ws.event('message.deleted', C.plain);
    expect(del).toEqual({ type: 'message.deleted', seq: 3, ts: expect.any(Number), chatID: C.plain, ids: [msg.id] });
  });

  test('writes through REST emit events: archive, reaction, edit', async () => {
    const ws = await rig.ws();
    await rig.client.chats.archive(C.plain, { archived: true });
    await ws.event('chat.upserted', C.plain);
    const mine = (await rig.client.messages.list(C.plain)).items.find((m) => m.isSender)!;
    await rig.client.chats.messages.reactions.add(mine.id, { chatID: C.plain, reactionKey: '👍' });
    expect((await ws.event('message.upserted', C.plain)).entries![0]!.reactions).toHaveLength(1);
    await rig.client.messages.update(mine.id, { chatID: C.plain, text: 'edited' });
    expect((await ws.event('message.upserted', C.plain)).entries![0]).toMatchObject({ id: mine.id, text: 'edited' });
  });
});

describe('event faults', () => {
  test('dropEvents: state still changes, nothing is emitted; events resume when it is cleared', async () => {
    const ws = await rig.ws();
    await rig.control.config({ dropEvents: true, sendDelayMs: 0 });
    const inbound = await rig.control.inbound({ chatID: C.plain, text: 'you will not hear about this' });
    const sent = await rig.client.messages.send(C.plain, { text: 'nor this' });
    await waitFor('confirmation', async () => (await rig.client.messages.retrieve(sent.pendingMessageID, { chatID: C.plain })).sendStatus?.status === 'SUCCESS');
    await sleep(QUIET_MS);
    expect(ws.events()).toEqual([]);
    const texts = (await rig.client.messages.list(C.plain)).items.map((m) => m.text);
    expect(texts).toContain('you will not hear about this');
    expect(texts).toContain('nor this');
    expect((await rig.client.messages.retrieve(inbound.id, { chatID: C.plain })).id).toBe(inbound.id);

    await rig.control.config({ dropEvents: false });
    await rig.control.inbound({ chatID: C.plain, text: 'back on air' });
    const ev = await ws.event('message.upserted', C.plain);
    expect(ev.seq).toBe(1);
  });

  test('omitEntries: message.upserted carries ids only', async () => {
    const ws = await rig.ws();
    await rig.control.config({ omitEntries: true });
    const msg = await rig.control.inbound({ chatID: C.plain, text: 'fetch me by id' });
    const ev = await ws.event('message.upserted', C.plain);
    expect(ev.ids).toEqual([msg.id]);
    expect('entries' in ev).toBe(false);
    expect(await rig.client.messages.retrieve(msg.id, { chatID: C.plain })).toEqual(msg);
  });

  test('/__control/ws/disconnect drops every socket; a new connection starts again at seq 1', async () => {
    const a = await rig.ws();
    const b = await rig.ws();
    await rig.control.inbound({ chatID: C.plain, text: 'before' });
    await a.event('chat.upserted', C.plain);
    await rig.control.disconnect();
    await waitFor('both sockets closed', () => a.closed && b.closed);
    // Missed while disconnected: there is no replay.
    await rig.control.inbound({ chatID: C.plain, text: 'missed' });
    const c = await rig.ws();
    await rig.control.inbound({ chatID: C.plain, text: 'after' });
    const ev = await c.event('message.upserted', C.plain);
    expect(ev.seq).toBe(1);
    expect(ev.entries![0]!.text).toBe('after');
  });
});
