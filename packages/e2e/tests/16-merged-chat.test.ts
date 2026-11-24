/**
 * Scenario 16: merged chats. CONTRACT §5 "Merged chats": "core hides the member
 * chats and presents the merged chat as one conversation: its thread is the
 * union of the members' messages, every Message's chatId is the merged chat's
 * id, and Message.network says which network each came from. Sends go to the
 * merged id. ... Rule: Message.chatId is always the id of a chat that can
 * appear in a list."
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, eventually, rowsWithText, sendText, settle, uniqueText, useRig, withRig } from '../harness/index.ts';

const rig = useRig(); // dry
const C = SEED.chats;
const MEMBERS = [C.mergedWhatsApp, C.mergedIMessage];
const NETWORK_OF: Record<string, string> = { [C.mergedWhatsApp]: 'WhatsApp', [C.mergedIMessage]: 'iMessage' };

describe('§5 Merged chats', () => {
  test('"core hides the member chats": one "Dana Whitlock" in the lists, network joined with " + ", members in no view and no search', async () => {
    const r = await rig();
    const all = (await Promise.all((['inbox', 'archive', 'low'] as const).map((v) => r.api.allChats(v)))).flat();
    const danas = all.filter((c) => c.title === 'Dana Whitlock');
    expect(danas).toHaveLength(1);
    const merged = danas[0]!;
    expect(merged.id).toBe(await r.chatId(C.merged));
    expect(merged.network.split(' + ').sort()).toEqual(['WhatsApp', 'iMessage'].sort());
    expect(merged).toMatchObject({ kind: 'dm', view: 'inbox' });
    for (const member of MEMBERS) expect(all.some((c) => c.id === member)).toBe(false);

    const found = await r.api.search('dana');
    expect(found.chats.filter((c) => c.title === 'Dana Whitlock').map((c) => c.id)).toEqual([merged.id]);
    for (const member of MEMBERS) expect(found.chats.some((c) => c.id === member)).toBe(false);

    // Its place in the list is that of its most recent member message.
    const beeperMerged = await r.fake.chat(C.merged);
    expect(merged.lastActivity).toBe(Date.parse(beeperMerged.lastActivity!));
    expect(merged.preview!.ts).toBe(merged.lastActivity);
  });

  test('"its thread is the union of the members\' messages", time-ordered; every chatId is the merged id; Message.network names the source', async () => {
    const r = await rig();
    const id = await r.chatId(C.merged);
    const thread = await r.api.thread(id, 20);
    const union = [...(await r.fake.messages(C.mergedWhatsApp)), ...(await r.fake.messages(C.mergedIMessage))].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp),
    );
    expect(union).toHaveLength(55);
    expect(thread.map((m) => m.text)).toEqual(union.map((m) => m.text!));
    expect(thread.map((m) => m.ts)).toEqual(union.map((m) => Date.parse(m.timestamp)));
    expect(thread.map((m) => m.network)).toEqual(union.map((m) => NETWORK_OF[m.chatID]!));
    expect(thread.every((m) => m.chatId === id)).toBe(true);
    expect(thread.map((m) => m.sender.isMe)).toEqual(union.map((m) => m.isSender === true));
    expect(new Set(thread.map((m) => m.id)).size).toBe(thread.length);
    // The seed interleaves the two networks many times; the union must really interleave.
    let switches = 0;
    for (let i = 1; i < thread.length; i++) if (thread[i]!.network !== thread[i - 1]!.network) switches++;
    expect(switches).toBeGreaterThan(5);
    // Paging the union with other page sizes yields the same thread.
    expect((await r.api.thread(id, 7)).map((m) => m.id)).toEqual(thread.map((m) => m.id));
    expect((await r.api.messages(id, { limit: 200 })).items.map((m) => m.id)).toEqual(thread.map((m) => m.id));
  });

  test('"Message.network ... otherwise null": threads of ordinary chats carry no network label', async () => {
    const r = await rig();
    const thread = (await r.api.messages(await r.chatId(C.plain))).items;
    expect(thread.length).toBeGreaterThan(0);
    expect(thread.every((m) => m.network === null)).toBe(true);
  });

  test('an inbound message on EITHER member surfaces under the merged id (events and reads), labelled with its network', async () => {
    const r = await rig();
    const id = await r.chatId(C.merged);
    const stream = await r.listen();
    for (const member of MEMBERS) {
      const mark = stream.mark();
      const before = await r.api.chat(id);
      const text = uniqueText(`inbound via ${NETWORK_OF[member]}`);
      await r.fake.inbound({ chatID: member, text });
      const m = await stream.message('inbound under the merged id', id, (x) => x.text === text, { since: mark });
      expect(m.event.message).toMatchObject({ chatId: id, network: NETWORK_OF[member], sender: { name: 'Dana Whitlock', isMe: false } });
      const c = await stream.chat('merged chat updated', id, (x) => x.preview?.text === text, { since: mark });
      expect(m.index).toBeLessThan(c.index);
      expect(c.event.chat).toMatchObject({ unreadCount: before.unreadCount + 1, unread: true });
      expect((await r.api.messages(id, { limit: 1 })).items[0]).toMatchObject({ text, chatId: id });
    }
    await settle(3);
    // Nothing ever mentioned a member chat.
    const chatIds = new Set([
      ...stream.ofType('message.upserted').map((e) => e.message.chatId),
      ...stream.ofType('chat.upserted').map((e) => e.chat.id),
      ...stream.ofType('chat.removed').map((e) => e.chatId),
    ]);
    for (const member of MEMBERS) expect(chatIds.has(member)).toBe(false);
    expect((await r.api.chats({ view: 'inbox', limit: 1 })).items[0]!.id).toBe(id);
  });

  test('a dry send to the merged chat lands in the merged thread, local only', async () => {
    const r = await rig();
    const id = await r.chatId(C.merged);
    const text = uniqueText('dry to merged');
    const msg = await sendText(r, id, text);
    expect(await awaitDelivery(r, id, msg.id, 'sent')).toMatchObject({ chatId: id, localOnly: true });
    expect((await r.api.messages(id, { limit: 1 })).items[0]!.id).toBe(msg.id);
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('"Sends go to the merged id": a live send is POSTed to the merged chat, once; one row, labelled with the network Beeper routed it to', async () => {
    for (const echoMode of ['final-only', 'pending-then-final'] as const) {
      await withRig({ mode: 'live', fake: { echoMode, sendDelayMs: 150 } }, async (r) => {
        const id = await r.chatId(C.merged);
        const text = uniqueText(`live to merged (${echoMode})`);
        const msg = await sendText(r, id, text);
        const sent = await awaitDelivery(r, id, msg.id, 'sent', 8000);
        await settle(4);

        const sends = await r.fake.sendCalls();
        expect(sends.map((c) => c.path)).toEqual([`/v1/chats/${C.merged}/messages`]);
        const delivered = await r.fake.delivered(text);
        expect(delivered).toHaveLength(1);
        expect(MEMBERS).toContain(delivered[0]!.chatID);

        const rows = await rowsWithText(r, id, text);
        expect(rows.map((m) => m.id)).toEqual([msg.id]);
        expect(rows[0]).toMatchObject({ chatId: id, delivery: 'sent', localOnly: false, network: NETWORK_OF[delivered[0]!.chatID] });
        expect(sent.chatId).toBe(id);
        expect((await r.api.messages(id, { limit: 1 })).items[0]!.id).toBe(msg.id);
        expect((await r.api.chat(id)).preview).toMatchObject({ text, isMe: true });
      });
    }
  });

  test('live writes on the merged chat reach Beeper: archive, then an inbound on a member brings it back', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const id = await r.chatId(C.merged);
      expect(await r.api.patchChat(id, { archived: true })).toMatchObject({ archived: true, view: 'archive' });
      await eventually('Beeper archived the merged chat', async () => expect((await r.fake.chat(C.merged)).isArchived).toBe(true));
      await settle(2);
      expect((await r.api.allChats('archive')).some((c) => c.id === id)).toBe(true);
      const text = uniqueText('merged wake up');
      await r.fake.inbound({ chatID: C.mergedIMessage, text });
      await eventually('back in the inbox', async () => expect(await r.api.chat(id)).toMatchObject({ archived: false, view: 'inbox', preview: { text } }));
      await settle(2);
      expect(await r.api.chat(id)).toMatchObject({ archived: false, view: 'inbox' });
    });
  });
});

contractInvariants();
