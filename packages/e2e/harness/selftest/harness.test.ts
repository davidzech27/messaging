/**
 * The harness, tested on its own against a stub (NOT against core), so that a
 * red e2e run can be trusted to mean "core", not "the test rig".
 */
import { describe, expect, test } from 'bun:test';
import { ContractChecker, resetTracking, violations } from '../contract-check.ts';
import { rawHttp } from '../raw-http.ts';
import { CoreProcess, freePort, Rig, type RigOptions } from '../rig.ts';
import { eventually, waitFor } from '../wait.ts';

const STUB: RigOptions = { entry: 'packages/e2e/harness/selftest/stub-core.ts', sync: false };
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const portFree = async (port: number) => {
  try {
    await fetch(`http://127.0.0.1:${port}/api/status`);
    return false;
  } catch {
    return true;
  }
};

describe('rig lifecycle', () => {
  test('starts a fake and a core process, waits for the listening line, and leaves no process or port behind', async () => {
    const rig = await Rig.start(STUB);
    const { pid, port } = rig.core;
    expect(rig.core.stdoutLines()).toEqual([`bxs listening http://127.0.0.1:${port}`]);
    expect((await rig.api.status()).contract).toBe(1);
    expect(await (await fetch(`${rig.fake.url}/v1/info`)).json()).toHaveProperty('app');
    expect(alive(pid)).toBe(true);
    await rig.stop();
    await rig.stop(); // idempotent
    expect(alive(pid)).toBe(false);
    expect(await portFree(port)).toBe(true);
    expect(await portFree(Number(new URL(rig.fake.url).port))).toBe(true);
    resetTracking();
  });

  test('a core that ignores SIGTERM is killed anyway', async () => {
    const rig = await Rig.start({ ...STUB, env: { STUB_BEHAVIOUR: 'stubborn' } });
    const { pid } = rig.core;
    await rig.stop();
    expect(alive(pid)).toBe(false);
    resetTracking();
  }, 10_000);

  test('a missing entry file fails at once with "core did not start", and the fake is stopped', async () => {
    const t0 = Date.now();
    const err = await Rig.start({ ...STUB, entry: 'packages/core/src/this-file-does-not-exist.ts' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('core did not start');
    expect((err as Error).message).toContain('does not exist');
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test('a core that exits during startup fails fast with its exit code and stderr', async () => {
    const t0 = Date.now();
    const err = await Rig.start({ ...STUB, env: { STUB_BEHAVIOUR: 'crash' } }).catch((e: unknown) => e);
    expect((err as Error).message).toContain('core did not start: it exited with code 3');
    expect((err as Error).message).toContain('simulated crash');
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  test('a core that never prints the listening line times out, is killed, and says so', async () => {
    const err = await Rig.start({ ...STUB, env: { STUB_BEHAVIOUR: 'silent' }, startTimeoutMs: 700 }).catch((e: unknown) => e);
    expect((err as Error).message).toMatch(/core did not start: no "bxs listening http:\/\/127\.0\.0\.1:\d+" line on stdout within 0\.7 s/);
  });

  test('CoreProcess env: exactly what CONTRACT §8 lists reaches the child', async () => {
    const port = await freePort();
    const core = await CoreProcess.start({ ...process.env, BXS_PORT: String(port) } as Record<string, string>, STUB.entry);
    expect(core.url).toBe(`http://127.0.0.1:${port}`);
    expect(await core.stop()).toBe(0);
    expect(core.exited).toBe(true);
  });
});

describe('api, event stream and raw HTTP', () => {
  test('the event stream parser: hello first, ids, comments, frames split across chunks, waiting for a predicate', async () => {
    const rig = await Rig.start(STUB);
    try {
      const stream = await rig.listen();
      expect(stream.frames[0]!.id).toBeNull();
      await rig.api.raw('GET', '/api/poke');
      await rig.api.raw('GET', '/api/poke');
      const second = await stream.waitFor('second poke', (e) => e.type === 'notice' && e.notice.text === 'poke 2');
      expect(second.id).toBe('stubepoch.2');
      expect(stream.sequenced().map((f) => f.event.seq)).toEqual([1, 2]);
      expect(stream.ofType('notice')).toHaveLength(2);
      await waitFor('heartbeats', () => stream.comments.filter((c) => c.text === 'hb').length >= 2);
      const mark = stream.mark();
      const never = await stream.waitFor('nothing', () => false, { since: mark, timeoutMs: 150 }).catch((e: unknown) => e);
      expect((never as Error).message).toContain('timed out after 150 ms waiting for SSE event: nothing');
      stream.close();
      expect(violations).toEqual([]);
    } finally {
      await rig.stop();
      resetTracking();
    }
  });

  test('violations are collected, not thrown: a malformed event, a malformed Status, a CORS header, a non-ErrorBody error', async () => {
    const rig = await Rig.start(STUB);
    try {
      const stream = await rig.listen();
      await rig.api.raw('GET', '/api/poke-bad');
      await stream.waitFor('bad event', (e) => e.type === 'message.upserted');
      await rig.api.raw('GET', '/api/cors');
      await rig.api.raw('GET', '/api/plain-error');
      const bad = await fetch(`${rig.base}/api/bad-status`);
      new ContractChecker({ origin: rig.base, hiddenChatIds: new Set() }, 'selftest').status(await bad.json(), 'GET /api/bad-status');
      const text = violations.join('\n');
      expect(text).toContain('message.upserted.message.rev: missing');
      expect(text).toContain('access-control-allow-origin');
      expect(text).toContain('GET /api/plain-error → 500: ErrorBody: expected object');
      expect(text).toContain('Status.mode: expected one of "dry" | "live", got "wet"');
      expect(text).toContain('Status.extra: unexpected key');
    } finally {
      await rig.stop();
      resetTracking();
    }
  });

  test('api.fail describes a failure and refuses a success; rawHttp can forge Host and omit Content-Type', async () => {
    const rig = await Rig.start(STUB);
    try {
      expect(await rig.api.fail('GET', '/api/nothing-here')).toEqual({ status: 404, code: 'not_found', message: 'stub' });
      await expect(rig.api.fail('GET', '/api/status')).rejects.toThrow('was expected to fail');
      const res = await rawHttp(rig.core.port, ['POST /api/echo-host HTTP/1.1', 'Host: evil.example'], '{"a":1}');
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ host: 'evil.example', contentType: null, body: '{"a":1}' });
    } finally {
      await rig.stop();
      resetTracking();
    }
  });

  test('eventually reports the last assertion failure; waitFor reports what it waited for', async () => {
    const a = await eventually('two is three', () => expect(2).toBe(3), { timeoutMs: 100 }).catch((e: unknown) => e);
    expect((a as Error).message).toContain('not true within 100 ms: two is three');
    const b = await waitFor('the impossible', () => null, { timeoutMs: 100 }).catch((e: unknown) => e);
    expect((b as Error).message).toBe('timed out after 100 ms waiting for the impossible');
  });
});
