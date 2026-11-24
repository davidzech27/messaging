/**
 * Scenario 23: attachments. Attachment.url: "Same-origin GET url served by core
 * (it proxies Beeper). null if not fetchable." §7: GET Attachment.url → bytes,
 * 404. §3: "Reads are not gated ... asset downloads talk to Beeper in both modes."
 */
import { describe, expect, test } from 'bun:test';
import type { Attachment } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, useRig } from '../harness/index.ts';

const rig = useRig(); // dry
const C = SEED.chats;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function attachments(): Promise<Record<'dusk' | 'map' | 'pdf', Attachment>> {
  const r = await rig();
  const thread = await r.api.thread(await r.chatId(C.attachments));
  const byName = (name: string) => {
    const a = thread.flatMap((m) => m.attachments).find((x) => x.name === name);
    if (!a) throw new Error(`no attachment named ${name} in the thread`);
    return a;
  };
  return { dusk: byName('harbor-at-dusk.png'), map: byName('trail-map.png'), pdf: byName('tide-tables-fake.pdf') };
}

describe('Attachment', () => {
  test('fields mirror Beeper: kind, name, mime, bytes, width, height; the messages are kind "media"', async () => {
    const r = await rig();
    const thread = await r.api.thread(await r.chatId(C.attachments));
    const media = thread.filter((m) => m.attachments.length > 0);
    expect(media).toHaveLength(3);
    expect(media.every((m) => m.kind === 'media')).toBe(true);
    expect(media.map((m) => m.text)).toEqual(['', 'Here is the map', 'And the tide tables']);
    const a = await attachments();
    expect(a.dusk).toMatchObject({ kind: 'image', mime: 'image/png', width: 640, height: 480 });
    expect(a.map).toMatchObject({ kind: 'image', mime: 'image/png', width: 1024, height: 768 });
    expect(a.pdf).toMatchObject({ kind: 'file', mime: 'application/pdf', bytes: 2048, width: null, height: null });
    expect(a.dusk.bytes).toBeNumber();
  });

  test('"Same-origin GET url served by core": the url is on core\'s origin, never Beeper\'s, never mxc:// or file://', async () => {
    const r = await rig();
    const a = await attachments();
    for (const att of Object.values(a)) {
      expect(att.url).toBeString();
      const resolved = new URL(att.url!, r.base);
      expect(resolved.origin).toBe(r.base);
      expect(att.url).not.toContain(r.fake.url);
      expect(att.url).not.toContain(r.fake.token);
    }
  });

  test('§7 GET Attachment.url → bytes: an image is served with an image content type and is the very PNG Beeper holds', async () => {
    const r = await rig();
    const a = await attachments();
    for (const [name, att] of [['harbor-at-dusk', a.dusk], ['trail-map', a.map]] as const) {
      const res = await fetch(new URL(att.url!, r.base));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toStartWith('image/');
      expect([...res.headers.keys()].filter((h) => h.toLowerCase().startsWith('access-control-'))).toEqual([]);
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect([...bytes.subarray(0, 8)]).toEqual(PNG);
      const original = await fetch(`${r.fake.url}/v1/assets/serve?url=${encodeURIComponent(`mxc://fake/${name}`)}`, { headers: { authorization: `Bearer ${r.fake.token}` } });
      expect(Buffer.from(bytes).equals(Buffer.from(await original.arrayBuffer()))).toBe(true);
    }
    // The two images are different files; core must not mix them up.
    const [x, y] = await Promise.all([a.dusk, a.map].map(async (att) => Buffer.from(await (await fetch(new URL(att.url!, r.base))).arrayBuffer())));
    expect(x!.equals(y!)).toBe(false);
  });

  test('a file attachment is served too, and not as HTML', async () => {
    const r = await rig();
    const { pdf } = await attachments();
    const res = await fetch(new URL(pdf.url!, r.base));
    expect(res.status).toBe(200);
    expect((await res.text()).startsWith('%PDF')).toBe(true);
    expect(res.headers.get('content-type') ?? '').not.toContain('text/html');
  });

  test('§7 GET Attachment.url → 404 for a url core never handed out', async () => {
    const r = await rig();
    const { dusk } = await attachments();
    const url = new URL(dusk.url!, r.base);
    const mangled = new URL(url.href);
    if (mangled.search) mangled.search = `${mangled.search}x`;
    else mangled.pathname = `${mangled.pathname}x`;
    const res = await fetch(mangled);
    expect(res.status).toBe(404);
    await res.arrayBuffer();
  });

  test('§1 applies to attachments: a foreign Origin gets 403, not the bytes', async () => {
    const r = await rig();
    const { dusk } = await attachments();
    const res = await fetch(new URL(dusk.url!, r.base), { headers: { origin: 'https://evil.example' } });
    expect(res.status).toBe(403);
    await res.arrayBuffer();
  });

  test('§3 "asset downloads talk to Beeper in both modes": all of the above happened in dry mode with zero mutating calls', async () => {
    const r = await rig();
    expect((await r.api.status()).mode).toBe('dry');
    expect(await r.fake.mutating()).toEqual([]);
    // core did go to Beeper for the bytes.
    expect((await r.fake.calls()).some((c) => c.path.startsWith('/v1/assets/'))).toBe(true);
  });

  test('an inbound image is fetchable as soon as it has arrived', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.quiet.zadie);
    const stream = await r.listen();
    await r.fake.inbound({ chatID: C.quiet.zadie, text: 'look', attachment: true });
    const m = await stream.message('inbound image', chatId, (x) => x.attachments.length > 0);
    const att = m.event.message.attachments[0]!;
    const res = await fetch(new URL(att.url!, r.base));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toStartWith('image/');
    expect([...new Uint8Array(await res.arrayBuffer()).subarray(0, 8)]).toEqual(PNG);
  });
});

contractInvariants();
