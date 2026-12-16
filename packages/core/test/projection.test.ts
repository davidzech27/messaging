import { afterEach, describe, expect, test } from 'bun:test';
import type { MessagesPage } from '@bxs/contract';
const ME_REACTOR = { name: 'Me', avatar: null, isMe: true };
import { ME, type StubBeeper, makeRig, msgPath, ofType, sleep, stopAll, waitFor } from './helpers.ts';

afterEach(stopAll);

describe('projection: overlays over the mirror', () => {
  test('chat flags: the overlay wins while it is active, the mirror shows through when it is gone', async () => {
    const rig = await makeRig({ seed: (b) => void b.addChat('a', { unreadCount: 3, isLowPriority: true }) });
    expect(await rig.chat('a')).toMatchObject({ view: 'low', unreadCount: 3, unread: true, lowPriority: true, localOnly: false });

    const read = await rig.call('PATCH', '/api/chats/a', { unread: false, lowPriority: false });
    expect(read.body).toMatchObject({ view: 'inbox', unreadCount: 0, unread: false, lowPriority: false, localOnly: true });
    expect(read.body.rev).toBeGreaterThan(0);

    // Beeper's state moves underneath: one more message arrives. Only that one counts as unread.
    rig.beeper.inbound('a', 'new');
    await waitFor('the new message to count', async () => (await rig.chat('a')).unreadCount === 1);
    expect(await rig.chat('a')).toMatchObject({ unreadCount: 1, unread: true, lowPriority: false });

    const marked = await rig.call('PATCH', '/api/chats/a', { unread: true });
    expect(marked.body).toMatchObject({ unreadCount: 1, unread: true });
    await rig.call('POST', '/api/dry-run/reset', {});
    expect(await rig.chat('a')).toMatchObject({ view: 'low', unreadCount: 4, lowPriority: true, localOnly: false });
  });

  test('mark unread does not change unreadCount; every change bumps rev and emits one chat event', async () => {
    const rig = await makeRig();
    const before = await rig.chat('a');
    const n = ofType(rig.events, 'chat.upserted').length;
    const after = (await rig.call('PATCH', '/api/chats/a', { unread: true })).body;
    expect(after).toMatchObject({ unreadCount: 0, unread: true });
    expect(after.rev).toBeGreaterThan(before.rev);
    const events = ofType(rig.events, 'chat.upserted').slice(n);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ seq: after.rev, chat: { id: 'a', rev: after.rev, participants: null } });
    // Same request again: nothing changes, nothing is emitted.
    const again = (await rig.call('PATCH', '/api/chats/a', { unread: true })).body;
    expect(again.rev).toBe(after.rev);
    expect(ofType(rig.events, 'chat.upserted')).toHaveLength(n + 1);
  });

  test('message overlays: edit, reaction and delete over a mirrored message; re-ingesting the mirror emits nothing', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', 'mine', { isSender: true, senderID: ME, reactions: [{ participantID: '@other:a', reactionKey: '👍' }] });
      },
    });
    const [m] = await rig.thread('a');
    expect(m).toMatchObject({ text: 'mine', delivery: 'sent', reactions: [{ key: '👍', count: 1, mine: false }], localOnly: false });
    const path = msgPath('a', m!.id);
    expect((await rig.call('PATCH', path, { text: 'mine, edited' })).body).toMatchObject({ text: 'mine, edited', edited: true, localOnly: true });
    const reacted = (await rig.call('PUT', `${path}/reactions/${encodeURIComponent('👍')}`, {})).body;
    // Everyone who reacted is there, the user last (they came last). No picture for an ordinary emoji.
    expect(reacted.reactions).toEqual([{ key: '👍', count: 2, mine: true, by: [{ name: 'Other a', avatar: null, isMe: false }, ME_REACTOR], image: null }]);
    // Idempotent.
    expect((await rig.call('PUT', `${path}/reactions/${encodeURIComponent('👍')}`, {})).body.rev).toBe(reacted.rev);
    expect((await rig.call('DELETE', `${path}/reactions/${encodeURIComponent('👍')}`)).body.reactions).toEqual([{ key: '👍', count: 1, mine: false, by: [{ name: 'Other a', avatar: null, isMe: false }], image: null }]);

    const count = rig.events.length;
    await rig.core.sync.fetchNewest('a');
    await rig.core.sync.reconcile(true);
    expect(rig.events.filter((e, i) => i >= count && e.type !== 'status')).toEqual([]);

    expect((await rig.call('DELETE', path)).body).toMatchObject({ deleted: true, text: '', reactions: [], edited: false });
    expect((await rig.chat('a')).preview).toBeNull();
  });

  test('a reaction names who gave it; a custom emoji carries a picture url, an ordinary emoji does not', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', 'hi', {
          senderID: '@other:a',
          reactions: [
            { participantID: '@other:a', reactionKey: 'party-parrot', emoji: false, imgURL: 'mxc://x/parrot' },
            { participantID: '@other:a', reactionKey: '👍', emoji: true },
            { participantID: ME, reactionKey: '👍', emoji: true },
          ],
        });
      },
    });
    const [m] = await rig.thread('a');
    expect(m!.reactions).toEqual([
      { key: 'party-parrot', count: 1, mine: false, by: [{ name: 'Other a', avatar: null, isMe: false }], image: `/api/chats/a/messages/${encodeURIComponent(m!.id)}/reactions/party-parrot` },
      { key: '👍', count: 2, mine: true, by: [{ name: 'Other a', avatar: null, isMe: false }, ME_REACTOR], image: null },
    ]);
    // The picture is fetched through core, like every other picture; a key with none is not found.
    expect((await rig.call('GET', `/api/chats/a/messages/${encodeURIComponent(m!.id)}/reactions/${encodeURIComponent('👍')}`)).status).toBe(404);
  });

  test("a DM carries what its person is known by: phone (last ten digits), email, and a name of two words or more; a group carries nothing", async () => {
    const people = (other: object) => ({ participants: { items: [{ id: ME, fullName: 'Me', isSelf: true }, { id: '@o:x', ...other }], total: 2, hasMore: false } });
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a', people({ fullName: 'Marcus  Bell', phoneNumber: '+1 (415) 555-0100', email: 'Marcus@Example.com' }));
        b.addChat('b', people({ fullName: 'marcus bell', phoneNumber: '4155550100' }));
        b.addChat('c', people({ fullName: 'Alex', username: 'alex' }));
        b.addChat('g', { type: 'group', ...people({ fullName: 'Marcus Bell' }) });
      },
    });
    const identity = async (id: string) => (await rig.call('GET', `/api/chats/${id}`)).body.identity;
    expect(await identity('a')).toEqual(['email:marcus@example.com', 'name:marcus bell', 'phone:4155550100']);
    expect(await identity('b')).toEqual(['name:marcus bell', 'phone:4155550100']);
    // A first name alone is not enough to call two chats one person.
    expect(await identity('c')).toEqual([]);
    expect(await identity('g')).toEqual([]);
  });

  test("notes, labels, linking and splitting are the user's own: kept by core, never sent to Beeper", async () => {
    const people = (name: string) => ({ participants: { items: [{ id: ME, fullName: 'Me', isSelf: true }, { id: `@${name}:x`, fullName: name }], total: 2, hasMore: false } });
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a', people('Marcus Bell'));
        b.addChat('b', people('Marcus Bell'));
        b.addChat('c', people('M'));
        b.addChat('g', { type: 'group' });
      },
    });
    const get = async (id: string) => (await rig.call('GET', `/api/chats/${id}`)).body;
    const patch = (id: string, body: object) => rig.call('PATCH', `/api/chats/${id}`, body);
    expect(await get('a')).toMatchObject({ notes: '', labels: [], localOnly: false });

    expect((await patch('a', { notes: 'met at the fair', labels: ['friend', 'tools', 'friend'] })).body).toMatchObject({ notes: 'met at the fair', labels: ['friend', 'tools'], localOnly: false });
    await patch('c', { labels: ['friend'] });
    expect((await patch('a', { labels: ['Not Ok'] })).status).toBe(400);
    expect((await rig.call('GET', '/api/labels')).body).toEqual({ labels: ['friend', 'tools'] });

    // A label word narrows the chats; with a name, both must hold; several labels must all be there.
    const found = async (q: string) => (await rig.call('GET', `/api/search?q=${encodeURIComponent(q)}`)).body.chats.map((c: { id: string }) => c.id).sort();
    expect(await found('label:friend')).toEqual(['a', 'c']);
    expect(await found('label:friend label:tools')).toEqual(['a']);
    expect(await found('label:friend marcus')).toEqual(['a']);
    expect(await found('label:nobody')).toEqual([]);

    // Split off, a chat shares nothing; linked, two chats share a key of core's making; a group is nobody.
    expect((await patch('b', { split: true })).body.identity).toEqual([]);
    expect((await patch('b', { split: false })).body.identity).toEqual(['name:marcus bell']);
    const linked = (await patch('c', { linkWith: 'a' })).body.identity as string[];
    expect(linked).toHaveLength(1);
    expect(linked[0]).toStartWith('link:');
    expect((await get('a')).identity).toEqual(['name:marcus bell', linked[0]]);
    expect((await patch('c', { split: true })).body.identity).toEqual([]);
    expect((await patch('g', { linkWith: 'a' })).status).toBe(400);
    expect((await patch('a', { linkWith: 'a' })).status).toBe(400);
    // None of it is a write to Beeper.
    expect(rig.beeper.writes).toEqual([]);
  });

  test("a thumbs up written as 👍️ (iMessage's way) and as 👍 is one reaction: shown once, given and taken back with the key already there", async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', 'hi', { senderID: '@other:a', reactions: [{ participantID: '@other:a', reactionKey: '\u{1F44D}\ufe0f', emoji: true }] });
      },
    });
    await rig.live();
    const [m] = await rig.thread('a');
    const path = `${msgPath('a', m!.id)}/reactions`;
    // Given as 👍: it joins the one there, under its key, and goes to Beeper the way it is already written.
    const given = (await rig.call('PUT', `${path}/${encodeURIComponent('\u{1F44D}')}`, {})).body;
    expect(given.reactions).toMatchObject([{ key: '\u{1F44D}\ufe0f', count: 2, mine: true }]);
    await waitFor('written', () => rig.beeper.writes.length > 0);
    expect(rig.beeper.writes[0]).toMatchObject({ name: 'addReaction', args: [m!.id, '\u{1F44D}\ufe0f'] });
    // Taken back as 👍 too.
    const taken = (await rig.call('DELETE', `${path}/${encodeURIComponent('\u{1F44D}')}`)).body;
    expect(taken.reactions).toMatchObject([{ key: '\u{1F44D}\ufe0f', count: 1, mine: false }]);
  });

  test('the primary chat of a person is kept by core, and is the user\'s alone', async () => {
    const rig = await makeRig({ seed: (b) => b.addChat('a') });
    await rig.live();
    expect((await rig.call('GET', '/api/chats/a')).body.primary).toBe(false);
    const patched = await rig.call('PATCH', '/api/chats/a', { primary: true });
    expect(patched.body.primary).toBe(true);
    expect((await rig.call('GET', '/api/chats/a')).body.primary).toBe(true);
    expect((await rig.call('PATCH', '/api/chats/a', { primary: 'yes' })).status).toBe(400);
  });

  test('a group is pictured by the last two others to send, the latest first, made up to two from its members', async () => {
    const people = (ids: string[]) => ({ items: [{ id: ME, fullName: 'Me', isSelf: true }, ...ids.map((id) => ({ id, fullName: id.slice(1) }))], total: ids.length + 1, hasMore: false });
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('g', { type: 'group', participants: people(['@ada', '@bo', '@cy']) });
        b.addMessage('g', 'first', { senderID: '@cy' });
        b.addMessage('g', 'second', { senderID: '@bo' });
        b.addMessage('g', 'mine', { senderID: ME });
        b.addMessage('g', 'again', { senderID: '@bo' });
        b.addChat('quiet', { type: 'group', participants: people(['@ada', '@bo', '@cy']) });
        b.addMessage('quiet', 'only me', { senderID: ME });
        b.addChat('one');
      },
    });
    await rig.live();
    const faces = async (id: string) => ((await rig.call('GET', `/api/chats/${id}`)).body.faces as { name: string }[]).map((f) => f.name);
    expect(await faces('g')).toEqual(['bo', 'cy']);
    expect(await faces('quiet')).toEqual(['ada', 'bo']);
    expect(await faces('one')).toEqual([]);
  });

  test("a group's member leads to the one-to-one chat with them on that network, when there is one", async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('dm');
        b.addChat('elsewhere', { network: 'OtherNet', participants: { items: [{ id: '@me:x', fullName: 'Me', isSelf: true }, { id: '@far:x', fullName: 'Far' }], total: 2, hasMore: false } });
        b.addChat('g', {
          type: 'group',
          participants: { items: [{ id: '@me:x', fullName: 'Me', isSelf: true }, { id: '@other:dm', fullName: 'Other dm' }, { id: '@far:x', fullName: 'Far' }, { id: '@nobody:x', fullName: 'No Chat' }], total: 4, hasMore: false },
        });
      },
    });
    await rig.live();
    const people = (await rig.call('GET', '/api/chats/g')).body.participants as { name: string; chatId: string | null }[];
    expect(people.map((p) => [p.name, p.chatId])).toEqual([['Me', null], ['Other dm', 'dm'], ['Far', null], ['No Chat', null]]);
    const pair = (await rig.call('GET', '/api/chats/dm')).body.participants as { chatId: string | null }[];
    expect(pair.every((p) => p.chatId === null)).toBe(true);
  });

  test('whoever reacted has a picture when the chat knows one for them, served by core', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a', { participants: { items: [{ id: ME, fullName: 'Me', isSelf: true }, { id: '@other:a', fullName: 'Other a', imgURL: png }], total: 2, hasMore: false } });
        b.addMessage('a', 'hi', { senderID: '@other:a', reactions: [{ participantID: '@other:a', reactionKey: '👍', emoji: true }] });
      },
    });
    const [m] = await rig.thread('a');
    const avatar = `/api/chats/a/participants/${encodeURIComponent('@other:a')}/avatar`;
    expect(m!.reactions[0]!.by).toEqual([{ name: 'Other a', avatar, isMe: false }]);
    const got = await rig.call('GET', avatar);
    expect(got.status).toBe(200);
    // Someone with no picture, or not in the chat, is not found.
    expect((await rig.call('GET', `/api/chats/a/participants/${encodeURIComponent(ME)}/avatar`)).status).toBe(404);
    expect((await rig.call('GET', '/api/chats/a/participants/nobody/avatar')).status).toBe(404);
  });

  test('a commit that touches a message and its chat emits the message event first', async () => {
    const rig = await makeRig();
    const n = rig.events.length;
    const message = await rig.send('a', 'ordering');
    const types = rig.events.slice(n).filter((e) => e.type !== 'status').map((e) => e.type);
    expect(types.slice(0, 2)).toEqual(['message.upserted', 'chat.upserted']);
    const chatEvent = ofType(rig.events.slice(n), 'chat.upserted')[0]!;
    expect(chatEvent.chat.preview).toMatchObject({ text: 'ordering', isMe: true });
    expect(chatEvent.seq).toBeGreaterThan(message.rev);
  });

  test('capabilities are flattened: a present capability object without a level means no', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('strict', { capabilities: { reply: 2, delete: 1 } });
        b.addMessage('strict', 'mine', { isSender: true, senderID: ME });
        b.addChat('open');
      },
    });
    expect((await rig.chat('strict')).can).toEqual({ send: true, reply: true, react: false, edit: false, delete: true, deleteWithin: null });
    expect((await rig.chat('open')).can).toEqual({ send: true, reply: true, react: true, edit: true, delete: true, deleteWithin: null });
    const [m] = await rig.thread('strict');
    const edit = await rig.call('PATCH', msgPath('strict', m!.id), { text: 'x' });
    expect([edit.status, edit.body.error.code]).toEqual([422, 'unsupported']);
    expect((await rig.call('PUT', `${msgPath('strict', m!.id)}/reactions/x`, {})).status).toBe(422);
  });
});

