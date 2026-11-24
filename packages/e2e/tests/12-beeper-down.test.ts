/**
 * Scenario 12: Beeper down. Status.beeper ("'down' = REST unreachable or
 * unauthorized. Writes stay queued."), BEEPER_NOTES consequence 5 ("Beeper
 * down: report it, hold the outbox"), CONTRACT §2 ("mutations never wait on the
 * network"), §4 Paging ("items may be empty with hasMore: true only when older
 * history exists but Beeper is unreachable right now"), §3 Expiry.
 */
import { describe, expect, test } from 'bun:test';
import { SEED } from '@bxs/fake-beeper';
import { awaitDelivery, contractInvariants, eventually, rowsWithText, sendText, settle, uniqueText, withRig } from '../harness/index.ts';

const C = SEED.chats;

describe('Beeper goes down while core is running', () => {
  test('status reports it; live writes are accepted and stay queued; they drain, once each, when Beeper returns', async () => {
    await withRig({ mode: 'live', fake: { sendDelayMs: 50 } }, async (r) => {
      const plain = await r.chatId(C.plain);
      const rufus = await r.chatId(C.quiet.rufus);
      await r.fake.config({ down: true });

      const down = await eventually('status reports Beeper down', async () => {
        const s = await r.api.status();
        expect(s.beeper.state).toBe('down');
        return s;
      }, { timeoutMs: 8000 });
      expect(down.beeper.error).toBeString();
      expect(down.beeper.live).toBe(false);
      expect(down.mode).toBe('live');

      // Writes are accepted at once, from the local store.
      const text = uniqueText('written while offline');
      const t0 = performance.now();
      const msg = await sendText(r, plain, text);
      const archived = await r.api.patchChat(rufus, { archived: true });
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(archived).toMatchObject({ archived: true, view: 'archive' });
      // Reads keep working too.
      expect((await r.api.chats({ view: 'inbox' })).items.length).toBeGreaterThan(10);
      expect((await rowsWithText(r, plain, text)).map((m) => m.id)).toEqual([msg.id]);

      // "Writes stay queued."
      await settle(3);
      expect((await r.api.findMessage(plain, msg.id))!).toMatchObject({ delivery: 'queued', error: null });
      expect(await r.api.chat(rufus)).toMatchObject({ archived: true });
      expect((await r.api.status()).pending.queued).toBeGreaterThanOrEqual(2);
      expect(await r.fake.delivered(text)).toEqual([]);

      // Beeper returns: within the expiry window everything drains.
      await r.fake.config({ down: false });
      await eventually('status reports Beeper connected again', async () => expect((await r.api.status()).beeper).toMatchObject({ state: 'connected', error: null }), { timeoutMs: 8000 });
      expect(await awaitDelivery(r, plain, msg.id, 'sent', 10_000)).toMatchObject({ localOnly: false });
      await eventually('Beeper has the archive', async () => expect((await r.fake.chat(C.quiet.rufus)).isArchived).toBe(true), { timeoutMs: 10_000 });
      await settle(3);
      expect(await r.fake.delivered(text)).toHaveLength(1);
      expect((await rowsWithText(r, plain, text)).map((m) => m.id)).toEqual([msg.id]);
      expect(await r.api.chat(rufus)).toMatchObject({ archived: true, view: 'archive', localOnly: false });
      expect((await r.api.status()).pending).toEqual({ queued: 0, failed: 0 });
      await eventually('the live event stream is back', async () => expect((await r.api.status()).beeper.live).toBe(true), { timeoutMs: 8000 });
    });
  });

  test('§4 Paging while Beeper is unreachable: answers within the 3 s bound; an empty page says hasMore:true; history completes once Beeper is back', async () => {
    await withRig({}, async (r) => {
      const id = await r.chatId(C.long);
      const newest = await r.api.messages(id, { limit: 20 });
      expect(newest.items).toHaveLength(20);
      await r.fake.config({ down: true });
      await eventually('down', async () => expect((await r.api.status()).beeper.state).toBe('down'), { timeoutMs: 8000 });

      // What is local is still served.
      expect((await r.api.messages(id, { limit: 20 })).items.map((m) => m.id)).toEqual(newest.items.map((m) => m.id));

      // Walk back until the local store runs out. Every answer is prompt; the one that comes back empty must admit there is more.
      let before = newest.items[0]!.sortKey;
      let loaded = newest.items.length;
      for (let i = 0; i < 20; i++) {
        const t0 = performance.now();
        const page = await r.api.messages(id, { before, limit: 20 });
        expect(performance.now() - t0).toBeLessThan(3500);
        if (page.items.length === 0) {
          expect(page.hasMore).toBe(true);
          break;
        }
        loaded += page.items.length;
        before = page.items[0]!.sortKey;
      }
      expect(loaded).toBeLessThanOrEqual(SEED.counts.longMessages);

      await r.fake.config({ down: false });
      await eventually('connected', async () => expect((await r.api.status()).beeper.state).toBe('connected'), { timeoutMs: 8000 });
      expect(await r.api.thread(id)).toHaveLength(SEED.counts.longMessages);
    });
  });
});

describe('§3 Expiry while Beeper stays down (BXS_SEND_EXPIRY_MS=1500)', () => {
  test("a live send that could not be handed over within the expiry becomes 'failed' (\"expired, not sent\") and is not sent when Beeper returns; a live archive reverts", async () => {
    await withRig({ mode: 'live', env: { BXS_SEND_EXPIRY_MS: '1500' }, fake: { sendDelayMs: 50 } }, async (r) => {
      const plain = await r.chatId(C.plain);
      const rufus = await r.chatId(C.quiet.rufus);
      const stream = await r.listen();
      await r.fake.config({ down: true });
      const text = uniqueText('offline too long');
      const msg = await sendText(r, plain, text);
      await r.api.patchChat(rufus, { archived: true });
      const mark = stream.mark();

      const failed = await stream.message('expired', plain, (m) => m.id === msg.id && m.delivery === 'failed', { timeoutMs: 8000 });
      expect(failed.event.message.error).toMatch(/expired, not sent/i);
      expect(failed.at).toBeGreaterThanOrEqual(msg.sendAt! + 1500 - 50);
      await stream.chat('archive reverted', rufus, (c) => !c.archived && c.view === 'inbox', { since: mark, timeoutMs: 8000 });

      await r.fake.config({ down: false });
      await eventually('connected', async () => expect((await r.api.status()).beeper.state).toBe('connected'), { timeoutMs: 8000 });
      await settle(4);
      expect(await r.fake.delivered(text)).toEqual([]);
      expect((await r.fake.chat(C.quiet.rufus)).isArchived).toBe(false);
      expect((await r.api.findMessage(plain, msg.id))!.delivery).toBe('failed');
      expect(await r.api.chat(rufus)).toMatchObject({ archived: false, view: 'inbox' });
    });
  });
});

contractInvariants();
