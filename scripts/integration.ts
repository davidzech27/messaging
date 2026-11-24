/**
 * Whole-app check: fake Beeper + real core + the built UI in a real browser,
 * driven by keyboard. Proves the three guarantees end to end:
 *   - dry-run never reaches Beeper
 *   - reading never sends a read receipt; sending sends exactly one
 *   - Cmd/Ctrl+Z unsends with a network delete and restores the text
 *
 *   bun run build && bun scripts/integration.ts
 */
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { startFakeBeeper } from '../packages/fake-beeper/src/index.ts';

const root = new URL('..', import.meta.url).pathname;
const out = `${root}shots`;
mkdirSync(out, { recursive: true });

const failures: string[] = [];
const ok = (what: string, cond: boolean, detail?: unknown) => {
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${what}${cond || detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`);
  if (!cond) failures.push(what);
};

const probe = Bun.serve({ port: 0, fetch: () => new Response() });
const port = probe.port;
await probe.stop(true);

const fake = await startFakeBeeper({ port: 0, token: 'itest', seed: 'default' });
const core = Bun.spawn(['bun', 'packages/core/src/main.ts'], {
  cwd: root,
  stdout: 'pipe',
  stderr: 'inherit',
  env: { ...process.env, BXS_PORT: String(port), BXS_DB: ':memory:', BEEPER_BASE_URL: fake.url, BEEPER_ACCESS_TOKEN: fake.token, BXS_LOG: 'silent' },
});
{
  const reader = core.stdout.getReader();
  let seen = '';
  while (!seen.includes('bxs listening')) {
    const { value, done } = await reader.read();
    if (done) throw new Error('core exited before listening');
    seen += new TextDecoder().decode(value);
  }
  reader.releaseLock();
}

type Call = { method: string; path: string; query: Record<string, string>; body: unknown };
const writes = async (): Promise<Call[]> =>
  ((await (await fetch(`${fake.url}/__control/calls?mutating=1`)).json()) as { calls: Call[] }).calls;
const sig = (c: Call) => `${c.method} ${c.path.replace(/\/chats\/[^/]+/, '/chats/:id').replace(/\/messages\/[^/]+/, '/messages/:mid')}`;

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const consoleErrors: string[] = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(String(e)));
let dialogs = 0;
page.on('dialog', (d) => (dialogs++, d.dismiss()));

const until = async (what: string, f: () => Promise<boolean>, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await f()) return ok(what, true);
    await page.waitForTimeout(40);
  }
  ok(what, false, {
    status: await statusText(),
    row: await page.locator('.row.focused').textContent().catch(() => null),
    box: (await page.locator('textarea').count()) ? await page.locator('textarea').inputValue() : null,
    writes: (await writes()).map(sig),
  });
};
async function statusText(): Promise<string> {
  return (await page.locator('.status').count()) ? ((await page.locator('.status').textContent()) ?? '') : '';
}
const _unused = async () => ((await page.locator('.status').count()) ? ((await page.locator('.status').textContent()) ?? '') : '');
const threadText = () => page.locator('main').innerText().catch(() => '');

try {
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/`);
  await until('inbox renders from the real core', async () => (await page.locator('.row').count()) > 10);
  console.log(`     first rows after ${Date.now() - t0} ms`);
  await until('status line says dry', async () => (await statusText()).includes('dry'));
  await until('first thread is shown without opening anything', async () => (await threadText()).length > 20);
  await page.screenshot({ path: `${out}/real-01-inbox.png` });

  // Reading: walk the list. Nothing may be written to Beeper.
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('j');
    await page.waitForTimeout(120);
  }
  for (let i = 0; i < 3; i++) await page.keyboard.press('k');
  await page.waitForTimeout(400);
  ok('walking the list writes nothing to Beeper', (await writes()).length === 0, (await writes()).map(sig));

  // Dry-run send.
  await page.keyboard.press('Enter');
  await until('Enter focuses the message box', async () => page.evaluate(() => document.activeElement?.tagName === 'TEXTAREA'));
  await page.keyboard.type('jk dry-run hello');
  await page.keyboard.press('Enter');
  await until('dry-run message appears in the thread', async () => (await threadText()).includes('jk dry-run hello'));
  await page.waitForTimeout(1200);
  ok('dry-run send, and its mark-read, never reach Beeper', (await writes()).length === 0, (await writes()).map(sig));
  await page.screenshot({ path: `${out}/real-02-dry-send.png` });

  await page.keyboard.press('Escape');
  await until('Esc returns focus to the chat row', async () => page.evaluate(() => document.activeElement?.tagName !== 'TEXTAREA'));

  // Go live through the command line.
  await page.keyboard.press('/');
  await page.keyboard.type('>live');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
  await until('>live (confirmed) clears the dry marker', async () => !(await statusText()).includes('dry'));
  await page.waitForTimeout(1500);
  ok('switching to live does not replay dry-run writes', (await writes()).length === 0, (await writes()).map(sig));

  // Reading in live mode.
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('j');
    await page.waitForTimeout(150);
  }
  await page.waitForTimeout(500);
  ok('reading in live mode sends no read receipt', (await writes()).length === 0, (await writes()).map(sig));

  // Live send to an UNREAD chat: exactly one send, exactly one read.
  const sendable = async () => (await page.locator('.row.focused bdi.strong').count()) === 1 && (await page.locator('textarea').count()) === 1;
  for (let i = 0; i < 40 && !(await sendable()); i++) {
    await page.keyboard.press('j');
    await page.waitForTimeout(120);
  }
  ok('found an unread chat that reading did not mark read', (await page.locator('.row.focused bdi.strong').count()) === 1);
  const chatName = (await page.locator('.row.focused bdi').first().textContent()) ?? '';
  await page.keyboard.press('Enter');
  await page.keyboard.type('live hello');
  const sentAt = Date.now();
  await page.keyboard.press('Enter');
  await until('live message appears', async () => (await threadText()).includes('live hello'));
  await until('Beeper receives exactly one send and one read', async () => {
    const w = (await writes()).map(sig);
    return w.filter((s) => s === 'POST /v1/chats/:id/messages').length === 1 && w.filter((s) => s.endsWith('/read')).length === 1;
  });
  console.log(`     send reached Beeper within ${Date.now() - sentAt} ms of the key press (includes polling)`);
  await page.waitForTimeout(700);
  await until('the chat is no longer bold after sending', async () => (await page.locator('.row.focused bdi.strong').count()) === 0);
  ok('the sent message is shown once (no echo duplicate)', ((await threadText()).match(/live hello/g) ?? []).length === 1);
  await page.screenshot({ path: `${out}/real-03-live-send.png` });

  // Unsend.
  await page.keyboard.press('Control+z');
  await until('Ctrl/Cmd+Z restores the text to the message box', async () => (await page.locator('textarea').count()) === 1 && (await page.locator('textarea').inputValue()) === 'live hello');
  await until('Beeper receives exactly one delete-for-everyone', async () => {
    const d = (await writes()).filter((c) => c.method === 'DELETE');
    return d.length === 1 && d[0]!.query.forEveryone === 'true';
  });
  await page.screenshot({ path: `${out}/real-04-unsent.png` });

  // Inbound from someone else, while we watch another chat.
  const state = (await (await fetch(`${fake.url}/__control/state`)).json()) as { chats: { id: string; title: string; isArchived?: boolean; mergedIntoChatID?: string; merge?: unknown }[] };
  const other = state.chats.find((c) => !c.isArchived && !c.mergedIntoChatID && !c.merge && c.title !== chatName)!;
  await page.keyboard.press('Escape');
  await fetch(`${fake.url}/__control/inbound`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatID: other.id, text: 'ping from the network' }) });
  await until('an inbound message moves its chat to the top', async () => ((await page.locator('.row').first().textContent()) ?? '').includes(other.title));
  await page.screenshot({ path: `${out}/real-05-inbound.png` });

  ok('no dialogs opened (hostile text stayed text)', dialogs === 0);
  ok('no console errors', consoleErrors.length === 0, consoleErrors.slice(0, 5));
} finally {
  await browser.close();
  core.kill();
  await core.exited;
  await fake.stop();
}

console.log(failures.length ? `\n${failures.length} FAILED` : '\nall passed');
process.exit(failures.length ? 1 : 0);