describe('an archived chat returns to the inbox on a new inbound message', () => {
  test('dry: the archive is only our overlay, so core lifts it; nothing is written to Beeper', async () => {
    const rig = await makeRig();
    expect((await rig.call('PATCH', '/api/chats/a', { archived: true })).body.view).toBe('archive');
    rig.beeper.inbound('a', 'are you there?');
    await waitFor('back in inbox', () => rig.core.store.chat('a')?.view === 'inbox');
    expect(await rig.chat('a')).toMatchObject({ archived: false, view: 'inbox', unread: true, localOnly: false, preview: { text: 'are you there?' } });
    expect(rig.core.status().dryRun.changes).toBe(0);
    expect(rig.beeper.writes).toEqual([]);
  });

  test('live: Beeper unarchives, the mirror follows, core sends no write of its own for it', async () => {
    const rig = await makeRig();
    await rig.live();
    await rig.call('PATCH', '/api/chats/a', { archived: true });
    await waitFor('archived at Beeper', () => rig.beeper.chats.get('a')?.isArchived === true);
    await waitFor('overlay retired', () => rig.core.ops.chatOverlays('a').length === 0);
    rig.beeper.inbound('a', 'ping');
    await waitFor('back in inbox', () => rig.core.store.chat('a')?.view === 'inbox');
    await sleep(30);
    expect(rig.beeper.writes.map((w) => w.name)).toEqual(['archiveChat']);
  });

  test('loading older history of an archived chat does not unarchive it; an own message from elsewhere does not either', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        for (let i = 0; i < 45; i++) b.addMessage('a', `old ${i}`);
      },
    });
    await rig.call('PATCH', '/api/chats/a', { archived: true });
    const first = (await rig.call('GET', '/api/chats/a/messages?limit=50')).body;
    expect(first.items.length).toBeGreaterThan(20);
    const mine = rig.beeper.addMessage('a', 'sent from my phone', { isSender: true, senderID: ME, timestamp: new Date().toISOString() });
    rig.beeper.emit({ type: 'message.upserted', chatID: 'a', ids: [mine.id], entries: [structuredClone(mine)] });
    await waitFor('own message shown', async () => (await rig.thread('a')).some((m) => m.text === 'sent from my phone'));
    expect(await rig.chat('a')).toMatchObject({ archived: true, view: 'archive' });
  });
});

