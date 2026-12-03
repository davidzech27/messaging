/**
 * Scenario 16: chats Beeper has merged. CONTRACT §5 "Merged chats": each member
 * is presented as its own chat, with its own thread; the merged chat itself,
 * which holds nothing, is never presented; the members share a `merge:`
 * identity key, which is what makes them one person's platforms in the UI.
 * Rule: Message.chatId is always the id of a chat that can appear in a list.
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, eventually, rowsWithText, sendText, settle, uniqueText, useRig, withRig } from '../harness/index.ts';

const rig = useRig(); // dry
const C = SEED.chats;
const MEMBERS = [C.mergedWhatsApp, C.mergedIMessage];
const NETWORK_OF: Record<string, string> = { [C.mergedWhatsApp]: 'WhatsApp', [C.mergedIMessage]: 'iMessage' };

describe('§5 Merged chats', () => {
  test('each member is presented as itself, the merged chat is not; the members share an identity key no other chat has', async () => {
    const r = await rig();
    const all = (await Promise.all((['inbox', 'archive', 'low'] as const).map((v) => r.api.allChats(v)))).flat();
    const danas = all.filter((c) => c.title === 'Dana Whitlock');
    expect(danas.map((c) => c.network).sort()).toEqual(['WhatsApp', 'iMessage'].sort());
    expect(all.some((c) => c.id === C.merged)).toBe(false);
    for (const c of danas) expect(c).toMatchObject({ kind: 'dm', view: 'inbox' });

    const shared = danas[0]!.identity.filter((k) => k.startsWith('merge:'));
    expect(shared).toHaveLength(1);
    expect(danas[1]!.identity).toContain(shared[0]!);
    expect(all.filter((c) => c.identity.includes(shared[0]!))).toHaveLength(2);

    const found = await r.api.search('dana');
    expect(found.chats.filter((c) => c.title === 'Dana Whitlock').map((c) => c.id).sort()).toEqual(danas.map((c) => c.id).sort());

    // Each sits in the list where its own most recent message puts it.
    for (const member of MEMBERS) {
      const c = danas.find((x) => x.network === NETWORK_OF[member])!;
      expect(c.id).toBe(await r.chatId(member));
      expect(c.lastActivity).toBe(Date.parse((await r.fake.chat(member)).lastActivity!));
    }
  });

  test('a page or a search that holds one member comes with the other in `people`', async () => {
    const r = await rig();
    const [wa, im] = [await r.chatId(C.mergedWhatsApp), await r.chatId(C.mergedIMessage)];
    // Page through the inbox one chat at a time: wherever one member is alone on a page, the other is alongside.
    let cursor: string | null = null;
    let seen = 0;
    for (let i = 0; i < 200; i++) {
      const page = await r.api.chats({ view: 'inbox', limit: 1, ...(cursor ? { cursor } : {}) });
      const [only] = page.items;
      if (only && (only.id === wa || only.id === im)) {
        expect(page.people.map((c) => c.id)).toContain(only.id === wa ? im : wa);
        seen++;
      }
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toBe(2);
    const found = await r.api.search('dana');
    const ids = [...found.chats, ...found.people].map((c) => c.id);
    expect(ids).toContain(wa);
    expect(ids).toContain(im);
  });

  test("a member's thread is that member's messages alone, under its own id, with no network label", async () => {
    const r = await rig();
    for (const member of MEMBERS) {
      const id = await r.chatId(member);
      const thread = await r.api.thread(id, 200);
      const theirs = await r.fake.messages(member);
      expect(thread.length).toBeGreaterThan(0);
      expect(thread).toHaveLength(theirs.length);
      for (const m of thread) expect(m).toMatchObject({ chatId: id, network: null });
    }
  });

  test('an inbound message on a member shows on that member alone (events and reads)', async () => {
    const r = await rig();
    const stream = await r.listen();
    for (const member of MEMBERS) {
      const id = await r.chatId(member);
      const other = await r.chatId(MEMBERS.find((m) => m !== member)!);
      const mark = stream.mark();
      const before = await r.api.chat(id);
      const text = uniqueText(`inbound via ${NETWORK_OF[member]}`);
      await r.fake.inbound({ chatID: member, text });
      const m = await stream.message('inbound on the member', id, (x) => x.text === text, { since: mark });
      expect(m.event.message).toMatchObject({ chatId: id, network: null, sender: { name: 'Dana Whitlock', isMe: false } });
      const c = await stream.chat('member updated', id, (x) => x.preview?.text === text, { since: mark });
      expect(m.index).toBeLessThan(c.index);
      expect(c.event.chat).toMatchObject({ unreadCount: before.unreadCount + 1, unread: true });
      expect((await r.api.messages(id, { limit: 1 })).items[0]).toMatchObject({ text, chatId: id });
      expect((await rowsWithText(r, other, text))).toHaveLength(0);
    }
    await settle(3);
    // Nothing ever mentioned the merged chat.
    const chatIds = new Set([
      ...stream.ofType('message.upserted').map((e) => e.message.chatId),
      ...stream.ofType('chat.upserted').map((e) => e.chat.id),
    ]);
    expect(chatIds.has(C.merged)).toBe(false);
  });

  test('a dry send on a member lands in that member\'s thread, local only', async () => {
    const r = await rig();
    const id = await r.chatId(C.mergedWhatsApp);
    const text = uniqueText('dry to a member');
    const msg = await sendText(r, id, text);
    expect(await awaitDelivery(r, id, msg.id, 'sent')).toMatchObject({ chatId: id, localOnly: true });
    expect((await r.api.messages(id, { limit: 1 })).items[0]!.id).toBe(msg.id);
    expect(await rowsWithText(r, await r.chatId(C.mergedIMessage), text)).toHaveLength(0);
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('a live send goes to the member it was written on, once; one row, there and nowhere else', async () => {
    for (const echoMode of ['final-only', 'pending-then-final'] as const) {
      await withRig({ mode: 'live', fake: { echoMode, sendDelayMs: 150 } }, async (r) => {
        const id = await r.chatId(C.mergedIMessage);
        const text = uniqueText(`live to a member (${echoMode})`);
        const msg = await sendText(r, id, text);
        const sent = await awaitDelivery(r, id, msg.id, 'sent', 8000);
        await settle(4);

        const sends = await r.fake.sendCalls();
        expect(sends.map((c) => c.path)).toEqual([`/v1/chats/${C.mergedIMessage}/messages`]);
        const delivered = await r.fake.delivered(text);
        expect(delivered.map((d) => d.chatID)).toEqual([C.mergedIMessage]);

        const rows = await rowsWithText(r, id, text);
        expect(rows.map((m) => m.id)).toEqual([msg.id]);
        expect(rows[0]).toMatchObject({ chatId: id, delivery: 'sent', localOnly: false });
        expect(sent.chatId).toBe(id);
        expect(await rowsWithText(r, await r.chatId(C.mergedWhatsApp), text)).toHaveLength(0);
        expect((await r.api.chat(id)).preview).toMatchObject({ text, isMe: true });
      });
    }
  });

  test('live writes on a member reach Beeper as that member: archive, then an inbound on it brings it back', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const id = await r.chatId(C.mergedIMessage);
      expect(await r.api.patchChat(id, { archived: true })).toMatchObject({ archived: true, view: 'archive' });
      await eventually('Beeper archived the member', async () => expect((await r.fake.chat(C.mergedIMessage)).isArchived).toBe(true));
      await settle(2);
      expect((await r.api.allChats('archive')).some((c) => c.id === id)).toBe(true);
      // The other platform is its own chat: it stays where it was.
      expect(await r.api.chat(await r.chatId(C.mergedWhatsApp))).toMatchObject({ archived: false, view: 'inbox' });
      const text = uniqueText('member wake up');
      await r.fake.inbound({ chatID: C.mergedIMessage, text });
      await eventually('back in the inbox', async () => expect(await r.api.chat(id)).toMatchObject({ archived: false, view: 'inbox', preview: { text } }));
    });
  });
});

contractInvariants();
