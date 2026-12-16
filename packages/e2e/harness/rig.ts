/**
 * The rig: one fake Beeper + one core process, started exactly as
 * docs/CONTRACT.md §8 says, and torn down reliably.
 *
 *   const rig = useRig({ mode: 'live' });            // one per test file
 *   test('...', async () => { const { api, fake } = await rig(); ... });
 *
 *   await withRig({ env: { BXS_FORCE_DRY: '1' } }, async ({ api }) => { ... });   // one per test
 */
import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Subprocess } from 'bun';
import type { Mode } from '@bxs/contract';
import { SEED, startFakeBeeper, type Config, type FakeBeeper, type SeedName } from '@bxs/fake-beeper';
import { Api } from './api.ts';
import { ContractChecker, resetTracking, violations } from './contract-check.ts';
import { FakeControl } from './fake-control.ts';
import { EventStream, type StreamOptions } from './sse.ts';
import { RECONCILE_MS, waitFor } from './wait.ts';

/**
 * Generous per-test ceiling; individual waits inside tests are much tighter.
 * Bun resets the default for every test file while this module stays cached, so
 * it is applied again from `useRig` and `contractInvariants`, which every file calls.
 */
const TEST_TIMEOUT_MS = 30_000;
setDefaultTimeout(TEST_TIMEOUT_MS);

export const REPO_ROOT = resolve(import.meta.dir, '../../..');
const CORE_ENTRY = 'packages/core/src/main.ts';
const START_TIMEOUT_MS = 10_000;
const SYNC_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 3_000;

export interface RigOptions {
  /** Fake Beeper seed. Default 'default'. */
  seed?: SeedName;
  /** Extra env for core (e.g. BXS_SEND_EXPIRY_MS, BXS_FORCE_DRY). `undefined` removes a variable. */
  env?: Record<string, string | undefined>;
  /** Fake config applied BEFORE core starts (e.g. `{ down: true }`). */
  fake?: Partial<Config>;
  /** Switch core to this mode once it is up. Default: leave it as it starts (dry). */
  mode?: Mode;
  /** Wait for the initial sync to finish before handing the rig over. Default true. */
  sync?: boolean;
  /** Settings.undoSendMs to PATCH once core is up. Default: leave core's own default (0) alone. */
  undoSendMs?: number;
  /** BEEPER_ACCESS_TOKEN for core. Default: the fake's token. `null` = do not set one. */
  token?: string | null;
  /** Entry file, relative to the repo root. ONLY the harness's own self-test overrides this. */
  entry?: string;
  /** How long to wait for the listening line. ONLY the self-test shortens this. */
  startTimeoutMs?: number;
}

/** core as a child process. */
export class CoreProcess {
  stdout = '';
  stderr = '';
  exitCode: number | null = null;
  exited = false;

  private constructor(
    readonly proc: Subprocess<'ignore', 'pipe', 'pipe'>,
    readonly port: number,
  ) {}

