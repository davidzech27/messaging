/** The strict shape checker, tested on hand-made objects: it must accept the contract and catch each kind of drift. */
import { afterEach, describe, expect, test } from 'bun:test';
import type { Chat, Message, Status } from '@bxs/contract';
import { ContractChecker, resetTracking, violations } from '../contract-check.ts';

const ORIGIN = 'http://127.0.0.1:4747';
const check = () => new ContractChecker({ origin: ORIGIN, hiddenChatIds: new Set(['hidden-member']) }, `unit#${Math.random()}`);
afterEach(resetTracking);

const chat = (over: Partial<Chat> = {}): Chat => ({
  id: 'c1',
  rev: 7,
  title: 'Juniper Hale',
  kind: 'dm',
  network: 'WhatsApp',
  avatar: null,
  handle: 'juniper',
  identity: [],
  primary: false,
  notes: '',
  labels: [],
  view: 'inbox',
  lastActivity: 1_764_000_000_000,
  preview: { text: 'hi', media: null, senderName: 'Juniper Hale', isMe: false, ts: 1_764_000_000_000 },
  unreadCount: 0,
  unread: false,
  archived: false,
  pinned: false,
  muted: false,
  lowPriority: false,
  draft: null,
  can: { send: true, reply: true, react: true, edit: true, delete: true, deleteWithin: null },
  faces: [],
  participantCount: 2,
  participants: null,
  localOnly: false,
  ...over,
});

const message = (over: Partial<Message> = {}): Message => ({
  id: 'm1',
  chatId: 'c1',
  rev: 9,
  sortKey: '0001',
  ts: 1_764_000_000_000,
  sender: { id: 'u1', name: 'Juniper Hale', isMe: false },
  text: 'hi',
  rich: null,
  kind: 'text',
  attachments: [],
  links: [],
  replyToId: null,
  replyToText: null,
  reactions: [],
  edited: false,
  history: [],
  deleted: false,
  delivery: null,
  error: null,
  sendAt: null,
  seen: false,
  localOnly: false,
  network: null,
  ...over,
});

const status = (): Status => ({
  contract: 1,
  mode: 'dry',
  modeLocked: false,
  liveChats: null,
  beeper: { state: 'connected', live: true, version: '1', error: null },
  sync: { state: 'idle', lastReconcileAt: 1_764_000_000_000 },
  pending: { queued: 0, failed: 0 },
  dryRun: { messages: 0, changes: 0 },
  settings: { undoSendMs: 0 },
  seq: 12,
  epoch: 'e1',
});

describe('accepts what the contract describes', () => {
  test('a chat, a message, pages, a search response, a status, every event type, an error body', () => {
    const c = check();
    c.chat(chat(), 't', 'null');
    c.chat(chat({ id: 'c2', participants: [{ id: 'u', name: 'n', isMe: true, avatar: null, chatId: null }] }), 't', 'array');
    c.message(message(), 't');
    c.message(message({ id: 'local:abcdefgh', sender: { id: 'me', name: 'Me', isMe: true }, delivery: 'queued', sendAt: 1_764_000_000_500, rev: 10 }), 't');
    c.message(message({ id: 'm3', deleted: true, text: '', rev: 11 }), 't');
    c.message(message({ id: 'm4', kind: 'media', attachments: [{ kind: 'image', name: 'a.png', mime: 'image/png', bytes: 3, width: 1, height: 1, url: '/api/assets/abc' }] }), 't');
    c.chatsPage({ items: [chat()], nextCursor: null, seq: 12, people: [] }, 't');
    c.messagesPage({ items: [message(), message({ id: 'm2', sortKey: '0002' })], hasMore: false, seq: 12 }, 't');
    c.search({ chats: [chat()], messages: [{ message: message(), chat: { id: 'c1', title: 'Juniper Hale', network: 'WhatsApp' } }], people: [] }, 't');
    c.status(status(), 't');
    c.error({ error: { code: 'not_found', message: 'no' } }, 't', 404);
    c.event({ type: 'hello', status: status() }, 't');
    c.event({ type: 'status', seq: 13, status: status() }, 't');
    c.event({ type: 'chat.upserted', seq: 7, chat: chat() }, 't');
    c.event({ type: 'chat.removed', seq: 14, chatId: 'c9' }, 't');
    c.event({ type: 'message.upserted', seq: 9, message: message() }, 't');
    c.event({ type: 'message.removed', seq: 15, chatId: 'c1', messageId: 'm1' }, 't');
    c.event({ type: 'notice', seq: 16, notice: { level: 'error', text: 'x', chatId: null, messageId: null } }, 't');
    c.event({ type: 'reset', seq: 17 }, 't');
    expect(violations).toEqual([]);
  });
});

