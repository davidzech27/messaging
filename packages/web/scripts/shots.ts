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
    page.evaluate(() => ![...document.querySelectorAll('.msg')].pop()!.classList.contains('pending'));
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
    // Enter is pressed at once: it waits for the answer to what was typed.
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
  await expect('each chat shows what was said last', async () => (await text('.list')).includes('You: did the payment go through'));
  await expect('with several unread, how many', async () => (await row()).includes('2 new messages'));
  await expect('and how long ago, after the words', async () => / · (now|\d+[mhdwy])$/.test(await row()));
  await expect('unread: an accent dot at the far right, and the words in ink', () =>
    page.evaluate(() => {
      const r = document.querySelector('.row.focused')!;
      const dot = r.querySelector('.dot');
      const ink = getComputedStyle(document.body).color;
      return dot !== null && dot === r.lastElementChild && getComputedStyle(r.querySelector('.preview')!).color === ink;
    }),
  );
  await expect('chats show their picture, or initials when they have none', () =>
    page.evaluate(
      () =>
        document.querySelectorAll('.list img.avatar').length > 5 &&
        document.querySelector('.list span.avatar')?.getAttribute('data-initials') === 'TR' &&
        getComputedStyle(document.querySelector('.list span.avatar')!, '::before').content === '"TR"',
    ),
  );
  await expect('the list is laid out as Instagram\'s: 72px rows, 56px pictures, 24px in from the edges, 14px names over 12px lines', () =>
    page.evaluate(() => {
      const row = document.querySelector('.row')!;
      const r = row.getBoundingClientRect();
      const avatar = row.querySelector('.avatar')!.getBoundingClientRect();
      const name = getComputedStyle(row.querySelector('.name')!);
      const under = getComputedStyle(row.querySelector('.under')!);
      return (
        r.height === 72 &&
        avatar.width === 56 &&
        avatar.height === 56 &&
        avatar.left - r.left === 24 &&
        row.querySelector('.who')!.getBoundingClientRect().left - avatar.right === 12 &&
        name.fontSize === '14px' &&
        under.fontSize === '12px'
      );
    }),
  );
  await expect('one background, a hairline between list and chat, and the focused row tinted from edge to edge', () =>
    page.evaluate(() => {
      const side = document.querySelector('.side')!;
      const row = document.querySelector('.row.focused')!;
      const s = getComputedStyle(side);
      const head = getComputedStyle(document.querySelector('.head')!);
      const field = getComputedStyle(document.querySelector('textarea')!);
      const r = row.getBoundingClientRect();
      const box = side.getBoundingClientRect();
      const light = matchMedia('(prefers-color-scheme: light)').matches;
      return (
        s.backgroundColor === 'rgba(0, 0, 0, 0)' &&
        // Half a CSS pixel in the stylesheet: one device pixel on any screen (here, at 1x, a whole pixel).
        s.borderRightWidth === '1px' &&
        (!light || s.borderRightColor === 'rgb(220, 223, 228)') &&
        // The line under the header is the same line.
        head.borderBottomWidth === s.borderRightWidth &&
        head.borderBottomColor === s.borderRightColor &&
        // The message box is Messages': a pill one line and a bit tall, outlined a full pixel, clear inside, the caret blue.
        field.borderTopWidth === '1px' &&
        field.borderTopLeftRadius === '16px' &&
        field.backgroundColor === 'rgba(0, 0, 0, 0)' &&
        document.querySelector('textarea')!.getBoundingClientRect().height === 31 &&
        field.caretColor === getComputedStyle(document.querySelector('.dot')!).backgroundColor &&
        document.querySelector('textarea')!.getBoundingClientRect().left - document.querySelector('.thread')!.getBoundingClientRect().left === 12 &&
        r.left === box.left &&
        Math.abs(r.right - (box.right - 1)) < 0.5 &&
        getComputedStyle(row).backgroundColor !== 'rgba(0, 0, 0, 0)' &&
        getComputedStyle(row).borderTopLeftRadius === '0px'
      );
    }),
  );
  await expect('the status line floats over the list, which runs to the bottom of the window', () =>
    page.evaluate(() => {
      const pill = document.querySelector('.status')!;
      const s = getComputedStyle(pill);
      const list = document.querySelector('.list')!.getBoundingClientRect();
      const p = pill.getBoundingClientRect();
      return (
        list.bottom === innerHeight &&
        s.position === 'fixed' &&
        s.borderTopLeftRadius === '14px' &&
        s.backdropFilter.includes('blur') &&
        p.bottom < innerHeight &&
        p.top > list.top &&
        p.left > list.left
      );
    }),
  );
  await expect('the search field is always there, and empty, with a magnifier in it', async () =>
    (await page.locator('.find').getAttribute('placeholder')) === 'Search' &&
    (await focused()) === 'BODY' &&
    (await page.evaluate(() => {
      const glass = getComputedStyle(document.querySelector('.finder')!, '::before');
      return glass.borderTopLeftRadius === '50%' && glass.width === '13px' && document.querySelectorAll('.back').length === 0;
    })),
  );
  await expect('above the thread: who it is, and how they are reached', async () =>
    (await text('.head')) === 'Mara LindqvistWhatsApp · mara.lindqvist' && (await count('.head .avatar')) === 1,
  );
  await expect('a series is separated from the last by its time, centred', () =>
    page.evaluate(() => {
      const seps = [...document.querySelectorAll('.sep')];
      const pane = document.querySelector('.transcript')!.getBoundingClientRect();
      const last = seps[seps.length - 1]!.getBoundingClientRect();
      return (
        seps.length === 2 &&
        seps.every((s) => /^\d{1,2}:\d\d [AP]M$/.test(s.textContent ?? '')) &&
        Math.abs(last.left + last.width / 2 - (pane.left + pane.width / 2)) < 1
      );
    }),
  );
  await expect('your bubbles are blue, from one gradient laid over the window', () =>
    page.evaluate(() => {
      const s = getComputedStyle(document.querySelector('.msg.me .body')!);
      return s.backgroundImage.includes('gradient') && s.backgroundAttachment === 'fixed' && s.color === 'rgb(255, 255, 255)';
    }),
  );
  await expect('theirs sit on the left, yours on the right', () =>
    page.evaluate(() => {
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      const mine = document.querySelector('.msg.me')!.getBoundingClientRect();
      const theirs = document.querySelector('.msg:not(.me)')!.getBoundingClientRect();
      return Math.abs(mine.right - pane.right) < 1 && Math.abs(theirs.left - pane.left) < 1;
    }),
  );
  await expect('within a series, the corners on the sender\'s side close up', () =>
    page.evaluate(() => {
      const [first, second] = [...document.querySelectorAll('.msg')].slice(-2).map((m) => getComputedStyle(m));
      return (
        first!.borderBottomLeftRadius === '4px' &&
        first!.borderTopLeftRadius === '18px' &&
        second!.borderTopLeftRadius === '4px' &&
        second!.borderBottomLeftRadius === '18px' &&
        second!.borderTopRightRadius === '18px'
      );
    }),
  );
  await expect('a reaction is a chip hanging off the bubble\'s bottom left', () =>
    page.evaluate(() => {
      const chip = document.querySelector('.chip')!;
      const c = chip.getBoundingClientRect();
      const b = chip.closest('.msg')!.querySelector('.body')!.getBoundingClientRect();
      return chip.textContent === '👍' && c.top < b.bottom && c.bottom > b.bottom && c.left > b.left && c.left < b.left + 12;
    }),
  );
  await expect('unread name is heavier', () =>
    page.evaluate(() => getComputedStyle(document.querySelector('.row .strong')!).fontWeight === '600'),
  );
  await expect('the network is the message box placeholder, and never in the list', async () =>
    (await page.locator('textarea').getAttribute('placeholder')) === 'WhatsApp' && !(await text('.list')).includes('WhatsApp'),
  );
  await expect('thread is anchored to the bottom', pinned);
  await shot('list');

  // ── The list keeps three rows of context around the focused chat ──
  for (let i = 0; i < 14; i++) await press('j');
  await expect('going down, three rows stay visible below the focused chat', () =>
    page.evaluate(() => {
      const list = document.querySelector('.list')!;
      let last: Element = document.querySelector('.row.focused')!;
      for (let i = 0; i < 3; i++) last = last.nextElementSibling ?? last;
      return last.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1;
    }),
  );
  for (let i = 0; i < 14; i++) await press('k');
  await expect('and back at the top, the first chat is focused with the list scrolled to its start', async () =>
    (await row()).startsWith('Mara Lindqvist') && (await page.evaluate(() => document.querySelector('.list')!.scrollTop === 0)),
  );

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
  await press('Escape', 'J');
  await expect('Esc then J focuses the newest message', async () =>
    (await focused()) === 'BODY' && (await text('.msg.focused')) === (await lastMessage()),
  );
  await expect('the focused message is a darker bubble with its words untouched, not a ring', () =>
    page.evaluate(() => {
      const focusedMsg = document.querySelector('.msg.focused')!;
      const veil = (m: Element): string => getComputedStyle(m.querySelector('.body')!, '::before').backgroundColor;
      const other = [...document.querySelectorAll('.msg:not(.focused)')].pop()!;
      const text = (m: Element): string => getComputedStyle(m.querySelector('.text')!).color;
      return (
        getComputedStyle(focusedMsg).outlineStyle === 'none' &&
        veil(focusedMsg) !== 'rgba(0, 0, 0, 0)' &&
        getComputedStyle(other.querySelector('.body')!, '::before').content === 'none' &&
        getComputedStyle(focusedMsg.querySelector('.body')!, '::before').zIndex === '-1' &&
        text(focusedMsg) === text(other)
      );
    }),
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
    (await focused()) === 'TEXTAREA' && (await text('.box .quote')) === 'not me',
  );
  await type('not me either');
  await shot('reply');
  await press('Enter');
  await expect('the reply is sent, with what it answers quoted above it', async () =>
    (await lastMessage()).startsWith('not me either') &&
    (await page.evaluate(() => [...document.querySelectorAll('.line')].pop()!.querySelector('.quote')?.textContent === 'not me')),
  );

  await press('Escape', 'J', 'e');
  await expect('e moves your message into the box for editing', async () =>
    (await box()) === 'not me either' && (await text('.box')) === 'Editing' && (await focused()) === 'TEXTAREA',
  );
  await type('!');
  await shot('edit');
  await press('Enter');
  await expect('Enter saves the edit, and the message says it was edited', async () =>
    (await lastMessage()).includes('not me either!') &&
    (await box()) === '' &&
    (await page.evaluate(() => [...document.querySelectorAll('.line')].pop()!.querySelector('.meta')?.textContent === 'Edited')),
  );

  await press('Escape', 'J', 'Backspace');
  await expect('first Backspace asks', async () => (await status()) === 'backspace again to delete');
  await press('Backspace');
  await expect('second Backspace deletes, leaving no trace', async () => (await count('.msg.focused')) === 0 && !(await transcriptHas('not me either')));
  await press('j');
  await expect('with its message gone, focus falls back to the chat row', async () =>
    (await focused()) === 'BODY' && (await count('.msg.focused')) === 0,
  );

  // In the message box the arrow keys belong to the caret, whatever is in it.
  await press('Enter');
  await type('one');
  await press('Shift+Enter');
  await type('two');
  await press('ArrowUp', 'ArrowUp', 'ArrowUp');
  await expect('ArrowUp in the message box only moves the caret', async () =>
    (await focused()) === 'TEXTAREA' && (await count('.msg.focused')) === 0 && (await box()) === 'one\ntwo',
  );
  await press('ControlOrMeta+a', 'Backspace');

  // A chat that cannot be written to has no message box: Enter goes straight to its newest message.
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
  await press('Escape', 'J');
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
  await expect('Esc from the transcript goes to the chat row', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);

  // ── A failed message: retry ──
  await jump('tobias', 'Tobias Renner');
  await expect('failed message is marked in the accent', async () =>
    (await text('.meta .error')) === 'Not Delivered' &&
    (await page.evaluate(() => getComputedStyle(document.querySelector('.meta .error')!).color !== getComputedStyle(document.body).color)),
  );
  await press('Escape', 'J');
  await shot('failed');
  await press('Enter');
  await expect('Enter retries a failed message', async () => (await count('.meta .error')) === 0);
  await press('Escape', 'Escape');

  // ── Search: results replace the rows, and the thread follows the focused result ──
  const patches = (await sent('PATCH')).length;
  const names = (): Promise<string[]> =>
    page.evaluate(() => [...document.querySelectorAll('.list .row .name bdi')].map((n) => n.textContent ?? ''));
  const listed = { names: await names(), top: await page.evaluate(() => document.querySelector('.list')!.scrollTop) };
  await press('/');
  await expect('search opens on the list as it is: same chats, same order, the focused chat still focused, nothing scrolled', async () =>
    (await focused()) === 'INPUT' &&
    (await names()).join('|') === listed.names.join('|') &&
    (await row()).startsWith('Tobias Renner') &&
    (await thread()).includes('did the payment go through') &&
    (await page.evaluate(() => document.querySelector('.list')!.scrollTop)) === listed.top,
  );
  await expect('while searching, a row says who and how they are reached, and nothing else', async () =>
    (await row()) === 'Tobias RennerWhatsApp · tobias.renner' && (await count('.list .dot, .list .ago, .list .strong')) === 0,
  );
  await expect('the field makes room for a way back', () =>
    page.evaluate(() => {
      const back = document.querySelector('.finder.active .back')!.getBoundingClientRect();
      const field = document.querySelector('.search')!.getBoundingClientRect();
      const side = document.querySelector('.side')!.getBoundingClientRect();
      return back.left === side.left && field.left - side.left === 52 && field.height === 40 && side.right - field.right === 17;
    }),
  );
  await press('ArrowDown');
  await expect('the arrows walk the list, and the thread follows', async () =>
    (await row()).startsWith('Ines Okafor') && (await thread()).includes('thursday or friday'),
  );
  await type('lin');
  await expect('typing replaces the rows with what was found', async () => (await row()).startsWith('Mara Lindqvist'));
  await press('Backspace', 'Backspace', 'Backspace');
  await expect('emptying the bar puts the list back, focus where it was when search opened', async () =>
    (await names()).join('|') === listed.names.join('|') && (await row()).startsWith('Tobias Renner'),
  );
  await type('lindqivst');
  await expect('a typo still finds the chat', async () => (await row()).startsWith('Mara Lindqvist'));
  await press('ControlOrMeta+a', 'Backspace');
  await type('charger');
  await expect('it finds chats by who is in them, never messages: a word someone only said finds nothing', async () =>
    (await count('.list .row')) === 0,
  );
  await press('ControlOrMeta+a', 'Backspace');
  await type('tobias.renner');
  await expect('a handle finds its chat', async () => (await row()) === 'Tobias RennerWhatsApp · tobias.renner');
  await press('ControlOrMeta+a', 'Backspace');
  await type('lin');
  await expect('first result is shown at once', async () =>
    (await row()).startsWith('Mara Lindqvist') && (await thread()).includes('bring the good coffee'),
  );
  await press('ArrowDown');
  await expect('moving through results shows each thread', async () =>
    (await row()).startsWith('Wedding planning') && (await thread()).includes('seating chart is final'),
  );
  await shot('search');
  await press('Escape');
  await expect('Esc closes search and restores the focus', async () =>
    (await count('.search')) === 0 && (await row()).startsWith('Tobias Renner') && (await focused()) === 'BODY',
  );

  // ── Search within the chat: what is found is laid over the blurred transcript ──
  const blurred = (): Promise<boolean> =>
    page.evaluate(() => getComputedStyle(document.querySelector('.transcript')!).filter.includes('blur'));
  const foundTexts = (): Promise<string[]> =>
    page.evaluate(() => [...document.querySelectorAll('.over .msg .text')].map((m) => m.textContent ?? ''));
  await press('ControlOrMeta+f');
  await expect('Cmd+F opens search of this chat\'s messages, in place of the strip above the thread; an empty bar changes nothing', async () =>
    (await focused()) === 'INPUT' &&
    (await count('.head .seek')) === 1 &&
    (await count('.head .avatar')) === 0 &&
    (await count('.head .back')) === 1 &&
    !(await blurred()) &&
    (await count('.over')) === 0,
  );
  await expect('the bar is as tall as the strip it replaces', () =>
    page.evaluate(() => Math.abs(document.querySelector('.head')!.getBoundingClientRect().height - 56) <= 1),
  );
  await type('the');
  await expect('what is typed is looked for in this chat: the messages found stand alone, in order, the rest blurred', async () =>
    (await foundTexts()).join('|') ===
      'can you send the invoice again? the first one had the wrong month|did the payment go through on your side?' && (await blurred()),
  );
  await expect('every place it matched is marked, and focus is on the newest', async () =>
    (await page.evaluate(() => [...document.querySelectorAll('.over mark')].map((m) => m.textContent).join('|'))) === 'the|the|the|the' &&
    (await text('.over .msg.focused .text')) === 'did the payment go through on your side?',
  );
  await expect('they are centred in the pane', () =>
    page.evaluate(() => {
      const pane = document.querySelector('.over')!.getBoundingClientRect();
      const runs = document.querySelector('.over .runs')!.getBoundingClientRect();
      return Math.abs(runs.top + runs.height / 2 - (pane.top + pane.height / 2)) < 12;
    }),
  );
  await shot('search-in-chat');
  await press('ArrowUp');
  await expect('the arrows move through what was found', async () =>
    (await text('.over .msg.focused .text')).startsWith('can you send the invoice'),
  );
  await press('ControlOrMeta+a', 'Backspace');
  await expect('emptying the bar brings the transcript back', async () => !(await blurred()) && (await count('.over')) === 0);
  await type('invoce agian');
  await expect('typos are forgiven here too, and what they meant is marked', async () =>
    (await foundTexts()).length === 1 &&
    (await page.evaluate(() => [...document.querySelectorAll('.over mark')].map((m) => m.textContent).join('|'))) === 'invoice|again',
  );
  await press('Enter');
  await expect('Enter goes to the message where it stands in the transcript', async () =>
    (await count('.seek')) === 0 &&
    (await count('.over')) === 0 &&
    !(await blurred()) &&
    (await focused()) === 'BODY' &&
    (await text('.msg.focused .text')).startsWith('can you send the invoice'),
  );
  await press('Control+o');
  await expect('that was a leap: Ctrl+O goes back to where the search was opened', async () =>
    (await count('.msg.focused')) === 0 && (await row()).startsWith('Tobias Renner') && (await focused()) === 'BODY',
  );
  await press('K', '/');
  await expect('with a message focused, / searches this chat (on the chat row it finds a chat)', async () =>
    (await focused()) === 'INPUT' && (await count('.seek')) === 1 && (await count('.search')) === 0,
  );
  await type('zzzz');
  await expect('nothing found is nothing shown', async () => (await blurred()) && (await count('.over .msg')) === 0);
  await press('Escape');
  await expect('Esc closes it, and focus is where it was: on the message', async () =>
    (await count('.seek')) === 0 && !(await blurred()) && (await focused()) === 'BODY' && (await count('.msg.focused')) === 1,
  );
  await press('Escape', '/');
  await expect('on the chat row, / finds a chat', async () => (await count('.search')) === 1 && (await count('.seek')) === 0);
  await press('Escape');
  await press('Enter');
  await type('half a thought');
  await press('ControlOrMeta+f');
  await expect('Cmd+F opens it from the message box', async () => (await focused()) === 'INPUT' && (await count('.seek')) === 1);
  await press('Escape');
  await expect('and Esc goes back to the message box, the caret where it was', async () =>
    (await focused()) === 'TEXTAREA' &&
    (await box()) === 'half a thought' &&
    (await page.evaluate(() => (document.activeElement as HTMLTextAreaElement).selectionStart)) === 14,
  );
  await press('ControlOrMeta+a', 'Backspace', 'Escape');
  await expect('searching marked nothing read', async () => (await sent('PATCH')).length === patches);

  // ── Hostile text stays text ──
  await jump('onerror', '<img src=x onerror=alert(1)>');
  await expect('no element was injected', () =>
    page.evaluate(
      () =>
        document.querySelectorAll('svg, iframe, b, i, script:not([type=module])').length === 0 &&
        // The only images are pictures the app itself placed: avatars, attachments and link cards.
        [...document.querySelectorAll('img')].every(
          (img) => img.matches('.avatar, .pic, .card img') && img.src.startsWith('data:image/') && img.getAttributeNames().every((a) => !a.startsWith('on')),
        ) &&
        document.querySelectorAll('.thread img').length === 0 &&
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
  await press('Escape', 'J');
  for (let i = 0; i < 20; i++) await press('k');
  /** The focused message sits in the middle half of the pane, unless the thread cannot scroll any further that way. */
  const withinMargins = (): Promise<boolean> =>
    page.evaluate(() => {
      const region = document.querySelector('.transcript')!;
      const r = document.querySelector('.msg.focused')!.getBoundingClientRect();
      const frame = region.getBoundingClientRect();
      const margin = frame.height * 0.25;
      const atTop = region.scrollTop <= 1;
      const atEnd = region.scrollTop + region.clientHeight >= region.scrollHeight - 1;
      return (atTop || r.top >= frame.top + margin - 1) && (atEnd || r.bottom <= frame.bottom - margin + 1);
    });
  await expect('k keeps the focused message a quarter of the pane from the top edge', withinMargins);
  for (let i = 0; i < 6; i++) await press('j');
  await expect('j keeps it a quarter of the pane from the bottom edge', withinMargins);
  await press('K', 'K', 'K');
  await expect('K centres the series it lands on', () =>
    page.evaluate(() => {
      const region = document.querySelector('.transcript')!;
      const frame = region.getBoundingClientRect();
      const series = document.querySelector('.msg.focused')!.closest('section')!.getBoundingClientRect();
      const off = Math.abs(series.top + series.height / 2 - (frame.top + frame.height / 2));
      const bound = region.scrollTop <= 1 || region.scrollTop + region.clientHeight >= region.scrollHeight - 1;
      return bound || series.height > frame.height * 0.5 || off <= 2;
    }),
  );
  await expect('and the focused message still keeps its margins', withinMargins);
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
  await press('Escape');

  // ── Commands, and the status line in live mode ──
  await press('/');
  await type('>live');
  await press('Enter');
  await expect('>live asks for a second Enter', async () => (await text('.side')).includes('enter again to confirm'));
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
  await expect('an unknown command says so', async () => (await text('.side .error')) === 'unknown command');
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
  await expect('Esc from the transcript goes back to the chat row', async () =>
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
  await expect('reacted two series up from the newest', async () => (await status()) === 'dry' && (await focusedText()) !== '');
  const stopOne = await focusedText();
  await press('K', 'K', 'K', '+', 'Enter');
  await expect('passed two more series, reacted in the third', async () => (await status()) === 'dry' && (await focusedText()) !== stopOne);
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

  // ── J and K move by series: K to the top of a series, J to its bottom ──
  await jump('mara', 'Mara Lindqvist');
  await press('Escape', 'K');
  await expect('K from the chat row: the top of the newest series', async () => (await focusedText()) === 'bring the good coffee');
  await press('J');
  await expect('J: the bottom of that series', async () => (await focusedText()).includes('charger you borrowed'));
  await shot('series');
  await press('K', 'K');
  await expect('K: the top of this series, then the top of the one above', async () => (await focusedText()) === 'perfect');
  await press('J');
  await expect('J from the bottom of a series: the bottom of the one below', async () => (await focusedText()).includes('charger you borrowed'));
  await press('Escape', 'J');
  await expect('J from the chat row: the newest message', async () => (await text('.msg.focused')) === (await lastMessage()));

  // A burst of J/K is one leap: Ctrl+O returns to the message it began from, however many presses it was.
  await press('k');
  await expect('k steps one message up', async () => (await focusedText()) === 'bring the good coffee');
  await press('K', 'K');
  await expect('two K: two series up', async () => (await focusedText()).startsWith('yes!'));
  await press('Control+o');
  await expect('Ctrl+O after a burst of K returns to the message it began from', async () => (await focusedText()) === 'bring the good coffee');
  await press('Control+i');
  await expect('and Ctrl+I to where the burst ended', async () => (await focusedText()).startsWith('yes!'));
  await press('Escape');
  await expect('Esc: back on the chat row', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);
  await press('Control+o');
  await expect('stepping out is a jump too: Ctrl+O returns to the message just left', async () => (await focusedText()).startsWith('yes!'));
  await press('Control+i');
  await expect('and Ctrl+I goes back out to the chat row', async () =>
    (await row()).startsWith('Mara Lindqvist') && (await focused()) === 'BODY' && (await count('.msg.focused')) === 0,
  );

  // ── Times: `t` tapped keeps them on, held shows them only while it is down ──
  /** How many messages have their time in view: slid in from past the right edge of its window. */
  const times = (): Promise<number> =>
    page.evaluate(
      () =>
        [...document.querySelectorAll('.at')].filter((at) => {
          const time = at.firstElementChild!;
          return getComputedStyle(time).visibility === 'visible' && time.getBoundingClientRect().left < at.getBoundingClientRect().right - 1;
        }).length,
    );
  /** Where a time is, measured from the right edge of its own message's bubble, mid-slide or not. */
  const timeFromBubble = (): Promise<number> =>
    page.evaluate(() => {
      const line = document.querySelector('.line.me')!;
      return Math.round(line.querySelector('.at time')!.getBoundingClientRect().left - line.querySelector('.msg')!.getBoundingClientRect().right);
    });
  const fromBubble = await timeFromBubble();
  const mineRight = (): Promise<number> =>
    page.evaluate(() => Math.round(document.querySelector('.msg.me')!.getBoundingClientRect().right));
  const edge = await mineRight();
  // Watch one of your bubbles and its time from before the key goes down until the slide is over.
  await page.evaluate(() => {
    const line = document.querySelector('.line.me')!;
    const seen: Array<[number, number]> = [];
    (window as unknown as { __slide: typeof seen }).__slide = seen;
    const start = performance.now();
    const sample = (): void => {
      seen.push([line.querySelector('.msg')!.getBoundingClientRect().right, line.querySelector('.at time')!.getBoundingClientRect().left]);
      if (performance.now() - start < 450) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.keyboard.down('t');
  await expect('t down: every message shows its time, to the right of the bubbles', async () =>
    (await times()) === (await count('.msg:not(.notice)')) && (await times()) > 0 && /^\d{1,2}:\d\d [AP]M$/.test(await text('.at')),
  );
  await page.waitForTimeout(260);
  const slide = await page.evaluate(() => (window as unknown as { __slide: Array<[number, number]> }).__slide);
  await expect('the bubble moves in steps, not in one jump, and its time is beside it at every step', async () => {
    const between = slide.filter(([right]) => right < edge - 2 && right > edge - 84);
    return between.length >= 3 && slide.every(([right, time]) => Math.abs(time - right - fromBubble) <= 0.5) && (await timeFromBubble()) === fromBubble;
  });
  await expect('and your bubbles end up a column to the left, the same size', async () => (await mineRight()) === edge - 86);
  await expect('the slide takes 200ms and resizes nothing', () =>
    page.evaluate(() => {
      const msg = getComputedStyle(document.querySelector('.line.me .msg')!);
      const time = getComputedStyle(document.querySelector('.at time')!);
      return msg.transitionProperty === 'left' && msg.transitionDuration === '0.2s' && time.transitionDuration.startsWith('0.2s') && msg.transitionTimingFunction === time.transitionTimingFunction.split(',')[0];
    }),
  );
  await page.keyboard.up('t');
  await expect('held: the times go when the key is let go', async () => (await times()) === 0 && (await mineRight()) === edge);
  await press('t');
  await page.waitForTimeout(260);
  await expect('tapped: they stay', async () => (await times()) > 0);
  await shot('times');
  await press('t');
  await expect('and t again puts them away', async () => (await times()) === 0);
  await press('Enter');
  await type('tt');
  await expect('t typed in the message box is text', async () => (await box()) === 'tt' && (await times()) === 0);
  await press('ControlOrMeta+a', 'Backspace', 'Escape');

  // ── Replies and threads ──
  await jump('flat', 'Flat 4B');
  await press('Escape');
  const focusOn = async (words: string): Promise<void> => {
    for (let i = 0; i < 30 && !(await focusedText()).startsWith(words); i++) await press(i === 0 ? 'J' : 'k');
    await expect(`"${words}" is focused`, async () => (await focusedText()).startsWith(words));
  };
  const inThread = (): Promise<string[]> =>
    page.evaluate(() => [...document.querySelectorAll('.over .msg .text')].map((m) => m.textContent ?? ''));
  const overFocused = (): Promise<string> => text('.over .msg.focused .text');
  await focusOn('I can call the landlord');
  /** Where the arm of a piece of the line is, against the middle of the thing it points at: the difference in px. */
  const armOff = (piece: string, target: string, words: string): Promise<number> =>
    page.evaluate(
      ([piece, target, words]) => {
        const line = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.msg .text')?.textContent === words);
        const rail = line?.querySelector(piece!);
        const to = line?.querySelector(target!);
        if (!rail || !to) return 99;
        const box = rail.getBoundingClientRect();
        const style = getComputedStyle(rail, '::before');
        const y = piece === '.rail.end' ? box.bottom - parseFloat(style.bottom) - 1 : box.top + parseFloat(style.top) + 1;
        const t = to.getBoundingClientRect();
        return Math.abs(y - (t.top + t.height / 2));
      },
      [piece, target, words],
    );
  await expect('a reply shows what it answers above it: small, outlined, on that message\'s side, with the reply count beside the line down from it', () =>
    page.evaluate(() => {
      const line = document.querySelector('.msg.focused')!.closest('.line')!;
      const quote = line.querySelector('.quote');
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      return (
        quote?.textContent === 'the boiler is making the noise again' &&
        getComputedStyle(quote).borderTopWidth === '1px' &&
        getComputedStyle(quote).backgroundColor === 'rgba(0, 0, 0, 0)' &&
        Math.abs(quote.getBoundingClientRect().left - pane.left) < 1 &&
        line.querySelector('.count .replies')?.textContent === '2 Replies'
      );
    }),
  );
  await expect('quote and replies both on the left: the line runs straight down from one to the other, and nothing is indented', () =>
    page.evaluate(() => {
      const line = document.querySelector('.msg.focused')!.closest('.line')!;
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      const down = line.querySelector('.rail.down.gap');
      const next = line.nextElementSibling!;
      return (
        down !== null &&
        Math.abs(down.getBoundingClientRect().bottom - line.querySelector('.msg')!.getBoundingClientRect().top) < 1 &&
        line.querySelectorAll('.rail').length === 1 &&
        next.querySelectorAll('.rail, .quote').length === 0 &&
        [line, next].every((l) => Math.abs(l.querySelector('.msg')!.getBoundingClientRect().left - pane.left) < 1)
      );
    }),
  );
  await expect('the message that started it says how many replies it has', () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.line')].some(
        (l) => l.querySelector('.text')?.textContent === 'the boiler is making the noise again' && l.querySelector('.meta .replies')?.textContent === '2 Replies',
      ),
    ),
  );
  await shot('reply');
  await press('l');
  await expect('l opens the thread: its three messages alone, the rest blurred behind', async () =>
    (await inThread()).join('|') === 'the boiler is making the noise again|I can call the landlord tomorrow|they said before ten' &&
    (await page.evaluate(() => getComputedStyle(document.querySelector('.transcript')!).filter.includes('blur'))) &&
    (await count('.over .quote, .over .rail, .over .replies')) === 0,
  );
  await expect('focus stays on the message it was opened from', async () => (await overFocused()) === 'I can call the landlord tomorrow');
  await shot('thread');
  await press('k', 'k', 'k');
  await expect('k stops at the first message of the thread', async () => (await overFocused()) === 'the boiler is making the noise again');
  await press('Escape');
  await expect('Esc closes the thread and goes back to the message it was opened from', async () =>
    (await count('.over')) === 0 && (await focusedText()) === 'I can call the landlord tomorrow' && (await focused()) === 'BODY',
  );
  await press('l', 'j', 'j', 'j');
  await expect('j stops at its last', async () => (await overFocused()) === 'they said before ten');
  await press('K');
  await expect('K moves by series inside the thread', async () => (await overFocused()) === 'I can call the landlord tomorrow');
  await press('k', 'l');
  await expect('l inside a thread does nothing', async () => (await overFocused()) === 'the boiler is making the noise again');
  await press('h');
  await expect('h leaves the thread, staying on the message', async () =>
    (await count('.over')) === 0 && (await focusedText()) === 'the boiler is making the noise again',
  );
  await press('Control+o');
  await expect('leaving with h is a jump: Ctrl+O goes back into the thread, on that message', async () =>
    (await overFocused()) === 'the boiler is making the noise again',
  );
  await press('Control+o');
  await expect('before that, still in the thread, where the K began', async () => (await overFocused()) === 'they said before ten');
  await press('Control+o');
  await expect('and before that, the message the thread was opened from, out in the chat', async () =>
    (await count('.over')) === 0 && (await focusedText()) === 'I can call the landlord tomorrow',
  );
  await press('Control+i', 'Control+i');
  await expect('Ctrl+I twice: into the thread again', async () => (await overFocused()) === 'the boiler is making the noise again');
  const posts = (await sent('POST')).length;
  await press('j', 'j', 'r');
  await type('first in thread');
  await press('Enter');
  await type('second in thread');
  await press('Enter');
  await expect('what is sent while a thread is focused is a reply in it', async () => {
    const bodies = (await sent('POST')).slice(posts) as Array<{ replyToId?: string | null }>;
    return (
      bodies.length === 2 &&
      bodies.every((b) => typeof b.replyToId === 'string') &&
      (await inThread()).slice(-2).join('|') === 'first in thread|second in thread' &&
      (await focused()) === 'TEXTAREA'
    );
  });
  await shot('thread-sent');
  await press('Escape');
  await expect('Esc from a thread\'s message box goes one level out: the thread\'s newest message', async () =>
    (await count('.over')) === 1 && (await focused()) === 'BODY' && (await overFocused()) === 'second in thread',
  );
  await press('Escape');
  await expect('Esc again: out of the thread, on the message it was opened from', async () =>
    (await count('.over')) === 0 && (await focusedText()) === 'the boiler is making the noise again',
  );
  await press('Escape');
  await expect('and once more: the chat row', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);
  await expect('a reply on the right to a message on the left: the quote on the left, the reply where it belongs', () =>
    page.evaluate(() => {
      const line = [...document.querySelectorAll('.line.me')].find((l) => l.querySelector('.text')?.textContent === 'first in thread');
      const quote = line?.querySelector('.quote');
      if (!line || !quote) return false;
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      return (
        quote.textContent === 'they said before ten' &&
        Math.abs(quote.getBoundingClientRect().left - pane.left) < 1 &&
        Math.abs(line.querySelector('.msg')!.getBoundingClientRect().right - pane.right) < 1 &&
        line.querySelector('.count .replies')?.textContent === '4 Replies'
      );
    }),
  );
  await expect('the line drops from under the quote, passes the first reply and turns toward the last, level with its middle, with a round end', async () =>
    (await armOff('.rail.end', '.body', 'second in thread')) <= 1 &&
    (await page.evaluate(() => {
      const find = (words: string): Element => [...document.querySelectorAll('.line.me')].find((l) => l.querySelector('.text')?.textContent === words)!;
      const first = find('first in thread');
      const tip = getComputedStyle(find('second in thread').querySelector('.rail.end')!, '::after');
      return (
        first.querySelector('.rail.down.gap') !== null &&
        first.querySelector('.rail.mid') !== null &&
        tip.borderTopLeftRadius === '50%' &&
        tip.width === '2px'
      );
    })),
  );
  await press('Control+o', 'Control+o');
  await expect('a send in a thread is a jump point: Ctrl+O returns to the thread, caret in the message box', async () =>
    (await count('.over')) === 1 && (await focused()) === 'TEXTAREA',
  );
  await press('Escape', 'Escape', 'Escape');

  // ── Your own messages answering your own: everything is on the right, the line stays on the left ──
  await jump('saved', 'Saved Messages');
  await press('Escape');
  await expect('a reply straight under what it answers needs no quote: the line joins the two bubbles, middle to middle', async () =>
    (await armOff('.rail.start', '.body', 'second note')) <= 1 &&
    (await armOff('.rail.end', '.body', 'more on the second')) <= 1 &&
    (await page.evaluate(() => {
      const [, second, third] = [...document.querySelectorAll('.runs .line')];
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      const gap = third!.getBoundingClientRect().top - second!.getBoundingClientRect().bottom;
      return (
        third!.classList.contains('answer') &&
        third!.querySelector('.quote') === null &&
        second!.querySelector('.meta') === null &&
        Math.abs(gap - parseFloat(getComputedStyle(third!.querySelector('.rail.end')!).getPropertyValue('--up'))) < 0.5 &&
        [second!.querySelector('.rail.start')!, third!.querySelector('.rail.end')!].every(
          (r) => Math.abs(r.getBoundingClientRect().left - pane.left) < 1,
        )
      );
    })),
  );
  await expect('a reply further from what it answers: the quote on the right in blue, the line from its middle round to the reply\'s', async () =>
    (await armOff('.rail.arm', '.quote', 'more on the first')) <= 1 &&
    (await armOff('.rail.end', '.body', 'more on the first')) <= 1 &&
    (await page.evaluate(() => {
      const lines = [...document.querySelectorAll('.runs .line')];
      const line = lines[3]!;
      const quote = line.querySelector('.quote.mine')!;
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      const blue = getComputedStyle(document.querySelector('.replies')!).color;
      return (
        quote.textContent === 'first note' &&
        getComputedStyle(quote).color === blue &&
        Math.abs(quote.getBoundingClientRect().right - pane.right) < 1 &&
        line.querySelector('.count .replies') === null &&
        line.querySelector('.rail.down:not(.gap)') !== null &&
        lines[0]!.querySelector('.meta .replies')?.textContent === '1 Reply' &&
        document.querySelectorAll('.msg.above, .msg.below').length === 0
      );
    })),
  );
  await shot('self-replies');

  // ── More shapes of reply: both ways round in a chat of two, and across people in a group ──
  await jump('sanna', 'Sanna Virtanen');
  await press('Escape');
  const rails = (words: string): Promise<string> =>
    page.evaluate((w) => {
      const line = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.msg .text')?.textContent === w);
      return [...(line?.querySelectorAll('.rail') ?? [])].map((r) => r.className.replace('rail ', '')).sort().join(',');
    }, words);
  await expect('your message answered straight underneath by theirs: an arm from yours, down the left, onto the top of theirs', async () =>
    (await rails('which room is it')) === 'pass,start' &&
    (await rails('the one upstairs, by the kitchen')) === 'tick bridge' &&
    (await armOff('.rail.start', '.body', 'which room is it')) <= 1 &&
    (await page.evaluate(() => {
      const line = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.text')?.textContent === 'the one upstairs, by the kitchen')!;
      const tick = line.querySelector('.rail.tick')!.getBoundingClientRect();
      const before = getComputedStyle(line.querySelector('.rail.tick')!, '::before');
      return Math.abs(tick.top + parseFloat(before.top) + parseFloat(before.height) - line.querySelector('.msg')!.getBoundingClientRect().top) < 1;
    })),
  );
  await expect('where the line arrives at a bubble and leaves it again, it runs straight past with one arm', async () =>
    (await rails('that plan is upside down, by the way')) === 'branch,down gap,mid,pass' &&
    (await armOff('.rail.branch', '.body', 'that plan is upside down, by the way')) <= 1 &&
    (await rails('ha, so it is')) === 'tick bridge',
  );
  await expect('a picture is quoted by what it is', async () =>
    page.evaluate(() => [...document.querySelectorAll('.quote')].some((q) => q.textContent === 'image')),
  );
  await shot('replies-both-ways');
  await jump('supper', 'Supper on the 28th');
  await press('Escape');
  await expect('in a group, a reply joined to the message above keeps its sender\'s name, which steps aside for the line', () =>
    page.evaluate(() => {
      const line = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.text')?.textContent?.startsWith('I can fetch the bread'))!;
      const label = line.previousElementSibling!;
      return (
        line.classList.contains('answer') &&
        line.classList.contains('named') &&
        label.classList.contains('railed') &&
        label.textContent === 'Milo Brandt' &&
        getComputedStyle(label).paddingLeft === '24px' &&
        line.querySelector('.rail.tick') !== null
      );
    }),
  );
  await shot('replies-group');

  // ── Pictures, link cards, edits ──
  await jump('fournier', 'Amélie Fournier');
  await press('Escape');
  await expect('a link shows as a card: picture, title, summary, site', async () =>
    (await text('.card .caption')) === 'Lakeside cabin, sleeps fourA fictional cabin by a fictional lake, with a stove and a rowing boat.example.com' &&
    (await count('.card img')) === 1 &&
    (await page.locator('.card').getAttribute('href')) === 'https://www.example.com/cabins/lakeside',
  );
  await shot('card');
  await jump('climbing', 'Climbing crew');
  await press('Escape');
  await expect('pictures are shown in the thread, in one bubble', async () =>
    (await count('.msg .pic')) === 2 && (await page.evaluate(() => document.querySelector('.pic')!.getBoundingClientRect().width === 320)),
  );
  await expect('a message of nothing but emoji is large and has no bubble', () =>
    page.evaluate(() => {
      const m = [...document.querySelectorAll('.msg.jumbo')].pop();
      return m?.textContent === '🔥🔥🔥' && getComputedStyle(m.querySelector('.body')!).backgroundColor === 'rgba(0, 0, 0, 0)';
    }),
  );
  await expect('in a group, each series from someone else carries their name', async () => (await text('.label')) !== '');
  await shot('pictures');
  await jump('hanna', 'Hanna Sato');
  await press('Escape');
  await expect('an edited message says so under the bubble', async () => (await text('.meta')) === 'Edited');

  // ── Two chats with one name say which network each is ──
  await page.evaluate(() => (document.querySelector('.list')!.scrollTop = 1e6));
  await expect('rows that share a name carry their network; others do not', () =>
    page.evaluate(() => {
      const rows = [...document.querySelectorAll('.list .row')];
      const twins = rows.filter((r) => r.textContent!.startsWith('Marcus Bell')).map((r) => r.querySelector('.name')!.textContent);
      return twins.sort().join('|') === 'Marcus Bell Instagram|Marcus Bell Signal' && rows[0]!.querySelector('.name .muted') === null;
    }),
  );
  await page.evaluate(() => (document.querySelector('.list')!.scrollTop = 0));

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
