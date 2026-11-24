import { describe, expect, test } from 'bun:test';
import { emojiOnly, initials, previewLine, safeImage, threadMessages, threadsOf } from '../src/model.ts';
import { chat, message } from './fixtures.ts';

const m = (id: string, replyToId: string | null = null) => message({ id, sortKey: id, replyToId });

describe('threadsOf', () => {
  test('a message and everything that replies to it, directly or through another reply', () => {
    const list = [m('a'), m('b', 'a'), m('c'), m('d', 'b'), m('e', 'c')];
    const { rootOf, replies } = threadsOf(list);
    expect([...rootOf]).toEqual([
      ['b', 'a'],
      ['a', 'a'],
      ['d', 'a'],
      ['e', 'c'],
      ['c', 'c'],
    ]);
    expect([...replies]).toEqual([
      ['a', 2],
      ['c', 1],
    ]);
  });
  test('a reply to a message that is not loaded belongs to no thread', () => {
    const { rootOf, replies } = threadsOf([m('a'), m('b', 'gone')]);
    expect(rootOf.size).toBe(0);
    expect(replies.size).toBe(0);
  });
  test('two messages that claim to reply to each other do not hang it', () => {
    expect(() => threadsOf([m('a', 'b'), m('b', 'a')])).not.toThrow();
  });
});

describe('threadMessages', () => {
  const list = [m('a'), m('b', 'a'), m('c'), m('d', 'b')];
  test('the thread, oldest first', () => {
    expect(threadMessages(list, 'a')?.map((x) => x.id)).toEqual(['a', 'b', 'd']);
  });
  test('null when nothing is asked for, or the thread is not there', () => {
    expect(threadMessages(list, null)).toBeNull();
    expect(threadMessages(list, 'c')).toBeNull();
    expect(threadMessages(list, 'nope')).toBeNull();
  });
});

describe('emojiOnly', () => {
  test('one to three emoji, however they are built', () => {
    for (const s of ['🙏', '🔥🔥🔥', '👩‍👩‍👧‍👦', '🏳️‍🌈 👍🏽', '🇸🇪', ' ❤️ ']) expect(emojiOnly(s)).toBe(true);
  });
  test('not four, not with words, not digits or nothing', () => {
    for (const s of ['🔥🔥🔥🔥', 'ok 👍', '123', '#', '', '   ', 'a']) expect(emojiOnly(s)).toBe(false);
  });
});

describe('initials', () => {
  test('first and last word, upper case; one word gives one letter', () => {
    expect(initials('Tobias Renner')).toBe('TR');
    expect(initials('amélie de la fournier')).toBe('AF');
    expect(initials('Mum')).toBe('M');
    expect(initials('Flat 4B')).toBe('F4');
  });
  test('punctuation is not a letter; nothing usable gives #', () => {
    expect(initials('<img src=x onerror=alert(1)>')).toBe('I1');
    expect(initials('+1 (928) 555-0100')).toBe('10');
    expect(initials('🙂')).toBe('#');
    expect(initials('')).toBe('#');
  });
});

describe('safeImage', () => {
  const base = 'http://127.0.0.1:4173/';
  test('same origin, and inline images', () => {
    expect(safeImage('/api/chats/x/avatar?v=1', base)).toBe('http://127.0.0.1:4173/api/chats/x/avatar?v=1');
    expect(safeImage('data:image/png;base64,AAAA', base)).toBe('data:image/png;base64,AAAA');
  });
  test('nothing else', () => {
    for (const url of ['https://example.com/a.png', 'javascript:alert(1)', 'data:text/html,<script>1</script>', '//example.com/a.png']) {
      expect(safeImage(url, base)).toBeNull();
    }
    expect(safeImage(null, base)).toBeNull();
    expect(safeImage('/api/x')).toBeNull();
  });
});

describe('previewLine with several unread', () => {
  const preview = { text: 'see you there', media: null, senderName: 'Mara Lindqvist', isMe: false, ts: 0 };
  test('says how many, unless there is a draft', () => {
    expect(previewLine(chat({ unreadCount: 2, unread: true, preview }))).toBe('2 new messages');
    expect(previewLine(chat({ unreadCount: 1, unread: true, preview }))).toBe('see you there');
    expect(previewLine(chat({ unreadCount: 3, unread: true, draft: 'hm', preview }))).toBe('Draft: hm');
  });
});
