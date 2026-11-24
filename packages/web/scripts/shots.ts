/**
 * Drives the app in mock mode with the keyboard only, in light and dark at two
 * window sizes, saving screenshots to shots/ and checking behaviour on the way.
 *
 *   bun run build && bun scripts/shots.ts     the built app, as core serves it
 *   bun scripts/shots.ts --dev                the dev server, where Solid's own
 *                                             diagnostics are on and also fail the run
 *
 * Exits non-zero if any check fails, a dialog opens, or the console complains.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { createServer, preview } from 'vite';
import type {} from '../src/mock/window.ts';

const root = join(import.meta.dir, '..');
const out = join(root, 'shots');
const dev = process.argv.includes('--dev');
const SIZES = [
  { width: 1280, height: 800 },
  { width: 1000, height: 640 },
] as const;
const THEMES = ['light', 'dark'] as const;

const failures: string[] = [];
let checks = 0;
let passed = 0;

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = probe.port;
  await probe.stop(true);
  if (port === undefined) throw new Error('no free port');
  return port;
}

async function run(page: Page, url: string, tag: string): Promise<void> {
  let shots = 0;
  const shot = async (name: string): Promise<void> => {
    await page.waitForTimeout(60);
    await page.screenshot({ path: join(out, `${String(++shots).padStart(2, '0')}-${name}-${tag}.png`) });
  };
  /** Polls until `probe` is true; records a failure if it never is. */
  const expect = async (what: string, probe: () => Promise<boolean>): Promise<void> => {
    checks++;
    for (let i = 0; i < 100; i++) {
      if (await probe()) return void passed++;
      await page.waitForTimeout(20);
    }
    const state = await page.evaluate(() => ({
      focus: document.activeElement?.tagName,
      row: document.querySelector('.row.focused')?.textContent,
      message: document.querySelector('.msg.focused')?.textContent?.slice(0, 40),
      box: document.querySelector('textarea')?.value,
      status: document.querySelector('.status')?.textContent,
      writes: window.__mock.requests.filter((r) => r.method !== 'GET').slice(-4).map((r) => `${r.method} ${JSON.stringify(r.body)}`),
    }));
    failures.push(`[${tag}] ${what}\n    ${JSON.stringify(state)}`);
  };
  const text = (selector: string): Promise<string> =>
    page.evaluate((s) => document.querySelector(s)?.textContent ?? '', selector);
  const count = (selector: string): Promise<number> =>
    page.evaluate((s) => document.querySelectorAll(s).length, selector);
  const focused = (): Promise<string> => page.evaluate(() => document.activeElement?.tagName ?? '');
  const press = async (...keys: string[]): Promise<void> => {
    for (const key of keys) await page.keyboard.press(key);
  };
  const type = (s: string): Promise<void> => page.keyboard.type(s);
  /** Bodies of the requests the app has made with this method. */
  const sent = (method: string): Promise<unknown[]> =>
    page.evaluate((m) => window.__mock.requests.filter((r) => r.method === m).map((r) => r.body), method);

  const row = (): Promise<string> => text('.row.focused');
  const thread = (): Promise<string> => text('.transcript');
  const box = (): Promise<string> => page.evaluate(() => document.querySelector('textarea')?.value ?? '');
  const status = (): Promise<string> => text('.status');
  const transcriptHas = (words: string): Promise<boolean> =>
    page.evaluate((w) => (document.querySelector('.transcript')?.textContent ?? '').includes(w), words);
  const lastMessage = (): Promise<string> =>
    page.evaluate(() => [...document.querySelectorAll('.msg')].pop()?.textContent ?? '');
  const lastIsInk = (): Promise<boolean> =>
    page.evaluate(() => ![...document.querySelectorAll('.msg')].pop()!.classList.contains('muted'));
  const focusedIsUnread = (): Promise<boolean> =>
    page.evaluate(() => document.querySelector('.row.focused .strong') !== null);
  const pinned = (): Promise<boolean> =>
    page.evaluate(() => {
      const t = document.querySelector('.transcript')!;
      return t.scrollTop + t.clientHeight >= t.scrollHeight - 2;
    });
  /** Selects a chat through search and lands in its message box, keyboard only. */
  const jump = async (query: string, name: string): Promise<void> => {
    await press('ControlOrMeta+k');
    await type(query);
    await expect(`search finds ${name}`, async () => (await text('.row')).startsWith(name));
    await press('Enter');
    await expect(`${name} is focused, caret in its message box`, async () =>
      (await count('.search')) === 0 && (await row()).startsWith(name) && (await focused()) === 'TEXTAREA',
    );
  };

  await page.goto(url);

  // ── The list, and the focused chat's thread beside it ──
  await expect('list loads', async () => (await count('.list .row')) > 20);
  await expect('status line says dry', async () => (await status()) === 'dry');
  await expect('first chat is focused and its thread is on screen', async () =>
    (await row()).startsWith('Mara Lindqvist') && (await thread()).includes('bring the good coffee'),
  );
  await expect('each chat shows what was said last', async () => (await text('.list')).includes('charger you borrowed'));
  await expect('unread name is heavier', () =>
    page.evaluate(() => getComputedStyle(document.querySelector('.row .strong')!).fontWeight === '600'),
  );
  await expect('the network is named once, as the message box placeholder', async () =>
    (await page.locator('textarea').getAttribute('placeholder')) === 'WhatsApp' && !(await text('.list')).includes('WhatsApp'),
  );
  await expect('thread is anchored to the bottom', pinned);
  await shot('list');

  // ── Moving the focus: the thread follows, and nothing is marked read ──
  await press('j', 'ArrowDown', 'ArrowUp', 'k', 'j');
  await expect('j/k/arrows move the focus and the thread follows', async () =>
    (await row()).startsWith('Flat 4B') && (await thread()).includes('who took my oat milk'),
  );
  await shot('focus');
  for (const expected of ['did the payment go through', 'thursday or friday', '🔥🔥🔥']) {
    await press('j');
    await expect(`thread follows to "${expected}"`, async () => (await thread()).includes(expected));
  }
  await press('k', 'k', 'k');
  await expect('and back', async () => (await row()).startsWith('Flat 4B') && (await thread()).includes('oat milk'));
  await page.waitForTimeout(300);
  await expect('focusing and reading send nothing but GETs', () =>
    page.evaluate(() => window.__mock.requests.length > 5 && window.__mock.requests.every((r) => r.method === 'GET')),
  );
  await expect('a chat that was only read is still unread', focusedIsUnread);

  // ── Enter and Esc only move focus ──
  await press('Enter');
  await expect('Enter puts the caret in the message box', async () => (await focused()) === 'TEXTAREA');
  await expect('the row keeps its tint', async () => (await row()).startsWith('Flat 4B'));
  await press('Escape');
  await expect('Esc returns to the chat row', async () => (await focused()) === 'BODY' && (await row()).startsWith('Flat 4B'));
  await press('Enter');
  await expect('neither key sent anything', async () => (await sent('PATCH')).length + (await sent('POST')).length === 0);

  // ── Typing, send ──
  await type('jk, eating out /? o');
  await expect('j, k, /, ? and o typed in the message box are text', async () =>
    (await box()) === 'jk, eating out /? o' && (await row()).startsWith('Flat 4B') && (await count('.help, .search')) === 0,
  );
  // An Enter that commits an IME composition must not send.
  await page.evaluate(() =>
    document.querySelector('textarea')!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }),
    ),
  );
  await page.waitForTimeout(50);
  await expect('Enter during composition does not send', async () => (await box()) !== '' && (await sent('POST')).length === 0);
  await press('Shift+Enter');
  await type('second line');
  await shot('typing');
  const before = await count('.msg');
  await press('Enter');
  await expect('sent message appears and the box is cleared', async () =>
    (await count('.msg')) === before + 1 && (await box()) === '' && (await lastMessage()).includes('second line'),
  );
  await expect('still at the bottom', pinned);
  await expect('a send is one POST, followed by exactly one PATCH {unread:false}', () =>
    page.evaluate(() => {
      const writes = window.__mock.requests.filter((r) => r.method !== 'GET');
      const reads = writes.filter((r) => r.method === 'PATCH' && (r.body as { unread?: boolean }).unread === false);
      const posts = writes.filter((r) => r.method === 'POST');
      return posts.length === 1 && reads.length === 1 && writes.indexOf(reads[0]!) > writes.indexOf(posts[0]!);
    }),
  );
  await expect('sending is what marks the chat read', async () => !(await focusedIsUnread()));
  await expect('sent message settles to ink', lastIsInk);
  await shot('sent');

  // ── Unsend ──
  await press('ControlOrMeta+z');
  await expect('Cmd/Ctrl+Z in the empty box deletes the message and gives its words back', async () =>
    (await sent('DELETE')).length === 1 && (await box()) === 'jk, eating out /? o\nsecond line' && !(await transcriptHas('eating out')),
  );
  await expect('the caret is still in the box', async () => (await focused()) === 'TEXTAREA');
  await shot('unsent');
  // With nothing left to unsend, Cmd/Ctrl+Z is the browser's own text undo again.
  await press('ControlOrMeta+a', 'Backspace', 'ControlOrMeta+z');
  await page.waitForTimeout(100);
  await expect('only the last send can be taken back, and only once', async () => (await sent('DELETE')).length === 1);
  await press('ControlOrMeta+a', 'Backspace');

  // ── Into the transcript: react, reply, edit, delete ──
  await press('ArrowUp');
  await expect('ArrowUp in the empty box focuses the newest message', async () =>
    (await focused()) === 'BODY' && (await text('.msg.focused')) === (await lastMessage()),
  );
  await press('k', 'ArrowUp', 'j');
  await expect('arrows and j/k move through messages', async () => (await text('.msg.focused')).startsWith('not me'));
  await shot('transcript');
  await press('+');
  await expect('react prompt in the status line', async () => (await status()).startsWith('react:') && (await focused()) === 'INPUT');
  await press('Enter');
  await expect('empty react is a thumbs up', async () => (await text('.msg.focused')).includes('👍'));
  await press('r');
  await expect('r quotes the message above the message box', async () =>
    (await focused()) === 'TEXTAREA' && (await text('.box')).startsWith('> not me'),
  );
  await type('not me either');
  await shot('reply');
  await press('Enter');
  await expect('reply carries its quote', async () => (await lastMessage()).startsWith('> not me'));

  await press('ArrowUp', 'e');
  await expect('e moves your message into the box for editing', async () =>
    (await box()) === 'not me either' && (await text('.box')).startsWith('edit') && (await focused()) === 'TEXTAREA',
  );
  await type('!');
  await shot('edit');
  await press('Enter');
  await expect('Enter saves the edit', async () => (await lastMessage()).includes('not me either!') && (await box()) === '');

  await press('ArrowUp', 'Backspace');
  await expect('first Backspace asks', async () => (await status()) === 'backspace again to delete');
  await press('Backspace');
  await expect('second Backspace deletes, leaving no trace', async () => (await count('.msg.focused')) === 0 && !(await transcriptHas('not me either')));
  await press('ArrowDown');
  await expect('ArrowDown past the newest returns to the message box', async () =>
    (await focused()) === 'TEXTAREA' && (await count('.msg.focused')) === 0,
  );

  // A multi-line draft does not trap the caret: ArrowUp from its first line still reaches the transcript.
  await type('one');
  await press('Shift+Enter');
  await type('two');
  await press('ArrowUp');
  await expect('ArrowUp on the second line only moves the caret', async () => (await focused()) === 'TEXTAREA' && (await count('.msg.focused')) === 0);
  await press('ArrowUp');
  await expect('ArrowUp on the first line of a multi-line box focuses the newest message and keeps the draft', async () =>
    (await count('.msg.focused')) === 1 && (await box()) === 'one\ntwo',
  );
  await press('ArrowDown');
  await expect('ArrowDown comes back to the box with the draft intact', async () => (await focused()) === 'TEXTAREA' && (await box()) === 'one\ntwo');
  await press('ControlOrMeta+a', 'Backspace');

  // A chat that cannot be written to has no message box: ArrowDown on its newest message stays put.
  await press('ControlOrMeta+k');
  await type('parcel');
  await expect('search finds Parcel updates', async () => (await text('.row')).startsWith('Parcel updates'));
  await press('Enter');
  await expect('Parcel updates is focused and has no message box', async () => (await row()).startsWith('Parcel updates') && (await count('textarea')) === 0);
  await expect('its thread is on screen', async () => (await thread()).includes('out for delivery'));
  await press('Enter');
  await expect('with no message box, Enter goes to the transcript', async () =>
    (await count('textarea')) === 0 && (await text('.msg.focused')).includes('out for delivery'),
  );
  await press('ArrowDown', 'j');
  await expect('ArrowDown on the newest message keeps it focused', async () => (await text('.msg.focused')).includes('out for delivery'));
  await press('ArrowUp');
  await expect('and the focus still moves up', async () => (await text('.msg.focused')).includes('handed to the carrier'));
  await press('Escape');
  await jump('flat', 'Flat 4B');

  // ── A refused write rolls back and says why ──
  await press('ArrowUp');
  await expect('a message from someone else is focused', async () => (await text('.msg.focused')).startsWith('So I finally read'));
  const untouched = await text('.msg.focused');
  await page.evaluate(() => window.__mock.failNext(500, "Couldn't react: WhatsApp disconnected"));
  await press('+', 'Enter');
  await expect('refused reaction is taken back, with the reason in the accent', async () =>
    (await status()) === "Couldn't react: WhatsApp disconnected" &&
    (await text('.msg.focused')) === untouched &&
    (await page.evaluate(() => {
      const color = (selector: string): string => getComputedStyle(document.querySelector(selector)!).color;
      return color('.status') !== color('.muted') && color('.status') !== color('body');
    })),
  );
  await shot('error');
  await page.waitForTimeout(4000);
  await expect('the message leaves after about five seconds', async () => (await status()) === 'dry');
  await press('Escape');
  await expect('Esc from the transcript goes to the message box', async () => (await focused()) === 'TEXTAREA');
  await press('Escape');
  await expect('and from there to the chat row', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);

  // ── A failed message: retry ──
  await jump('tobias', 'Tobias Renner');
  await expect('failed message is marked in the accent', async () =>
    (await text('.msg .error')) === 'failed' &&
    (await page.evaluate(() => getComputedStyle(document.querySelector('.msg .error')!).color !== getComputedStyle(document.body).color)),
  );
  await press('ArrowUp');
  await shot('failed');
  await press('Enter');
  await expect('Enter retries a failed message', async () => (await count('.msg .error')) === 0);
  await press('Escape', 'Escape');

  // ── Search: results replace the rows, and the thread follows the focused result ──
  const patches = (await sent('PATCH')).length;
  await press('/');
  await expect('search opens at the top of the list', async () => (await focused()) === 'INPUT' && (await count('.list .row')) === 0);
  await type('lin');
  await expect('first result is shown at once', async () =>
    (await row()).startsWith('Mara Lindqvist') && (await thread()).includes('bring the good coffee'),
  );
  await press('ArrowDown');
  await expect('moving through results shows each thread', async () =>
    (await row()).startsWith('Wedding planning') && (await thread()).includes('seating chart is final'),
  );
  await press('ArrowDown', 'ArrowDown');
  await expect('message hits are name and snippet', async () => (await count('.row.hit.focused')) === 1);
  await shot('search');
  await press('Escape');
  await expect('Esc closes search and restores the focus', async () =>
    (await count('.search')) === 0 && (await row()).startsWith('Tobias Renner') && (await focused()) === 'BODY',
  );
  await expect('searching marked nothing read', async () => (await sent('PATCH')).length === patches);

  // ── Hostile text stays text ──
  await jump('onerror', '<img src=x onerror=alert(1)>');
  await expect('no element was injected', () =>
    page.evaluate(
      () =>
        document.querySelectorAll('img, svg, iframe, b, i, script:not([type=module])').length === 0 &&
        !('__pwned' in window),
    ),
  );
  await expect('only http(s) text becomes a link', () =>
    page.evaluate(() => {
      const links = [...document.querySelectorAll('.msg a')];
      return (
        links.length === 2 &&
        links.every((a) => a.getAttribute('href')!.startsWith('https://example.com/')) &&
        links.every((a) => a.getAttribute('rel') === 'noopener noreferrer' && a.getAttribute('target') === '_blank')
      );
    }),
  );
  await press('Escape');
  await shot('hostile');

  // ── Long text, emoji, right-to-left ──
  await jump('luca', 'Luca Moretti');
  await expect('long unbroken text wraps inside the thread', () =>
    page.evaluate(() => {
      const t = document.querySelector('.transcript')!;
      return t.scrollWidth <= t.clientWidth && document.documentElement.scrollWidth <= innerWidth;
    }),
  );
  await press('Escape');
  await shot('long-text');
  await jump('نور', 'نور حداد');
  await press('Escape');
  await shot('rtl');

  // ── Drafts are saved and restored per chat ──
  await jump('ines', 'Ines Okafor');
  await expect('a stored draft is restored', async () => (await box()) === 'Thursday works, but can we');
  await type(' move it');
  await press('Escape', 'j', 'k');
  await expect('a draft follows its chat', async () => (await box()) === 'Thursday works, but can we move it');
  await expect('and was saved to core', async () =>
    (await sent('PATCH')).some((b) => (b as { draft?: string }).draft === 'Thursday works, but can we move it'),
  );

  // ── History: older pages load at the top; the view follows new messages only from the bottom ──
  await jump('jonas', 'Jonas Weber');
  await expect('first page only', async () => (await count('.msg')) === 50);
  await page.evaluate(() => window.__mock.inbound('!chat4:mock.local', 'arrived while at the bottom'));
  await expect('at the bottom, a new message is followed', async () =>
    (await thread()).includes('arrived while at the bottom') && (await pinned()),
  );
  await press('ArrowUp');
  for (let i = 0; i < 60; i++) await press('k');
  await expect('reaching the top loads older messages', async () => (await count('.msg')) > 60);
  await expect('the focused message stays in view', () =>
    page.evaluate(() => {
      const r = document.querySelector('.msg.focused')!.getBoundingClientRect();
      const frame = document.querySelector('.transcript')!.getBoundingClientRect();
      return r.top >= frame.top && r.bottom <= frame.bottom;
    }),
  );
  const scrolled = await page.evaluate(() => document.querySelector('.transcript')!.scrollTop);
  await page.evaluate(() => window.__mock.inbound('!chat4:mock.local', 'arrived while reading history'));
  await expect('scrolled up, a new message does not move the view', async () =>
    (await thread()).includes('arrived while reading history') &&
    (await page.evaluate(() => document.querySelector('.transcript')!.scrollTop)) === scrolled,
  );
  await expect('an inbound message makes the chat unread, and reading it does not undo that', focusedIsUnread);
  await shot('history');
  await press('Escape', 'Escape');

  // ── Commands, and the status line in live mode ──
  await press('/');
  await type('>live');
  await press('Enter');
  await expect('>live asks for a second Enter', async () => (await text('.list')).includes('enter again to confirm'));
  await shot('command');
  await press('Enter');
  await expect('live and healthy: the status line is empty', async () => (await count('.search')) === 0 && (await count('.status')) === 0);
  await jump('flat', 'Flat 4B');
  await expect('in live mode, leftovers from dry-run are marked local', async () => (await text('.transcript')).includes('local'));
  await press('Escape');
  await shot('live');

  // In live mode a send passes through `sending`; unsend waits for it to land, then deletes.
  await press('Enter');
  await type('on my way');
  const deletes = (await sent('DELETE')).length;
  await press('Enter', 'ControlOrMeta+z');
  // Core may refuse a first DELETE (409) if the message left in the meantime; the app then waits and asks again.
  await expect('unsend of a message still on its way waits, then deletes it', async () =>
    (await sent('DELETE')).length > deletes && (await box()) === 'on my way' && !(await transcriptHas('on my way')),
  );
  await expect('and says nothing about the wait', async () => (await count('.status')) === 0);
  await press('ControlOrMeta+a', 'Backspace');
  const deleted = (await sent('DELETE')).length;

  await jump('luca', 'Luca Moretti');
  await type('ok');
  await press('Enter');
  await expect('message is sent', lastIsInk);
  await press('ControlOrMeta+z');
  await expect('where the network cannot delete, unsend says so and touches nothing', async () =>
    (await status()) === "can't unsend on iMessage" &&
    (await box()) === '' &&
    (await lastMessage()).startsWith('ok') &&
    (await sent('DELETE')).length === deleted,
  );
  await shot('cant-unsend');

  await press('ControlOrMeta+k');
  await type('>reset');
  await press('Enter', 'Enter');
  await expect('>reset discards dry-run data', async () => (await status()) === 'dry-run data discarded');
  await press('/');
  await type('>nope');
  await press('Enter');
  await expect('an unknown command says so', async () => (await text('.list .error')) === 'unknown command');
  await press('ControlOrMeta+a');
  await type('>dry');
  await press('Enter');
  await expect('>dry needs no confirmation', async () => (await status()) === 'dry');

  // ── Help ──
  await press('?');
  await expect('? shows the key list where the thread was; the list stays', async () =>
    (await text('.help')).includes('move focus') && (await count('.thread')) === 0 && (await count('.list .row')) > 20,
  );
  await shot('help');
  await press('?');
  await expect('? again brings the thread back', async () => (await count('.help')) === 0 && (await count('.thread')) === 1);

  // ── Core goes away and comes back ──
  await page.evaluate(() => window.__mock.down(true));
  await expect('offline shows', async () => (await status()) === 'offline · dry');
  await shot('offline');
  await page.evaluate(() => window.__mock.down(false));
  await expect('reconnects', async () => (await status()) === 'dry');
  await page.evaluate(() => window.__mock.inbound('!chat12:mock.local', 'back online'));
  await expect('events flow again: the chat with news rises to the top, unread', () =>
    page.evaluate(() => {
      const first = document.querySelector('.list .row')!;
      return first.textContent!.startsWith('Kenji Mori') && first.querySelector('.strong') !== null;
    }),
  );
  await expect('the focus stayed with its chat', async () => (await row()).startsWith('Luca Moretti'));

  // ── Jumps: Ctrl+O goes back to where you were working, Ctrl+I forward again ──
  const caret = (): Promise<number> => page.evaluate(() => document.querySelector('textarea')?.selectionStart ?? -1);
  await jump('luca', 'Luca Moretti');
  await type('abcd');
  await press('ArrowLeft');
  await jump('hanna', 'Hanna Sato');
  await press('Control+o');
  await expect('Ctrl+O goes back to the chat, its message box, and the caret', async () =>
    (await row()).startsWith('Luca Moretti') && (await focused()) === 'TEXTAREA' && (await box()) === 'abcd' && (await caret()) === 3,
  );
  await press('Control+i');
  await expect('Ctrl+I goes forward again', async () => (await row()).startsWith('Hanna Sato') && (await focused()) === 'TEXTAREA');
  await press('Escape', 'K', 'K');
  const jumpedFrom = await text('.msg.focused');
  await press('Escape');
  await expect('Esc from a transcript entered from the chat row goes back to the row', async () =>
    (await focused()) === 'BODY' && (await count('.msg.focused')) === 0,
  );
  await press('j', 'j');
  await expect('walked two chats down the list', async () => !(await row()).startsWith('Hanna Sato'));
  const passing = await row();
  await press('Control+o');
  await expect('Ctrl+O returns to the very message', async () =>
    jumpedFrom !== '' && (await row()).startsWith('Hanna Sato') && (await text('.msg.focused')) === jumpedFrom,
  );
  await press('Control+i');
  await expect('Ctrl+I returns to the chat that was only passed through, on its row', async () =>
    (await row()) === passing && (await count('.msg.focused')) === 0 && (await focused()) === 'BODY',
  );
  await press('Control+o', 'Control+o');
  await expect('chats merely walked past left no trail: two steps back is the first chat worked in', async () =>
    (await row()).startsWith('Luca Moretti') && (await box()) === 'abcd',
  );
  await press('ControlOrMeta+a', 'Backspace');

  // Acting on a chat counts as work done there, even from its row; sends and reactions count too.
  await press('Escape', 'j');
  const actedOn = await row();
  const opens = (await sent('POST')).length;
  await press('o');
  await expect('o asks core to open the chat in Beeper', async () => (await sent('POST')).length === opens + 1);
  await press('j', 'j');
  await press('Control+o');
  await expect('a chat acted on from its row is a place to jump back to', async () => (await row()) === actedOn && (await focused()) === 'BODY');
  await jump('flat', 'Flat 4B');
  await type('jump check');
  await press('Enter', 'Escape', 'j', 'j', 'Control+o');
  await expect('after a send, Ctrl+O returns to that chat, caret in its message box', async () =>
    (await row()).startsWith('Flat 4B') && (await focused()) === 'TEXTAREA',
  );
  await press('Escape', 'K', 'K', '+', 'Enter', 'Escape', 'j', 'j', 'Control+o');
  await expect('after a reaction, Ctrl+O returns to the message reacted to', async () =>
    (await row()).startsWith('Flat 4B') && (await text('.msg.focused')).includes('👍'),
  );
  await press('Escape');

  // Within one chat every action is its own stop; messages merely passed over are not.
  const focusedText = (): Promise<string> => page.evaluate(() => document.querySelector('.msg.focused .text')?.textContent ?? '');
  await press('K', 'K', 'K', '+', 'Enter');
  await expect('reacted two up from the newest', async () => (await status()) === 'dry' && (await focusedText()) !== '');
  const stopOne = await focusedText();
  await press('K', 'K', 'K', '+', 'Enter');
  await expect('passed two messages, reacted to the third', async () => (await status()) === 'dry' && (await focusedText()) !== stopOne);
  const stopTwo = await focusedText();
  await press('Escape', 'Enter');
  await type('third stop');
  await press('Enter');
  await expect('sent from the message box', async () => (await lastMessage()).includes('third stop') && (await box()) === '');
  await press('Control+o');
  await expect('Ctrl+O from the box goes to the last message acted on', async () => (await focusedText()) === stopTwo);
  await press('Control+o');
  await expect('then straight to the one before it, skipping messages that were only passed over', async () => (await focusedText()) === stopOne);
  await press('Control+i');
  await expect('Ctrl+I steps forward one action', async () => (await focusedText()) === stopTwo);
  await press('Control+i');
  await expect('and again, to the message box where the send happened', async () =>
    (await row()).startsWith('Flat 4B') && (await focused()) === 'TEXTAREA' && (await count('.msg.focused')) === 0,
  );
  await press('Escape');

  // ── Preview on hover: look without focusing, and get everything back ──
  const hover = async (name: string): Promise<void> => {
    const at = await page.evaluate((n) => {
      const el = [...document.querySelectorAll('.list .row')].find((r) => r.textContent!.startsWith(n))!;
      el.scrollIntoView({ block: 'center' });
      const b = el.getBoundingClientRect();
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 };
    }, name);
    await page.mouse.move(at.x - 4, at.y - 2);
    await page.mouse.move(at.x, at.y);
  };
  const away = async (): Promise<void> => {
    const size = page.viewportSize()!;
    await page.mouse.move(size.width - 60, 60);
  };
  const reads = (): Promise<number> =>
    page.evaluate(() => window.__mock.requests.filter((r) => r.method === 'PATCH' && (r.body as { unread?: boolean }).unread !== undefined).length);

  await jump('luca', 'Luca Moretti');
  await press('Escape');
  await expect('focus is on the chat row', async () => (await focused()) === 'BODY');
  await press('K');
  await expect('K from the chat row focuses the newest message', async () => (await text('.msg.focused')) === (await lastMessage()));
  await press('K');
  await expect('K again moves up', async () => (await count('.msg.focused')) === 1 && (await text('.msg.focused')) !== (await lastMessage()));
  await press('J');
  await expect('J moves back down', async () => (await text('.msg.focused')) === (await lastMessage()));
  await press('Escape', 'Escape');
  await expect('two Esc return to the chat row', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);
  const readsBefore = await reads();
  await hover('Hanna Sato');
  await expect('resting the pointer on a chat shows it, caret in its message box, without focusing it', async () =>
    (await thread()).includes('keys are under the blue pot') && (await focused()) === 'TEXTAREA' && (await row()).startsWith('Luca Moretti'),
  );
  await shot('preview');
  await away();
  await expect('moving away shows the focused chat again, focus back on its row', async () =>
    (await thread()).includes('that link is a crime') && (await focused()) === 'BODY' && (await row()).startsWith('Luca Moretti'),
  );

  await press('Enter');
  await type('half a thought');
  await press('ArrowLeft', 'ArrowLeft', 'ArrowLeft');
  await hover('Hanna Sato');
  await expect('a preview takes the caret to its own empty box', async () => (await focused()) === 'TEXTAREA' && (await box()) === '');
  await away();
  await expect('leaving brings back the draft and the caret, exactly', async () =>
    (await focused()) === 'TEXTAREA' && (await box()) === 'half a thought' && (await caret()) === 11,
  );
  await press('ControlOrMeta+a', 'Backspace', 'ArrowUp', 'ArrowUp');
  const held = await text('.msg.focused');
  await hover('Hanna Sato');
  await expect('previewing from the transcript', async () => (await thread()).includes('keys are under the blue pot'));
  await press('Escape');
  await expect('Esc lets the preview go, back to the same message', async () => held !== '' && (await text('.msg.focused')) === held);
  await away();
  await press('Escape');

  await hover('Hanna Sato');
  await expect('previewed again', async () => (await focused()) === 'TEXTAREA' && (await thread()).includes('keys are under the blue pot'));
  await type('hi');
  await expect('typing in a preview focuses that chat', async () => (await row()).startsWith('Hanna Sato') && (await box()) === 'hi');
  await away();
  await page.waitForTimeout(120);
  await expect('and moving away no longer takes it back', async () =>
    (await row()).startsWith('Hanna Sato') && (await box()) === 'hi' && (await focused()) === 'TEXTAREA',
  );
  await press('ControlOrMeta+a', 'Backspace');
  await expect('previewing marked nothing read', async () => (await reads()) === readsBefore);

  // ── An empty inbox is empty, and search still reaches the rest ──
  await page.goto(url.replace('?mock', '?mock=empty'));
  await expect('status line says dry', async () => (await status()) === 'dry');
  await page.waitForTimeout(150);
  await expect('nothing else is on screen', async () => (await text('#app')) === 'dry');
  await shot('empty');
  await press('/');
  await type('anton');
  await expect('search reaches a chat outside the inbox', async () => (await thread()).includes('thanks for the lift'));
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const port = await freePort();
const listen = { port, strictPort: true, host: '127.0.0.1' };
const server = dev
  ? await (await createServer({ root, logLevel: 'silent', server: listen })).listen()
  : await preview({ root, logLevel: 'silent', preview: listen });
const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome' });

for (const colorScheme of THEMES) {
  for (const viewport of SIZES) {
    const tag = `${colorScheme}-${viewport.width}x${viewport.height}`;
    const page = await browser.newPage({ colorScheme, viewport });
    page.on('dialog', (dialog) => {
      failures.push(`[${tag}] dialog opened: ${dialog.message()}`);
      void dialog.dismiss();
    });
    page.on('pageerror', (e) => failures.push(`[${tag}] uncaught: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error' || (dev && m.type() === 'warning')) failures.push(`[${tag}] console ${m.type()}: ${m.text()}`);
    });
    try {
      await run(page, `http://127.0.0.1:${port}/?mock`, tag);
    } catch (err) {
      failures.push(`[${tag}] script stopped: ${String(err)}`);
    }
    await page.close();
    console.log(`${tag} done`);
  }
}

await browser.close();
await server.close();
console.log(`\n${passed} of ${checks} checks passed`);
if (failures.length > 0) {
  console.error(`\n${failures.length} failed:\n${failures.join('\n')}`);
  process.exit(1);
}
