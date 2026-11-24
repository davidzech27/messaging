/**
 * Scenario 20: mode. The Mode type ("Default on first run ... is 'dry'"),
 * CONTRACT §3 ("BXS_FORCE_DRY=1 pins dry; PUT /api/mode answers 409
 * mode_locked"), §7 (PUT mode: 200 Status; 400; 409 mode_locked), Status.modeLocked.
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, sendText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('Mode', () => {
  test('"default on first run ... is dry": a fresh database starts dry and unlocked', async () => {
    await withRig({}, async (r) => {
      expect(await r.api.status()).toMatchObject({ mode: 'dry', modeLocked: false });
      const hello = await (await r.events()).hello();
      expect(hello).toMatchObject({ mode: 'dry', modeLocked: false });
    });
  });

  test('§7 PUT mode → 200 Status; reads and a fresh hello agree; switching back and forth works', async () => {
    await withRig({}, async (r) => {
      for (const mode of ['live', 'dry', 'live'] as const) {
        const status = await r.api.setMode(mode);
        expect(status.mode).toBe(mode);
        expect(status.modeLocked).toBe(false);
        expect((await r.api.status()).mode).toBe(mode);
        const stream = await r.events();
        expect((await stream.hello()).mode).toBe(mode);
        stream.close();
      }
      // Setting the mode it already has is fine too.
      expect((await r.api.setMode('live')).mode).toBe('live');
    });
  });

  test('§7 PUT mode → 400 for anything that is not a ModeRequest; the mode does not change', async () => {
    await withRig({}, async (r) => {
      for (const body of [{}, { mode: 'wet' }, { mode: null }, { mode: true }, { Mode: 'live' }]) {
        expect(await r.api.fail('PUT', routes.mode(), { body }), JSON.stringify(body)).toMatchObject({ status: 400, code: 'bad_request' });
      }
      expect((await r.api.status()).mode).toBe('dry');
    });
  });

  test('BXS_FORCE_DRY=1: mode dry, modeLocked true, PUT mode → 409 mode_locked, and writes stay local', async () => {
    await withRig({ env: { BXS_FORCE_DRY: '1' } }, async (r) => {
      expect(await r.api.status()).toMatchObject({ mode: 'dry', modeLocked: true });
      expect(await r.api.fail('PUT', routes.mode(), { body: { mode: 'live' } })).toMatchObject({ status: 409, code: 'mode_locked' });
      expect(await r.api.status()).toMatchObject({ mode: 'dry', modeLocked: true });

      const chatId = await r.chatId(C.plain);
      const text = uniqueText('forced dry');
      const msg = await sendText(r, chatId, text);
      expect(await awaitDelivery(r, chatId, msg.id, 'sent')).toMatchObject({ localOnly: true });
      await r.api.patchChat(chatId, { archived: true });
      await settle(3);
      expect(await r.fake.mutating()).toEqual([]);
    });
  });

  test('BXS_FORCE_DRY=1 overrides a stored "live": a database left in live mode comes up dry and locked, and its held writes are not sent', async () => {
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { rmSync } = await import('node:fs');
    const db = join(tmpdir(), `bxs-e2e-${crypto.randomUUID()}.sqlite`);
    try {
      await withRig({ env: { BXS_DB: db }, mode: 'live' }, async (r) => {
        const chatId = await r.chatId(C.plain);
        const text = uniqueText('accepted live, then the lock came down');
        const msg = await sendText(r, chatId, text, { sendAt: Date.now() + 1500 });
        expect((await r.api.status()).mode).toBe('live');
        await r.stopCore();

        await r.startCore({ BXS_FORCE_DRY: '1' });
        expect(await r.api.status()).toMatchObject({ mode: 'dry', modeLocked: true });
        await r.synced();
        await settle(6); // well past its sendAt
        expect(await r.fake.mutating()).toEqual([]);
        expect(await r.fake.delivered(text)).toEqual([]);
        // "Accepted in live, mode switched to dry before draining: held, not converted."
        const row = await r.api.findMessage(chatId, msg.id);
        expect(row).not.toBeNull();
        expect(row).toMatchObject({ localOnly: false });
        expect(['queued', 'failed']).toContain(row!.delivery!);
      });
    } finally {
      for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(db + suffix, { force: true });
    }
  });
});

contractInvariants();
