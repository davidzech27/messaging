import { describe, expect, test } from 'bun:test';
import type { RichBlock } from '@bxs/contract';
import {
  hintsFor,
  platformRank,
  memberLine,
  previewLine,
  compareChats,
  inWindow,
  keyAfter,
  linkify,
  richLines,
  listFor,
  mergeChat,
  mergeMessages,
  oldestKey,
  parseCommand,
  safeHref,
  statusText,
  supersedes,
  toRuns,
  UNSEND_WINDOW_MS,
  unsendable,
} from '../src/model.ts';
import { chat, message, status } from './fixtures.ts';

describe('rev rule', () => {
  test('anything replaces nothing', () => {
    expect(supersedes(undefined, { rev: 0 })).toBe(true);
  });
  test('an incoming copy at the same or a lower rev is discarded', () => {
    expect(supersedes({ rev: 5 }, { rev: 5 })).toBe(false);
    expect(supersedes({ rev: 5 }, { rev: 4 })).toBe(false);
    expect(supersedes({ rev: 5 }, { rev: 6 })).toBe(true);
  });
  test('any copy from core replaces an optimistic row at rev 0', () => {
    expect(supersedes({ rev: 0 }, { rev: 1 })).toBe(true);
    expect(supersedes({ rev: 0 }, { rev: 0 })).toBe(false);
  });

  test('mergeChat replaces the whole object', () => {
    const held = chat({ rev: 2, title: 'old', draft: 'd' });
    const incoming = chat({ rev: 3, title: 'new' });
    expect(mergeChat(held, incoming)).toBe(incoming);
  });
  test('mergeChat returns the held object itself when it discards', () => {
    const held = chat({ rev: 3 });
    expect(mergeChat(held, chat({ rev: 3, title: 'replay' }))).toBe(held);
    expect(mergeChat(held, chat({ rev: 2, title: 'stale' }))).toBe(held);
  });
  test('participants: null from a list or event does not erase a held list', () => {
    const people = [{ id: 'u1', name: 'Mara', isMe: false, avatar: null, chatId: null }];
    const merged = mergeChat(chat({ rev: 2, participants: people }), chat({ rev: 3, title: 'new', participants: null }));
    expect(merged.title).toBe('new');
    expect(merged.participants).toBe(people);
  });
  test('the chat fetched whole at the rev already held brings its participants, and nothing else', () => {
    const people = [{ id: 'u1', name: 'Mara', isMe: false, avatar: null, chatId: null }];
    const merged = mergeChat(chat({ rev: 4, title: 'held', participants: null }), chat({ rev: 4, title: 'other', participants: people }));
    expect([merged.title, merged.participants]).toEqual(['held', people]);
    const older = mergeChat(chat({ rev: 4, participants: null }), chat({ rev: 3, participants: people }));
    expect(older.participants).toBe(null);
  });
  test('a newer non-null participants list does replace the held one', () => {
    const merged = mergeChat(chat({ rev: 2, participants: [] }), chat({ rev: 3, participants: [{ id: 'u2', name: 'B', isMe: true, avatar: null, chatId: null }] }));
    expect(merged.participants).toHaveLength(1);
  });
});

describe('memberLine', () => {
  const p = (name: string, isMe = false) => ({ id: name, name, isMe, avatar: null, chatId: null });
  test('everyone but you, by first name, the last joined with and', () => {
    expect(memberLine([p('Me', true), p('Kenji Mori'), p('Sofia Alvarez'), p('Oskar Nyberg')])).toBe('Kenji, Sofia and Oskar');
  });
  test('the full name where two share a first name; one other is just them', () => {
    expect(memberLine([p('Alex Kim'), p('Alex Roe'), p('Bo')])).toBe('Alex Kim, Alex Roe and Bo');
    expect(memberLine([p('Me', true), p('Ines Okafor')])).toBe('Ines');
  });
});