  get pid(): number {
    return this.proc.pid;
  }
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }
  /** The line CONTRACT §8 promises on stdout once HTTP is serving. */
  get listeningLine(): string {
    return `bxs listening http://127.0.0.1:${this.port}`;
  }
  stdoutLines(): string[] {
    return this.stdout.split('\n').filter((l) => l.trim() !== '');
  }

  static async start(env: Record<string, string>, entry = CORE_ENTRY, startTimeoutMs = START_TIMEOUT_MS): Promise<CoreProcess> {
    if (!existsSync(join(REPO_ROOT, entry))) {
      throw new Error(`core did not start: ${entry} does not exist (core has not been built yet?)`);
    }
    const port = Number(env.BXS_PORT);
    // --no-env-file: the owner's own .env (a real token, a list of live chats) must never reach a core under test.
    const proc = Bun.spawn(['bun', '--no-env-file', entry], { cwd: REPO_ROOT, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const core = new CoreProcess(proc, port);
    live.add(core);
    const drain = async (stream: ReadableStream<Uint8Array>, sink: (text: string) => void) => {
      const decoder = new TextDecoder();
      try {
        for await (const chunk of stream) sink(decoder.decode(chunk, { stream: true }));
      } catch {
        // the process went away; nothing more to read
      }
    };
    void drain(proc.stdout, (t) => (core.stdout += t));
    void drain(proc.stderr, (t) => (core.stderr += t));
    void proc.exited.then((code) => {
      core.exited = true;
      core.exitCode = code;
      live.delete(core);
    });

    try {
      await waitFor(`"${core.listeningLine}" on core's stdout`, () => core.exited || core.stdoutLines().includes(core.listeningLine), {
        timeoutMs: startTimeoutMs,
        intervalMs: 10,
      });
    } catch {
      await core.stop('SIGKILL');
      throw new Error(`core did not start: no "${core.listeningLine}" line on stdout within ${startTimeoutMs / 1000} s${core.outputTail()}`);
    }
    if (!core.stdoutLines().includes(core.listeningLine)) {
      throw new Error(`core did not start: it exited with code ${core.exitCode} before printing "${core.listeningLine}"${core.outputTail()}`);
    }
    return core;
  }

  private outputTail(): string {
    const tail = (label: string, text: string) => (text.trim() ? `\n--- core ${label} ---\n${text.trim().split('\n').slice(-15).join('\n')}` : '');
    return tail('stdout', this.stdout) + tail('stderr', this.stderr);
  }

  /** Signal core and wait for it to exit; SIGKILL if it does not within 3 s. Returns the exit code. */
  async stop(signal: 'SIGTERM' | 'SIGINT' | 'SIGKILL' = 'SIGTERM'): Promise<number | null> {
    if (!this.exited) {
      this.proc.kill(signal);
      const gone = await Promise.race([this.proc.exited.then(() => true), new Promise<false>((r) => setTimeout(() => r(false), STOP_TIMEOUT_MS))]);
      if (!gone) {
        this.proc.kill('SIGKILL');
        await this.proc.exited;
      }
    }
    live.delete(this);
    return this.proc.exitCode;
  }
}

/** Every core still running. Whatever happens to the test run, none may outlive it. */
const live = new Set<CoreProcess>();
process.on('exit', () => {
  for (const core of live) core.proc.kill('SIGKILL');
});

/** A port that was free a moment ago. */
export async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null) });
  const port = probe.port;
  await probe.stop(true);
  if (port === undefined) throw new Error('could not find a free port');
  return port;
}

let coreCounter = 0;

export class Rig {
  /** Typed calls against core. */
  api!: Api;
  /** core's base URL, 'http://127.0.0.1:<port>'. */
  base!: string;
  core!: CoreProcess;
  private readonly streams: EventStream[] = [];
  private checker!: ContractChecker;
  private stopped = false;
  private seedIds: Promise<Map<string, string>> | null = null;

  private constructor(
    private readonly fakeServer: FakeBeeper,
    /** The fake Beeper's control API. */
    readonly fake: FakeControl,
    private readonly opts: RigOptions,
  ) {}

  static async start(opts: RigOptions = {}): Promise<Rig> {
    const fakeServer = await startFakeBeeper({ port: 0, token: 'test-token', seed: opts.seed ?? 'default' });
    const rig = new Rig(fakeServer, new FakeControl(fakeServer.url, fakeServer.token), opts);
    try {
      if (opts.fake) await rig.fake.config(opts.fake);
      await rig.startCore();
      if (opts.sync !== false) await rig.synced();
      if (opts.undoSendMs !== undefined) await rig.api.settings({ undoSendMs: opts.undoSendMs });
      if (opts.mode) await rig.api.setMode(opts.mode);
      return rig;
    } catch (err) {
      await rig.stop();
      throw err;
    }
  }

