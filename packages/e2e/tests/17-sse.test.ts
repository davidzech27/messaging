/**
 * Scenario 17: the event stream. CONTRACT §2 "Events" and "Stream lifecycle",
 * and the ServerEvent type ("Each SSE frame is: id: <epoch>.<seq>\n data:
 * <ServerEvent JSON>\n\n. No event: field is used. Comment frames (': hb') are
 * heartbeats.").
 */
import { describe, expect, test } from 'bun:test';
import type { ServerEvent } from '@bxs/contract';
import { SEED } from '@bxs/fake-beeper';
import { contractInvariants, eventually, sendText, settle, uniqueText, useRig, waitFor, type EventStream, type Frame } from '../harness/index.ts';

const rig = useRig(); // dry: every write below is local, which is all the stream needs
const C = SEED.chats;

/** Split '<epoch>.<seq>' at the LAST dot (the epoch is opaque). */
function parseId(id: string | null): { epoch: string; seq: number } {
  expect(id).toBeString();
  const dot = id!.lastIndexOf('.');
  expect(dot).toBeGreaterThan(0);
  const seq = Number(id!.slice(dot + 1));
  expect(Number.isInteger(seq)).toBe(true);
  return { epoch: id!.slice(0, dot), seq };
}

const seqOf = (e: ServerEvent): number => (e.type === 'hello' ? -1 : e.seq);

/** Make core emit a handful of events (message + chat upserts) and wait until `stream` has them. */
async function makeEvents(stream: EventStream, n = 3): Promise<void> {
  const r = await rig();
  const chatId = await r.chatId(C.plain);
  for (let i = 0; i < n; i++) {
    const text = uniqueText('sse traffic');
    const msg = await sendText(r, chatId, text);
    await stream.message('sent', chatId, (m) => m.id === msg.id && m.delivery === 'sent');
    await stream.chat('chat', chatId, (c) => c.preview?.text === text);
  }
}

