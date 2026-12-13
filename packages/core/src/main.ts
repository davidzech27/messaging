import { readConfig } from './config.ts';
import { Core } from './core.ts';
import { Http } from './http/server.ts';

const config = readConfig();
const core = new Core({ config });
const http = new Http(core, config.webDist, config.iconsDir);

let server: ReturnType<typeof Bun.serve>;
try {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: config.port,
    // Event streams are long-lived and quiet between heartbeats.
    idleTimeout: 0,
    maxRequestBodySize: 1024 * 1024,
    fetch: http.handle,
    error: () => new Response('{"error":{"code":"internal","message":"internal error"}}', {
      status: 500,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    }),
  });
} catch (err) {
  console.error(`bxs: cannot listen on 127.0.0.1:${config.port}: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}

core.start();
console.log(`bxs listening http://127.0.0.1:${server.port}`);

let stopping = false;
function shutdown(): void {
  if (stopping) return;
  stopping = true;
  core.stop();
  http.streams.closeAll();
  void server.stop(true).finally(() => {
    try {
      core.store.sql.close();
    } catch {
      /* WAL is durable without a clean close */
    }
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
