import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatsPage, ServerEvent } from '@bxs/contract';
import { EventHub } from '../src/hub.ts';
import { Http } from '../src/http/server.ts';
import { type Rig, makeRig, sleep, stopAll } from './helpers.ts';

afterEach(stopAll);

describe('security (contract section 1)', () => {
  test('Host must be loopback: anything else is 403 forbidden, on every path', async () => {
    const rig = await makeRig();
    for (const host of ['evil.example', 'evil.example:4747', '127.0.0.1.evil.example', 'localhost.evil.example:4747', '10.0.0.5:4747']) {
      for (const path of ['/api/status', '/', '/api/events']) {
        const res = await rig.call('GET', path, undefined, { host });
        expect([host, path, res.status, res.body?.error?.code]).toEqual([host, path, 403, 'forbidden']);
      }
    }
    for (const host of ['localhost:4747', '127.0.0.1:4747', '[::1]:4747', 'localhost', 'LOCALHOST:9']) {
      expect((await rig.call('GET', '/api/status', undefined, { host })).status).toBe(200);
    }
    const noHost = await rig.http.handle(new Request('http://127.0.0.1:4747/api/status'));
    expect(noHost.status).toBe(403);
  });

  test('Origin, when present, must be loopback (any port); "null" and other sites are 403', async () => {
    const rig = await makeRig();
    for (const origin of ['https://evil.example', 'http://localhost.evil.example', 'null', 'file://', 'garbage']) {
      const res = await rig.call('POST', '/api/chats/a/messages', { clientId: 'client-0001', text: 'x' }, { origin });
      expect([origin, res.status, res.body.error.code]).toEqual([origin, 403, 'forbidden']);
    }
    expect((await rig.thread('a')).length).toBe(1);
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:4747', 'http://[::1]:3000']) {
      expect((await rig.call('GET', '/api/status', undefined, { origin })).status).toBe(200);
    }
  });

  test('non-GET needs Content-Type: application/json and a JSON object body; DELETE needs neither', async () => {
    const rig = await makeRig();
    const post = (headers: Record<string, string>, body: string | undefined) =>
      rig.http.handle(new Request('http://127.0.0.1:4747/api/dry-run/reset', { method: 'POST', headers: { host: 'localhost', ...headers }, body }));
    expect((await post({}, '{}')).status).toBe(400);
    expect((await post({ 'content-type': 'text/plain' }, '{}')).status).toBe(400);
    expect((await post({ 'content-type': 'application/x-www-form-urlencoded' }, 'a=1')).status).toBe(400);
    expect((await post({ 'content-type': 'application/json' }, undefined)).status).toBe(400);
    expect((await post({ 'content-type': 'application/json' }, '{not json')).status).toBe(400);
    expect((await post({ 'content-type': 'application/json' }, '[]')).status).toBe(400);
    expect((await post({ 'content-type': 'application/json; charset=utf-8' }, '{}')).status).toBe(200);
    const bad = await post({}, '{}');
    expect((await bad.json()).error.code).toBe('bad_request');
    const [m] = await rig.thread('a');
    expect((await rig.call('DELETE', `/api/chats/a/messages/${m!.id}`)).status).toBe(200);
  });

  test('no CORS headers anywhere and preflights never succeed', async () => {
    const rig = await makeRig();
    const responses = [
      await rig.call('GET', '/api/status', undefined, { origin: 'http://localhost:5173' }),
      await rig.call('OPTIONS', '/api/chats/a/messages', undefined, {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      }),
      await rig.call('OPTIONS', '/api/status', undefined, { origin: 'https://evil.example', 'access-control-request-method': 'GET' }),
    ];
    for (const res of responses) {
      for (const [name] of res.headers) expect(name.toLowerCase().startsWith('access-control-')).toBe(false);
    }
    expect(responses[1]!.status).toBeGreaterThanOrEqual(400);
    expect(responses[2]!.status).toBe(403);
  });
});

