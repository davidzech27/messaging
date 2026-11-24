/**
 * CONTRACT §8 (process interface) and the Status type.
 * Scenario 1: status is served immediately with Beeper down / no token.
 */
import { describe, expect, test } from 'bun:test';
import { networkInterfaces } from 'node:os';
import { CONTRACT_VERSION } from '@bxs/contract';
import { contractInvariants, eventually, rejection, settle, withRig } from '../harness/index.ts';

describe('§8 process interface', () => {
  test('§8 "once HTTP is serving, core prints exactly one line to stdout: bxs listening http://127.0.0.1:<port>"', async () => {
    await withRig({}, async (rig) => {
      await rig.api.chats({ view: 'inbox' });
      await settle(2);
      expect(rig.core.stdoutLines()).toEqual([rig.core.listeningLine]);
    });
  });

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    test(`§8 "core exits cleanly on ${signal}": exit code 0 and the port is released`, async () => {
      await withRig({}, async (rig) => {
        const stream = await rig.listen();
        expect(stream.closed).toBe(false);
        const code = await rig.stopCore(signal);
        expect(code).toBe(0);
        expect(await rejection(() => fetch(`${rig.base}/api/status`))).toBeInstanceOf(Error);
      });
    });
  }

  test('§1 "core listens on 127.0.0.1 only": not reachable through another interface', async () => {
    const other = Object.values(networkInterfaces())
      .flat()
      .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
    if (!other) {
      console.log('  (skipped: this machine has no non-loopback IPv4 interface)');
      return;
    }
    await withRig({ sync: false }, async (rig) => {
      const err = await rejection(() => fetch(`http://${other}:${rig.core.port}/api/status`, { signal: AbortSignal.timeout(1500) }));
      expect(err).toBeInstanceOf(Error);
    });
  });
});

describe('§8 GET /api/status works at once, even with Beeper down or no token', () => {
  test('Beeper down from the start: 200 at once, contract version, dry, sync initial; beeper.state "down" and beeper.error explains', async () => {
    await withRig({ fake: { down: true }, sync: false }, async ({ api }) => {
      const t0 = performance.now();
      const first = await api.status();
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(first.contract).toBe(CONTRACT_VERSION);
      expect(first.mode).toBe('dry');
      expect(first.sync.state).toBe('initial');
      expect(first.beeper.state).not.toBe('connected');

      const s = await eventually('beeper.state is down', async () => {
        const now = await api.status();
        expect(now.beeper.state).toBe('down');
        return now;
      });
      expect(s.beeper.error).toBeString();
      expect(s.beeper.error!.length).toBeGreaterThan(0);
      expect(s.beeper.live).toBe(false);
      expect(s.sync.state).toBe('initial');
      // Reads from the (empty) local store still answer.
      expect((await api.chats({ view: 'inbox' })).items).toEqual([]);
    });
  });

  test('no BEEPER_ACCESS_TOKEN: beeper.state "down" (unauthorized) and beeper.error explains', async () => {
    await withRig({ token: null, sync: false }, async ({ api }) => {
      expect((await api.status()).contract).toBe(CONTRACT_VERSION);
      const s = await eventually('beeper.state is down', async () => {
        const now = await api.status();
        expect(now.beeper.state).toBe('down');
        return now;
      });
      expect(s.beeper.error).toBeString();
      expect(s.beeper.error!.length).toBeGreaterThan(0);
      expect(s.sync.state).toBe('initial');
    });
  });

  test('wrong token: beeper.state "down" ("REST unreachable or unauthorized") and beeper.error explains', async () => {
    await withRig({ token: 'not-the-token', sync: false }, async ({ api, fake }) => {
      const s = await eventually('beeper.state is down', async () => {
        const now = await api.status();
        expect(now.beeper.state).toBe('down');
        return now;
      });
      expect(s.beeper.error).toBeString();
      expect(s.beeper.error!.length).toBeGreaterThan(0);
      // It did try, and Beeper said no.
      expect((await fake.calls()).length).toBeGreaterThan(0);
    });
  });

  test('healthy Beeper: connected, version reported, live stream up, sync leaves "initial", lastReconcileAt keeps advancing', async () => {
    await withRig({}, async ({ api }) => {
      const s = await eventually('connected and live', async () => {
        const now = await api.status();
        expect(now.beeper).toEqual({ state: 'connected', live: true, version: expect.any(String), error: null });
        expect(now.sync.state).not.toBe('initial');
        expect(now.sync.lastReconcileAt).toBeNumber();
        return now;
      });
      expect(s.contract).toBe(CONTRACT_VERSION);
      expect(s.beeper.version).toContain('fake');
      expect(s.pending).toEqual({ queued: 0, failed: 0 });
      expect(s.dryRun).toEqual({ messages: 0, changes: 0 });
      expect(s.settings).toEqual({ undoSendMs: 0 }); // "Default 0 (no added latency)"
      expect(s.modeLocked).toBe(false);
      expect(Math.abs(s.sync.lastReconcileAt! - Date.now())).toBeLessThan(5000);
      // BXS_RECONCILE_MS=400: the timer-driven reconcile moves lastReconcileAt forward.
      await eventually('a later reconcile', async () => expect((await api.status()).sync.lastReconcileAt!).toBeGreaterThan(s.sync.lastReconcileAt!), {
        timeoutMs: 3000,
      });
    });
  });

  test('started while Beeper is down, core connects and syncs once Beeper is back', async () => {
    await withRig({ fake: { down: true }, sync: false }, async (rig) => {
      await eventually('down', async () => expect((await rig.api.status()).beeper.state).toBe('down'));
      await rig.fake.config({ down: false });
      await rig.synced();
      expect((await rig.api.chats({ view: 'inbox' })).items.length).toBeGreaterThan(0);
    });
  });
});

contractInvariants();
