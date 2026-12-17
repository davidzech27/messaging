import { afterEach, describe, expect, test } from 'bun:test';
import type { ContactsResponse, NewChatResponse } from '@bxs/contract';
import { BeeperError } from '../src/beeper/port.ts';
import { type StubBeeper, makeRig, stopAll, waitFor } from './helpers.ts';

afterEach(stopAll);

const world = (beeper: StubBeeper): void => {
  beeper.accounts = [
    { accountID: 'wa', network: 'WhatsApp', status: 'connected', user: { id: '@me:wa', isSelf: true } },
    { accountID: 'sig', network: 'Signal', status: 'connected', user: { id: '@me:sig', isSelf: true } },
    { accountID: 'off', network: 'Telegram', status: 'disconnected', user: { id: '@me:off', isSelf: true } },
  ];
  beeper.contacts.set('wa', [
    { id: '@ada:wa', fullName: 'Ada Lovelace', phoneNumber: '+15550001' },
    { id: '@adam:wa', fullName: 'Adam Blocked', cannotMessage: true },
    { id: '@me:wa', fullName: 'Ada Myself', isSelf: true },
  ]);
  beeper.contacts.set('sig', [{ id: '@ada:sig', fullName: 'Ada Lovelace', username: 'ada.l' }]);
  beeper.contacts.set('off', [{ id: '@ada:off', fullName: 'Ada Offline' }]);
  // A chat already held with Ada on WhatsApp, and none on Signal.
  beeper.addChat('held', { accountID: 'wa', network: 'WhatsApp', participants: { items: [{ id: '@me:wa', isSelf: true }, { id: '@ada:wa', fullName: 'Ada Lovelace' }], total: 2, hasMore: false } });
  beeper.addMessage('held', 'hello');
};

describe('contacts: who a chat can be started with', () => {
  test('each connected account is asked; yourself and those who cannot be messaged are left out; a held chat is named', async () => {
    const rig = await makeRig({ seed: world });
    const res = await rig.call('GET', '/api/contacts?q=ada');
    expect(res.status).toBe(200);
    expect((res.body as ContactsResponse).contacts).toEqual([
      { account: 'wa', id: '@ada:wa', name: 'Ada Lovelace', network: 'WhatsApp', handle: '+15550001', chatId: 'held' },
      { account: 'sig', id: '@ada:sig', name: 'Ada Lovelace', network: 'Signal', handle: 'ada.l', chatId: null },
    ]);
    expect(rig.beeper.reads.filter((r) => r.startsWith('searchContacts')).sort()).toEqual(['searchContacts sig ada', 'searchContacts wa ada']);
  });

  test('too few letters ask nobody; looking people up writes nothing; Beeper down finds nobody', async () => {
    const rig = await makeRig({ seed: world });
    expect(((await rig.call('GET', '/api/contacts?q=a')).body as ContactsResponse).contacts).toEqual([]);
    expect(((await rig.call('GET', '/api/contacts')).body as ContactsResponse).contacts).toEqual([]);
    expect(rig.beeper.reads.some((r) => r.startsWith('searchContacts'))).toBe(false);
    await rig.call('GET', '/api/contacts?q=ada');
    expect(rig.beeper.writes).toEqual([]);
    rig.beeper.down = true;
    const res = await rig.call('GET', '/api/contacts?q=lovelace');
    expect([res.status, (res.body as ContactsResponse).contacts]).toEqual([200, []]);
  });
});