describe('routes and status codes', () => {
  test('status works at once with no token: beeper down with an explanation, mode dry by default', async () => {
    const rig = await makeRig({ start: false });
    const { Core } = await import('../src/core.ts');
    const { testConfig } = await import('./helpers.ts');
    const core = new Core({ config: testConfig({ beeperToken: null }) });
    core.start();
    await sleep(20);
    const res = await new Http(core, '/nonexistent').handle(new Request('http://localhost/api/status', { headers: { host: 'localhost' } }));
    const status = await res.json();
    expect(status).toMatchObject({ contract: 1, mode: 'dry', modeLocked: false, beeper: { state: 'down', live: false }, sync: { state: 'initial' } });
    expect(status.beeper.error).toContain('BEEPER_ACCESS_TOKEN');
    expect(status.settings).toEqual({ undoSendMs: 0 });
    core.stop();
    rig.stop();
  });

  test('chat list: view is required, limit 1-200, cursor pages in lastActivity order without gaps', async () => {
    const rig = await makeRig({
      seed: (b) => {
        for (let i = 0; i < 7; i++) {
          b.addChat(`c${i}`);
          b.addMessage(`c${i}`, `m${i}`);
        }
        b.addChat('arch', { isArchived: true });
        b.addChat('low', { isLowPriority: true });
      },
    });
    expect((await rig.call('GET', '/api/chats')).status).toBe(400);
    expect((await rig.call('GET', '/api/chats?view=snoozed')).status).toBe(400);
    expect((await rig.call('GET', '/api/chats?view=inbox&limit=0')).status).toBe(400);
    expect((await rig.call('GET', '/api/chats?view=inbox&limit=201')).status).toBe(400);
    expect((await rig.call('GET', '/api/chats?view=inbox&cursor=%25%25')).status).toBe(400);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: ChatsPage = (await rig.call('GET', `/api/chats?view=inbox&limit=3${cursor ? `&cursor=${cursor}` : ''}`)).body;
      seen.push(...page.items.map((c) => c.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(['c6', 'c5', 'c4', 'c3', 'c2', 'c1', 'c0']);
    expect((await rig.chats('archive')).map((c) => c.id)).toEqual(['arch']);
    expect((await rig.chats('low')).map((c) => c.id)).toEqual(['low']);
  });

  test('unknown things are 404 not_found; settings validate; mode validates', async () => {
    const rig = await makeRig();
    for (const [method, path] of [['GET', '/api/nope'], ['GET', '/api/chats/zzz'], ['GET', '/api/chats/a/messages/zzz/attachments/0'], ['POST', '/api/chats/zzz/open-in-beeper']] as const) {
      const res = await rig.call(method, path, method === 'POST' ? {} : undefined);
      expect([path, res.status, res.body.error.code]).toEqual([path, 404, 'not_found']);
    }
    for (const undoSendMs of [-1, 60_001, 1.5, '5s', null]) expect((await rig.call('PATCH', '/api/settings', { undoSendMs })).status).toBe(400);
    expect((await rig.call('PATCH', '/api/settings', { undoSendMs: 60_000 })).body.settings).toEqual({ undoSendMs: 60_000 });
    expect((await rig.call('PUT', '/api/mode', { mode: 'wet' })).status).toBe(400);
    expect((await rig.call('PUT', '/api/mode', { mode: 'live' })).body.mode).toBe('live');
    expect((await rig.call('POST', '/api/chats/a/open-in-beeper', {})).body).toEqual({ ok: true });
  });

  test('static: a note at / when the build is missing; files and SPA fallback when it exists; /api never falls back', async () => {
    const rig = await makeRig();
    const missing = await rig.call('GET', '/');
    expect(missing.status).toBe(200);
    expect(missing.headers.get('content-type')).toContain('text/plain');
    const dist = mkdtempSync(join(tmpdir(), 'bxs-dist-'));
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>bxs</title>');
    writeFileSync(join(dist, 'app.js'), 'console.log(1)');
    const http = new Http(rig.core, dist);
    const get = (path: string) => http.handle(new Request(`http://localhost${path}`, { headers: { host: 'localhost' } }));
    expect(await (await get('/')).text()).toContain('<title>bxs</title>');
    expect(await (await get('/app.js')).text()).toBe('console.log(1)');
    expect(await (await get('/chat/some/deep/link')).text()).toContain('<title>bxs</title>');
    expect(await (await get('/..%2f..%2f..%2fetc%2fpasswd')).text()).toContain('<title>bxs</title>');
    expect((await get('/api/whatever')).status).toBe(404);
  });

  test("the owner's icons: listed and served when the folder has them, empty and 404 when not, never a path outside it", async () => {
    const rig = await makeRig();
    expect((await rig.call('GET', '/api/icons')).body).toEqual({ platforms: [], tapbacks: [] });
    expect((await rig.call('GET', '/api/icons/platforms/imessage.svg')).status).toBe(404);

    const dir = mkdtempSync(join(tmpdir(), 'bxs-icons-'));
    mkdirSync(join(dir, 'platform-icons'));
    mkdirSync(join(dir, 'imessage-reactions'));
    writeFileSync(join(dir, 'platform-icons', 'imessage.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    writeFileSync(join(dir, 'platform-icons', 'Bad Name.svg'), '<svg/>');
    writeFileSync(join(dir, 'imessage-reactions', 'thumbsUp.png'), 'png');
    const http = new Http(rig.core, '/nonexistent', dir);
    const get = (path: string) => http.handle(new Request(`http://localhost${path}`, { headers: { host: 'localhost' } }));

    expect(await (await get('/api/icons')).json()).toEqual({ platforms: ['imessage'], tapbacks: ['thumbsUp'] });
    const svg = await get('/api/icons/platforms/imessage.svg');
    expect([svg.status, svg.headers.get('content-type'), svg.headers.get('content-security-policy')]).toEqual([200, 'image/svg+xml', expect.stringContaining('sandbox')]);
    const png = await get('/api/icons/tapbacks/thumbsUp.png');
    expect([png.status, png.headers.get('content-type'), await png.text()]).toEqual([200, 'image/png', 'png']);
    for (const path of ['/api/icons/tapbacks/heart.png', '/api/icons/tapbacks/like.png', '/api/icons/platforms/imessage.png', '/api/icons/platforms/..%2f..%2fetc%2fpasswd.svg', '/api/icons/platforms/Bad%20Name.svg']) {
      expect([path, (await get(path)).status]).toEqual([path, 404]);
    }
  });

  test('attachments are proxied same-origin, cacheable, and never rendered as a page of this origin', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', '', { type: 'IMAGE', attachments: [{ type: 'img', id: 'mxc://x/1', srcURL: 'mxc://x/1', fileName: 'p.png', mimeType: 'image/png' }] });
      },
    });
    const [m] = await rig.thread('a');
    expect(m).toMatchObject({ kind: 'media', text: '', attachments: [{ kind: 'image', name: 'p.png', mime: 'image/png' }] });
    const url = m!.attachments[0]!.url!;
    expect(url.startsWith('/api/')).toBe(true);
    const res = await rig.http.handle(new Request(`http://localhost${url}`, { headers: { host: 'localhost' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('max-age=31536000');
    // The stub claims text/html: it must come out as a download, sandboxed.
    expect(res.headers.get('content-type')).toBe('application/octet-stream');
    expect(res.headers.get('content-disposition')).toStartWith('attachment');
    expect(res.headers.get('content-security-policy')).toContain('sandbox');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect((await rig.chat('a')).preview).toMatchObject({ text: '', media: 'image' });
  });
});

describe('SSE', () => {
  interface Frame {
    id: string | null;
    event: ServerEvent | null;
    comment: boolean;
  }

  async function open(rig: Rig, query = '', headers: Record<string, string> = {}) {
    const res = await rig.http.handle(new Request(`http://localhost/api/events${query}`, { headers: { host: 'localhost', ...headers } }));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const frames: Frame[] = [];
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
          const lines = buffer.slice(0, end).split('\n');
          buffer = buffer.slice(end + 2);
          const data = lines.find((l) => l.startsWith('data: '));
          frames.push({
            id: lines.find((l) => l.startsWith('id: '))?.slice(4) ?? null,
            event: data ? (JSON.parse(data.slice(6)) as ServerEvent) : null,
            comment: lines.every((l) => l.startsWith(':')),
          });
        }
      }
    })();
    await sleep(15);
    return { res, frames, close: () => reader.cancel() };
  }

  test('hello first, then live events with id <epoch>.<seq> in commit order', async () => {
    const rig = await makeRig();
    const stream = await open(rig);
    expect(stream.res.headers.get('content-type')).toContain('text/event-stream');
    expect(stream.frames).toHaveLength(1);
    const hello = stream.frames[0]!.event!;
    expect(hello.type).toBe('hello');
    const epoch = rig.core.status().epoch;
    await rig.send('a', 'over the stream');
    await sleep(40);
    const rest = stream.frames.slice(1);
    expect(rest.map((f) => f.event!.type).slice(0, 2)).toEqual(['message.upserted', 'chat.upserted']);
    for (const f of rest) expect(f.id).toBe(`${epoch}.${(f.event as { seq: number }).seq}`);
    const seqs = rest.map((f) => (f.event as { seq: number }).seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    await stream.close();
  });

  test('reconnect with since (query or Last-Event-ID): hello, then exactly the missed events', async () => {
    const rig = await makeRig();
    const epoch = rig.core.status().epoch;
    const from = rig.core.status().seq;
    await rig.send('a', 'missed 1');
    await rig.call('PATCH', '/api/chats/b', { pinned: true });
    await sleep(20);
    const expected = rig.events.filter((e) => e.seq > from).map((e) => e.seq);
    expect(expected.length).toBeGreaterThanOrEqual(3);
    for (const stream of [await open(rig, `?since=${epoch}.${from}`), await open(rig, '', { 'last-event-id': `${epoch}.${from}` })]) {
      expect(stream.frames[0]!.event!.type).toBe('hello');
      expect(stream.frames.slice(1).map((f) => (f.event as { seq: number }).seq)).toEqual(expected);
      expect(stream.frames.some((f) => f.event?.type === 'reset')).toBe(false);
      await stream.close();
    }
    const upToDate = await open(rig, `?since=${epoch}.${rig.core.status().seq}`);
    expect(upToDate.frames.map((f) => f.event!.type)).toEqual(['hello']);
    await upToDate.close();
  });

  test('cannot replay => hello then reset: another epoch, a seq from the future, garbage, or evicted history', async () => {
    const rig = await makeRig();
    const { epoch, seq } = rig.core.status();
    for (const since of [`deadbeef.${seq}`, `${epoch}.${seq + 1000}`, 'garbage', `${epoch}.x`]) {
      const stream = await open(rig, `?since=${encodeURIComponent(since)}`);
      expect([since, ...stream.frames.map((f) => f.event!.type)]).toEqual([since, 'hello', 'reset']);
      await stream.close();
    }
    const hub = new EventHub(10, 3);
    hub.publish([11, 12, 13, 14, 15].map((n) => ({ type: 'reset', seq: n }) as const));
    expect(hub.replayAfter(10)).toBeNull();
    expect(hub.replayAfter(11)).toBeNull();
    expect(hub.replayAfter(12)!.map((e) => e.seq)).toEqual([13, 14, 15]);
    expect(hub.replayAfter(15)).toEqual([]);
    expect(hub.replayAfter(16)).toBeNull();
  });

  test('the ring holds at least 2000 events', async () => {
    const hub = new EventHub(0);
    hub.publish(Array.from({ length: 2500 }, (_, i) => ({ type: 'reset', seq: i + 1 }) as const));
    expect(hub.replayAfter(500)).toHaveLength(2000);
  });
});

describe('pictures: Beeper says nothing about what an asset is, so the bytes decide', () => {
  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
  const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46];
  const HTML = [...'<html><script>alert(1)</script>'].map((c) => c.charCodeAt(0));
  const withPicture = (imgURL: string) => makeRig({ seed: (b) => void b.addChat('a', { imgURL }) });
  const answer = (rig: Rig, bytes: number[], type?: string) => {
    rig.beeper.serveAsset = async () => new Response(new Uint8Array(bytes), type ? { headers: { 'content-type': type } } : undefined);
  };

  test('a picture served with no Content-Type, or as a plain download, is an image by its bytes', async () => {
    const rig = await withPicture('mxc://x/avatar');
    for (const [bytes, type, want] of [
      [PNG, undefined, 'image/png'],
      [JPEG, 'application/octet-stream', 'image/jpeg'],
      [[...'GIF89a'].map((c) => c.charCodeAt(0)), undefined, 'image/gif'],
      [[...'RIFF0000WEBPVP8 '].map((c) => c.charCodeAt(0)), undefined, 'image/webp'],
    ] as const) {
      answer(rig, [...bytes], type);
      const res = await rig.http.handle(new Request('http://127.0.0.1:4747/api/chats/a/avatar', { headers: { host: '127.0.0.1:4747' } }));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe(want);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([...bytes]);
    }
  });

  test('bytes that are not an image are never served, whatever type they arrive under', async () => {
    const rig = await withPicture('mxc://x/avatar');
    for (const type of [undefined, 'image/png', 'text/html']) {
      answer(rig, HTML, type);
      expect((await rig.call('GET', '/api/chats/a/avatar')).status).toBe(404);
    }
    answer(rig, [], undefined);
    expect((await rig.call('GET', '/api/chats/a/avatar')).status).toBe(404);
  });

  test('a file is read from disk only inside Beeper\'s media folder, and only when it is an image', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bxs-media-'));
    const media = join(root, 'media');
    mkdirSync(media);
    writeFileSync(join(media, 'inside'), new Uint8Array(PNG));
    writeFileSync(join(media, 'page'), new Uint8Array(HTML));
    writeFileSync(join(root, 'outside'), new Uint8Array(PNG));
    const rig = await makeRig({
      config: { beeperMediaDir: media },
      seed: (b) => {
        b.addChat('in', { imgURL: join(media, 'inside') });
        b.addChat('page', { imgURL: join(media, 'page') });
        b.addChat('out', { imgURL: join(root, 'outside') });
        b.addChat('dots', { imgURL: `file://${media}/../outside` });
      },
    });
    rig.beeper.serveAsset = async () => new Response('no', { status: 404 });
    expect((await rig.call('GET', '/api/chats/in/avatar')).status).toBe(200);
    expect((await rig.call('GET', '/api/chats/page/avatar')).status).toBe(404);
    expect((await rig.call('GET', '/api/chats/out/avatar')).status).toBe(404);
    expect((await rig.call('GET', '/api/chats/dots/avatar')).status).toBe(404);
  });
});
