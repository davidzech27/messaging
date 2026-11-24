// Runs the whole app against a fake Beeper with fictional data. Touches no real account.
import { existsSync } from 'node:fs';
import { startFakeBeeper } from '../packages/fake-beeper/src/index.ts';

const root = new URL('..', import.meta.url).pathname;
const port = process.env.BXS_PORT ?? '4747';

if (!existsSync(`${root}packages/web/dist/index.html`)) {
  console.log('building web…');
  const b = Bun.spawnSync(['bun', 'run', 'build'], { cwd: `${root}packages/web`, stdout: 'inherit', stderr: 'inherit' });
  if (b.exitCode !== 0) process.exit(b.exitCode ?? 1);
}

const fake = await startFakeBeeper({ port: 0, token: 'demo-token', seed: 'default' });
const core = Bun.spawn(['bun', 'packages/core/src/main.ts'], {
  cwd: root,
  stdout: 'inherit',
  stderr: 'inherit',
  env: {
    ...process.env,
    BXS_PORT: port,
    BXS_DB: ':memory:',
    BEEPER_BASE_URL: fake.url,
    BEEPER_ACCESS_TOKEN: fake.token,
  },
});

console.log(`\ndemo (fake data, nothing real is touched): http://localhost:${port}\n`);

const stop = async () => {
  core.kill();
  await fake.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
await core.exited;
await fake.stop();
