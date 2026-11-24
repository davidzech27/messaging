/**
 * Scenario 19: CONTRACT §1 "Transport and security". "Together these stop any
 * other website open in the browser from sending messages through core."
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, newClientId, rawHttp, rowsWithText, settle, uniqueText, useRig } from '../harness/index.ts';

const rig = useRig({ mode: 'live' }); // live, so that anything that slips through would really reach Beeper
const C = SEED.chats;

const FOREIGN_ORIGINS = [
  'https://evil.example',
  'http://evil.example:5173',
  'http://localhost.evil.example',
  'http://127.0.0.1.evil.example',
  'http://evil-localhost',
  'http://notlocalhost',
  'https://127.0.0.2',
  'null', // sandboxed iframes and file:// pages send this
];
const LOCAL_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:4747', 'http://[::1]:5173', 'http://localhost', 'https://localhost:8443'];

describe('§1 Origin', () => {
  test('"rejects with 403 forbidden ... any request carrying an Origin whose hostname is not one of those": GET, POST, PATCH, PUT, DELETE and the event stream', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const before = await r.api.chat(chatId);
    const text = uniqueText('cross-site forgery');
    for (const origin of FOREIGN_ORIGINS) {
      const h = { headers: { origin } };
      expect(await r.api.fail('GET', routes.status(), h), origin).toMatchObject({ status: 403, code: 'forbidden' });
      expect(await r.api.fail('GET', routes.chats({ view: 'inbox' }), h), origin).toMatchObject({ status: 403, code: 'forbidden' });
      expect(await r.api.fail('POST', routes.messages(chatId), { ...h, body: { clientId: newClientId(), text } }), origin).toMatchObject({ status: 403, code: 'forbidden' });
      expect(await r.api.fail('PATCH', routes.chat(chatId), { ...h, body: { archived: true } }), origin).toMatchObject({ status: 403, code: 'forbidden' });
      expect(await r.api.fail('PUT', routes.mode(), { ...h, body: { mode: 'dry' } }), origin).toMatchObject({ status: 403, code: 'forbidden' });
      expect(await r.api.fail('POST', routes.dryRunReset(), { ...h, body: {} }), origin).toMatchObject({ status: 403, code: 'forbidden' });
      const stream = await r.events({ headers: { origin } });
      expect(stream.status, `${origin} event stream`).toBe(403);
    }
    // Nothing happened.
    await settle(2);
    expect(await rowsWithText(r, chatId, text)).toEqual([]);
    expect(await r.fake.mutating()).toEqual([]);
    expect({ ...(await r.api.chat(chatId)), rev: 0 }).toEqual({ ...before, rev: 0 });
    expect((await r.api.status()).mode).toBe('live');
  });

  test('"any port is fine, so the Vite dev server works": localhost, 127.0.0.1 and [::1] origins are served', async () => {
    const r = await rig();
    for (const origin of LOCAL_ORIGINS) {
      const res = await r.api.raw('GET', routes.status(), { headers: { origin } });
      expect(res.status, origin).toBe(200);
      const stream = await r.events({ headers: { origin } });
      expect(stream.status, `${origin} event stream`).toBe(200);
      stream.close();
    }
    const chatId = await r.chatId(C.quiet.zadie);
    const patched = await r.api.raw('PATCH', routes.chat(chatId), { headers: { origin: 'http://localhost:5173' }, body: { draft: 'from the dev server' } });
    expect(patched.status).toBe(200);
  });
});

describe('§1 Host', () => {
  test('"rejects with 403 forbidden any request whose Host hostname is not localhost, 127.0.0.1 or [::1]" (DNS rebinding)', async () => {
    const r = await rig();
    const port = r.core.port;
    for (const host of ['evil.example', `evil.example:${port}`, `localhost.evil.example:${port}`, `127.0.0.1.evil.example:${port}`, `192.168.1.10:${port}`, 'notlocalhost']) {
      const res = await rawHttp(port, ['GET /api/status HTTP/1.1', `Host: ${host}`]);
      expect(res.status, `Host: ${host}`).toBe(403);
      expect(JSON.parse(res.body), `Host: ${host}`).toMatchObject({ error: { code: 'forbidden' } });
      expect(Object.keys(res.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
    }
    const body = JSON.stringify({ clientId: newClientId(), text: 'rebinding' });
    const chatId = await r.chatId(C.plain);
    const post = await rawHttp(port, [`POST ${routes.messages(chatId)} HTTP/1.1`, `Host: evil.example:${port}`, 'Content-Type: application/json'], body);
    expect(post.status).toBe(403);
    expect(await rowsWithText(r, chatId, 'rebinding')).toEqual([]);
  });

  test('Host localhost, 127.0.0.1 and [::1] are served, with or without a port', async () => {
    const r = await rig();
    const port = r.core.port;
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'localhost', '127.0.0.1', '[::1]']) {
      const res = await rawHttp(port, ['GET /api/status HTTP/1.1', `Host: ${host}`]);
      expect(res.status, `Host: ${host}`).toBe(200);
    }
  });
});

describe('§1 Content-Type', () => {
  test('"every non-GET request must send Content-Type: application/json and a JSON body. Otherwise 400 bad_request": simple-request content types cannot send', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const text = uniqueText('form post');
    const json = JSON.stringify({ clientId: newClientId(), text });
    const path = routes.messages(chatId);
    // The three content types a cross-site <form> or no-preflight fetch can produce, plus a few others.
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'text/plain;charset=UTF-8', 'application/octet-stream', 'text/json']) {
      expect(await r.api.fail('POST', path, { rawBody: json, headers: { 'content-type': type } }), type).toMatchObject({ status: 400, code: 'bad_request' });
    }
    // No Content-Type header at all (fetch would add one, so this goes over a raw socket).
    const bare = await rawHttp(r.core.port, [`POST ${path} HTTP/1.1`, `Host: 127.0.0.1:${r.core.port}`], json);
    expect(bare.status).toBe(400);
    expect(JSON.parse(bare.body)).toMatchObject({ error: { code: 'bad_request' } });

    // The same goes for every other write.
    const plain = { rawBody: '{}', headers: { 'content-type': 'text/plain' } };
    expect(await r.api.fail('PUT', routes.mode(), { rawBody: '{"mode":"dry"}', headers: { 'content-type': 'text/plain' } })).toMatchObject({ status: 400, code: 'bad_request' });
    expect(await r.api.fail('PATCH', routes.chat(chatId), { rawBody: '{"archived":true}', headers: { 'content-type': 'text/plain' } })).toMatchObject({ status: 400 });
    expect(await r.api.fail('PATCH', routes.settings(), { rawBody: '{"undoSendMs":9}', headers: { 'content-type': 'text/plain' } })).toMatchObject({ status: 400 });
    expect(await r.api.fail('POST', routes.dryRunReset(), plain)).toMatchObject({ status: 400, code: 'bad_request' });
    expect(await r.api.fail('POST', routes.openInBeeper(chatId), plain)).toMatchObject({ status: 400, code: 'bad_request' });

    await settle(2);
    expect(await rowsWithText(r, chatId, text)).toEqual([]);
    expect(await r.fake.mutating()).toEqual([]);
    expect(await r.api.status()).toMatchObject({ mode: 'live', settings: { undoSendMs: 0 } });
    expect((await r.api.chat(chatId)).archived).toBe(false);
  });

  test('"and a JSON body": application/json with a missing, empty or malformed body, or a non-object, is 400', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const h = { 'content-type': 'application/json' };
    for (const rawBody of ['', '{', 'not json', '"a string"', '[1,2]', 'null', '42']) {
      expect(await r.api.fail('POST', routes.messages(chatId), { rawBody, headers: h }), JSON.stringify(rawBody)).toMatchObject({ status: 400, code: 'bad_request' });
      expect(await r.api.fail('PATCH', routes.chat(chatId), { rawBody, headers: h }), JSON.stringify(rawBody)).toMatchObject({ status: 400, code: 'bad_request' });
    }
    // With parameters on the media type it is still JSON.
    const ok = await r.api.raw('PATCH', routes.chat(chatId), { rawBody: '{}', headers: { 'content-type': 'application/json; charset=utf-8' } });
    expect(ok.status).toBe(200);
  });

  test('§7 "DELETE requests carry no body and need no Content-Type"', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const text = uniqueText('queued, then deleted bare');
    const { message } = await r.api.send(chatId, { clientId: newClientId(), text, sendAt: Date.now() + 60_000 });
    const res = await rawHttp(r.core.port, [`DELETE ${routes.message(chatId, message.id)} HTTP/1.1`, `Host: 127.0.0.1:${r.core.port}`]);
    expect(res.status).toBe(204);
    expect(await rowsWithText(r, chatId, text)).toEqual([]);
  });
});

describe('§1 CORS', () => {
  test('"core never sends CORS headers": no Access-Control-* header on any kind of response', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const origin = 'http://localhost:5173';
    const responses = [
      await r.api.raw('GET', routes.status(), { headers: { origin } }),
      await r.api.raw('GET', routes.chats({ view: 'inbox' }), { headers: { origin } }),
      await r.api.raw('GET', routes.messages(chatId), { headers: { origin } }),
      await r.api.raw('GET', routes.search('juniper'), { headers: { origin } }),
      await r.api.raw('PATCH', routes.chat(chatId), { headers: { origin }, body: {} }),
      await r.api.raw('GET', routes.status(), { headers: { origin: 'https://evil.example' } }),
      await r.api.raw('GET', routes.chat('!no-such-chat:nowhere')),
      await r.api.raw('POST', routes.messages(chatId), { rawBody: 'x', headers: { 'content-type': 'text/plain' } }),
      await r.api.raw('GET', '/api/no-such-endpoint'),
      await r.api.raw('GET', '/'),
    ];
    for (const res of responses) {
      const cors = [...res.headers.keys()].filter((h) => h.toLowerCase().startsWith('access-control-'));
      expect(cors, `status ${res.status}`).toEqual([]);
    }
    const stream = await r.events({ headers: { origin } });
    expect([...stream.headers.keys()].filter((h) => h.toLowerCase().startsWith('access-control-'))).toEqual([]);
    stream.close();
  });

  test('"never answers preflights successfully": OPTIONS is not approved for a foreign origin, nor for a local one', async () => {
    const r = await rig();
    const chatId = await r.chatId(C.plain);
    const writesBefore = (await r.fake.mutating()).length;
    for (const origin of ['https://evil.example', 'http://localhost:5173', 'http://127.0.0.1:5173']) {
      for (const [path, method] of [
        [routes.messages(chatId), 'POST'],
        [routes.chat(chatId), 'PATCH'],
        [routes.mode(), 'PUT'],
        [routes.message(chatId, 'local:abc'), 'DELETE'],
        [routes.status(), 'GET'],
      ] as const) {
        const res = await r.api.raw('OPTIONS', path, {
          headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': 'content-type' },
        });
        const where = `OPTIONS ${path} from ${origin}`;
        // A preflight is approved by a 2xx status carrying Access-Control-Allow-Origin. Neither may happen.
        expect(res.status >= 200 && res.status < 300, `${where} answered ${res.status}`).toBe(false);
        expect([...res.headers.keys()].filter((h) => h.toLowerCase().startsWith('access-control-')), where).toEqual([]);
      }
    }
    expect((await r.fake.mutating()).length).toBe(writesBefore);
  });
});

contractInvariants();
