import { describe, expect, test } from 'bun:test';
import { peopleOf, personKey, tabLabel } from '../src/model.ts';
import { chat } from './fixtures.ts';

describe('people: one person, several platforms', () => {
  const signal = chat({ id: 'b', network: 'Signal', lastActivity: 300, identity: ['name:marcus bell', 'phone:4155550100'] });
  const insta = chat({ id: 'a', network: 'Instagram', lastActivity: 100, identity: ['name:marcus bell'] });
  const whatsapp = chat({ id: 'c', network: 'WhatsApp', lastActivity: 200, identity: ['phone:4155550100'] });
  const other = chat({ id: 'd', identity: ['name:elif demir'] });
  const unknown = chat({ id: 'e', identity: [] });
  const group = chat({ id: 'g', kind: 'group', identity: ['name:marcus bell'] });

  test('DMs that share any key are one person, through each other too; the most recently active comes first', () => {
    const people = peopleOf([insta, whatsapp, signal, other, unknown, group]);
    // Instagram and WhatsApp share nothing directly: Signal joins them.
    expect(people.get('a')!.map((c) => c.id)).toEqual(['b', 'c', 'a']);
    expect(people.get('c')).toBe(people.get('a')!);
    expect(people.get('d')!.map((c) => c.id)).toEqual(['d']);
  });

  test('a chat nothing is known about is alone, and a group is never a person', () => {
    const people = peopleOf([insta, signal, unknown, chat({ id: 'f', identity: [] }), group]);
    expect(people.get('e')!.map((c) => c.id)).toEqual(['e']);
    expect(people.get('f')!.map((c) => c.id)).toEqual(['f']);
    expect(people.get('g')!.map((c) => c.id)).toEqual(['g']);
    expect(people.get('a')!.map((c) => c.id)).toEqual(['b', 'a']);
  });

  test("a person's key does not depend on the order of their chats", () => {
    expect(personKey([signal, whatsapp, insta])).toBe('a');
    expect(personKey([insta, signal])).toBe('a');
  });

  test('a tab says its network; two on one network also say how the person is reached', () => {
    const second = chat({ id: 'h', network: 'Signal', handle: '+1 415 555 0199' });
    expect(tabLabel(insta, [signal, insta])).toBe('Instagram');
    expect(tabLabel(second, [signal, second])).toBe('Signal · +1 415 555 0199');
  });
});
