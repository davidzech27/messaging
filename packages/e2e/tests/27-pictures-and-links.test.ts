/**
 * Chat.avatar, Chat.handle and Message.links (the second amendment of 2026-11-24).
 * "Image urls are same-origin and proxied by core like attachments; only image
 * types are ever served from them." §2: reads are not gated.
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, useRig } from '../harness/index.ts';

const rig = useRig(); // dry
const C = SEED.chats;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

describe('Chat.avatar and Chat.handle', () => {
  test('some chats have a picture and some do not; a picture url is on core\'s origin and serves an image', async () => {
    const r = await rig();
    const chats = await r.api.allChats('inbox');
    const withPicture = chats.filter((c) => c.avatar !== null);
    expect(withPicture.length).toBeGreaterThan(3);
    expect(chats.some((c) => c.avatar === null)).toBe(true);
    for (const chat of withPicture.slice(0, 4)) {
      const url = new URL(chat.avatar!, r.base);
      expect(url.origin).toBe(r.base);
      expect(chat.avatar).not.toContain('mxc:');
      const res = await fetch(url);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect([...new Uint8Array(await res.arrayBuffer()).slice(0, 8)]).toEqual(PNG);
    }
  });

  test('a DM carries the other person\'s handle; a group carries none', async () => {
    const r = await rig();
    const chats = await r.api.allChats('inbox');
    const dms = chats.filter((c) => c.kind === 'dm');
    expect(dms.length).toBeGreaterThan(3);
    expect(dms.every((c) => typeof c.handle === 'string' && c.handle.length > 0)).toBe(true);
    expect(chats.filter((c) => c.kind === 'group').every((c) => c.handle === null)).toBe(true);
  });

  test('fetching pictures writes nothing to Beeper', async () => {
    const r = await rig();
    expect(await r.fake.mutating()).toEqual([]);
  });
});

describe('Message.links', () => {
  test('a previewed web link comes through with title, summary, display domain and a same-origin image; other schemes are dropped', async () => {
    const r = await rig();
    const thread = await r.api.thread(await r.chatId(C.attachments));
    const linked = thread.filter((m) => m.links.length > 0);
    expect(linked).toHaveLength(1);
    const [link] = linked[0]!.links;
    expect(linked[0]!.links).toHaveLength(1);
    expect(link).toMatchObject({
      url: 'https://www.example.com/tides/week-48',
      title: 'Tide tables, week 48',
      summary: 'High and low water for the fictional harbour of Tidewater.',
      domain: 'example.com',
    });
    const res = await fetch(new URL(link!.image!, r.base));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect([...new Uint8Array(await res.arrayBuffer()).slice(0, 8)]).toEqual(PNG);
  });

  test('a link index with no image, and one past the end, are 404', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.attachments);
    const thread = await r.api.thread(chatId);
    const message = thread.find((m) => m.links.length > 0)!;
    const base = `${r.base}/api/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(message.id)}/links`;
    expect((await fetch(`${base}/1`)).status).toBe(404);
    expect((await fetch(`${base}/9`)).status).toBe(404);
  });
});

contractInvariants();
