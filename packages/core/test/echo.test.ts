import { afterEach, describe, expect, test } from 'bun:test';
import { BeeperError } from '../src/beeper/port.ts';
import { makeRig, ofType, sleep, stopAll, waitFor } from './helpers.ts';

afterEach(stopAll);

describe('the echo of our own send never becomes a second message', () => {
  for (const echoMode of ['final-only', 'pending-then-final'] as const) {
    for (const eventBeforeResponse of [false, true]) {
      test(`${echoMode}, echo event ${eventBeforeResponse ? 'before' : 'after'} the POST response`, async () => {
        const rig = await makeRig();
        await rig.live();
        Object.assign(rig.beeper, { echoMode, eventBeforeResponse });
        const message = await rig.send('a', 'echo me');
        await waitFor('sent', () => rig.core.store.localMessage(message.id)?.delivery === 'sent');
        await sleep(40);
        // Reconcile sees the same message again over REST.
        await rig.core.sync.reconcile(true);
        await rig.core.sync.fetchNewest('a');

        const rows = (await rig.thread('a')).filter((m) => m.text === 'echo me');
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ id: message.id, delivery: 'sent', localOnly: false, sender: { isMe: true } });
        // The id never changed and no other id was ever announced for it.
        const announced = new Set(ofType(rig.events, 'message.upserted').filter((e) => e.message.text === 'echo me').map((e) => e.message.id));
        expect([...announced]).toEqual([message.id]);
        expect(ofType(rig.events, 'message.removed')).toEqual([]);
        // The sort key moved to the network's position exactly once.
        const keys = ofType(rig.events, 'message.upserted').filter((e) => e.message.id === message.id).map((e) => e.message.sortKey);
        expect(new Set(keys).size).toBe(2);
        expect(rig.core.store.sql.query('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get('a')).toEqual({ n: 2 });
      });
    }
  }

  test('two sends in a row keep their order and each binds to its own row', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.beeper.echoMode = 'pending-then-final';
    const one = await rig.send('a', 'one');
    const two = await rig.send('a', 'two');
    await waitFor('both sent', () => [one, two].every((m) => rig.core.store.localMessage(m.id)?.delivery === 'sent'));
    const thread = await rig.thread('a');
    expect(thread.map((m) => m.text)).toEqual(['hello from a', 'one', 'two']);
    expect(thread.slice(1).map((m) => m.id)).toEqual([one.id, two.id]);
  });

  test('a message sent from another device at the same moment is not swallowed', async () => {
    const rig = await makeRig();
    await rig.live();
    rig.beeper.sendDelayMs = 40;
    const mine = await rig.send('a', 'from bxs');
    await waitFor('sending', () => rig.core.store.localMessage(mine.id)?.delivery === 'sending');
    const other = rig.beeper.addMessage('a', 'from my phone', { isSender: true, senderID: '@me:test', timestamp: new Date().toISOString() });
    rig.beeper.emit({ type: 'message.upserted', chatID: 'a', ids: [other.id], entries: [structuredClone(other)] });
    await waitFor('sent', () => rig.core.store.localMessage(mine.id)?.delivery === 'sent');
    await sleep(30);
    const texts = (await rig.thread('a')).map((m) => [m.text, m.id === mine.id]);
    expect(texts).toContainEqual(['from my phone', false]);
    expect(texts).toContainEqual(['from bxs', true]);
    expect(texts).toHaveLength(3);
  });

  test('POST answer lost but the message went out: the echo is adopted, nothing is sent twice', async () => {
    const rig = await makeRig();
    await rig.live();
    const original = rig.beeper.sendMessage.bind(rig.beeper);
    let calls = 0;
    rig.beeper.sendMessage = async (chatId, text, reply) => {
      calls++;
      await original(chatId, text, reply);
      await sleep(30);
      throw new BeeperError('transport', 'socket closed');
    };
    const message = await rig.send('a', 'did it arrive?');
    await waitFor('sent', () => rig.core.store.localMessage(message.id)?.delivery === 'sent');
    await sleep(60);
    expect(calls).toBe(1);
    expect((await rig.thread('a')).filter((m) => m.text === 'did it arrive?').map((m) => m.id)).toEqual([message.id]);
  });

  test('editing and reacting to a sent message address the bound network id', async () => {
    const rig = await makeRig();
    await rig.live();
    const message = await rig.send('a', 'typo');
    await waitFor('sent', () => rig.core.store.localMessage(message.id)?.delivery === 'sent');
    const remoteId = rig.core.store.localMessage(message.id)?.remote_id;
    const path = `/api/chats/a/messages/${encodeURIComponent(message.id)}`;
    expect((await rig.call('PATCH', path, { text: 'fixed' })).body).toMatchObject({ id: message.id, text: 'fixed', edited: true });
    expect((await rig.call('PUT', `${path}/reactions/ok`, {})).body.reactions).toEqual([{ key: 'ok', count: 1, mine: true, by: [expect.objectContaining({ isMe: true })], image: null }]);
    await waitFor('both written', () => rig.beeper.writes.length === 3);
    expect(rig.beeper.writes.slice(1)).toEqual([
      { name: 'editMessage', chatId: 'a', args: [remoteId, 'fixed'] },
      { name: 'addReaction', chatId: 'a', args: [remoteId, 'ok'] },
    ]);
    await waitFor('overlays retired', () => rig.core.ops.messageOverlays('a', message.id).length === 0);
    expect((await rig.thread('a')).at(-1)).toMatchObject({ id: message.id, text: 'fixed', edited: true, reactions: [{ key: 'ok', count: 1, mine: true }] });
  });
});
