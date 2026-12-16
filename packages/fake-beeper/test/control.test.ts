import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import BeeperDesktop from '@beeper/desktop-api';
import { DEFAULT_CONFIG, SEED, startFakeBeeper } from '../src/index.ts';
import { rejection, startRig, waitFor, type Rig } from './helpers.ts';

let rig: Rig;
beforeEach(async () => {
  rig = await startRig();
});
afterEach(() => rig.stop());

const C = SEED.chats;

describe('call log', () => {
  test('records every Beeper-surface request, oldest first, with method, decoded path, query and body', async () => {
    await rig.client.info.retrieve();
    await rig.client.chats.list({ limit: 3, accountIDs: ['a', 'b'] });
    await rig.client.chats.update(C.pinned, { isMuted: true });
    const calls = await rig.control.calls();
    expect(calls.map((c) => c.n)).toEqual([1, 2, 3]);
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/v1/info', query: {}, body: null, mutating: false });
    expect(calls[1]).toMatchObject({ method: 'GET', path: '/v1/chats', query: { limit: '3', accountIDs: 'a,b' }, mutating: false });
    expect(calls[2]).toMatchObject({ method: 'PATCH', path: `/v1/chats/${C.pinned}`, body: { isMuted: true }, mutating: true });
    for (const c of calls) expect(Math.abs(c.ts - Date.now())).toBeLessThan(5000);
  });

  test('control requests are not logged; clear empties the log', async () => {
    await rig.control.state();
    await rig.control.inbound({ chatID: C.plain, text: 'hi' });
    await rig.control.config({ sendDelayMs: 1 });
    expect(await rig.control.calls()).toEqual([]);
    await rig.client.accounts.list();
    expect(await rig.control.calls()).toHaveLength(1);
    await rig.control.clearCalls();
    expect(await rig.control.calls()).toEqual([]);
  });

  test('mutating is true for every non-GET request EXCEPT assets/download and focus', async () => {
    await rig.control.config({ sendDelayMs: 0 });
    const chatID = C.plain;
    const mine = (await rig.client.messages.list(chatID)).items.find((m) => m.isSender)!;
    await rig.control.clearCalls();

    // Reads and the two exempt POSTs.
    await rig.client.chats.list();
    await rig.client.chats.retrieve(chatID);
    await rig.client.messages.list(chatID);
    await rig.client.messages.search({ query: 'x' });
    await rig.client.chats.search({ query: 'x' });
    await rig.client.search({ query: 'x' });
    await rig.client.assets.serve({ url: 'mxc://fake/trail-map' });
    await rig.client.assets.download({ url: 'mxc://fake/trail-map' });
    await rig.client.focus({ chatID });
    const ws = await rig.ws();
    ws.close();
    expect(await rig.control.mutating()).toEqual([]);
    expect((await rig.control.calls()).map((c) => `${c.method} ${c.path}`)).toContain('GET /v1/ws');

    // Every write.
    await rig.client.messages.send(chatID, { text: 'a write' });
    await rig.client.messages.update(mine.id, { chatID, text: 'edited' });
    await rig.client.chats.messages.reactions.add(mine.id, { chatID, reactionKey: '👍' });
    await rig.client.chats.messages.reactions.delete('👍', { chatID, messageID: mine.id });
    await rig.client.messages.delete(mine.id, { chatID, forEveryone: true });
    await rig.client.chats.archive(chatID, { archived: true });
    await rig.client.chats.markRead(chatID);
    await rig.client.chats.markUnread(chatID);
    await rig.client.chats.update(chatID, { isPinned: true });
    await rig.client.chats.reminders.create(chatID, { reminder: { remindAt: new Date(Date.now() + 1000).toISOString() } });
    await rig.client.chats.reminders.delete(chatID);
    const p = `/v1/chats/${chatID}`;
    expect((await rig.control.mutating()).map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${p}/messages`,
      `PUT ${p}/messages/${mine.id}`,
      `POST ${p}/messages/${mine.id}/reactions`,
      `DELETE ${p}/messages/${mine.id}/reactions/👍`,
      `DELETE ${p}/messages/${mine.id}`,
      `POST ${p}/archive`,
      `POST ${p}/read`,
      `POST ${p}/unread`,
      `PATCH ${p}`,
      `POST ${p}/reminders`,
      `DELETE ${p}/reminders`,
    ]);
    expect((await rig.control.mutating()).find((c) => c.method === 'DELETE' && c.path.endsWith(mine.id))!.query).toEqual({ forEveryone: 'true' });
  });

  test('rejected writes are logged as mutating too: unauthorized, unknown route, failWrites', async () => {
    const anon = new BeeperDesktop({ baseURL: rig.fake.url, accessToken: 'wrong', maxRetries: 0, logLevel: 'off' });
    await rejection(() => anon.messages.send(C.plain, { text: 'no token' }));
    await fetch(`${rig.fake.url}/v1/chats/start`, { method: 'POST', headers: { authorization: `Bearer ${rig.fake.token}` }, body: '{}' });
    await rig.control.config({ failWrites: true });
    await rejection(() => rig.client.chats.archive(C.plain));
    expect((await rig.control.mutating()).map((c) => c.path)).toEqual([`/v1/chats/${C.plain}/messages`, '/v1/chats/start', `/v1/chats/${C.plain}/archive`]);
    const { messages } = await rig.control.state();
    expect(messages.some((m) => m.text === 'no token')).toBe(false);
  });
});

describe('down', () => {
  test('every Beeper-surface request answers 503 (info included), sockets close, upgrades are refused; control still works', async () => {
    const ws = await rig.ws();
    expect(await rig.control.config({ down: true })).toMatchObject({ down: true });
    await waitFor('socket closed', () => ws.closed);

    for (const call of [() => rig.client.info.retrieve(), () => rig.client.chats.list(), () => rig.client.messages.send(C.plain, { text: 'into the void' })]) {
      const err = await rejection(call);
      expect(err).toBeInstanceOf(BeeperDesktop.InternalServerError);
      expect((err as InstanceType<typeof BeeperDesktop.InternalServerError>).status).toBe(503);
    }
    await expect(rig.ws()).rejects.toThrow();

    // Nothing was sent, but the attempts were seen and logged.
    const state = await rig.control.state();
    expect(state.messages.some((m) => m.text === 'into the void')).toBe(false);
    expect((await rig.control.mutating()).map((c) => c.method)).toEqual(['POST']);

    await rig.control.config({ down: false });
    expect((await rig.client.chats.list({ limit: 1 })).items).toHaveLength(1);
    const again = await rig.ws();
    await rig.control.inbound({ chatID: C.plain, text: 'we are back' });
    await again.event('message.upserted', C.plain);
  });
});

describe('inbound', () => {
  test('stores the message, bumps the chat to the top, raises unreadCount, emits message then chat', async () => {
    const ws = await rig.ws();
    const before = await rig.client.chats.retrieve(C.plain);
    const msg = await rig.control.inbound({ chatID: C.plain, text: 'ping' });
    expect(msg).toMatchObject({ chatID: C.plain, text: 'ping', isSender: false, isUnread: true, senderName: 'Juniper Hale', type: 'TEXT' });
    expect(Math.abs(Date.parse(msg.timestamp) - Date.now())).toBeLessThan(2000);

    const first = await ws.take((f) => f.type === 'message.upserted' || f.type === 'chat.upserted');
    expect(first.type).toBe('message.upserted');
    await ws.event('chat.upserted', C.plain);

    const after = await rig.client.chats.retrieve(C.plain);
    expect(after.unreadCount).toBe(before.unreadCount + 1);
    expect(Date.parse(after.lastActivity!)).toBeGreaterThan(Date.parse(before.lastActivity!));
    const top = (await rig.client.chats.list({ limit: 1 })).items[0]!;
    expect(top.id).toBe(C.plain);
    expect(top.preview?.id).toBe(msg.id);
    expect((await rig.client.messages.list(C.plain)).items[0]).toEqual(msg);
  });

  test('an inbound message to an archived chat unarchives it', async () => {
    expect((await rig.client.chats.retrieve(C.archived)).isArchived).toBe(true);
    await rig.control.inbound({ chatID: C.archived, text: 'long time no see' });
    expect((await rig.client.chats.retrieve(C.archived)).isArchived).toBe(false);

    // Also after archiving through the API, and for a merged chat via a member.
    await rig.client.chats.archive(C.merged, { archived: true });
    expect((await rig.client.chats.retrieve(C.mergedIMessage)).isArchived).toBe(true);
    const msg = await rig.control.inbound({ chatID: C.mergedIMessage, text: 'hello again' });
    expect(msg.chatID).toBe(C.mergedIMessage);
    expect((await rig.client.chats.retrieve(C.mergedIMessage)).isArchived).toBe(false);
    expect((await rig.client.chats.retrieve(C.merged)).isArchived).toBe(false);
    expect((await rig.client.chats.retrieve(C.merged)).unreadCount).toBe(1);
  });

  test('senderID picks the sender in a group; attachment:true adds a servable image', async () => {
    const group = await rig.client.chats.retrieve(C.bigGroup, { maxParticipantCount: -1 });
    const who = group.participants.items.find((p) => p.fullName === 'Percival Snow')!;
    const msg = await rig.control.inbound({ chatID: C.bigGroup, text: 'look at this', senderID: who.id, attachment: true });
    expect(msg).toMatchObject({ senderID: who.id, senderName: 'Percival Snow', type: 'IMAGE' });
    const att = msg.attachments![0]!;
    expect(att).toMatchObject({ type: 'img', mimeType: 'image/png' });
    const res = await rig.client.assets.serve({ url: att.srcURL! });
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
  });

  test('unknown chat → 404; malformed body → 400', async () => {
    const post = (body: unknown) => fetch(`${rig.fake.url}/__control/inbound`, { method: 'POST', body: JSON.stringify(body) });
    expect((await post({ chatID: '!nope:fake', text: 'x' })).status).toBe(404);
    expect((await post({ chatID: C.plain })).status).toBe(400);
  });
});

describe('config and reset', () => {
  test('config merges and returns the whole config; unknown keys and wrong types are 400', async () => {
    expect(await rig.control.config({})).toEqual({ ...DEFAULT_CONFIG });
    expect(await rig.control.config({ sendDelayMs: 5, echoMode: 'pending-then-final' })).toEqual({ ...DEFAULT_CONFIG, sendDelayMs: 5, echoMode: 'pending-then-final' });
    const post = (body: unknown) => fetch(`${rig.fake.url}/__control/config`, { method: 'POST', body: JSON.stringify(body) });
    expect((await post({ nope: true })).status).toBe(400);
    expect((await post({ down: 'yes' })).status).toBe(400);
    expect((await post({ failSends: 'sometimes' })).status).toBe(400);
    expect(await rig.control.config({})).toMatchObject({ sendDelayMs: 5, down: false });
  });

  test('reset reseeds state, clears the log, resets config and closes sockets', async () => {
    const ws = await rig.ws();
    const before = await rig.control.state();
    await rig.control.config({ failWrites: true, sendDelayMs: 1 });
    await rig.control.inbound({ chatID: C.plain, text: 'will be forgotten' });
    await rig.client.messages.send(C.plain, { text: 'so will this' });
    await rig.control.reset();
    await waitFor('socket closed', () => ws.closed);
    expect(await rig.control.calls()).toEqual([]);
    expect(await rig.control.config({})).toEqual({ ...DEFAULT_CONFIG });
    const after = await rig.control.state();
    expect(after.messages.map((m) => m.id)).toEqual(before.messages.map((m) => m.id));
    expect(after.messages.map((m) => m.text)).toEqual(before.messages.map((m) => m.text));

    await rig.control.reset('empty');
    expect(await rig.control.state()).toEqual({ chats: [], messages: [] });
    expect((await rig.client.chats.list()).items).toEqual([]);
    expect((await rig.client.accounts.list()).length).toBeGreaterThan(0);
  });
});

describe('seeds and the programmatic interface', () => {
  test("'default' is deterministic: two fakes agree on ids, texts and relative timestamps", async () => {
    const other = await startFakeBeeper({ port: 0, token: 'another-token', seed: 'default' });
    try {
      expect(other.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(other.token).toBe('another-token');
      expect(other.url).not.toBe(rig.fake.url);
      const a = await rig.control.state();
      const b = (await (await fetch(`${other.url}/__control/state`)).json()) as typeof a;
      expect(b.chats.map((c) => c.id)).toEqual(a.chats.map((c) => c.id));
      expect(b.messages.map((m) => `${m.id} ${m.sortKey} ${m.text ?? ''}`)).toEqual(a.messages.map((m) => `${m.id} ${m.sortKey} ${m.text ?? ''}`));
      // Timestamps are relative to each fake's own start, so they differ by one constant offset.
      const offsets = new Set(a.messages.map((m, i) => Date.parse(b.messages[i]!.timestamp) - Date.parse(m.timestamp)));
      expect(offsets.size).toBe(1);
    } finally {
      await other.stop();
    }
  });

  test("'default' covers what docs/FAKE_BEEPER.md lists", async () => {
    const { chats, messages } = await rig.control.state();
    expect(chats).toHaveLength(SEED.counts.chatsListed);
    expect(messages.length).toBeGreaterThan(1400);
    expect(messages.length).toBeLessThan(1600);
    expect(new Set(chats.map((c) => c.network))).toEqual(new Set(['WhatsApp', 'Signal', 'iMessage', 'Telegram', 'Instagram', 'Slack']));
    expect(chats.filter((c) => c.type === 'group').length).toBeGreaterThan(5);
    expect(chats.filter((c) => c.isReadOnly)).toHaveLength(1);
    expect(chats.filter((c) => c.isMuted)).toHaveLength(1);
    expect(chats.filter((c) => c.isPinned)).toHaveLength(1);
    expect(chats.filter((c) => c.isLowPriority)).toHaveLength(SEED.counts.lowPriority);
    expect(chats.filter((c) => c.isArchived)).toHaveLength(SEED.counts.archived);
    expect(chats.filter((c) => c.unreadCount > 0 && !c.merge)).toHaveLength(SEED.counts.unread);
    expect(chats.filter((c) => c.merge)).toHaveLength(1);
    expect(chats.filter((c) => c.mergedIntoChatID)).toHaveLength(2);
    const noEdit = chats.find((c) => c.id === C.noEditNoReact)!;
    expect(noEdit.capabilities!.edit!).toBeLessThan(1);
    expect(noEdit.capabilities!.reaction!).toBeLessThan(1);

    const perChat = new Map<string, number>();
    for (const m of messages) perChat.set(m.chatID, (perChat.get(m.chatID) ?? 0) + 1);
    expect(perChat.get(C.long)).toBeGreaterThan(200);
    expect([...perChat.values()].filter((n) => n === 1).length).toBeGreaterThanOrEqual(3);
    const groupSenders = new Set(messages.filter((m) => m.chatID === C.bigGroup && !m.isSender).map((m) => m.senderID));
    expect(groupSenders.size).toBe(8);
    // The newest messages are minutes old, the oldest weeks old.
    const newest = Math.max(...messages.map((m) => Date.parse(m.timestamp)));
    expect(Date.now() - newest).toBeLessThan(10 * 60_000);
    expect(Date.now() - newest).toBeGreaterThan(60_000);
    // Two chats tie on lastActivity (the e2e suite needs a tie to check ordering).
    expect(chats.find((c) => c.id === C.singles[2])!.lastActivity).toBe(chats.find((c) => c.id === C.singles[3])!.lastActivity!);
  });

  test("'empty' has accounts and no chats", async () => {
    const empty = await startFakeBeeper({ seed: 'empty' });
    try {
      const client = new BeeperDesktop({ baseURL: empty.url, accessToken: empty.token, maxRetries: 0 });
      expect((await client.chats.list()).items).toEqual([]);
      expect((await client.accounts.list()).length).toBeGreaterThan(0);
    } finally {
      await empty.stop();
    }
  });

  test('stop frees the port and is safe to call twice', async () => {
    const fake = await startFakeBeeper({ port: 0 });
    await fake.stop();
    await fake.stop();
    expect(await rejection(() => fetch(`${fake.url}/v1/info`))).toBeInstanceOf(Error);
  });

  test('CLI prints the listening line, honours its env, and exits on SIGTERM', async () => {
    const probe = await startFakeBeeper({ port: 0 });
    const port = probe.port;
    await probe.stop();
    const proc = Bun.spawn(['bun', join(import.meta.dir, '../src/main.ts')], {
      env: { ...process.env, FAKE_BEEPER_PORT: String(port), FAKE_BEEPER_TOKEN: 'cli-token', FAKE_BEEPER_SEED: 'empty' },
      stdout: 'pipe',
      stderr: 'inherit',
    });
    try {
      const reader = proc.stdout.getReader();
      let out = '';
      while (!out.includes('\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        out += new TextDecoder().decode(value);
      }
      expect(out.trim()).toBe(`fake-beeper listening http://127.0.0.1:${port}`);
      const ok = await fetch(`http://127.0.0.1:${port}/v1/chats`, { headers: { authorization: 'Bearer cli-token' } });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { items: unknown[] }).items).toEqual([]);
    } finally {
      proc.kill('SIGTERM');
      expect(await proc.exited).toBe(0);
    }
  });
});
