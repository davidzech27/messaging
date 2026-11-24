// Development: core (against your real Beeper Desktop, from .env) + Vite with hot reload.
const root = new URL('..', import.meta.url).pathname;
const env = { ...process.env, BXS_PORT: process.env.BXS_PORT ?? '4747' };

const core = Bun.spawn(['bun', '--watch', 'packages/core/src/main.ts'], { cwd: root, env, stdout: 'inherit', stderr: 'inherit' });
const web = Bun.spawn(['bun', 'run', 'dev'], { cwd: `${root}packages/web`, env, stdout: 'inherit', stderr: 'inherit' });

const stop = () => {
  core.kill();
  web.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
await Promise.race([core.exited, web.exited]);
stop();