describe('§2 Stream lifecycle', () => {
  test('"web opens GET /api/events first and waits for hello": 200 text/event-stream, hello is the first frame and carries the Status', async () => {
    const r = await rig();
    const stream = await r.events();
    expect(stream.status).toBe(200);
    expect(stream.headers.get('content-type')).toStartWith('text/event-stream');
    const hello = await stream.hello();
    const status = await r.api.status();
    expect(hello.epoch).toBe(status.epoch);
    expect(hello.contract).toBe(status.contract);
    expect(hello.mode).toBe(status.mode);
    expect(hello.seq).toBeLessThanOrEqual(status.seq);
    stream.close();
  });

  test('frame ids are "<epoch>.<seq>" with the event\'s own seq, strictly increasing, all after hello.status.seq; no "event:" field', async () => {
    const r = await rig();
    const stream = await r.events();
    const hello = await stream.hello();
    await makeEvents(stream, 3);
    const frames = stream.sequenced();
    expect(frames.length).toBeGreaterThanOrEqual(9);
    let last = hello.seq;
    for (const f of frames) {
      const id = parseId(f.id);
      expect(id.epoch).toBe(hello.epoch);
      expect(id.seq).toBe(f.event.seq);
      expect(f.event.seq).toBeGreaterThan(last);
      last = f.event.seq;
    }
    // "Highest sequence number emitted so far."
    await eventually('status.seq covers the last event', async () => expect((await r.api.status()).seq).toBeGreaterThanOrEqual(last));
    stream.close();
  });

  test('"Events always carry full objects, never bare ids": two clients see the same events, identical', async () => {
    const r = await rig();
    const a = await r.listen();
    const b = await r.listen();
    const [ma, mb] = [a.mark(), b.mark()];
    await makeEvents(a, 2);
    const last = a.sequenced(ma).at(-1)!;
    await b.waitFor('the same last event', (e) => seqOf(e) === last.event.seq, { since: mb });
    const cut = (s: EventStream, mark: number) => s.sequenced(mark).filter((f) => f.event.seq <= last.event.seq).map((f) => ({ id: f.id, event: f.event }));
    expect(cut(b, mb)).toEqual(cut(a, ma));
    a.close();
    b.close();
  });

  for (const how of ['since', 'Last-Event-ID'] as const) {
    test(`"on reconnect it passes ${how}=<epoch>.<seq> ... core sends hello then replays every event with a higher seq": exactly the missed events, in order, then live ones`, async () => {
      const r = await rig();
      const witness = await r.listen();
      const mark = witness.mark();
      await makeEvents(witness, 3);
      const all = witness.sequenced(mark);
      expect(all.length).toBeGreaterThanOrEqual(9);
      // Pretend the client dropped after the third of these events.
      const lastApplied = all[2]!;
      const missed = all.slice(3);

      const resumed = await r.events(how === 'since' ? { since: lastApplied.id } : { lastEventId: lastApplied.id! });
      const hello = await resumed.hello();
      expect(hello.epoch).toBe(parseId(lastApplied.id).epoch);
      const lastMissed = missed.at(-1)!;
      await resumed.waitFor('the last missed event', (e) => seqOf(e) === lastMissed.event.seq);
      const replayed = resumed.sequenced().filter((f) => f.event.seq <= lastMissed.event.seq);
      expect(replayed.map((f) => ({ id: f.id, event: f.event }))).toEqual(missed.map((f) => ({ id: f.id, event: f.event })));
      expect(resumed.ofType('reset')).toEqual([]);

      // After the replay the stream is live: new events arrive on both, the same.
      const [mw, mr] = [witness.mark(), resumed.mark()];
      await makeEvents(witness, 1);
      const newest = witness.sequenced(mw).at(-1)!;
      await resumed.waitFor('live event after replay', (e) => seqOf(e) === newest.event.seq, { since: mr });
      const seqs = resumed.sequenced().map((f) => f.event.seq);
      expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
      expect(new Set(seqs).size).toBe(seqs.length);
      witness.close();
      resumed.close();
    });
  }

  test('since = the newest event: hello, then nothing is replayed', async () => {
    const r = await rig();
    const witness = await r.listen();
    await makeEvents(witness, 1);
    await settle(1);
    const newest = witness.sequenced().at(-1)!;
    const resumed = await r.events({ since: newest.id });
    await resumed.hello();
    await settle(1);
    expect(resumed.sequenced().filter((f) => f.event.seq <= newest.event.seq)).toEqual([]);
    expect(resumed.ofType('reset')).toEqual([]);
    witness.close();
    resumed.close();
  });

  for (const [what, since] of [
    ['an unknown epoch', 'not-the-epoch.5'],
    ['a malformed value', 'garbage'],
  ] as const) {
    test(`since with ${what}: "otherwise it sends hello then reset"`, async () => {
      const r = await rig();
      const stream = await r.events({ since });
      await stream.hello();
      const second: Frame = await waitFor('the second frame', () => stream.frames[1]);
      expect(second.event.type).toBe('reset');
      // The stream stays usable afterwards.
      const mark = stream.mark();
      await makeEvents(stream, 1);
      expect(stream.sequenced(mark).length).toBeGreaterThan(0);
      stream.close();
    });
  }

  test('since from a previous core process (epoch "changes whenever core restarts") → hello then reset', async () => {
    const r = await rig();
    const status = await r.api.status();
    // A plausible id from "another run": same shape, different epoch.
    const stale = `${status.epoch.split('').reverse().join('')}x.${status.seq}`;
    const stream = await r.events({ since: stale });
    await stream.hello();
    const second: Frame = await waitFor('the second frame', () => stream.frames[1]);
    expect(second.event.type).toBe('reset');
    stream.close();
  });

  test('"core sends a \': hb\' comment frame at least every 15 s"', async () => {
    const r = await rig();
    const stream = await r.listen();
    const opened = Date.now();
    const hb = await waitFor('a heartbeat comment', () => stream.comments.find((c) => c.text === 'hb'), { timeoutMs: 16_000, intervalMs: 50 });
    expect(hb.at - opened).toBeLessThanOrEqual(15_500);
    // And they keep coming.
    const count = stream.comments.length;
    await waitFor('a second heartbeat', () => stream.comments.length > count, { timeoutMs: 16_000, intervalMs: 50 });
    stream.close();
  }, 40_000);
});

contractInvariants();