describe('catches drift', () => {
  const cases: Array<[what: string, run: (c: ContractChecker) => void, expected: string]> = [
    ['a missing field', (c) => c.chat({ ...chat(), draft: undefined }, 't', 'null'), 'Chat.draft: missing'],
    ['an absent key', (c) => { const { muted: _m, ...rest } = chat(); c.chat(rest, 't', 'null'); }, 'Chat.muted: missing'],
    ['an extra key (e.g. the removed snoozedUntil)', (c) => c.chat({ ...chat(), snoozedUntil: null }, 't', 'null'), 'Chat.snoozedUntil: unexpected key'],
    ['the removed snoozed view', (c) => c.chat({ ...chat(), view: 'snoozed' }, 't', 'null'), 'Chat.view: expected one of'],
    ['a view that contradicts the flags', (c) => c.chat(chat({ archived: true, view: 'inbox' }), 't', 'null'), 'derive "archive"'],
    ['unread false with a count', (c) => c.chat(chat({ unreadCount: 2 }), 't', 'null'), 'Chat.unread: false although unreadCount is 2'],
    ['participants in a list', (c) => c.chat(chat({ participants: [] }), 't', 'null'), 'must be null in list responses and events'],
    ['no participants from GET chat', (c) => c.chat(chat(), 't', 'array'), 'must be populated by GET /api/chats/:id'],
    ['a merged chat presented as a chat', (c) => c.chat(chat({ id: 'hidden-member' }), 't', 'null'), 'is a merged chat and must never be presented'],
    ['seconds instead of milliseconds', (c) => c.message(message({ ts: 1_764_000_000 }), 't'), 'Message.ts: expected epoch milliseconds'],
    ['an ISO string for a time', (c) => c.message({ ...message(), ts: '2026-11-24T00:00:00Z' }, 't'), 'Message.ts: expected epoch milliseconds'],
    ['a tombstone that kept its text', (c) => c.message(message({ deleted: true }), 't'), "tombstone must have text '' and attachments []"],
    ['sendAt on a message that is not queued', (c) => c.message(message({ id: 'local:x', sender: { id: 'me', name: 'Me', isMe: true }, delivery: 'sent', sendAt: 1_764_000_000_000 }), 't'), "Message.sendAt: set although delivery is \"sent\""],
    ['failed without an error', (c) => c.message(message({ sender: { id: 'me', name: 'Me', isMe: true }, delivery: 'failed' }), 't'), "Message.error: null although delivery is 'failed'"],
    ['a delivery state on an inbound message', (c) => c.message(message({ delivery: 'sent' }), 't'), 'inbound must be null'],
    ['a message under a merged chat id', (c) => c.message(message({ chatId: 'hidden-member' }), 't'), 'chatId must be a chat that can appear in a list'],
    ['an attachment url on another origin', (c) => c.message(message({ kind: 'media', attachments: [{ kind: 'image', name: null, mime: null, bytes: null, width: null, height: null, url: 'http://127.0.0.1:23373/v1/assets/serve?url=x' }] }), 't'), 'is not same-origin with core'],
    ['more names than the count allows', (c) => c.message(message({ reactions: [{ key: '👍', count: 1, mine: false, by: [{ name: 'A', avatar: null, isMe: false }, { name: 'A', avatar: null, isMe: false }], image: null }] }), 't'), 'Message.reactions: "👍" names 2 people for a count of 1'],
    ['a reaction of the user that does not name them', (c) => c.message(message({ reactions: [{ key: '👍', count: 1, mine: true, by: [{ name: 'A', avatar: null, isMe: false }], image: null }] }), 't'), 'is mine but names the user 0 times'],
    ['duplicate reaction keys', (c) => c.message(message({ reactions: [{ key: '👍', count: 1, mine: false, by: [{ name: 'A', avatar: null, isMe: false }], image: null }, { key: '👍', count: 1, mine: true, by: [{ name: 'Me', avatar: null, isMe: true }], image: null }] }), 't'), 'Message.reactions: duplicate keys'],
    ["someone's other chat that is also listed", (c) => c.chatsPage({ items: [chat({ identity: ['name:a b'] })], nextCursor: null, seq: 12, people: [chat({ identity: ['name:a b'] })] }, 't'), 'is also listed, or is there twice'],
    ['a chat sent along that is nobody\'s other chat', (c) => c.chatsPage({ items: [chat()], nextCursor: null, seq: 12, people: [chat({ id: 'other', identity: ['name:x y'] })] }, 't'), "is nobody's other chat"],
    ['a page whose item is newer than its seq', (c) => c.chatsPage({ items: [chat({ rev: 99 })], nextCursor: null, seq: 12, people: [] }, 't'), "rev 99 exceeds the page's seq 12"],
    ['a thread page out of order', (c) => c.messagesPage({ items: [message({ sortKey: '2' }), message({ id: 'm2', sortKey: '1' })], hasMore: false, seq: 12 }, 't'), 'not strictly ascending by sortKey'],
    ['an undo window out of range', (c) => c.status({ ...status(), settings: { undoSendMs: 60_001 } }, 't'), 'expected an integer in 0–60000'],
    ['the wrong error code for the HTTP status', (c) => c.error({ error: { code: 'bad_request', message: 'x' } }, 't', 404), 'with HTTP 404 (expected not_found)'],
    ['a bare-id event', (c) => c.event({ type: 'message.upserted', seq: 3, message: { id: 'm1', chatId: 'c1' } }, 't'), 'message.upserted.message.rev: missing'],
    ['an unknown event type', (c) => c.event({ type: 'chat.snoozed', seq: 3 }, 't'), 'unknown type "chat.snoozed"'],
    ['two contents at one rev (the rev rule)', (c) => { c.chat(chat(), 'first', 'null'); c.chat(chat({ pinned: true }), 'second', 'null'); }, 'rev rule: chat c1 was seen with two different contents at rev 7'],
  ];
  for (const [what, run, expected] of cases) {
    test(what, () => {
      run(check());
      expect(violations.join('\n')).toContain(expected);
    });
  }

  test('the same content at the same rev is fine, with or without participants', () => {
    const c = check();
    c.chat(chat(), 'list', 'null');
    c.chat(chat({ participants: [{ id: 'u', name: 'n', isMe: true, avatar: null, chatId: null }] }), 'GET chat', 'array');
    c.event({ type: 'chat.upserted', seq: 7, chat: chat() }, 'event');
    expect(violations).toEqual([]);
  });
});
