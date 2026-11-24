/**
 * Scenario 4: dry-run send. CONTRACT §3 "The gate" (accepted in dry), §4
 * "Identity", "Send" and "Lifecycle", §2 "Events" and "Read-your-writes".
 */
import { describe, expect, test } from 'bun:test';
import { localMessageId } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, deliverySteps, newClientId, rowsWithText, sendText, settle, uniqueText, useRig, waitFor } from '../harness/index.ts';

const rig = useRig(); // a fresh core starts in dry mode
const C = SEED.chats;

describe('§3 accepted in dry: "the op is terminal at once ... never sent"', () => {
  test('§4 Send: 201, id === localMessageId(clientId), queued → sent with localOnly:true; message event before chat event; nothing reaches Beeper', async () => {
    const r = await rig();
    expect((await r.api.status()).mode).toBe('dry');
    const chatId = await r.chatId(C.plain);
    const stream = await r.listen();
    const mark = stream.mark();
    const clientId = newClientId();
    const text = uniqueText('dry send');

    const t0 = Date.now();
    const { status, message } = await r.api.send(chatId, { clientId, text });
    expect(status).toBe(201);
    expect(message).toMatchObject({
      id: localMessageId(clientId),
      chatId,
      text,
      kind: 'text',
      delivery: 'queued',
      sender: { isMe: true },
      error: null,
      deleted: false,
      edited: false,
      replyToId: null,
      attachments: [],
      reactions: [],
    });
    // "sendAt = requested time or now + settings.undoSendMs" (undoSendMs defaults to 0).
    expect(Math.abs(message.sendAt! - t0)).toBeLessThan(1000);

    // §2 read-your-writes: the thread shows it at once, as the newest message.
    const tail = (await r.api.messages(chatId, { limit: 5 })).items.at(-1)!;
    expect(tail.id).toBe(message.id);
    expect(tail.text).toBe(text);

    // Lifecycle in dry: queued ──(sendAt reached)──> sent (localOnly). No 'sending'.
    const sent = await stream.message('our message is sent', chatId, (m) => m.id === message.id && m.delivery === 'sent', { since: mark });
    expect(sent.event.message).toMatchObject({ id: message.id, delivery: 'sent', localOnly: true, sendAt: null, error: null, text });
    expect(deliverySteps(stream, message.id, mark)).toEqual(['queued', 'sent']);

    // §2 Events: "a commit that touches a message and its chat emits the message event first, then the chat event".
    const queued = await stream.message('the queued upsert', chatId, (m) => m.id === message.id && m.delivery === 'queued', { since: mark });
    const chat = await stream.chat('the chat now previews our message', chatId, (c) => c.preview?.text === text, { since: mark });
    expect(queued.index).toBeLessThan(chat.index);
    expect(chat.event.chat.preview).toMatchObject({ text, isMe: true, media: null });
    expect(chat.event.chat.lastActivity).toBeGreaterThanOrEqual(message.ts);

    // GET agrees with the events.
    expect(await awaitDelivery(r, chatId, message.id, 'sent')).toMatchObject({ localOnly: true });
    expect((await r.api.chat(chatId)).preview).toMatchObject({ text, isMe: true });
    expect((await r.api.status()).dryRun.messages).toBeGreaterThanOrEqual(1);

    // Give core every chance to leak it, then ask Beeper what it received.
    await settle(3);
    expect(await r.fake.mutating()).toEqual([]);
    expect(await r.fake.delivered(text)).toEqual([]);
    expect(await rowsWithText(r, chatId, text)).toHaveLength(1);
  });

  test('§4 Send: "same clientId again: 200 + the existing Message, nothing new is sent"', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const clientId = newClientId();
    const text = uniqueText('dry replay');
    const first = await sendText(r, chatId, text, { clientId });
    const sent = await awaitDelivery(r, chatId, first.id, 'sent');

    const again = await r.api.send(chatId, { clientId, text });
    expect(again.status).toBe(200);
    expect(again.message).toEqual(sent);
    // Even with a different text the clientId wins: it is an idempotency key.
    const other = await r.api.send(chatId, { clientId, text: 'something else entirely' });
    expect(other.status).toBe(200);
    expect(other.message).toEqual(sent);

    expect(await rowsWithText(r, chatId, text)).toHaveLength(1);
    expect(await rowsWithText(r, chatId, 'something else entirely')).toHaveLength(0);
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('§3 "sends still honour sendAt/undo timing so the UI behaves identically": queued until sendAt, then sent (localOnly)', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const stream = await r.listen();
    const sendAt = Date.now() + 1200;
    const msg = await sendText(r, chatId, uniqueText('dry later'), { sendAt });
    expect(msg.sendAt).toBe(sendAt);
    // Still queued, with the same sendAt, until shortly before its time...
    await waitFor('250 ms before sendAt', () => Date.now() >= sendAt - 250);
    if (Date.now() < sendAt - 50) expect(await r.api.findMessage(chatId, msg.id)).toMatchObject({ delivery: 'queued', sendAt });
    // ...and sent, locally only, once it has passed. Not earlier.
    const sent = await stream.message('sent', chatId, (m) => m.id === msg.id && m.delivery === 'sent', { timeoutMs: 4000 });
    expect(sent.at).toBeGreaterThanOrEqual(sendAt - 20);
    expect(sent.event.message.localOnly).toBe(true);
    expect(deliverySteps(stream, msg.id)).toEqual(['queued', 'sent']);
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('§4 Delete in dry: a queued message is removed outright (204 + message.removed), exactly as in live', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const stream = await r.listen();
    const text = uniqueText('dry undo');
    const msg = await sendText(r, chatId, text, { sendAt: Date.now() + 60_000 });
    const mark = stream.mark();
    expect(await r.api.del(chatId, msg.id)).toBeNull();
    const removed = await stream.waitFor('message.removed', (e) => e.type === 'message.removed' && e.messageId === msg.id, { since: mark });
    expect(removed.event).toMatchObject({ type: 'message.removed', chatId, messageId: msg.id });
    expect(await rowsWithText(r, chatId, text)).toEqual([]);
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('SendMessageRequest.replyToId: the reply points at its target and quotes it', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const target = (await r.api.messages(chatId, { limit: 50 })).items.find((m) => m.text === 'Bring the big watering can!')!;
    const msg = await sendText(r, chatId, uniqueText('dry reply'), { replyToId: target.id });
    expect(msg.replyToId).toBe(target.id);
    expect(msg.replyToText).toBeString();
    expect(target.text.startsWith(msg.replyToText!.replace(/(\.\.\.|…)$/, ''))).toBe(true);
    await awaitDelivery(r, chatId, msg.id, 'sent');
    expect(await r.fake.mutating()).toEqual([]);
  });

  test('a dry send to a chat in the archive view stays local too, and the row keeps its id for life', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.archived);
    const text = uniqueText('dry archived');
    const msg = await sendText(r, chatId, text);
    await awaitDelivery(r, chatId, msg.id, 'sent');
    await settle(3);
    const rows = await rowsWithText(r, chatId, text);
    expect(rows.map((m) => m.id)).toEqual([msg.id]);
    expect(rows[0]).toMatchObject({ delivery: 'sent', localOnly: true });
    expect(await r.fake.mutating()).toEqual([]);
  });
});

contractInvariants();
