import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Core } from '../src/core.ts';
import { silentLogger } from '../src/log.ts';
import { StubBeeper, makeRig, sleep, stopAll, testConfig, waitFor } from './helpers.ts';

afterEach(stopAll);

describe('restart', () => {
  test('state survives: seq keeps rising, a new epoch, local-only data and held ops are still there', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'bxs-db-')), 'bxs.sqlite');
    const first = await makeRig({ config: { dbPath } });
    const dry = await first.send('a', 'still here after restart');
    await waitFor('local send', () => first.core.store.localMessage(dry.id)?.delivery === 'sent');
    await first.live();
    first.core.outbox.timers = false;
    await sleep(5);
    await first.call('PATCH', '/api/chats/b', { archived: true });
    const before = first.core.status();
    first.stop();

    const second = await makeRig({ config: { dbPath } });
    const after = second.core.status();
    expect(after.epoch).not.toBe(before.epoch);
    expect(after.seq).toBeGreaterThanOrEqual(before.seq);
    expect(after.mode).toBe('live');
    expect(after.dryRun.messages).toBe(1);
    expect((await second.thread('a')).at(-1)).toMatchObject({ id: dry.id, delivery: 'sent', localOnly: true });
    // The archive accepted in live before the restart is still owed to Beeper, and is delivered.
    await waitFor('held op drained', () => second.beeper.writes.some((w) => w.name === 'archiveChat'));
    expect(second.beeper.writes.map((w) => w.name)).toEqual(['archiveChat']);
  });

  test('a send that was on the wire when the process died is never posted again on its own', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'bxs-db-')), 'bxs.sqlite');
    const first = await makeRig({ config: { dbPath } });
    await first.live();
    first.beeper.sendMessage = () => new Promise(() => {});
    const message = await first.send('a', 'in flight');
    await waitFor('sending', () => first.core.store.localMessage(message.id)?.delivery === 'sending');
    first.stop();

    const beeper = new StubBeeper();
    beeper.addChat('a');
    beeper.addMessage('a', 'hello from a');
    const core = new Core({ config: testConfig({ dbPath }), port: beeper, log: silentLogger });
    core.start();
    await waitFor('settled', () => core.store.localMessage(message.id)?.delivery === 'failed', 3000);
    core.outbox.tick();
    await sleep(40);
    expect(beeper.writes).toEqual([]);
    expect(core.store.localMessage(message.id)?.error).toContain('not confirmed');
    core.stop();
  });
});

describe('without FTS5 (system SQLite on some macOS builds)', () => {
  test('message search falls back to a substring scan with the same matching rules', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', 'Dinner at the harbor on Friday?');
        b.addMessage('a', 'thumbs 👍 up');
      },
    });
    (rig.core.store as { fts: boolean }).fts = false;
    const search = async (q: string) =>
      (await rig.call('GET', `/api/search?q=${encodeURIComponent(q)}&chat=a`)).body.messages.map((h: { message: { text: string } }) => h.message.text);
    expect(await search('dinner har')).toEqual(['Dinner at the harbor on Friday?']);
    // Near misses are found too: a word begun, a typo. A word that is nowhere is still a miss.
    expect(await search('harb dinner')).toEqual(['Dinner at the harbor on Friday?']);
    expect(await search('dinnr harbor')).toEqual(['Dinner at the harbor on Friday?']);
    expect(await search('zzzz dinner')).toEqual([]);
    expect(await search('👍')).toEqual(['thumbs 👍 up']);
  });
});
