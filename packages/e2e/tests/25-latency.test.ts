/**
 * Scenario 25: latency. CONTRACT §2: "Mutations never wait on the network. core
 * validates, commits locally, answers. Target: mutation and read endpoints
 * answer in under 20 ms from the local store."
 *
 * The 20 ms target and a 50 ms soft limit are REPORTED (a slow CI machine must
 * not turn the suite red); a median above 250 ms fails.
 */
import { describe, expect, test } from 'bun:test';
import { routes } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, eventually, median, newClientId, withRig, type Rig } from '../harness/index.ts';

const C = SEED.chats;
const RUNS = 20;
const TARGET_MS = 20;
const SOFT_MS = 50;
const HARD_MS = 250;

async function measure(label: string, call: (i: number) => Promise<unknown>): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const t0 = performance.now();
    await call(i);
    times.push(performance.now() - t0);
  }
  const sorted = [...times].sort((a, b) => a - b);
  const med = median(times);
  const verdict = med < TARGET_MS ? 'within the 20 ms target' : med < SOFT_MS ? 'over the 20 ms target, under 50 ms' : med < HARD_MS ? 'SLOW: over 50 ms' : 'FAIL: over 250 ms';
  console.log(`  latency ${label.padEnd(34)} median ${med.toFixed(1)} ms   min ${sorted[0]!.toFixed(1)}   p95 ${sorted[Math.floor(RUNS * 0.95) - 1]!.toFixed(1)}   max ${sorted.at(-1)!.toFixed(1)}   (${verdict})`);
  return med;
}

async function warm(r: Rig): Promise<{ plain: string; long: string }> {
  const plain = await r.chatId(C.plain);
  const long = await r.chatId(C.long);
  await r.api.allChats('inbox');
  await r.api.messages(plain);
  await r.api.messages(long);
  await r.api.chat(plain);
  return { plain, long };
}

describe('§2 "answer in under 20 ms from the local store"', () => {
  test(`warm store: GET chats, GET messages and PATCH chat each answer under ${SOFT_MS} ms at the median over ${RUNS} calls (reported; fails above ${HARD_MS} ms)`, async () => {
    await withRig({}, async (r) => {
      const { plain, long } = await warm(r);
      const medians = {
        'GET chats (inbox, 50)': await measure('GET chats (inbox, 50)', () => r.api.raw('GET', routes.chats({ view: 'inbox' }))),
        'GET chat': await measure('GET chat', () => r.api.raw('GET', routes.chat(plain))),
        'GET messages (newest 50)': await measure('GET messages (newest 50)', () => r.api.raw('GET', routes.messages(long))),
        'PATCH chat (pinned)': await measure('PATCH chat (pinned)', (i) => r.api.raw('PATCH', routes.chat(plain), { body: { pinned: i % 2 === 0 } })),
        'GET status': await measure('GET status', () => r.api.raw('GET', routes.status())),
        'POST messages (dry)': await measure('POST messages (dry)', (i) => r.api.raw('POST', routes.messages(plain), { body: { clientId: newClientId(), text: `latency probe ${i}`, sendAt: Date.now() + 600_000 } })),
        'GET search (chats type-ahead)': await measure('GET search (chats type-ahead)', (i) => r.api.raw('GET', routes.search('juniper'.slice(0, 1 + (i % 7))))),
      };
      for (const [label, med] of Object.entries(medians)) {
        if (med >= SOFT_MS) console.warn(`  SOFT LIMIT EXCEEDED: ${label} median ${med.toFixed(1)} ms >= ${SOFT_MS} ms`);
        expect(med, `${label} median`).toBeLessThan(HARD_MS);
      }
    });
  });

  test('"mutations never wait on the network": in live mode with Beeper unreachable, PATCH chat and POST messages still answer at local speed', async () => {
    await withRig({ mode: 'live' }, async (r) => {
      const { plain } = await warm(r);
      await r.fake.config({ down: true });
      await eventually('down', async () => expect((await r.api.status()).beeper.state).toBe('down'), { timeoutMs: 8000 });
      const patch = await measure('PATCH chat (live, Beeper down)', (i) => r.api.raw('PATCH', routes.chat(plain), { body: { muted: i % 2 === 0 } }));
      const send = await measure('POST messages (live, Beeper down)', (i) => r.api.raw('POST', routes.messages(plain), { body: { clientId: newClientId(), text: `offline probe ${i}` } }));
      const read = await measure('GET chats (live, Beeper down)', () => r.api.raw('GET', routes.chats({ view: 'inbox' })));
      for (const med of [patch, send, read]) expect(med).toBeLessThan(HARD_MS);
    });
  });
});

contractInvariants();
