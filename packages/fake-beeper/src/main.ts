/**
 * CLI: bun packages/fake-beeper/src/main.ts
 * Env: FAKE_BEEPER_PORT (default 23373), FAKE_BEEPER_TOKEN (default 'test-token'),
 *      FAKE_BEEPER_SEED ('default' | 'empty', default 'default').
 */
import { startFakeBeeper } from './index.ts';

const port = Number(process.env.FAKE_BEEPER_PORT ?? 23373);
const seed = process.env.FAKE_BEEPER_SEED ?? 'default';
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`fake-beeper: invalid FAKE_BEEPER_PORT ${JSON.stringify(process.env.FAKE_BEEPER_PORT)}`);
  process.exit(2);
}
if (seed !== 'default' && seed !== 'empty') {
  console.error(`fake-beeper: FAKE_BEEPER_SEED must be 'default' or 'empty', got ${JSON.stringify(seed)}`);
  process.exit(2);
}

const fake = await startFakeBeeper({ port, token: process.env.FAKE_BEEPER_TOKEN ?? 'test-token', seed });
console.log(`fake-beeper listening ${fake.url}`);

const shutdown = () => {
  void fake.stop().then(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