describe('a new chat, made with its first message', () => {
  const ada = { account: 'sig', id: '@ada:sig' };

  test('dry mode refuses it and asks Beeper for nothing', async () => {
    const rig = await makeRig({ seed: world });
    const res = await rig.call('POST', '/api/chats', { clientId: 'client-0001', with: [ada], text: 'hello' });
    expect([res.status, res.body.error.code]).toEqual([409, 'conflict']);
    expect(rig.beeper.writes).toEqual([]);
  });

  test('live kept to a list of chats (BXS_LIVE_CHATS): a new chat is on no list, so it is refused and Beeper is asked for nothing', async () => {
    const rig = await makeRig({ seed: world, config: { liveChats: ['held'] } });
    await rig.live();
    const res = await rig.call('POST', '/api/chats', { clientId: 'client-0010', with: [ada], text: 'hello' });
    expect([res.status, res.body.error.code]).toEqual([409, 'conflict']);
    const empty = await makeRig({ seed: world, config: { liveChats: [] } });
    await empty.live();
    expect((await empty.call('POST', '/api/chats', { clientId: 'client-0011', with: [{ chatId: 'held' }], text: 'hello' })).status).toBe(409);
    expect([...rig.beeper.writes, ...empty.beeper.writes]).toEqual([]);
  });

  test('live: one person is a one-to-one chat, its first message sent like any other; asked again, nothing new', async () => {
    const rig = await makeRig({ seed: world });
    await rig.live();
    const res = await rig.call('POST', '/api/chats', { clientId: 'client-0001', with: [ada], text: 'hello Ada' });
    expect(res.status).toBe(201);
    const { chat, message } = res.body as NewChatResponse;
    expect([chat.network, chat.participants?.filter((p) => !p.isMe).map((p) => p.name)]).toEqual(['Signal', ['Ada Lovelace']]);
    expect([message.text, message.chatId]).toEqual(['hello Ada', chat.id]);
    expect(rig.beeper.writes.filter((w) => w.name === 'createChat').map((w) => [w.chatId, w.args])).toEqual([['sig', [['@ada:sig']]]]);
    await waitFor('the first message to go', () => rig.beeper.writes.some((w) => w.name === 'sendMessage'));
    expect(rig.beeper.writes.filter((w) => w.name === 'sendMessage').map((w) => [w.chatId, w.args[0]])).toEqual([[chat.id, 'hello Ada']]);
    expect((await rig.chats('inbox')).some((c) => c.id === chat.id)).toBe(true);
    const again = await rig.call('POST', '/api/chats', { clientId: 'client-0001', with: [ada], text: 'hello Ada' });
    expect([again.status, again.body.chat.id, again.body.message.id]).toEqual([200, chat.id, message.id]);
    expect(rig.beeper.writes.filter((w) => w.name === 'createChat').length).toBe(1);
    // The lookup now names the chat.
    const found = ((await rig.call('GET', '/api/contacts?q=ada')).body as ContactsResponse).contacts.find((c) => c.account === 'sig');
    expect(found?.chatId).toBe(chat.id);
  });

  test('live: a chat held with someone stands for them; a chat Beeper already has is the one answered', async () => {
    const rig = await makeRig({ seed: world });
    await rig.live();
    const res = await rig.call('POST', '/api/chats', { clientId: 'client-0002', with: [{ chatId: 'held' }], text: 'again' });
    expect([res.status, res.body.chat.id]).toEqual([201, 'held']);
    expect(rig.beeper.writes.filter((w) => w.name === 'createChat').map((w) => [w.chatId, w.args])).toEqual([['wa', [['@ada:wa']]]]);
  });

  test('live: two people or more are a group; people on different accounts, nobody, and no words are refused', async () => {
    const rig = await makeRig({ seed: world });
    await rig.live();
    rig.beeper.contacts.get('wa')!.push({ id: '@bo:wa', fullName: 'Bo Peep' });
    const res = await rig.call('POST', '/api/chats', { clientId: 'client-0003', with: [{ chatId: 'held' }, { account: 'wa', id: '@bo:wa' }], text: 'hi both' });
    expect(res.status).toBe(201);
    expect([res.body.chat.kind === 'group', res.body.chat.participants.filter((p: { isMe: boolean }) => !p.isMe).length]).toEqual([true, 2]);
    const before = rig.beeper.writes.length;
    const bad = async (body: unknown) => {
      const r = await rig.call('POST', '/api/chats', body);
      return [r.status, r.body.error.code];
    };
    expect(await bad({ clientId: 'client-0004', with: [{ chatId: 'held' }, ada], text: 'x' })).toEqual([422, 'unsupported']);
    expect(await bad({ clientId: 'client-0005', with: [], text: 'x' })).toEqual([400, 'bad_request']);
    expect(await bad({ clientId: 'client-0006', with: [ada], text: '  ' })).toEqual([400, 'bad_request']);
    expect(await bad({ clientId: 'client-0007', with: [ada, ada], text: 'x' })).toEqual([400, 'bad_request']);
    expect(await bad({ clientId: 'client-0008', with: [{ chatId: 'nope' }], text: 'x' })).toEqual([404, 'not_found']);
    expect(rig.beeper.writes.length).toBe(before);
  });

  test('live: Beeper refusing makes nothing, and says so', async () => {
    const rig = await makeRig({ seed: world });
    await rig.live();
    rig.beeper.createError = new BeeperError('http', 'cannot message this user', 400);
    const res = await rig.call('POST', '/api/chats', { clientId: 'client-0009', with: [ada], text: 'hello' });
    expect([res.status, res.body.error.code]).toEqual([500, 'internal']);
    expect(res.body.error.message).toContain('cannot message this user');
    expect((await rig.chats('inbox')).length).toBe(1);
  });
});
