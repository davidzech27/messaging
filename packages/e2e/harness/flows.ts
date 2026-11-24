/** Small, named steps that many tests share. */
import { expect } from 'bun:test';
import { localMessageId, type Delivery, type Message, type SendMessageRequest } from '@bxs/contract';
import type { Rig } from './rig.ts';
import type { EventStream } from './sse.ts';
import { eventually } from './wait.ts';

export const newClientId = (): string => crypto.randomUUID();

/** A text no other test or seed message contains, so it can be searched for and counted. */
export const uniqueText = (label: string): string => `${label} ${crypto.randomUUID().slice(0, 13)}`;

/** POST a new message and check the acceptance promises of CONTRACT §4 "Send". */
export async function sendText(rig: Rig, chatId: string, text: string, extra: Partial<SendMessageRequest> = {}): Promise<Message> {
  const clientId = extra.clientId ?? newClientId();
  const { status, message } = await rig.api.send(chatId, { ...extra, clientId, text });
  expect(status).toBe(201);
  expect(message.id).toBe(localMessageId(clientId));
  expect(message.chatId).toBe(chatId);
  expect(message.delivery).toBe('queued');
  expect(message.sender.isMe).toBe(true);
  return message;
}

/** Wait (by reading the thread) until a message reaches a delivery state. */
export function awaitDelivery(rig: Rig, chatId: string, messageId: string, state: Delivery, timeoutMs = 6000): Promise<Message> {
  return eventually(
    `message ${messageId} has delivery '${state}'`,
    async () => {
      const m = await rig.api.findMessage(chatId, messageId);
      expect(m).not.toBeNull();
      expect(m!.delivery).toBe(state);
      return m!;
    },
    { timeoutMs },
  );
}

/** The delivery states a message went through according to the event stream, consecutive repeats collapsed. */
export function deliverySteps(stream: EventStream, messageId: string, since = 0): Array<Delivery | null> {
  const steps: Array<Delivery | null> = [];
  for (const e of stream.ofType('message.upserted', since)) {
    if (e.message.id !== messageId) continue;
    if (steps.at(-1) !== e.message.delivery) steps.push(e.message.delivery);
  }
  return steps;
}

/** Rows of a thread (newest 200) carrying exactly this text. */
export async function rowsWithText(rig: Rig, chatId: string, text: string): Promise<Message[]> {
  return (await rig.api.messages(chatId, { limit: 200 })).items.filter((m) => m.text === text);
}

/** Run `fn`, expect it to reject, return what it rejected with. */
export async function rejection(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to fail, but it succeeded');
}