describe('chats Beeper has merged are one person on several platforms', () => {
  function seed(b: StubBeeper) {
    b.addChat('wa', { network: 'WhatsApp', title: 'Dana', mergedIntoChatID: 'merged' });
    b.addChat('im', { network: 'iMessage', title: 'Dana', mergedIntoChatID: 'merged' });
    b.addMessage('wa', 'wa 1');
    b.addMessage('im', 'im 1');
    b.addMessage('wa', 'wa 2');
    b.addMessage('im', 'im 2', { isSender: true, senderID: ME });
    b.addChat('merged', { title: 'Dana', network: 'WhatsApp', merge: { chatIDs: ['wa', 'im'] }, lastActivity: b.chats.get('im')!.lastActivity });
    b.chats.get('wa')!.unreadCount = 2;
    b.addChat('solo');
    b.addMessage('solo', 'solo 1');
  }

  test('each member is listed with its own thread; the merged chat is not; the members share an identity key', async () => {
    const rig = await makeRig({ seed });
    const inbox = await rig.chats('inbox');
    expect(inbox.map((c) => c.id).sort()).toEqual(['im', 'solo', 'wa']);
    expect((await rig.call('GET', '/api/chats/merged')).status).toBe(404);
    expect((await rig.call('GET', '/api/chats/merged/messages')).status).toBe(404);

    const [wa, im, solo] = [await rig.chat('wa'), await rig.chat('im'), await rig.chat('solo')];
    expect(wa).toMatchObject({ network: 'WhatsApp', unreadCount: 2, unread: true, preview: { text: 'wa 2' } });
    expect(im).toMatchObject({ network: 'iMessage', unreadCount: 0, preview: { text: 'im 2', isMe: true } });
    // One name is not enough to call two chats one person, but Beeper's merge is.
    expect(wa.identity).toContain('merge:merged');
    expect(im.identity).toContain('merge:merged');
    expect(wa.identity.filter((k) => im.identity.includes(k))).toEqual(['merge:merged']);
    expect(solo.identity.some((k) => k.startsWith('merge:'))).toBe(false);

    // A platform's thread is that platform's messages alone, under its own id.
    expect((await rig.thread('wa')).map((m) => [m.text, m.chatId, m.network])).toEqual([
      ['wa 1', 'wa', null],
      ['wa 2', 'wa', null],
    ]);
    expect((await rig.thread('im')).map((m) => [m.text, m.chatId])).toEqual([
      ['im 1', 'im'],
      ['im 2', 'im'],
    ]);
    // No event ever named the merged chat.
    const ids = new Set([
      ...ofType(rig.events, 'chat.upserted').map((e) => e.chat.id),
      ...ofType(rig.events, 'message.upserted').map((e) => e.message.chatId),
    ]);
    expect([...ids].sort()).toEqual(['im', 'solo', 'wa']);
  });

  test('inbound on a member shows on that member; a send goes to the member it was written on, and binds to one row', async () => {
    const rig = await makeRig({ seed });
    await rig.live();
    rig.beeper.inbound('im', 'via imessage');
    await waitFor('inbound shown', async () => (await rig.thread('im')).some((m) => m.text === 'via imessage'));
    expect((await rig.thread('im')).at(-1)).toMatchObject({ chatId: 'im' });
    expect((await rig.thread('wa')).some((m) => m.text === 'via imessage')).toBe(false);
    expect((await rig.chat('im')).unreadCount).toBe(1);
    expect((await rig.chat('wa')).unreadCount).toBe(2);

    const message = await rig.send('wa', 'to dana');
    expect(message.chatId).toBe('wa');
    await waitFor('sent', () => rig.core.store.localMessage(message.id)?.delivery === 'sent');
    expect(rig.beeper.writes[0]).toMatchObject({ name: 'sendMessage', chatId: 'wa' });
    const rows = (await rig.thread('wa')).filter((m) => m.text === 'to dana');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: message.id, chatId: 'wa', delivery: 'sent' });
    expect((await rig.thread('im')).some((m) => m.text === 'to dana')).toBe(false);
  });

  test("a person's chats arrive together: a page, or a search, comes with the other chats of the people in it", async () => {
    const people = (name: string, phone?: string) => ({ participants: { items: [{ id: ME, fullName: 'Me', isSelf: true }, { id: `@${name}:x`, fullName: name, ...(phone ? { phoneNumber: phone } : {}) }], total: 2, hasMore: false } });
    const rig = await makeRig({
      seed: (b) => {
        // One person on three networks: the name ties two, a phone number ties the third to one of those.
        b.addChat('old', { network: 'Instagram', title: 'Marcus', ...people('Marcus Bell') });
        b.addMessage('old', 'long ago');
        b.addChat('archived', { network: 'WhatsApp', title: 'M', isArchived: true, ...people('M', '+1 415 555 0100') });
        b.addMessage('archived', 'filed');
        for (const id of ['x', 'y']) {
          b.addChat(id);
          b.addMessage(id, id);
        }
        b.addChat('new', { network: 'Signal', title: 'Marcus', ...people('Marcus Bell', '4155550100') });
        b.addMessage('new', 'just now');
      },
    });
    // The first page holds only the newest of the three; the others come along, whatever their view.
    const page = (await rig.call('GET', '/api/chats?view=inbox&limit=1')).body;
    expect(page.items.map((c: { id: string }) => c.id)).toEqual(['new']);
    expect(page.people.map((c: { id: string }) => c.id).sort()).toEqual(['archived', 'old']);
    // A page that holds all of someone brings nothing along, and nobody twice.
    const all = (await rig.call('GET', '/api/chats?view=inbox&limit=50')).body;
    expect(all.people.map((c: { id: string }) => c.id)).toEqual(['archived']);
    // Found by one name, the person comes whole.
    const found = (await rig.call('GET', '/api/search?q=marcus')).body;
    expect(found.chats.map((c: { id: string }) => c.id).sort()).toEqual(['new', 'old']);
    expect(found.people.map((c: { id: string }) => c.id)).toEqual(['archived']);
    // Asked for by any one of their chats.
    expect((await rig.call('GET', '/api/chats/archived/person')).body.chats.map((c: { id: string }) => c.id).sort()).toEqual(['archived', 'new', 'old']);
    expect((await rig.call('GET', '/api/chats/x/person')).body.chats.map((c: { id: string }) => c.id)).toEqual(['x']);
    // Split off, a chat is nobody's other chat any more.
    await rig.call('PATCH', '/api/chats/old', { split: true });
    expect((await rig.call('GET', '/api/chats?view=inbox&limit=1')).body.people.map((c: { id: string }) => c.id)).toEqual(['archived']);
  });

  test('a merge learned of later ties the members together then, and one undone unties them', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('wa', { network: 'WhatsApp' });
        b.addChat('im', { network: 'iMessage' });
      },
    });
    expect((await rig.chat('wa')).identity).not.toContain('merge:merged');
    rig.beeper.addChat('merged', { merge: { chatIDs: ['wa', 'im'] } });
    rig.beeper.emit({ type: 'chat.upserted', ids: ['merged'] });
    await waitFor('tied', async () => (await rig.chat('wa')).identity.includes('merge:merged') && (await rig.chat('im')).identity.includes('merge:merged'));
    expect((await rig.chats('inbox')).map((c) => c.id).sort()).toEqual(['im', 'wa']);
    rig.beeper.chats.get('merged')!.merge = { chatIDs: [] };
    rig.beeper.emit({ type: 'chat.upserted', ids: ['merged'] });
    await waitFor('untied', async () => !(await rig.chat('wa')).identity.includes('merge:merged') && !(await rig.chat('im')).identity.includes('merge:merged'));
  });
});

