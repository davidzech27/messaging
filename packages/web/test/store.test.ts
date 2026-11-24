import { beforeEach, describe, expect, test } from 'bun:test';
import { cell } from '../src/cell.ts';
import {
  applyChats,
  applyEventMessage,
  applyMessages,
  applyStatus,
  chats,
  dropEverything,
  dropMessage,
  getMessage,
  holdThread,
  putChat,
  putMessage,
  status,
  threads,
} from '../src/store.ts';
import { chat, message, status as statusOf } from './fixtures.ts';

beforeEach(dropEverything);

describe('cell', () => {
  test('a read right after a write sees the write', () => {
    const c = cell(1);
    c.set(2);
    expect(c.get()).toBe(2);
  });
  test('watchers hear changes, not repeats, until stopped', () => {
    const c = cell('a');
    let heard = 0;
    const stop = c.watch(() => heard++);
    c.set('b');
    c.set('b');
    stop();
    c.set('c');
    expect(heard).toBe(1);
  });
});

describe('store', () => {
  test('HTTP responses and events go through the same rule, in any order', () => {
    applyChats([chat({ rev: 5, title: 'from event' })]);
    applyChats([chat({ rev: 4, title: 'late response' })]);
    expect(chats.get().get('c1')!.title).toBe('from event');
  });
  test('an optimistic copy keeps its rev, so only something newer from core replaces it', () => {
    applyChats([chat({ rev: 5 })]);
    putChat({ ...chats.get().get('c1')!, unread: false, draft: 'typing' });
    applyChats([chat({ rev: 5, draft: null })]);
    expect(chats.get().get('c1')!.draft).toBe('typing');
    applyChats([chat({ rev: 6, draft: null })]);
    expect(chats.get().get('c1')!.draft).toBeNull();
  });
  test('messages for a thread we do not hold are dropped', () => {
    applyEventMessage(message());
    expect(threads.get().has('c1')).toBe(false);
  });
  test('a thread is held from the moment its fetch is issued', () => {
    holdThread('c1');
    applyEventMessage(message({ id: 'm9', sortKey: '0009' }));
    applyMessages('c1', [message({ id: 'm1' }), message({ id: 'm2', sortKey: '0002' })], { ready: true, hasMore: true });
    expect(threads.get().get('c1')!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm9']);
    expect(threads.get().get('c1')!.ready).toBe(true);
  });
  test('an event older than the loaded window does not punch a hole in it', () => {
    holdThread('c1');
    applyMessages('c1', [message({ id: 'm5', sortKey: '0005' })], { ready: true, hasMore: true });
    applyEventMessage(message({ id: 'm1', sortKey: '0001' }));
    expect(threads.get().get('c1')!.messages.map((m) => m.id)).toEqual(['m5']);
  });
  test('an optimistic row is replaced by core under the same id, or dropped', () => {
    holdThread('c1');
    putMessage(message({ id: 'local:x', rev: 0, sortKey: '￿', delivery: 'queued' }));
    applyMessages('c1', [message({ id: 'local:x', rev: 3, sortKey: '0003', delivery: 'sent' })]);
    expect(threads.get().get('c1')!.messages).toHaveLength(1);
    expect(getMessage('c1', 'local:x')!.delivery).toBe('sent');
    dropMessage('c1', 'local:x');
    expect(getMessage('c1', 'local:x')).toBeUndefined();
  });
  test('status copies from one epoch are ordered by seq; a new epoch always wins', () => {
    applyStatus(statusOf({ seq: 10, mode: 'dry' }));
    applyStatus(statusOf({ seq: 9, mode: 'live' }));
    expect(status.get()!.mode).toBe('dry');
    applyStatus(statusOf({ seq: 1, epoch: 'e2', mode: 'live' }));
    expect(status.get()!.mode).toBe('live');
  });
});
