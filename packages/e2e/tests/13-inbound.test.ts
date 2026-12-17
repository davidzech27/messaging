/**
 * Scenario 13: inbound messages. CONTRACT §2 "Events" (message event first,
 * then the chat event), §5 "An archived chat returns to the inbox when a new
 * inbound message arrives, in both modes (Beeper does this itself; core does it
 * for a dry-run archive)".
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, eventually, settle, uniqueText, useRig, withRig } from '../harness/index.ts';

const rig = useRig(); // dry
const C = SEED.chats;

describe('an inbound message', () => {
  test('§2 Events: message.upserted first, then chat.upserted; thread, preview, unread and order all follow', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.zadie);
    const before = await r.api.chat(chatId);
    const stream = await r.listen();
    const mark = stream.mark();
    const text = uniqueText('inbound');
    const beeper = await r.fake.inbound({ chatID: C.quiet.zadie, text });

    const m = await stream.message('the inbound message', chatId, (x) => x.text === text, { since: mark });
    expect(m.event.message).toMatchObject({
      chatId,
      text,
      kind: 'text',
      delivery: null,
      sender: { name: 'Zadie Northcott', isMe: false },
      ts: Date.parse(beeper.timestamp),
      localOnly: false,
      deleted: false,
      network: null,
    });
    const c = await stream.chat('the chat with the new preview', chatId, (x) => x.preview?.text === text, { since: mark });
    expect(m.index).toBeLessThan(c.index);
    expect(c.event.chat).toMatchObject({
      preview: { text, isMe: false, senderName: 'Zadie Northcott', media: null, ts: Date.parse(beeper.timestamp) },
      unreadCount: before.unreadCount + 1,
      unread: true,
      view: 'inbox',
    });
    expect(c.event.chat.lastActivity).toBeGreaterThan(before.lastActivity ?? 0);
    expect(c.event.chat.rev).toBeGreaterThan(before.rev);

    // Reads agree, and the chat is now first in the inbox.
    expect((await r.api.messages(chatId, { limit: 1 })).items[0]).toMatchObject({ id: m.event.message.id, text });
    expect((await r.api.chats({ view: 'inbox', limit: 1 })).items[0]!.id).toBe(chatId);
    // Exactly one row, even after reconciles have seen it again over REST.
    await settle(3);
    expect((await r.api.messages(chatId, { limit: 50 })).items.filter((x) => x.text === text)).toHaveLength(1);
    expect(stream.ofType('message.upserted', mark).filter((e) => e.message.text === text && e.message.id !== m.event.message.id)).toEqual([]);
  });

  test('an inbound image: kind media, an image attachment with a url; the chat preview says media "image"', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.marisol);
    const stream = await r.listen();
    const mark = stream.mark();
    await r.fake.inbound({ chatID: C.quiet.marisol, text: '', attachment: true });
    const m = await stream.message('the inbound image', chatId, (x) => x.attachments.length > 0, { since: mark });
    expect(m.event.message).toMatchObject({ kind: 'media', text: '' });
    expect(m.event.message.attachments[0]).toMatchObject({ kind: 'image', mime: 'image/png', width: 320, height: 240 });
    expect(m.event.message.attachments[0]!.url).toBeString();
    const c = await stream.chat('preview of a media-only message', chatId, (x) => x.preview?.media === 'image', { since: mark });
    expect(c.event.chat.preview).toMatchObject({ text: '', media: 'image', isMe: false });
  });

  test('in a group the sender is whoever sent it', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.climbing);
    const who = (await r.fake.chat(C.quiet.climbing)).participants.items.find((p) => p.fullName === 'Saoirse Quill')!;
    const text = uniqueText('group inbound');
    await r.fake.inbound({ chatID: C.quiet.climbing, text, senderID: who.id });
    await eventually('it arrives', async () => {
      const last = (await r.api.messages(chatId, { limit: 1 })).items[0]!;
      expect(last).toMatchObject({ text, sender: { name: 'Saoirse Quill', isMe: false } });
    });
    expect((await r.api.chat(chatId)).preview).toMatchObject({ text, senderName: 'Saoirse Quill' });
  });
});

describe('§5 "an archived chat returns to the inbox when a new inbound message arrives, in both modes"', () => {
  test('dry: an archive that exists only as a local overlay is lifted by an inbound message (core does it)', async () => {
    const r = await rig();
    expect((await r.api.status()).mode).toBe('dry');
    const chatId = await r.chatId(C.quiet.landlord);
    await r.api.patchChat(chatId, { archived: true });
    await settle(2);
    expect(await r.api.chat(chatId)).toMatchObject({ archived: true, view: 'archive', localOnly: true });
    expect((await r.fake.chat(C.quiet.landlord)).isArchived).toBe(false); // Beeper never heard of it

    const stream = await r.listen();
    const mark = stream.mark();
    const text = uniqueText('wake up (dry overlay)');
    await r.fake.inbound({ chatID: C.quiet.landlord, text });
    const back = await stream.chat('back in the inbox', chatId, (c) => c.view === 'inbox', { since: mark });
    expect(back.event.chat).toMatchObject({ archived: false, view: 'inbox', unread: true, preview: { text } });
    await settle(3);
    expect(await r.api.chat(chatId)).toMatchObject({ archived: false, view: 'inbox' });
    expect((await r.api.allChats('inbox'))[0]!.id).toBe(chatId);
    expect((await r.api.allChats('archive')).some((c) => c.id === chatId)).toBe(false);
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('dry: a chat archived in Beeper itself returns to the inbox too', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.archived);
    expect((await r.api.chat(chatId)).view).toBe('archive');
    const text = uniqueText('wake up (archived in Beeper)');
    await r.fake.inbound({ chatID: C.archived, text });
    await eventually('back in the inbox', async () => expect(await r.api.chat(chatId)).toMatchObject({ archived: false, view: 'inbox', unread: true, preview: { text } }));
    await settle(3);
    expect(await r.api.chat(chatId)).toMatchObject({ archived: false, view: 'inbox' });
  });

  test('live: a chat archived through core (and so in Beeper) returns to the inbox, and stays there', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const chatId = await r.chatId(C.quiet.landlord);
      await r.api.patchChat(chatId, { archived: true });
      await eventually('Beeper has the archive', async () => expect((await r.fake.chat(C.quiet.landlord)).isArchived).toBe(true));
      await settle(2);
      expect(await r.api.chat(chatId)).toMatchObject({ archived: true, view: 'archive', localOnly: false });

      const text = uniqueText('wake up (live)');
      await r.fake.inbound({ chatID: C.quiet.landlord, text });
      await eventually('back in the inbox', async () => expect(await r.api.chat(chatId)).toMatchObject({ archived: false, view: 'inbox', unread: true, preview: { text } }));
      await settle(3);
      expect(await r.api.chat(chatId)).toMatchObject({ archived: false, view: 'inbox' });
      expect((await r.fake.chat(C.quiet.landlord)).isArchived).toBe(false);
      // core archived once and did not archive again behind the user's back.
      expect((await r.fake.writes()).filter((w) => w.includes(C.quiet.landlord))).toHaveLength(1);
    });
  });
});

contractInvariants();
