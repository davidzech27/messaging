import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { sdkPort } from '../src/beeper/sdk.ts';
import { Gate, GateClosedError } from '../src/gate.ts';
import { silentLogger } from '../src/log.ts';
import { makeRig, msgPath, sleep, stopAll, waitFor } from './helpers.ts';

afterEach(stopAll);

function gateDb(mode?: string): Database {
  const sql = new Database(':memory:');
  sql.run('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  if (mode !== undefined) sql.run(`INSERT INTO kv VALUES ('mode', ?)`, [mode]);
  return sql;
}

describe('gate: reading the mode', () => {
  test('first run (nothing stored) is dry; only a stored "live" opens the gate', () => {
    expect(new Gate(gateDb(), false).mode()).toBe('dry');
    expect(new Gate(gateDb('live'), false).isOpen()).toBe(true);
    expect(new Gate(gateDb('dry'), false).isOpen()).toBe(false);
  });

  test('mode unreadable => closed: garbage value, missing table, closed database', () => {
    expect(new Gate(gateDb('LIVE!'), false).isOpen()).toBe(false);
    expect(new Gate(gateDb(''), false).isOpen()).toBe(false);
    const noTable = gateDb('live');
    noTable.run('DROP TABLE kv');
    expect(new Gate(noTable, false).isOpen()).toBe(false);
    const closed = gateDb('live');
    const gate = new Gate(closed, false);
    closed.close();
    expect(gate.mode()).toBe('dry');
  });

  test('BXS_FORCE_DRY pins the gate closed whatever is stored', () => {
    const gate = new Gate(gateDb('live'), true);
    expect(gate.isOpen()).toBe(false);
    expect(gate.locked).toBe(true);
  });
});

describe('gate layer 3: the fetch under the SDK', () => {
  function setup(mode: string) {
    const sql = gateDb(mode);
    const gate = new Gate(sql, false);
    const seen: string[] = [];
    const port = sdkPort({
      baseUrl: 'http://beeper.test',
      token: 't',
      gate,
      log: silentLogger,
      fetch: async (input, init) => {
        seen.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
        return new Response(JSON.stringify({ items: [], hasMore: false, chatID: 'c', pendingMessageID: 'p', success: true }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    return { sql, gate, port, seen };
  }

  test('closed: every write is refused before it reaches the network, reads and the two allowlisted POSTs pass', async () => {
    const { port, seen } = setup('dry');
    const writes = [
      () => port.sendMessage('c', 'hi', null),
      () => port.editMessage('c', 'm', 'x'),
      () => port.deleteMessage('c', 'm', true),
      () => port.addReaction('c', 'm', '👍'),
      () => port.removeReaction('c', 'm', '👍'),
      () => port.archiveChat('c', true),
      () => port.markRead('c', null),
      () => port.markUnread('c'),
      () => port.updateChat('c', { isPinned: true }),
    ];
    for (const write of writes) {
      const err = await write().then(
        () => null,
        (e) => e,
      );
      expect(err?.kind).toBe('gate');
    }
    expect(seen).toEqual([]);

    await port.listChats(null, 10);
    await port.listMessages('c', null);
    await port.focus('c');
    await port.downloadAsset('mxc://x/y');
    expect(seen).toEqual(['GET /v1/chats', 'GET /v1/chats/c/messages', 'POST /v1/focus', 'POST /v1/assets/download']);
  });

  test('the decision is made at the instant of each request', async () => {
    const { sql, port, seen } = setup('live');
    await port.archiveChat('c', true);
    expect(seen).toEqual(['POST /v1/chats/c/archive']);
    sql.run(`UPDATE kv SET value = 'dry' WHERE key = 'mode'`);
    await expect(port.archiveChat('c', false)).rejects.toMatchObject({ kind: 'gate' });
    sql.run('DROP TABLE kv');
    await expect(port.sendMessage('c', 'hi', null)).rejects.toMatchObject({ kind: 'gate' });
    expect(seen).toHaveLength(1);
  });

  test('the allowlist is exact: other POSTs under the same prefixes are refused', async () => {
    const gate = new Gate(gateDb('dry'), false);
    const guarded = gate.guard(async () => new Response('ok'));
    for (const path of ['/v1/focus/x', '/v1/assets/upload', '/v1/assets/download/../../chats/c/messages', '/v1/chats']) {
      await expect(guarded(`http://beeper.test${path}`, { method: 'POST' })).rejects.toBeInstanceOf(GateClosedError);
    }
    for (const method of ['PUT', 'PATCH', 'DELETE']) {
      await expect(guarded('http://beeper.test/v1/focus', { method })).rejects.toBeInstanceOf(GateClosedError);
    }
    expect((await guarded('http://beeper.test/v1/focus', { method: 'POST' })).status).toBe(200);
  });
});

describe('gate layer 1: accepted in dry is terminal', () => {
  test('a dry send ends sent + localOnly and is never sent, even after switching to live', async () => {
    const rig = await makeRig();
    const message = await rig.send('a', 'only here');
    expect(message).toMatchObject({ delivery: 'queued', localOnly: true });
    await waitFor('local send', () => rig.core.store.localMessage(message.id)?.delivery === 'sent');
    expect(rig.core.ops.sendOp(message.id)).toMatchObject({ state: 'local', accepted_mode: 'dry' });

    await rig.live();
    rig.core.outbox.tick();
    await sleep(40);
    rig.core.outbox.tick();
    expect(rig.beeper.writes).toEqual([]);
    expect((await rig.thread('a')).find((m) => m.id === message.id)).toMatchObject({ delivery: 'sent', localOnly: true });
  });

  test('every other dry write is local too, and stays local after switching to live', async () => {
    const rig = await makeRig();
    const [first] = await rig.thread('a');
    const id = first!.id;
    expect((await rig.call('PATCH', '/api/chats/a', { archived: true, unread: true, pinned: true, muted: true, lowPriority: true })).status).toBe(200);
    expect((await rig.call('PUT', `${msgPath('a', id)}/reactions/${encodeURIComponent('👍')}`, {})).status).toBe(200);
    expect((await rig.call('DELETE', msgPath('a', id))).status).toBe(200);
    expect(rig.core.status().dryRun.changes).toBe(7);

    await rig.live();
    rig.core.outbox.tick();
    await sleep(40);
    expect(rig.beeper.writes).toEqual([]);
    expect(await rig.chat('a')).toMatchObject({ archived: true, pinned: true, localOnly: true, view: 'archive' });
    expect(rig.core.status().pending).toEqual({ queued: 0, failed: 0 });
  });
});

describe('gate layer 2: the drainer re-reads the stored mode before each network call', () => {
  test('accepted live, mode flipped in the database behind core: held, not sent, not converted', async () => {
    const rig = await makeRig();
    await rig.live();
    // Hold the drainer back so the flip lands between acceptance and draining.
    rig.core.outbox.timers = false;
    await sleep(5);
    await rig.call('PATCH', '/api/chats/a', { archived: true });
    rig.core.store.sql.run(`UPDATE kv SET value = 'dry' WHERE key = 'mode'`);
    rig.core.outbox.tick();
    await sleep(30);
    expect(rig.beeper.writes).toEqual([]);
    expect(rig.core.status().pending.queued).toBe(1);
    expect((await rig.chat('a')).localOnly).toBe(false);

    // Back to live: it resumes.
    rig.core.store.sql.run(`UPDATE kv SET value = 'live' WHERE key = 'mode'`);
    rig.core.outbox.tick();
    await waitFor('archive sent', () => rig.beeper.writes.length === 1);
    expect(rig.beeper.writes[0]).toMatchObject({ name: 'archiveChat', chatId: 'a', args: [true] });
  });

  test('the mode changing while one op is on the wire stops the next one', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.core.outbox.timers = false;
    await sleep(5);
    await rig.call('PATCH', '/api/chats/a', { pinned: true });
    await rig.call('PATCH', '/api/chats/a', { muted: true });
    rig.beeper.onWrite = () => rig.core.store.sql.run(`UPDATE kv SET value = 'dry' WHERE key = 'mode'`);
    rig.core.outbox.tick();
    await sleep(30);
    rig.core.outbox.tick();
    await sleep(30);
    expect(rig.beeper.writes.map((w) => w.args[0])).toEqual([{ isPinned: true }]);
    expect(rig.core.status().pending.queued).toBe(1);
  });

  test('BXS_FORCE_DRY: PUT /api/mode is 409 mode_locked and writes stay local', async () => {
    const rig = await makeRig({ config: { forceDry: true } });
    const res = await rig.call('PUT', '/api/mode', { mode: 'live' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('mode_locked');
    expect(rig.core.status()).toMatchObject({ mode: 'dry', modeLocked: true });
    const message = await rig.send('a', 'pinned dry');
    expect(message.localOnly).toBe(true);
    await sleep(30);
    expect(rig.beeper.writes).toEqual([]);
  });
});

describe('BXS_LIVE_CHATS: live only in the listed chats', () => {
  test('the fetch under the SDK refuses every write not addressed to a listed chat', async () => {
    const gate = new Gate(gateDb('live'), false, ['me', 'imsg##a/b']);
    const seen: string[] = [];
    const guarded = gate.guard(async (input, init) => {
      seen.push(`${init?.method} ${new URL(String(input)).pathname}`);
      return new Response('ok');
    });
    const refused = [
      ['POST', '/v1/chats/other/messages'],
      ['POST', '/v1/chats/me2/messages'],
      ['POST', '/v1/chats/other/read'],
      ['PATCH', '/v1/chats/other'],
      ['DELETE', '/v1/chats/other/messages/m'],
      ['POST', '/v1/chats/other/messages/me/reactions'],
      ['POST', '/v1/chats'],
      ['POST', '/v1/messages'],
      ['POST', '/v1/chats/%E0%A4%A/messages'],
      ['POST', '/v2/chats/me/messages'],
    ];
    for (const [method, path] of refused) {
      await expect(guarded(`http://beeper.test${path}`, { method })).rejects.toBeInstanceOf(GateClosedError);
    }
    expect(seen).toEqual([]);
    await guarded('http://beeper.test/v1/chats/me/messages', { method: 'POST' });
    await guarded('http://beeper.test/v1/chats/me', { method: 'PATCH' });
    await guarded(`http://beeper.test/v1/chats/${encodeURIComponent('imsg##a/b')}/messages/m`, { method: 'DELETE' });
    await guarded('http://beeper.test/v1/focus', { method: 'POST' });
    expect(seen).toHaveLength(4);
  });

  test('an empty list allows no chat, and dry mode still refuses the listed ones', async () => {
    const none = new Gate(gateDb('live'), false, []).guard(async () => new Response('ok'));
    await expect(none('http://beeper.test/v1/chats/me/messages', { method: 'POST' })).rejects.toBeInstanceOf(GateClosedError);
    const dry = new Gate(gateDb('dry'), false, ['me']).guard(async () => new Response('ok'));
    await expect(dry('http://beeper.test/v1/chats/me/messages', { method: 'POST' })).rejects.toBeInstanceOf(GateClosedError);
  });

  test('in live mode a listed chat sends for real; any other chat behaves as dry and never leaves, even with the list lifted later', async () => {
    const rig = await makeRig({ config: { liveChats: ['a'] } });
    await rig.live();
    expect(rig.core.status()).toMatchObject({ mode: 'live', liveChats: ['a'] });

    const other = await rig.send('b', 'must not leave');
    expect(other).toMatchObject({ localOnly: true });
    expect(rig.core.ops.sendOp(other.id)).toMatchObject({ state: 'local', accepted_mode: 'dry' });
    const [first] = await rig.thread('b');
    expect((await rig.call('PATCH', '/api/chats/b', { unread: true, pinned: true })).status).toBe(200);
    expect((await rig.call('PUT', `${msgPath('b', first!.id)}/reactions/${encodeURIComponent('👍')}`, {})).status).toBe(200);

    const mine = await rig.send('a', 'to myself');
    expect(mine).toMatchObject({ localOnly: false });
    await waitFor('the listed chat to send', () => rig.beeper.writes.some((w) => w.name === 'sendMessage'));
    rig.core.outbox.tick();
    await sleep(40);
    rig.core.outbox.tick();
    expect(rig.beeper.writes.length).toBeGreaterThan(0);
    expect(rig.beeper.writes.filter((w) => w.chatId !== 'a')).toEqual([]);
  });
});