describe('a chat whose newest item is a tapback (iMessage sends them as hidden rows)', () => {
  const at = (ms: number) => new Date(Date.UTC(2026, 10, 1) + ms).toISOString();

  test('the preview says what was done and to what; the thread never shows the row', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a', { network: 'iMessage' });
        const said = b.addMessage('a', 'see you at 8', { timestamp: at(1000) });
        b.addMessage('a', '{{sender}} loved &quot;see you at 8&quot;', { timestamp: at(2000), senderID: '@other:a', senderName: 'Other a', isHidden: true, linkedMessageID: said.id });
      },
    });
    const chat = await rig.chat('a');
    expect(chat.preview).toMatchObject({ text: 'Loved “see you at 8”', isMe: false, senderName: 'Other a', media: null });
    expect((await rig.thread('a')).map((m) => m.text)).toEqual(['see you at 8']);
  });

  test('a message newer than the tapback is the preview; a tapback on something we do not hold still reads', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a', { network: 'iMessage' });
        const said = b.addMessage('a', 'first', { timestamp: at(1000) });
        b.addMessage('a', 'You laughed at &quot;first&quot;', { timestamp: at(2000), isSender: true, senderID: ME, isHidden: true, linkedMessageID: said.id });
        b.addMessage('a', 'second', { timestamp: at(3000) });
        b.addChat('b', { network: 'iMessage' });
        b.addMessage('b', 'You emphasized a message', { timestamp: at(2000), isSender: true, senderID: ME, isHidden: true, linkedMessageID: 'gone' });
        b.addChat('c', { network: 'Signal' });
        b.addMessage('c', 'hello', { timestamp: at(1000) });
        b.addMessage('c', '', { timestamp: at(2000), type: 'REACTION', linkedMessageID: 'x' });
      },
    });
    expect((await rig.chat('a')).preview).toMatchObject({ text: 'second' });
    expect((await rig.chat('b')).preview).toMatchObject({ text: 'Emphasized a message', isMe: true });
    expect((await rig.chat('c')).preview).toMatchObject({ text: 'hello' });
  });

  test('a chat nothing has happened in has no lastActivity and comes last', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('used');
        b.addMessage('used', 'hi');
        const never = b.addChat('never');
        delete never.lastActivity;
      },
    });
    const list = await rig.chats('inbox');
    expect(list.map((c) => [c.id, c.lastActivity === null])).toEqual([['used', false], ['never', true]]);
    expect(list[1]!.preview).toBeNull();
  });
});
