/** Core's real Beeper adapter (the SDK, behind the gate) against the fake Beeper over HTTP: contacts and starting a chat. */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { startFakeBeeper, type FakeBeeper } from '../src/index.ts';
import type { BeeperPort } from '../../core/src/beeper/port.ts';
import { BeeperError } from '../../core/src/beeper/port.ts';
import { sdkPort } from '../../core/src/beeper/sdk.ts';
import { openDb } from '../../core/src/db.ts';
import { Gate } from '../../core/src/gate.ts';
import { silentLogger } from '../../core/src/log.ts';

let fake: FakeBeeper;
let gate: Gate;
let port: BeeperPort;
const writes = async (): Promise<Array<{ method: string; path: string }>> =>
  ((await (await fetch(`${fake.url}/__control/calls?mutating=1`)).json()) as { calls: Array<{ method: string; path: string }> }).calls;

beforeAll(async () => {
  fake = await startFakeBeeper({ port: 0, token: 'test-token', seed: 'default' });
  gate = new Gate(openDb(':memory:').sql, false);
  port = sdkPort({ baseUrl: fake.url, token: fake.token, gate, log: silentLogger });
});
afterAll(() => fake.stop());

describe('the SDK adapter: contacts and a new chat', () => {
  test('accounts are listed, and an account finds its contacts: a read, so it passes a closed gate', async () => {
    expect(gate.mode()).toBe('dry');
    const accounts = await port.listAccounts();
    expect(accounts.length).toBeGreaterThan(1);
    expect(accounts.every((a) => typeof a.accountID === 'string' && typeof a.network === 'string')).toBe(true);
    const found = await port.searchContacts(accounts[0]!.accountID, 'zofia');
    expect(found.map((u) => [u.id, u.fullName, u.phoneNumber])).toEqual([[`@zofia.kellerman:${accounts[0]!.accountID}`, 'Zofia Kellerman', '+14155550142']]);
    expect((await port.searchContacts(accounts[0]!.accountID, 'nobody home'))[0]?.cannotMessage).toBe(true);
    expect(await writes()).toEqual([]);
  });

  test('dry: starting a chat is refused by the gate, and nothing reaches Beeper', async () => {
    const account = (await port.listAccounts())[0]!.accountID;
    const err = await port.createChat(account, [`@zofia.kellerman:${account}`]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(BeeperError);
    expect((err as BeeperError).kind).toBe('gate');
    expect(await writes()).toEqual([]);
  });

  test('live: one person is a one-to-one chat, the same one when asked again; more are a group', async () => {
    gate.setMode('live');
    const account = (await port.listAccounts())[0]!.accountID;
    const zofia = `@zofia.kellerman:${account}`;
    const chat = await port.createChat(account, [zofia]);
    expect([chat.type, chat.accountID, chat.title]).toEqual(['single', account, 'Zofia Kellerman']);
    expect(chat.participants?.items?.map((u) => [u.id, u.isSelf === true]).sort()).toContainEqual([zofia, false]);
    expect((await port.getChat(chat.id))?.id).toBe(chat.id);
    expect((await port.createChat(account, [zofia])).id).toBe(chat.id);
    const group = await port.createChat(account, [zofia, `@wren.adler:${account}`]);
    expect([group.type, group.id !== chat.id, group.participants?.items?.length]).toEqual(['group', true, 3]);
    expect((await writes()).map((c) => `${c.method} ${c.path}`)).toEqual(['POST /v1/chats', 'POST /v1/chats', 'POST /v1/chats']);
    const refused = await port.createChat(account, [`@nobody.home:${account}`]).then(
      () => null,
      (e: unknown) => e,
    );
    expect((refused as BeeperError).status).toBe(400);
    gate.setMode('dry');
  });

  test('live kept to a list of chats: the guarded fetch refuses a new chat, which is on no list, and a lookup still passes', async () => {
    const listed = new Gate(openDb(':memory:').sql, false, ['!some-chat:fake']);
    listed.setMode('live');
    const only = sdkPort({ baseUrl: fake.url, token: fake.token, gate: listed, log: silentLogger });
    const account = (await only.listAccounts())[0]!.accountID;
    const before = (await writes()).length;
    expect((await only.searchContacts(account, 'wren adler')).length).toBe(1);
    const err = await only.createChat(account, [`@wren.adler:${account}`]).then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as BeeperError).kind).toBe('gate');
    expect((await writes()).length).toBe(before);
  });
});