describe('list', () => {
  const a = chat({ id: 'a', lastActivity: 300 });
  const b = chat({ id: 'b', lastActivity: 200 });
  const c = chat({ id: 'c', lastActivity: 200 });
  const archived = chat({ id: 'x', lastActivity: 999, view: 'archive' });
  const low = chat({ id: 'y', lastActivity: 998, view: 'low' });

  test('newest first, ties by id ascending', () => {
    expect([c, a, b].sort(compareChats).map((x) => x.id)).toEqual(['a', 'b', 'c']);
  });
  test('membership is chat.view, nothing else', () => {
    expect(listFor([archived, c, low, a, b], 'inbox', null).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect(listFor([archived, c, low, a, b], 'archive', null).map((x) => x.id)).toEqual(['x']);
  });
  test('a chat whose view changes leaves one list and joins the other', () => {
    const moved = { ...a, view: 'archive' as const };
    expect(listFor([moved, b], 'inbox', null).map((x) => x.id)).toEqual(['b']);
    expect(listFor([moved, b], 'archive', null).map((x) => x.id)).toEqual(['a']);
  });
  test('chats below the floor of the last fetched page wait for paging', () => {
    const old = chat({ id: 'old', lastActivity: 50 });
    const floor = { lastActivity: 200, id: 'b' };
    expect(listFor([a, b, c, old], 'inbox', floor).map((x) => x.id)).toEqual(['a', 'b']);
    expect(listFor([a, b, c, old], 'inbox', null).map((x) => x.id)).toEqual(['a', 'b', 'c', 'old']);
  });
  test('a chat that becomes active surfaces above the floor', () => {
    const woke = chat({ id: 'old', lastActivity: 400 });
    expect(listFor([a, b, woke], 'inbox', { lastActivity: 200, id: 'b' }).map((x) => x.id)).toEqual(['old', 'a', 'b']);
  });
});

describe('thread', () => {
  const m1 = message({ id: 'm1', sortKey: '0001' });
  const m2 = message({ id: 'm2', sortKey: '0002' });
  const m3 = message({ id: 'm3', sortKey: '0003' });

  test('sorted by sortKey whatever the arrival order', () => {
    expect(mergeMessages([], [m3, m1, m2]).map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
    expect(mergeMessages([m1, m3], [m2]).map((m) => m.id)).toEqual(['m1', 'm2', 'm3']);
  });
  test('one row per id; replays and stale copies are discarded', () => {
    const held = [m1, message({ id: 'm2', sortKey: '0002', rev: 5, text: 'current' })];
    const merged = mergeMessages(held, [message({ id: 'm2', sortKey: '0002', rev: 5, text: 'replay' }), m2]);
    expect(merged).toBe(held);
  });
  test('a newer copy replaces the row in place', () => {
    const merged = mergeMessages([m1, m2], [message({ id: 'm1', sortKey: '0001', rev: 9, text: 'edited' })]);
    expect(merged.map((m) => m.text)).toEqual(['edited', 'hi']);
  });
  test('a row is re-sorted when its sortKey changes', () => {
    const merged = mergeMessages([m1, m2, m3], [message({ id: 'm1', sortKey: '0009', rev: 2 })]);
    expect(merged.map((m) => m.id)).toEqual(['m2', 'm3', 'm1']);
  });
  test('an optimistic row sorts last and is replaced under the same id', () => {
    const optimistic = message({ id: 'local:abc', rev: 0, sortKey: keyAfter([m1, m2]), delivery: 'queued' });
    const held = mergeMessages([m1, m2], [optimistic]);
    expect(held.map((m) => m.id)).toEqual(['m1', 'm2', 'local:abc']);
    const confirmed = message({ id: 'local:abc', rev: 7, sortKey: '00015', delivery: 'sent' });
    expect(mergeMessages(held, [confirmed]).map((m) => m.id)).toEqual(['m1', 'local:abc', 'm2']);
    expect(mergeMessages(held, [confirmed])).toHaveLength(3);
  });
  test('keyAfter sorts after every held key, also in an empty thread', () => {
    expect(keyAfter([m1, m3]) > m3.sortKey).toBe(true);
    expect(keyAfter([]) > '').toBe(true);
  });
  test('the paging cursor skips optimistic rows', () => {
    expect(oldestKey([message({ rev: 0, sortKey: '0000x' }), m2])).toBe('0002');
    expect(oldestKey([message({ rev: 0 })])).toBeNull();
  });
  test('an event older than the loaded window is left for paging', () => {
    const thread = { messages: [m2, m3], hasMore: true };
    expect(inWindow(thread, m1)).toBe(false);
    expect(inWindow(thread, message({ id: 'm4', sortKey: '0004' }))).toBe(true);
    expect(inWindow(thread, message({ id: 'm2', sortKey: '0002', rev: 9 }))).toBe(true);
    expect(inWindow({ messages: [m2, m3], hasMore: false }, m1)).toBe(true);
    expect(inWindow({ messages: [], hasMore: true }, m1)).toBe(true);
  });
});

describe('runs', () => {
  const me = { id: 'me', name: 'Me', isMe: true };
  const mara = { id: 'u1', name: 'Mara', isMe: false };
  const luca = { id: 'u2', name: 'Luca', isMe: false };
  const HOUR = 3_600_000;

  test('consecutive messages from one sender are one run', () => {
    const runs = toRuns([message({ id: 'a', sender: mara }), message({ id: 'b', sender: mara }), message({ id: 'c', sender: me })], false);
    expect(runs.map((r) => r.messages.length)).toEqual([2, 1]);
  });
  test('in a DM only your own runs are labelled', () => {
    const runs = toRuns([message({ id: 'a', sender: mara }), message({ id: 'b', sender: me })], false);
    expect(runs.map((r) => r.name)).toEqual([null, null]);
    expect(runs.map((r) => r.me)).toEqual([false, true]);
  });
  test('in a group every run carries its sender', () => {
    const runs = toRuns([message({ id: 'a', sender: mara }), message({ id: 'b', sender: luca }), message({ id: 'c', sender: me })], true);
    expect(runs.map((r) => r.name)).toEqual(['Mara', 'Luca', null]);
    expect(runs.map((r) => r.me)).toEqual([false, false, true]);
  });
  test('a time shows on the first run and after more than an hour', () => {
    const runs = toRuns(
      [
        message({ id: 'a', sender: mara, ts: 0 }),
        message({ id: 'b', sender: me, ts: HOUR }),
        message({ id: 'c', sender: me, ts: 2 * HOUR + 1 }),
      ],
      false,
    );
    expect(runs.map((r) => r.time)).toEqual([0, null, 2 * HOUR + 1]);
  });
  test('an optimistic row joins your own run even before its sender id is known', () => {
    const runs = toRuns([message({ id: 'a', sender: me }), message({ id: 'b', sender: { id: '', name: '', isMe: true } })], true);
    expect(runs).toHaveLength(1);
  });
  test('a notice stands alone and unlabelled', () => {
    const runs = toRuns([message({ id: 'a', sender: mara }), message({ id: 'b', sender: mara, kind: 'notice' })], true);
    expect(runs.map((r) => r.name)).toEqual(['Mara', null]);
  });
});

describe('links', () => {
  test('only http(s) URLs become links', () => {
    expect(linkify('see https://example.com/a?b=1 now')).toEqual([
      { text: 'see ', href: null },
      { text: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' },
      { text: ' now', href: null },
    ]);
    expect(linkify('javascript:alert(1) www.example.com ftp://x')).toEqual([
      { text: 'javascript:alert(1) www.example.com ftp://x', href: null },
    ]);
  });
  test('trailing punctuation and markup stay outside the link', () => {
    expect(linkify('(https://example.com/x).')[1]).toEqual({ text: 'https://example.com/x', href: 'https://example.com/x' });
    expect(linkify('https://example.com/?q=<script>')[0]!.text).toBe('https://example.com/?q=');
  });
  test('safeHref lets only http and https through', () => {
    expect(safeHref('/api/assets/1', 'http://localhost:4747/')).toBe('http://localhost:4747/api/assets/1');
    expect(safeHref('javascript:alert(1)', 'http://localhost:4747/')).toBeNull();
    expect(safeHref('data:text/html,x', 'http://localhost:4747/')).toBeNull();
    expect(safeHref('not a url')).toBeNull();
  });
});

describe('status line', () => {
  test('empty in live mode with everything healthy', () => {
    expect(statusText(status(), false)).toBe('');
  });
  test('dry, offline and syncing', () => {
    expect(statusText(status({ mode: 'dry' }), false)).toBe('dry');
    expect(statusText(status({ mode: 'dry', beeper: { state: 'down', live: false, version: null, error: 'x' } }), false)).toBe('offline · dry');
    expect(statusText(status({ beeper: { state: 'connecting', live: false, version: null, error: null } }), false)).toBe('offline');
    expect(statusText(status({ sync: { state: 'initial', lastReconcileAt: null } }), false)).toBe('syncing');
  });
  test('offline while core itself is unreachable, whatever the last status said', () => {
    expect(statusText(null, true)).toBe('offline');
    expect(statusText(status({ mode: 'dry' }), true)).toBe('offline · dry');
    expect(statusText(null, false)).toBe('');
  });
});

describe('commands', () => {
  test('the three commands', () => {
    expect(parseCommand('>live')).toBe('live');
    expect(parseCommand('> DRY ')).toBe('dry');
    expect(parseCommand('>reset')).toBe('reset');
  });
  test('anything else is not a command', () => {
    for (const input of ['>', '>undo 5', '>live now', '>archive']) expect(parseCommand(input)).toBeNull();
  });
});

describe('unsend window', () => {
  const sent = { messageId: 'local:1', text: 'hi', at: 1000 };
  test('open for 15 seconds after the send', () => {
    expect(unsendable(sent, 1000)).toBe(sent);
    expect(unsendable(sent, 1000 + UNSEND_WINDOW_MS)).toBe(sent);
    expect(unsendable(sent, 1001 + UNSEND_WINDOW_MS)).toBeNull();
  });
  test('nothing sent, nothing to unsend', () => {
    expect(unsendable(undefined, 1000)).toBeNull();
  });
});

describe('previewLine', () => {
  const preview = { text: 'see  you\nthere', media: null, senderName: 'Mara Lindqvist', isMe: false, ts: 0 };
  test('a DM shows what was said, on one line', () => {
    expect(previewLine(chat({ kind: 'dm', preview }))).toBe('see you there');
  });
  test('a group names who said it; your own is You', () => {
    expect(previewLine(chat({ kind: 'group', preview }))).toBe('Mara: see you there');
    expect(previewLine(chat({ kind: 'dm', preview: { ...preview, isMe: true } }))).toBe('You: see you there');
  });
  test('media stands in for missing text, a draft comes first, nothing is nothing', () => {
    expect(previewLine(chat({ kind: 'dm', preview: { ...preview, text: '', media: 'image' } }))).toBe('image');
    expect(previewLine(chat({ draft: 'half a thought', preview }))).toBe('Draft: half a thought');
    expect(previewLine(chat({ preview: null }))).toBe('');
  });
});

describe('what a row adds to its name', () => {
  const row = (id: string, name: string, network: string, handle: string | null = null) => ({ id, name, network, handle });
  test('nothing when the name is the only one; the platform when another has it; the handle too on the same platform', () => {
    const hints = hintsFor([row('a', 'Mara', 'WhatsApp', 'mara'), row('b', 'Sam', 'Signal', 'sam1'), row('c', 'Sam', 'Signal', 'sam2'), row('d', 'Sam', 'Telegram', 'sam3')]);
    expect(hints.get('a')).toBeUndefined();
    expect(hints.get('b')).toEqual({ network: 'Signal', handle: 'sam1' });
    expect(hints.get('c')).toEqual({ network: 'Signal', handle: 'sam2' });
    expect(hints.get('d')).toEqual({ network: 'Telegram', handle: null });
  });
});

describe('the order of platforms', () => {
  test('texting first, then the messengers, then anything else; however Beeper spells them', () => {
    const order = ['iMessage', 'Google Messages', 'WhatsApp', 'Signal', 'Telegram', 'Instagram', 'Facebook Messenger', 'Discord', 'Twitter', 'LinkedIn', 'Slack', 'Something New'];
    expect([...order].reverse().sort((a, b) => platformRank(a) - platformRank(b))).toEqual(order);
    expect(platformRank('SMS')).toBe(platformRank('iMessage'));
  });
});

describe('richLines: a formatted message, cut for drawing', () => {
  const blocks: RichBlock[] = [
    { kind: 'para', runs: [{ text: 'read ' }, { text: 'the doc', href: 'https://example.com/doc', bold: true }, { text: ' or https://plain.example/x now' }] },
    { kind: 'item', ordered: true, number: 3, depth: 1, runs: [{ text: 'hi ' }, { text: 'Ada', mention: true }, { text: ':parrot:', emoji: '/api/e/0' }] },
    { kind: 'code', runs: [{ text: 'see https://not.a.link/', code: true }] },
  ];
  // Message.text for these blocks, as core builds it.
  const text = 'read the doc or https://plain.example/x now\n  3. hi Ada:parrot:\nsee https://not.a.link/';

  test('styles and links carry through; an address in plain words becomes a link, but not inside code', () => {
    const [para, item, code] = richLines(blocks);
    expect(para!.pieces.map((p) => [p.text, p.href, p.bold])).toEqual([
      ['read ', null, false],
      ['the doc', 'https://example.com/doc', true],
      [' or ', null, false],
      ['https://plain.example/x', 'https://plain.example/x', false],
      [' now', null, false],
    ]);
    expect(item).toMatchObject({ kind: 'item', bullet: '3.', depth: 1 });
    expect(item!.pieces.map((p) => [p.text, p.mention, p.emoji])).toEqual([['hi ', false, null], ['Ada', true, null], [':parrot:', false, '/api/e/0']]);
    expect(code!.pieces).toHaveLength(1);
    expect(code!.pieces[0]).toMatchObject({ href: null, code: true });
    expect(para!.bullet).toBeNull();
  });

  test('a link whose address is not http(s) is not a link', () => {
    const [line] = richLines([{ kind: 'para', runs: [{ text: 'x', href: 'javascript:alert(1)' }] }]);
    expect(line!.pieces[0]!.href).toBeNull();
  });

  test('search marks are positions in Message.text and land on the same words here', () => {
    const mark = (word: string): [number, number] => [text.indexOf(word), text.indexOf(word) + word.length];
    const marked = (word: string) => richLines(blocks, [mark(word)]).flatMap((l) => l.pieces.filter((p) => p.mark).map((p) => p.text));
    expect(marked('the doc or')).toEqual(['the doc', ' or']);
    expect(marked('Ada')).toEqual(['Ada']);
    expect(marked('hi A')).toEqual(['hi ', 'A']);
    expect(marked('not.a')).toEqual(['not.a']);
    // A custom emoji is marked whole.
    expect(marked('parrot')).toEqual([':parrot:']);
    // Every piece put back together is the words of the message.
    expect(richLines(blocks, [mark('doc or https')]).map((l) => l.pieces.map((p) => p.text).join(''))).toEqual([
      'read the doc or https://plain.example/x now',
      'hi Ada:parrot:',
      'see https://not.a.link/',
    ]);
  });
});