  /** (Re)start core against the same fake. `env` adds to the rig's env for this start. */
  async startCore(env: Record<string, string | undefined> = {}): Promise<void> {
    const port = await freePort();
    // Start from the parent env minus anything that could leak configuration into core.
    const full: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith('BXS_') && !k.startsWith('BEEPER_')) full[k] = v;
    }
    Object.assign(full, {
      BXS_PORT: String(port),
      BXS_DB: ':memory:',
      BEEPER_BASE_URL: this.fakeServer.url,
      BXS_RECONCILE_MS: String(RECONCILE_MS),
      BXS_LOG: 'silent',
    });
    const token = this.opts.token === undefined ? this.fakeServer.token : this.opts.token;
    if (token !== null) full.BEEPER_ACCESS_TOKEN = token;
    for (const [k, v] of Object.entries({ ...this.opts.env, ...env })) {
      if (v === undefined) delete full[k];
      else full[k] = v;
    }
    this.core = await CoreProcess.start(full, this.opts.entry, this.opts.startTimeoutMs);
    this.seedIds = null;
    this.base = this.core.url;
    // The chat Beeper made by merging two others holds nothing of its own and is never presented; its members are.
    const hidden = this.opts.seed === 'empty' ? [] : [SEED.chats.merged];
    this.checker = new ContractChecker({ origin: this.base, hiddenChatIds: new Set(hidden) }, `core#${++coreCounter}`);
    this.api = new Api(this.base, this.checker);
  }

  /** Stop core (default SIGTERM) and return its exit code. Open event streams are closed first. */
  async stopCore(signal: 'SIGTERM' | 'SIGINT' | 'SIGKILL' = 'SIGTERM'): Promise<number | null> {
    for (const s of this.streams.splice(0)) s.close();
    return this.core.stop(signal);
  }

  /** Resolves once core reports Beeper connected and the initial sync finished. */
  async synced(): Promise<void> {
    let last = '';
    try {
      await waitFor(
        'initial sync',
        async () => {
          const s = await this.api.status();
          last = JSON.stringify({ beeper: s.beeper, sync: s.sync });
          return s.beeper.state === 'connected' && s.sync.state !== 'initial';
        },
        { timeoutMs: SYNC_TIMEOUT_MS, intervalMs: 20 },
      );
    } catch {
      throw new Error(`core started but did not finish its initial sync within ${SYNC_TIMEOUT_MS / 1000} s; last status: ${last}`);
    }
  }

  /**
   * core's id for a seeded chat, given its Beeper id (`SEED.chats.*`).
   *
   * Ids are opaque in the contract, so the suite never assumes core reuses
   * Beeper's: chats are matched by title and network, once, after the sync.
   */
  async chatId(beeperChatId: string): Promise<string> {
    this.seedIds ??= this.matchSeedChats();
    const id = (await this.seedIds).get(beeperChatId);
    if (id === undefined) {
      const c = await this.fake.chat(beeperChatId);
      throw new Error(`core does not present the seeded chat "${c.title}" (${c.merge ? 'a merged chat, never presented' : c.network}) in any view`);
    }
    return id;
  }

  private async matchSeedChats(): Promise<Map<string, string>> {
    const label = (title: string, network: string) => `${title}\n${network}`;
    const presented = new Map<string, string>();
    for (const view of ['inbox', 'archive', 'low'] as const) {
      for (const c of await this.api.allChats(view)) presented.set(label(c.title, c.network), c.id);
    }
    const ids = new Map<string, string>();
    for (const c of (await this.fake.state()).chats) {
      if (c.merge) continue;
      const id = presented.get(label(c.title, c.network));
      if (id !== undefined) ids.set(c.id, id);
    }
    return ids;
  }

  /** Open the event stream. Closed automatically when the rig stops. */
  async events(opts: StreamOptions = {}): Promise<EventStream> {
    const stream = await EventStream.open(this.base, this.checker, opts);
    this.streams.push(stream);
    return stream;
  }

  /** Open the event stream and wait for `hello`. */
  async listen(): Promise<EventStream> {
    const stream = await this.events();
    await stream.hello();
    return stream;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const s of this.streams.splice(0)) s.close();
    try {
      if (this.core) await this.core.stop();
    } finally {
      await this.fakeServer.stop();
    }
  }
}

/**
 * One rig for a whole test file, started on first use and stopped in afterAll.
 * If core cannot start, every test fails at once with the same clear error.
 */
export function useRig(opts: RigOptions = {}): () => Promise<Rig> {
  setDefaultTimeout(TEST_TIMEOUT_MS);
  let started: Promise<Rig> | null = null;
  afterAll(async () => {
    if (started) await started.then((rig) => rig.stop()).catch(() => {});
  });
  return () => (started ??= Rig.start(opts));
}

/** A fresh rig for one test. */
export async function withRig<T>(opts: RigOptions, fn: (rig: Rig) => Promise<T>): Promise<T> {
  const rig = await Rig.start(opts);
  try {
    return await fn(rig);
  } finally {
    await rig.stop();
  }
}

/**
 * Put this at the END of every test file. It adds the test that fails when
 * anything core returned in the file (any response body, any SSE event) broke
 * the contract's shapes, the invariants in its comments, or the rev rule.
 */
export function contractInvariants(): void {
  setDefaultTimeout(TEST_TIMEOUT_MS);
  test('contract types: every response body and SSE event in this file matched packages/contract exactly', () => {
    const found = [...violations];
    resetTracking();
    if (found.length) console.error(`${found.length} contract violation(s):\n  - ${found.join('\n  - ')}`);
    expect(found).toEqual([]);
  });
}
