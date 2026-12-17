/**
 * Drives the app in mock mode with the keyboard only, in light and dark at two
 * window sizes, saving screenshots to shots/ and checking behaviour on the way.
 *
 *   bun run build && bun scripts/shots.ts     the built app, as core serves it
 *   bun scripts/shots.ts --dev                the dev server, where Solid's own
 *                                             diagnostics are on and also fail the run
 *   bun scripts/shots.ts --one                one theme at one size
 *
 * Exits non-zero if any check fails, a dialog opens, or the console complains.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import { createServer, preview } from 'vite';
import type {} from '../src/mock/window.ts';

const root = join(import.meta.dir, '..');
const out = join(root, 'shots');
const dev = process.argv.includes('--dev');
/** `--one`: the first theme at the first size only, for a quick look while changing things. */
const one = process.argv.includes('--one');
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
    // Enter is pressed at once: it waits for the answer to what was typed. It lands on the chat row; r goes to the box.
    await press('Enter');
    await expect(`${name} is focused, on its row`, async () =>
      (await count('.search')) === 0 && (await row()).startsWith(name) && (await focused()) === 'BODY',
    );
    await press('r');
    await expect(`${name} is focused, caret in its message box`, async () => (await row()).startsWith(name) && (await focused()) === 'TEXTAREA');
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
  await expect('and how long ago, after the words', async () => / · (now|\d+[mhdwy])$/.test(await text('.row.focused .under')));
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
      // Instagram's: a 16px magnifier 16px into a 40px pill, the word 16px after it.
      const pill = document.querySelector('.find')!.getBoundingClientRect();
      const lens = document.querySelector('.finder > svg.lens')!.getBoundingClientRect();
      return (
        pill.height === 40 &&
        lens.width === 16 &&
        lens.left - pill.left === 16 &&
        Math.abs(lens.top + 8 - (pill.top + 20)) < 0.5 &&
        getComputedStyle(document.querySelector('.find')!).paddingLeft === '48px' &&
        document.querySelectorAll('.back').length === 0
      );
    })),
  );
  await expect('above the thread: who it is, and how they are reached', async () =>
    (await text('.head')) === 'Mara Lindqvistmara.lindqvist' && (await count('.head .avatar')) === 1 && (await count('.head .reach-line > .platform')) === 1,
  );
  await expect('a series is separated from the last by its time, centred', () =>
    page.evaluate(() => {
      const seps = [...document.querySelectorAll('.sep')];
      const pane = document.querySelector('.transcript')!.getBoundingClientRect();
      const last = seps[seps.length - 1]!.getBoundingClientRect();
      return (
        seps.length === 2 &&
        seps.every((s) => /^(\w+ )?\d{1,2}:\d\d [AP]M$/.test(s.textContent ?? '')) &&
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
  await expect('the network is the message box placeholder, and in the list only where two rows share a name or the person is on several', async () =>
    (await page.locator('textarea').getAttribute('placeholder')) === 'WhatsApp' &&
    (await page.evaluate(() => [...document.querySelectorAll('.list .row')].every((r) => {
      // A row says a network only as a muted word after its name. In the demo, someone on several platforms has a full name (two words).
      const said = r.querySelector('.name .network, .under > .via');
      const name = r.querySelector('.name bdi')!.textContent!;
      return said === null || name === 'Alex' || name.trim().includes(' ');
    }))),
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

  // ── r and Esc only move focus; Enter on the chat row does nothing ──
  await press('Enter');
  await page.waitForTimeout(60);
  await expect('Enter on the chat row does nothing', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);
  await press('r');
  await expect('r puts the caret in the message box', async () => (await focused()) === 'TEXTAREA');
  await expect('the row keeps its tint', async () => (await row()).startsWith('Flat 4B'));
  await press('Escape');
  await expect('Esc returns to the chat row', async () => (await focused()) === 'BODY' && (await row()).startsWith('Flat 4B'));
  // l is one step in, onto the newest message; h is one step back out.
  await press('l');
  await expect('l on the chat row focuses the newest message', async () => (await text('.msg.focused')) === (await lastMessage()) && (await lastMessage()) !== '');
  await press('k');
  const lastOn = await text('.msg.focused');
  await press('h', 'l');
  await expect('h then l comes back to the message focus was last on, not the newest', async () => lastOn !== '' && (await text('.msg.focused')) === lastOn && lastOn !== (await lastMessage()));
  await press('j');
  await expect('and j from there is the newest again', async () => (await text('.msg.focused')) === (await lastMessage()));
  await press('h');
  await expect('h on a message outside a thread goes back to the chat row', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);
  await press('r');
  await expect('none of those keys sent anything', async () => (await sent('PATCH')).length + (await sent('POST')).length === 0);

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
  await expect('where it was, a line says it was unsent', async () => (await lastMessage()) === 'You unsent a message');
  await expect('the caret is still in the box', async () => (await focused()) === 'TEXTAREA');
  await shot('unsent');
  // With nothing left to unsend, Cmd/Ctrl+Z is the browser's own text undo again.
  await press('ControlOrMeta+a', 'Backspace', 'ControlOrMeta+z');
  await page.waitForTimeout(100);
  await expect('only the last send can be taken back, and only once', async () => (await sent('DELETE')).length === 1);
  await press('ControlOrMeta+a', 'Backspace');

  // ── Into the transcript: react, reply, edit, delete ──
  await press('Escape', 'J', 'k');
  await expect('Esc, J, k: past the line the unsend left, onto the newest message', async () =>
    (await focused()) === 'BODY' && (await text('.msg.focused')).startsWith('So I finally read'),
  );
  await expect('the focused message is a darker bubble with its words untouched, not a ring', () =>
    page.evaluate(() => {
      const focusedMsg = document.querySelector('.msg.focused')!;
      const veil = (m: Element): string => getComputedStyle(m.querySelector('.body')!, '::before').backgroundColor;
      const other = [...document.querySelectorAll('.msg:not(.focused):not(.notice)')].pop()!;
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
  const early = await page.evaluate(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true }));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return [document.querySelectorAll('.picker > .choice').length, document.querySelectorAll('.picker .sel').length];
  });
  await expect('the choices open the moment f goes down, with nothing focused yet', async () => early[0] === 6 && early[1] === 0);
  await expect('the focus comes once f has been down as long as a hold takes', async () => (await text('.picker > .sel')) === '👍');
  await press('Escape');
  await page.evaluate(() => document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'f', bubbles: true })));
  await expect('Esc called it off: letting go gave nothing', async () => (await count('.picker')) === 0 && (await count('.msg.focused .chip')) === 0);
  await press('f');
  await expect('a tap on f offers six reactions above the message, the first selected, and they take the keys', async () =>
    (await count('.msg.focused > .pickers > .picker > .choice')) === 6 &&
    (await text('.picker')) === '👍❤️😂😮😢🙏' &&
    (await text('.picker > .sel')) === '👍' &&
        (await focused()) === 'INPUT',
  );
  await expect('the choices are in the received grey, the selection in the grey of a focused bubble (no blue), and everything else is darkened', () =>
    page.evaluate(() => {
      const picker = getComputedStyle(document.querySelector('.picker')!);
      const theirs = getComputedStyle(document.querySelector('.msg:not(.me):not(.notice):not(.focused) > .body')!).backgroundColor;
      const sel = getComputedStyle(document.querySelector('.picker > .sel')!);
      const msg = document.querySelector('.msg.reacting')!;
      return (
        picker.backgroundColor === theirs &&
        sel.backgroundColor === theirs &&
        sel.backgroundImage.startsWith('linear-gradient') &&
        /200vmax|\d{4,}px/.test(getComputedStyle(msg).boxShadow) &&
        // The message itself shows as it is, not as the focused one.
        getComputedStyle(msg.querySelector('.body')!, '::before').content === 'none'
      );
    }),
  );
  await shot('react');
  await press('Escape');
  await expect('Esc puts them away and reacts with nothing', async () => (await count('.picker')) === 0 && (await count('.msg.focused .chip')) === 0 && (await focused()) === 'BODY');
  await press('f', 'ArrowRight', 'l', 'h', 'Enter');
  await expect('the arrows (or h and l) move, Enter picks', async () => (await text('.msg.focused .chip')) === '❤️' && (await count('.picker')) === 0);
  await press('f', '3');
  await expect('1 to 6 pick at once', async () => (await text('.msg.focused .chipset')).includes('😂'));
  await press('f');
  await type('🎉');
  await expect('any emoji typed is the reaction', async () => (await text('.msg.focused .chipset')).includes('🎉') && (await count('.picker')) === 0);
  await press('f');
  await expect('what was used most recently comes first next time', async () => (await text('.picker')).startsWith('🎉😂❤️'));
  await press('2');
  await expect('picking one already given takes it back', async () => !(await text('.msg.focused .chipset')).includes('😂'));
  await press('f', '2', 'f', '3');
  await expect('all taken back', async () => (await count('.msg.focused .chip')) === 0);
  await press('f', 'Enter');
  await expect('reacted', async () => (await count('.msg.focused .chip')) === 1);

  // Under each reaction offered, whoever has already given it.
  const given = await text('.msg.focused .chip');
  await press('f');
  await expect('under the one given, who gave it, all in one row; yours have a ring, nothing is blue; the chips stay', async () =>
    (await count('.picker')) === 1 &&
    (await count('.picker > .choice')) === 6 &&
    (await count('.picker > .given')) === 1 &&
    (await text('.picker > .given > .face')) === given &&
    (await count('.picker > .given > .people > .person > .avatar')) === 1 &&
    (await page.evaluate(() => {
      const blue = getComputedStyle(document.querySelector('.dot')!).backgroundColor;
      const msg = document.querySelector('.msg.focused')!.getBoundingClientRect();
      const choices = document.querySelector('.picker')!.getBoundingClientRect();
      return (
        [...document.querySelectorAll('.picker, .picker > span')].every((el) => getComputedStyle(el).backgroundColor !== blue) &&
        /inset/.test(getComputedStyle(document.querySelector('.picker > .mine')!).boxShadow) &&
        getComputedStyle(document.querySelector('.msg.focused > .chipset')!).visibility === 'visible' &&
        choices.bottom <= msg.top
      );
    })),
  );
  await expect('the selection is on it, so its people are spread out and named', async () => (await text('.picker > .sel')) === `${given}Me`);
  await shot('react-given');
  await press('k', 'j');
  await expect('one row: k and j go nowhere and close nothing', async () => (await count('.picker > .sel')) === 1 && (await text('.picker > .sel')) === `${given}Me`);
  await press('l');
  await expect('moved off it, they close up again: a picture and no name', async () =>
    (await text('.picker > .given')) === given && (await count('.picker small')) === 0 && (await count('.picker > .given .avatar')) === 1,
  );
  await press('h', 'Enter');
  await expect('Enter on one of yours takes it back', async () => (await count('.msg.focused .chip')) === 0 && (await count('.picker')) === 0);

  // Held: h and l move, letting go gives what the selection is on.
  await page.keyboard.down('f');
  await page.waitForTimeout(300);
  await expect('held, the choices are open with the leftmost selected', async () => (await page.evaluate(() => document.querySelector('.picker > .choice')?.classList.contains('sel') ?? false)));
  const second = await page.evaluate(() => document.querySelectorAll('.picker > .choice')[1]!.textContent!);
  await press('l');
  await shot('react-held');
  await page.keyboard.up('f');
  await expect('letting go gives the one the selection is on', async () => (await text('.msg.focused .chipset')) === second && (await count('.picker')) === 0 && (await focused()) === 'BODY');
  await page.keyboard.down('f');
  await page.waitForTimeout(300);
  await press('l', 'x');
  await page.keyboard.up('f');
  await page.waitForTimeout(150);
  await expect('any other key calls a hold off: letting go then gives nothing', async () => (await text('.msg.focused .chipset')) === second && (await count('.picker')) === 0);
  await press('f');
  await page.waitForTimeout(450);
  await expect('a tap leaves the choices open', async () => (await count('.picker')) === 1 && (await text('.msg.focused .chipset')) === second);
  await press('f');
  await expect('and a second tap puts them away', async () => (await count('.picker')) === 0 && (await count('.msg.focused .chip')) === 1);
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

  // What it said before is on record: editing it again shows it above the message, as Messages does.
  await press('Escape', 'J');
  await expect('an edited message whose earlier wording is known says so in blue', () =>
    page.evaluate(() => {
      const word = [...document.querySelectorAll('.line')].pop()!.querySelector('.meta .edits');
      return word !== null && getComputedStyle(word).color === getComputedStyle(document.querySelector('.dot')!).backgroundColor;
    }),
  );
  await press('e');
  await expect('e on a message of yours edits it, and what it said before shows meanwhile, paler, above it', async () =>
    (await focused()) === 'TEXTAREA' &&
    (await box()) === 'not me either!' &&
    (await page.evaluate(() => {
      const m = [...document.querySelectorAll('.msg.me')].pop()!;
      const was = m.querySelector('.was');
      return (
        was?.textContent === 'not me either' &&
        getComputedStyle(was).opacity === '0.45' &&
        was.getBoundingClientRect().bottom <= m.querySelector('.body')!.getBoundingClientRect().top &&
        m.closest('.line')!.querySelector('.meta')!.textContent === 'Hide Edits'
      );
    })),
  );
  await shot('edits');
  await press('Escape');
  await expect('Esc calls the edit off, and what it said before is put away', async () => (await count('.was')) === 0 && (await box()) === '');
  await press('Escape', 'J');
  await expect('there is no E any more', async () => {
    await press('E');
    return (await count('.was')) === 0;
  });

  // Unsend: Backspace held for a second, a ring filling beside the bubble.
  const deletedSoFar = (await sent('DELETE')).length;
  await page.keyboard.down('Backspace');
  await expect('holding Backspace shows a ring beside the bubble', () =>
    page.evaluate(() => {
      const ring = document.querySelector('.msg.focused > .ring');
      return ring !== null && ring.getBoundingClientRect().right < document.querySelector('.msg.focused > .body')!.getBoundingClientRect().left;
    }),
  );
  await shot('unsending');
  await page.waitForTimeout(300);
  await page.keyboard.up('Backspace');
  await page.waitForTimeout(900);
  await expect('let go before the ring is full, nothing is unsent', async () =>
    (await count('.ring')) === 0 && (await sent('DELETE')).length === deletedSoFar && (await text('.msg.focused')).startsWith('not me either!'),
  );
  await page.keyboard.down('Backspace');
  await page.waitForTimeout(400);
  await expect('not before a second has passed', async () => (await sent('DELETE')).length === deletedSoFar);
  await expect('held for a second, it is unsent, and a line says so', async () =>
    (await sent('DELETE')).length === deletedSoFar + 1 && (await text('.msg.focused')) === 'You unsent a message' && (await count('.ring')) === 0,
  );
  await page.keyboard.up('Backspace');
  await expect('the line is drawn as a notice: centred, no bubble', () =>
    page.evaluate(() => {
      const m = document.querySelector('.msg.focused')!;
      return m.classList.contains('notice') && !m.classList.contains('me');
    }),
  );
  await press('Escape');
  await expect('Esc goes to the chat row', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);

  // In the message box the arrow keys belong to the caret, whatever is in it.
  await press('r');
  await type('one');
  await press('Shift+Enter');
  await type('two');
  await press('ArrowUp', 'ArrowUp', 'ArrowUp');
  await expect('ArrowUp in the message box only moves the caret', async () =>
    (await focused()) === 'TEXTAREA' && (await count('.msg.focused')) === 0 && (await box()) === 'one\ntwo',
  );
  await press('ControlOrMeta+a', 'Backspace');

  // A chat that cannot be written to has no message box; l still goes to its newest message.
  await press('ControlOrMeta+k');
  await type('parcel');
  await expect('search finds Parcel updates', async () => (await text('.row')).startsWith('Parcel updates'));
  await press('Enter');
  await expect('Parcel updates is focused and has no message box', async () => (await row()).startsWith('Parcel updates') && (await count('textarea')) === 0);
  await expect('its thread is on screen', async () => (await thread()).includes('out for delivery'));
  await press('r');
  await page.waitForTimeout(60);
  await expect('with no message box, r does nothing', async () => (await focused()) === 'BODY' && (await count('.msg.focused')) === 0);
  await press('l');
  await expect('l goes to the transcript', async () =>
    (await count('textarea')) === 0 && (await text('.msg.focused')).includes('out for delivery'),
  );
  await press('ArrowDown', 'j');
  await expect('ArrowDown on the newest message keeps it focused', async () => (await text('.msg.focused')).includes('out for delivery'));
  await press('ArrowUp');
  await expect('and the focus still moves up', async () => (await text('.msg.focused')).includes('handed to the carrier'));
  await press('Escape');
  await jump('flat', 'Flat 4B');

  // ── A refused write rolls back and says why ──
  // (The two newest lines are what the unsends above left behind.)
  await press('Escape', 'J', 'k', 'k');
  await expect('a message from someone else is focused', async () => (await text('.msg.focused')).startsWith('So I finally read'));
  const untouched = await text('.msg.focused');
  await page.evaluate(() => window.__mock.failNext(500, "Couldn't react: WhatsApp disconnected"));
  await press('f', 'Enter');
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
  await expect('a chat\'s row is the same row while searching: what was said last, when, and the unread dots', async () =>
    (await row()).startsWith('Tobias RennerYou: did the payment go through') && (await count('.list .dot')) > 0 && (await count('.list .ago')) > 5,
  );
  await expect('the field makes room for a way back', () =>
    page.evaluate(() => {
      const back = document.querySelector('.finder.active .back')!.getBoundingClientRect();
      const field = document.querySelector('.search')!.getBoundingClientRect();
      const side = document.querySelector('.side')!.getBoundingClientRect();
      // Instagram's: a 24px chevron where the pill began, 8px, then the pill, its words 16px in.
      return (
        back.left - side.left === 16 &&
        back.width === 24 &&
        field.left - back.right === 8 &&
        field.height === 40 &&
        side.right - field.right === 17 &&
        getComputedStyle(document.querySelector('.search')!).paddingLeft === '16px' &&
        document.querySelectorAll('.lens').length === 0
      );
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
  await expect('a handle finds its chat', async () => (await row()).startsWith('Tobias RennerYou: did the payment') && (await count('.list .row')) === 1);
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
  await expect('every place it matched is marked, and while typing nothing found is focused', async () =>
    (await page.evaluate(() => [...document.querySelectorAll('.over mark')].map((m) => m.textContent).join('|'))) === 'the|the|the|the' &&
    (await count('.msg.focused')) === 0 &&
    (await focused()) === 'INPUT',
  );
  await expect('they are centred in the pane', () =>
    page.evaluate(() => {
      const pane = document.querySelector('.over')!.getBoundingClientRect();
      const runs = document.querySelector('.over .runs')!.getBoundingClientRect();
      return Math.abs(runs.top + runs.height / 2 - (pane.top + pane.height / 2)) < 12;
    }),
  );
  await shot('search-in-chat');
  await press('Enter');
  await expect('Enter moves the focus onto what was found, on the newest; the search stays open', async () =>
    (await text('.over .msg.focused .text')) === 'did the payment go through on your side?' && (await focused()) === 'BODY' && (await count('.seek')) === 1,
  );
  await press('k');
  await expect('from there the found messages are walked as messages are', async () =>
    (await text('.over .msg.focused .text')).startsWith('can you send the invoice'),
  );
  await press('ArrowDown', 'j');
  await expect('and the walk stops at the newest', async () => (await text('.over .msg.focused .text')).startsWith('did the payment'));
  await shot('search-in-chat-focused');
  await press('Escape');
  await expect('Esc goes back to the field: nothing is focused again, and what was typed is still there', async () =>
    (await focused()) === 'INPUT' && (await count('.msg.focused')) === 0 && (await page.locator('.seek').inputValue()) === 'the' && (await blurred()),
  );
  await press('ControlOrMeta+a', 'Backspace');
  await expect('emptying the bar brings the transcript back', async () => !(await blurred()) && (await count('.over')) === 0);
  await type('invoce agian');
  await expect('typos are forgiven here too, and what they meant is marked', async () =>
    (await foundTexts()).length === 1 &&
    (await page.evaluate(() => [...document.querySelectorAll('.over mark')].map((m) => m.textContent).join('|'))) === 'invoice|again',
  );
  await press('Enter');
  await expect('Enter: onto the one found', async () => (await text('.over .msg.focused .text')).startsWith('can you send the invoice') && (await count('.seek')) === 1);
  await press('Enter');
  await expect('Enter again goes to the message where it stands in the transcript', async () =>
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
  await press('r');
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
        // The only drawings are the app's own: its glyphs, platform icons and tapbacks.
        document.querySelectorAll('svg:not(.glyph):not(.platform):not(.tapback), iframe, b, i, script:not([type=module])').length === 0 &&
        // The only images are pictures the app itself placed: avatars, attachments and link cards.
        [...document.querySelectorAll('img')].every(
          (img) => img.matches('.avatar, .pic, .card img') && img.src.startsWith('data:image/') && img.getAttributeNames().every((a) => !a.startsWith('on')),
        ) &&
        // (A group with no picture is headed by two of its people's pictures.)
        document.querySelectorAll('.thread img:not(.avatar)').length === 0 &&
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
  // A click focuses a message under the same rule: it is brought in from the edge, not centred.
  const clickAt = await page.evaluate(() => {
    const frame = document.querySelector('.transcript')!.getBoundingClientRect();
    const near = [...document.querySelectorAll('.transcript .msg')].find((m) => {
      const r = m.getBoundingClientRect();
      return r.top > frame.top + 4 && r.bottom < frame.top + frame.height * 0.2;
    })!;
    const r = near.getBoundingClientRect();
    return { x: r.left + 12, y: r.top + r.height / 2, top: r.top, words: near.textContent };
  });
  await page.mouse.click(clickAt.x, clickAt.y);
  await expect('a clicked message takes the focus and keeps the same margins, no more', async () =>
    (await text('.msg.focused')) === clickAt.words &&
    (await withinMargins()) &&
    (await page.evaluate((was) => {
      const frame = document.querySelector('.transcript')!.getBoundingClientRect();
      const r = document.querySelector('.msg.focused')!.getBoundingClientRect();
      // Moved down to the margin (or held by the top of the history), not to the middle of the pane.
      return r.top > was && r.top <= frame.top + frame.height * 0.25 + 1;
    }, clickAt.top)),
  );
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
  // Let a page of history that is still on its way arrive first: it would move the view too.
  await page.waitForTimeout(400);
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
  await press('r');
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
    (await text('.help')).includes('Next, previous chat') && (await count('.thread')) === 0 && (await count('.list .row')) > 20,
  );
  await expect('each key is a keycap; the places are headed; the fine print is muted', async () =>
    (await count('.help kbd')) >= 40 &&
    (await page.evaluate(() => [...document.querySelectorAll('.help h3')].map((h) => h.textContent).join('|'))) === 'Chats|Anywhere|Writing|Messages|In the card|Commands in find' &&
    (await page.evaluate(() => getComputedStyle(document.querySelector('.help .aside')!).color === getComputedStyle(document.querySelector('.help h3')!).color)),
  );
  await expect('two columns when the pane is wide enough, one when it is not', async () =>
    page.evaluate(() => {
      const cols = getComputedStyle(document.querySelector('.help-cols')!).gridTemplateColumns.split(' ').length;
      return document.querySelector('.help')!.clientWidth >= 720 ? cols === 2 : cols === 1;
    }),
  );
  await expect('Esc closes it too, and ? brings it back', async () => {
    await press('Escape');
    const gone = (await count('.help')) === 0;
    await press('?');
    return gone && (await count('.help')) === 1;
  });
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
  await press('Escape', 'K', 'K', 'f', 'Enter', 'Escape', 'j', 'j', 'Control+o');
  await expect('after a reaction, Ctrl+O returns to the message reacted to', async () =>
    (await row()).startsWith('Flat 4B') && (await count('.msg.focused .chip')) > 0,
  );
  await press('Escape');

  // Within one chat every action is its own stop; messages merely passed over are not.
  const focusedText = (): Promise<string> => page.evaluate(() => document.querySelector('.msg.focused .text')?.textContent ?? '');
  await press('K', 'K', 'K', 'f', 'Enter');
  await expect('reacted two series up from the newest', async () => (await status()) === 'dry' && (await focusedText()) !== '');
  const stopOne = await focusedText();
  await press('K', 'K', 'K', 'f', 'Enter');
  await expect('passed two more series, reacted in the third', async () => (await status()) === 'dry' && (await focusedText()) !== stopOne);
  const stopTwo = await focusedText();
  await press('Escape', 'r');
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
  await press('r');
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
        // The line is 3px thick: its middle is a pixel and a half in.
        const y = piece === '.rail.end' ? box.bottom - parseFloat(style.bottom) - 1.5 : box.top + parseFloat(style.top) + 1.5;
        const t = to.getBoundingClientRect();
        return Math.abs(y - (t.top + t.height / 2));
      },
      [piece, target, words],
    );
  await expect('a reply shows what it answers above it: small, outlined, on that message\'s side, with the reply count under it', () =>
    page.evaluate(() => {
      const line = document.querySelector('.msg.focused')!.closest('.line')!;
      const quote = line.querySelector('.quote');
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      return (
        quote?.textContent === 'the boiler is making the noise again' &&
        getComputedStyle(quote).borderTopWidth === '1px' &&
        getComputedStyle(quote).backgroundColor === 'rgba(0, 0, 0, 0)' &&
        getComputedStyle(quote).fontSize === '10px' &&
        Math.abs(quote.getBoundingClientRect().left - pane.left) < 1 &&
        line.querySelector('.count .replies')?.textContent === '2 Replies'
      );
    }),
  );
  await expect('quote and replies both on the left: the line runs straight down beside the count, clear of the quote and of the reply, and nothing is indented', () =>
    page.evaluate(() => {
      const line = document.querySelector('.msg.focused')!.closest('.line')!;
      const pane = document.querySelector('.runs')!.getBoundingClientRect();
      const down = line.querySelector('.rail.down:not(.through)')!;
      const strip = getComputedStyle(down, '::before');
      const box = down.getBoundingClientRect();
      const quote = line.querySelector('.quote')!.getBoundingClientRect();
      const msg = line.querySelector('.msg')!.getBoundingClientRect();
      const next = line.nextElementSibling!;
      const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.5;
      return (
        line.querySelectorAll('.rail').length === 1 &&
        strip.width === '3px' &&
        strip.borderTopLeftRadius === '1.5px' &&
        strip.borderBottomLeftRadius === '1.5px' &&
        // Its middle is 14px in; it starts 8px under the quote and stops 7.5px above the reply.
        near(box.left + parseFloat(strip.left) + 1.5, msg.left + 14) &&
        near(box.top + parseFloat(strip.top) - quote.bottom, 8) &&
        near(msg.top - (box.bottom - parseFloat(strip.bottom)), 7.5) &&
        // The count sits beside it, and with a count the row is as tall as in Messages.
        near(msg.top - quote.bottom, 34) &&
        line.querySelector('.count .replies')!.getBoundingClientRect().left > box.left + parseFloat(strip.left) + 3 &&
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
  await expect('Esc from a thread\'s message box goes one level out: the message r was pressed on', async () =>
    (await count('.over')) === 1 && (await focused()) === 'BODY' && (await overFocused()) === 'they said before ten',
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
        first.querySelector('.rail.down.through') !== null &&
        first.querySelector('.rail.arm') === null &&
        first.querySelector('.rail.mid') !== null &&
        tip.borderTopLeftRadius === '50%' &&
        tip.width === '3px'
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
      const light = matchMedia('(prefers-color-scheme: light)').matches;
      return (
        quote.textContent === 'first note' &&
        // Messages' own two blues for a quote of yours.
        (!light || (getComputedStyle(quote).color === 'rgb(93, 147, 248)' && getComputedStyle(quote).borderTopColor === 'rgb(163, 201, 250)')) &&
        Math.abs(quote.getBoundingClientRect().right - pane.right) < 1 &&
        line.querySelector('.replies') === null &&
        line.querySelector('.rail.arm:not(.stop)') !== null &&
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
  await expect('your message answered straight underneath by theirs: an arm from yours, down the left, stopping 7.5px short of theirs with a round end', async () =>
    (await rails('which room is it')) === 'pass,start' &&
    (await rails('the one upstairs, by the kitchen')) === 'tick bridge' &&
    (await armOff('.rail.start', '.body', 'which room is it')) <= 1 &&
    (await page.evaluate(() => {
      const line = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.text')?.textContent === 'the one upstairs, by the kitchen')!;
      const tick = line.querySelector('.rail.tick')!.getBoundingClientRect();
      const before = getComputedStyle(line.querySelector('.rail.tick')!, '::before');
      const cap = getComputedStyle(line.querySelector('.rail.tick')!, '::after');
      const gap = line.querySelector('.msg')!.getBoundingClientRect().top - (tick.top + parseFloat(cap.top) + parseFloat(cap.height));
      return Math.abs(gap - 7.5) < 0.5 && cap.borderTopLeftRadius === '50%' && Math.abs(parseFloat(before.top) + parseFloat(before.height) - (parseFloat(cap.top) + 1.5)) < 0.5;
    })),
  );
  await expect('where the line arrives at a bubble on the right and leaves it again, it passes with a small loop level with the bubble\'s middle', async () =>
    (await rails('that plan is upside down, by the way')) === 'down through,pass,thru bridge' &&
    (await rails('ha, so it is')) === 'tick bridge' &&
    (await page.evaluate(() => {
      const line = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.msg .text')?.textContent === 'that plan is upside down, by the way')!;
      const loop = line.querySelector('svg.loop')!.getBoundingClientRect();
      const body = line.querySelector('.body')!.getBoundingClientRect();
      const msg = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.msg .text')?.textContent === 'ha, so it is')!.querySelector('.msg')!.getBoundingClientRect();
      return (
        Math.abs(loop.top + loop.height / 2 - (body.top + body.height / 2)) < 0.5 &&
        // The line's middle through the loop is where it is everywhere: 14px in from the bubbles' edge.
        Math.abs(loop.left + 1.5 - (msg.left + 14)) < 0.5 &&
        getComputedStyle(line.querySelector('svg.loop')!).strokeWidth === '3px'
      );
    })),
  );
  await expect('a picture is quoted by what it is', async () =>
    page.evaluate(() => [...document.querySelectorAll('.quote')].some((q) => q.textContent === 'image')),
  );
  // The owner's reference from Messages: a long message of yours quoted above their reply.
  await expect('the line is Messages\' own: 3px, up from the reply 14px in, round a 20px corner to an arm at the quote\'s middle, 7.5px clear of the bubble', () =>
    page.evaluate(() => {
      const line = [...document.querySelectorAll('.runs .line')].find((l) => l.querySelector('.msg .text')?.textContent === 'Rich text')!;
      const quote = line.querySelector('.quote.mine')!.getBoundingClientRect();
      const msg = line.querySelector('.msg')!.getBoundingClientRect();
      const arm = line.querySelector('.rail.arm.stop')!;
      const box = arm.getBoundingClientRect();
      const stroke = getComputedStyle(arm, '::before');
      const tip = getComputedStyle(arm, '::after');
      const cap = getComputedStyle(line.querySelector('.rail.cap')!, '::before');
      const capBox = line.querySelector('.rail.cap')!.getBoundingClientRect();
      const left = box.left + parseFloat(stroke.left);
      const top = box.top + parseFloat(stroke.top);
      const light = matchMedia('(prefers-color-scheme: light)').matches;
      const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.5;
      return (
        stroke.borderLeftWidth === '3px' &&
        stroke.borderTopWidth === '3px' &&
        stroke.borderTopLeftRadius === '20px' &&
        (!light || stroke.borderLeftColor === 'rgb(235, 235, 235)') &&
        // Its middle is 14px in from the bubble's left edge, and level with the quote's middle.
        near(left + 1.5, msg.left + 14) &&
        near(top + 1.5, quote.top + quote.height / 2) &&
        // The arm reaches 28px from the line's middle; both ends are round.
        near(box.right + 1.5 - (left + 1.5), 28) &&
        tip.borderTopLeftRadius === '50%' &&
        cap.borderTopLeftRadius === '50%' &&
        // It stops 7px short of the reply, which is 12px under the quote.
        near(msg.top - (capBox.bottom - parseFloat(cap.bottom)), 7.5) &&
        near(msg.top - quote.bottom, 12) &&
        // The quote: three lines of 10px text at most, on the right.
        near(quote.height, 42) &&
        line.querySelector('.quote')!.textContent!.startsWith('Just one agent per profile')
      );
    }),
  );
  await expect('a message after a group of replies that is not one of them stands apart, and l does not take it for the thread', async () => {
    await focusOn('see you friday');
    await press('l');
    await page.waitForTimeout(60);
    return (
      (await count('.over')) === 0 &&
      (await page.evaluate(() => {
        const line = document.querySelector('.msg.focused')!.closest('.line')!;
        const above = line.previousElementSibling!;
        return (
          line.classList.contains('apart') &&
          !document.querySelector('.msg.focused')!.classList.contains('above') &&
          above.querySelector('.count .replies')?.textContent === '2 Replies' &&
          line.getBoundingClientRect().top - above.getBoundingClientRect().bottom >= 10
        );
      }))
    );
  });
  await press('k', 'r');
  await expect('r on a message that is part of a thread opens the thread and answers the thread: no quote above the box', async () =>
    (await count('.over')) === 1 && (await focused()) === 'TEXTAREA' && (await count('.box .quote')) === 0 && (await inThread()).join('|').includes('thanks for the projector'),
  );
  await expect('in a focused thread, other people\'s bubbles are a little see-through', () =>
    page.evaluate(() => {
      const theirs = getComputedStyle(document.querySelector('.over .msg:not(.me) > .body')!).backgroundColor;
      const mine = getComputedStyle(document.querySelector('.over .msg.me > .body')!).backgroundImage;
      return /^rgba\(.*, 0\.\d+\)$/.test(theirs) && mine.includes('gradient');
    }),
  );
  await press('Escape');
  await expect('Esc from there: the thread, on the message r was pressed on', async () => (await overFocused()) === 'thanks for the projector');
  await press('Escape');
  await expect('and Esc again: out of the thread, on that message', async () => (await count('.over')) === 0 && (await focusedText()) === 'thanks for the projector');
  // u: read and unread.
  const marks = async (): Promise<unknown[]> => (await sent('PATCH')).filter((b) => 'unread' in (b as object));
  const marked = (await marks()).length;
  await press('Escape', 'u');
  await expect('u on a read chat marks it unread', async () => (await focusedIsUnread()) && ((await marks()).pop() as { unread: boolean }).unread === true && (await marks()).length === marked + 1);
  await press('u');
  await expect('u again marks it read', async () => !(await focusedIsUnread()) && ((await marks()).pop() as { unread: boolean }).unread === false && (await marks()).length === marked + 2);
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
  // Who reacted, and a custom emoji: a picture, usable by picking it where someone else gave it.
  await focusOn('seven works for me');
  await expect('a custom emoji is drawn as its picture', async () => (await count('.msg.focused .chip img.emoji')) === 1);
  await press('f');
  await expect('at rest everyone is compact: under 👍 its two pictures overlapping, and the custom emoji, not among the six, at the end of the same row after a line; no names', async () =>
    (await count('.picker')) === 1 &&
    (await count('.picker > .choice')) === 7 &&
    (await count('.picker > .choice:last-child.extra img.emoji')) === 1 &&
    (await count('.picker > .extra .person')) === 1 &&
    (await count('.picker > .given:not(.extra) .person')) === 2 &&
    (await count('.picker small')) === 0 &&
    (await page.evaluate(() => {
      const [a, b] = [...document.querySelectorAll('.picker > .given:not(.extra) .person')].map((p) => p.getBoundingClientRect());
      return b!.left < a!.right && getComputedStyle(document.querySelector('.picker > .extra')!, '::before').content !== 'none';
    })),
  );
  await shot('react-card');
  for (let n = 0; n < 6 && (await count('.picker > .sel.given')) === 0; n++) await press('l');
  await expect('on 👍 its people spread out side by side and are named', async () =>
    (await text('.picker > .sel')) === '👍PetraMilo' &&
    (await page.evaluate(() => {
      const [a, b] = [...document.querySelectorAll('.picker > .sel .person')].map((p) => p.getBoundingClientRect());
      return b!.left >= a!.right;
    })),
  );
  await shot('react-who');
  for (let n = 0; n < 7; n++) await press('l');
  await expect('l runs on to the end of the row: the custom emoji spreads out and 👍 closes up', async () =>
    (await text('.picker > .sel.extra')) === 'Yusuf' && (await count('.picker small')) === 1,
  );
  const custom = (await sent('PUT')).length;
  await press('Enter');
  await expect('picking a reaction someone else gave gives it from you too, custom emoji included', async () =>
    (await sent('PUT')).length === custom + 1 && (await text('.msg.focused .chipset')).replace(/\s+/g, ' ').trim() === '👍 2 2',
  );
  await press('f');
  for (let n = 0; n < 7; n++) await press('l');
  await expect('and then you are there with them', async () => (await text('.picker > .sel.extra')) === 'YusufMe');
  await press('Enter', 'Escape');
  await expect('between two bubbles on the left the line is as clear of the one above as of the one below, round at both ends', () =>
    page.evaluate(() => {
      const lines = [...document.querySelectorAll('.runs .line')];
      const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.6;
      // With a name between them, and without.
      return ['pears are fine', 'unless someone objects to pears'].every((words) => {
        const line = lines.find((l) => l.querySelector('.msg .text')?.textContent === words)!;
        let above = line.previousElementSibling ?? line.parentElement!.previousElementSibling!.lastElementChild!;
        if (!above.classList.contains('line')) above = above.previousElementSibling ?? above.parentElement!.previousElementSibling!.lastElementChild!;
        const upper = above.querySelector('.msg')!.getBoundingClientRect();
        const lower = line.querySelector('.msg')!.getBoundingClientRect();
        const nib = line.querySelector('.rail.nib')!;
        const tick = line.querySelector('.rail.tick.from-left')!;
        const top = nib.getBoundingClientRect().top + parseFloat(getComputedStyle(nib, '::before').top);
        const cap = getComputedStyle(tick, '::after');
        const end = tick.getBoundingClientRect().top + parseFloat(cap.top) + parseFloat(cap.height);
        const stroke = getComputedStyle(tick, '::before');
        return (
          line.classList.contains('beneath') &&
          near(top - upper.bottom, 7.5) &&
          near(lower.top - end, 7.5) &&
          // A line, not a dot: at least 8px of it between its round ends, and the ends meet it.
          parseFloat(stroke.height) >= 8 &&
          near(tick.getBoundingClientRect().top + parseFloat(stroke.top), top + 1.5) &&
          getComputedStyle(nib, '::before').borderTopLeftRadius === '50%' &&
          cap.borderTopLeftRadius === '50%' &&
          // And its words are as dark as any other bubble's.
          getComputedStyle(line.querySelector('.msg .text')!).color === getComputedStyle(lines.find((l) => l.querySelector('.msg .text')?.textContent === 'dessert is on me')!.querySelector('.msg .text')!).color
        );
      });
    }),
  );
  await shot('replies-group');

  // The owner's second reference from Messages: one thread running down a chat of two, turn and turn about.
  await jump('odile', 'Odile Ferrand');
  await press('Escape');
  await expect('a thread taken in turns: beside your replies the line starts clear of their bubble above, loops at your last reply, and stops clear of their next', () =>
    page.evaluate(() => {
      const lines = [...document.querySelectorAll('.runs .line')];
      const by = (words: string): Element => lines.find((l) => l.querySelector('.msg .text')?.textContent === words)!;
      const box = (e: Element): DOMRect => e.getBoundingClientRect();
      const near = (a: number, b: number): boolean => Math.abs(a - b) < 0.6;
      const above = box(by('and both were good company').querySelector('.msg')!);
      const first = by('interesting, how many have there been');
      const last = by('makes sense');
      const below = by('one of them went quiet halfway');
      // The line begins under their bubble with a round end, 7.5px clear of it.
      const nib = first.querySelector('.rail.nib')!;
      const nibTop = box(nib).top + parseFloat(getComputedStyle(nib, '::before').top);
      // It passes your first reply without a mark, and loops level with the middle of your last.
      const loop = box(last.querySelector('svg.loop')!);
      const body = box(last.querySelector('.body')!);
      // It ends above their next bubble, 7.5px clear, with a round end.
      const tick = below.querySelector('.rail.tick')!;
      const cap = getComputedStyle(tick, '::after');
      const end = box(tick).top + parseFloat(cap.top) + parseFloat(cap.height);
      return (
        near(nibTop - above.bottom, 7.5) &&
        getComputedStyle(nib, '::before').borderTopLeftRadius === '50%' &&
        first.querySelector('.rail.mid.from-left') !== null &&
        first.querySelectorAll('svg.loop, .rail.end, .rail.start').length === 0 &&
        near(loop.top + loop.height / 2, body.top + body.height / 2) &&
        last.querySelector('.rail.thru') !== null &&
        near(box(below.querySelector('.msg')!).top - end, 7.5) &&
        // Across the pane the bubbles are no further apart than any two series.
        near(box(first.querySelector('.msg')!).top - above.bottom, 10) &&
        near(box(below.querySelector('.msg')!).top - body.bottom, 10) &&
        // One quote and one count for the whole run of it.
        document.querySelectorAll('.runs .quote').length === 1 &&
        document.querySelector('.runs .count .replies')!.textContent === '10 Replies'
      );
    }),
  );
  await shot('replies-in-turns');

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

  // ── e on a message that is not yours to edit: what it said before ──
  await press('Escape', 'Escape', 'Escape');
  await press('/');
  await type('hanna sato');
  await expect('found', async () => (await count('input.search')) === 1 && (await row()).startsWith('Hanna Sato') && (await count('.list .row')) < 10);
  await press('Enter', 'J');
  for (let i = 0; i < 30 && !(await focusedText()).startsWith('thursday then'); i++) await press('k');
  const edits = (await sent('PATCH')).length;
  await press('e');
  await expect('e on someone else\'s edited message shows what it said before, and edits nothing', async () =>
    (await text('.msg.focused .was')) === 'friday then' && (await focused()) === 'BODY' && (await sent('PATCH')).length === edits,
  );
  await press('e');
  await expect('e again puts it away', async () => (await count('.was')) === 0);
  await press('e', 'Escape');
  await expect('so does Esc, before it does anything else', async () => (await count('.was')) === 0 && (await focusedText()).startsWith('thursday then'));
  await press('Escape');

  // ── Two chats with one first name are two people, and say which network each is ──
  await page.evaluate(() => (document.querySelector('.list')!.scrollTop = 1e6));
  await expect('rows that share a name carry their network; others do not', () =>
    page.evaluate(() => {
      const rows = [...document.querySelectorAll('.list .row')];
      const twins = rows.filter((r) => r.textContent!.startsWith('Alex')).map((r) => r.querySelector('.name')!.textContent);
      return twins.sort().join('|') === 'Alex Telegram|Alex WhatsApp' && rows[0]!.querySelector('.name .muted') === null && rows.filter((r) => r.textContent!.startsWith('Alex')).every((r) => r.querySelector('.name svg.platform'));
    }),
  );
  await page.evaluate(() => (document.querySelector('.list')!.scrollTop = 0));

  // ── Platform icons, and iMessage's tapbacks drawn as Messages draws them ──
  await press('ControlOrMeta+k');
  await type('priya');
  await press('Enter');
  await expect('a person Beeper merged is one row, with a tab per network', async () => (await count('.search')) === 0 && (await row()).startsWith('Priya Raman') && (await focused()) === 'BODY');
  await expect('each tab carries its platform\'s icon, and there is no other tab', async () =>
    (await page.evaluate(() => [...document.querySelectorAll('.tabs > .tab')].map((t) => `${t.querySelector('svg.platform') ? '#' : ''}${t.getAttribute('data-label')}`).join('|'))) === '#iMessage|#WhatsApp',
  );
  for (let i = 0; i < 3 && (await page.evaluate(() => document.querySelector('.tabs > .tab.on')?.getAttribute('data-label'))) !== 'iMessage'; i++) await press('L');
  // l focuses the newest message once the platform's thread is in.
  await expect('the iMessage tab shows its own thread', async () => (await page.evaluate(() => document.querySelector('.tabs > .tab.on')?.getAttribute('data-label'))) === 'iMessage' && (await transcriptHas('the jet lag is real')));
  await press('l');
  await expect('on iMessage a tapback is drawn as Messages draws it, not as the emoji it travels as', async () =>
    (await focusedText()).startsWith('the jet lag is real') &&
    (await count('.msg.focused .chip svg.tapback.like')) === 1 &&
    !(await text('.msg.focused .chip')).includes('\u{1F44D}'),
  );
  await press('f');
  await expect('the six on offer are drawn so too: heart, thumbs, HA HA, !!, ?', async () =>
    (await count('.picker svg.tapback')) === 3 && (await text('.picker')) === 'HAHA!!?' && (await count('.picker .tapback.laugh')) === 1,
  );
  await shot('tapbacks');
  await press('l', 'Enter');
  await expect("the thumbs up given joins the one there, written iMessage's way (👍 with a variation selector): one chip, two, yours, white on blue", async () =>
    (await count('.msg.focused .chip')) === 1 &&
    (await text('.msg.focused .chip')).trim() === '2' &&
    (await page.evaluate(() => {
      const chip = document.querySelector('.msg.focused .chip')!;
      return chip.classList.contains('mine') && getComputedStyle(chip).backgroundColor === getComputedStyle(document.querySelector('.dot')!).backgroundColor && getComputedStyle(chip.querySelector('.tapback')!).color === 'rgb(255, 255, 255)';
    })),
  );
  await press('f', 'l', 'Enter');
  await expect('and taken back the same way', async () => (await text('.msg.focused .chip')).trim() === '' && (await count('.msg.focused .chip.mine')) === 0);
  await press('k');
  await expect('a heart from them is a heart', async () => (await focusedText()).startsWith('welcome back!') && (await count('.msg.focused .chip svg.tapback.heart')) === 1);
  await press('L');
  await expect('Shift+L from among the messages: the other platform, on its newest the first time', async () =>
    (await page.evaluate(() => document.querySelector('.tabs > .tab.on')?.getAttribute('data-label'))) === 'WhatsApp' && (await text('.msg.focused')) === (await lastMessage()) && (await lastMessage()) !== '',
  );
  await press('H');
  await expect('Shift+H back: on the message focus was last on there, not the newest', async () =>
    (await page.evaluate(() => document.querySelector('.tabs > .tab.on')?.getAttribute('data-label'))) === 'iMessage' && (await focusedText()).startsWith('welcome back!'),
  );
  await press('Escape');
  // Unread on two platforms: one row still, with its one line, and a dot on each block of the bar.
  await press('u', 'L', 'u');
  await expect('unread on both platforms: still one line under the name, and one dot on the row', async () => (await count('.row.focused .under')) === 1 && (await count('.row.focused > .dot')) === 1);
  await expect("in the bar each block has its dot on the name's line, at the right end of the block's words", async () =>
    page.evaluate(() =>
      [...document.querySelectorAll('.tabs > .tab')].every((t) => {
        const dot = t.querySelector('.name-line > .dot')?.getBoundingClientRect();
        const name = t.querySelector('.strong')!.getBoundingClientRect();
        const who = t.querySelector('.who')!.getBoundingClientRect();
        return dot !== undefined && dot.left >= name.right && Math.abs(dot.right - who.right) < 1 && dot.top > name.top && dot.bottom < name.bottom;
      }),
    ),
  );
  await shot('unread-on-two');
  await press('u', 'H', 'u');
  await expect('read again: one line, and no dot', async () => (await count('.row.focused .under')) === 1 && (await count('.row.focused > .dot')) === 0 && (await count('.tabs .dot')) === 0);
  // Back to someone on one network for what follows.
  await press('ControlOrMeta+k');
  await type('hanna sato');
  await press('Enter');
  await expect('Hanna Sato is focused, on her row', async () => (await count('.search')) === 0 && (await row()).startsWith('Hanna Sato') && (await focused()) === 'BODY');

  // ── gg and G: to the very top and bottom, and each a leap Ctrl+O comes back from ──
  const firstRowFocused = (): Promise<boolean> => page.evaluate(() => document.querySelector('.list .row')!.classList.contains('focused'));
  await press('G');
  await expect('G on the chat row goes to the last chat', async () => !(await row()).startsWith('Hanna Sato') && !(await firstRowFocused()));
  await press('Control+o');
  await expect('a leap: Ctrl+O comes back to the row it was pressed on', async () => (await row()).startsWith('Hanna Sato') && (await focused()) === 'BODY');
  await press('g');
  await expect('one g does nothing yet', async () => (await row()).startsWith('Hanna Sato'));
  await press('g');
  await expect('gg goes to the first chat', firstRowFocused);
  await press('Control+o');
  await expect('and Ctrl+O comes back from there too', async () => (await row()).startsWith('Hanna Sato'));
  await press('J');
  const newestHere = await focusedText();
  await press('g', 'g');
  await expect('among the messages, gg goes to the oldest one held', async () => (await focusedText()) !== newestHere && (await row()).startsWith('Hanna Sato'));
  await press('Control+o');
  await expect('a leap as well: Ctrl+O is back on the message it began from', async () => (await focusedText()) === newestHere);
  await press('g', 'g', 'G');
  await expect('and G goes to the newest', async () => (await focusedText()) === newestHere);
  await press('Escape');
  await expect('Hanna Sato is focused, on her row, again', async () => (await row()).startsWith('Hanna Sato') && (await focused()) === 'BODY');

  // ── A person reached on two networks is one row, with a tab for each platform ──
  const tabOn = (): Promise<string> => page.evaluate(() => document.querySelector('.tabs > .tab.on')?.getAttribute('data-label') ?? '');
  const tabs = (): Promise<string> => page.evaluate(() => [...document.querySelectorAll('.tabs > .tab')].map((t) => t.getAttribute('data-label')).join('|'));
  await expect('someone on one network has no tabs: the line under their name says the network', async () => (await count('.tabs > .tab')) === 0 && (await count('.head .reach-line > .platform')) === 1 && (await text('.head .who .muted')) !== '');
  await press('/');
  await type('marcus bell');
  await expect('a full name on two networks is one person: one row; its name says no network, and before the time is the network what was said last is on, in words alone', async () =>
    (await page.evaluate(() => [...document.querySelectorAll('.list .row')].filter((r) => r.textContent!.startsWith('Marcus Bell')).map((r) => `${r.querySelector('.name')!.textContent}|${r.querySelector('.under')!.textContent}|${r.querySelectorAll('.under .platform').length}`).join('#'))) === 'Marcus Bell|yes, come by whenever · Signal · 5w|0',
  );
  await press('Enter');
  await expect('the bar has each platform as itself from the left: picture, name and how they are reached there; the most recently active first, and showing in ink', async () =>
    (await tabs()) === 'Signal|Instagram' &&
    (await tabOn()) === 'Signal' &&
    (await thread()).includes('still have that drill?') &&
    !(await thread()).includes('is this still your account?') &&
    (await page.evaluate(() => {
      const head = document.querySelector('.head')!.getBoundingClientRect();
      const blocks = [...document.querySelectorAll<HTMLElement>('.head > .tabs > .tab')];
      const [first, second] = blocks.map((b) => b.getBoundingClientRect());
      return (
        // Left justified: the first begins where a lone person's picture would, and the next follows it.
        first!.left - head.left < 24 && second!.left > first!.right && second!.right < head.left + head.width / 2 + 200 &&
        blocks.every((b) => b.querySelector('.avatar') && b.querySelector('.strong')!.textContent === 'Marcus Bell' && b.querySelector('svg.platform')) &&
        blocks.map((b) => b.querySelector('.reach-line')!.textContent).join('|') === 'Signal · marcus.bell|Instagram · marcus.bell' &&
        // The one showing is on the grey of the focused row; the other is not faded, and has no ground.
        getComputedStyle(blocks[0]!).backgroundColor === getComputedStyle(document.querySelector('.row.focused')!).backgroundColor &&
        getComputedStyle(blocks[1]!).backgroundColor === 'rgba(0, 0, 0, 0)' && getComputedStyle(blocks[1]!).opacity === '1' &&
        // The first is the primary one, and a thin line stands between it and the rest.
        blocks[0]!.classList.contains('primary') && getComputedStyle(blocks[1]!, '::before').width !== 'auto' && parseFloat(getComputedStyle(blocks[1]!, '::before').width) <= 1 &&
        // The icons are in their platforms' own colours, not the ink.
        new Set(blocks.map((b) => getComputedStyle(b.querySelector('svg.platform')!).color)).size === 2
      );
    })),
  );
  await shot('person-tabs');
  await press('L');
  await expect('Shift+L goes to the next platform: its messages alone, and its block is the one in ink', async () =>
    (await tabOn()) === 'Instagram' && (await thread()).includes('is this still your account?') && !(await thread()).includes('still have that drill?') && (await text('.tabs > .tab.on .reach-line')) === 'Instagram · marcus.bell',
  );
  // ── The primary chat: whose name and picture stand for the person; it leads the bar ──
  const primaryTab = (): Promise<string> => page.evaluate(() => [...document.querySelectorAll('.tabs > .tab.primary')].map((t) => t.getAttribute('data-label')).join('|'));
  await expect('until one is chosen, the primary is the one higher in the order of platforms (Signal before Instagram)', async () => (await primaryTab()) === 'Signal' && (await tabs()) === 'Signal|Instagram');
  await press('p');
  await expect('p makes the platform showing the primary one: it moves to the front, and stays the one showing', async () =>
    (await primaryTab()) === 'Instagram' && (await tabs()) === 'Instagram|Signal' && (await tabOn()) === 'Instagram' && (await status()).includes('Instagram is primary'),
  );
  await press('p');
  await expect('p on the primary one says it already is', async () => (await primaryTab()) === 'Instagram' && (await status()).includes('already primary'));
  await press('i');
  await expect('the card lists the primary first, and says which it is', async () =>
    (await page.evaluate(() => [...document.querySelectorAll('.info-card .reach')].map((r) => `${r.querySelector('.primary') ? '*' : ''}${r.querySelector('span')!.textContent}`).join('|'))) === '*Instagram|Signal',
  );
  await expect('the card does not animate in', () => page.evaluate(() => getComputedStyle(document.querySelector('.info-card')!).animationName === 'none' && getComputedStyle(document.querySelector('.info-veil')!).animationName === 'none'));
  await press('Escape', 'L');
  // ── A refused save is taken back ──
  await page.evaluate(() => window.__mock.failNext(500, 'core could not keep that'));
  await press('p');
  await expect('a primary core refuses is taken back, with the reason', async () => (await primaryTab()) === 'Instagram' && (await tabs()) === 'Instagram|Signal' && (await status()).includes('core could not keep that'));
  await press('i');
  const labelsNow = (): Promise<string> => page.evaluate(() => [...document.querySelectorAll('.info-card .labels > .tag')].map((l) => l.textContent).join('|'));
  const labelsBefore = await labelsNow();
  await page.evaluate(() => document.querySelector<HTMLInputElement>('.info-card .labels input')!.focus());
  await page.evaluate(() => window.__mock.failNext(500, 'core could not keep that'));
  await type('refused');
  await press('Enter');
  await expect('a label core refuses is taken back too', async () => (await labelsNow()) === labelsBefore && (await status()).includes('core could not keep that'));
  await press('Escape', 'Escape');
  await expect('the card is put away again', async () => (await count('.info-card')) === 0);
  await press('p');
  await expect('p on another moves it: one primary at a time', async () => (await primaryTab()) === 'Signal' && (await tabs()) === 'Signal|Instagram' && (await status()).includes('Signal is primary'));
  await press('L');
  await expect('the row is the same row, still focused, and speaks for every platform: the newest message of any', async () =>
    (await row()).startsWith('Marcus Bell') && (await row()).includes('yes, come by whenever'),
  );

  // ── Labels and notes: `i` lays them over the thread; held, a glance; tapped, they stay ──
  const cardLabels = (): Promise<string> => page.evaluate(() => [...document.querySelectorAll('.info-card .labels > .tag')].map((i) => i.textContent).join('|'));
  const cardNote = (): Promise<string> => page.evaluate(() => document.querySelector<HTMLTextAreaElement>('.info-card textarea')?.value ?? '');
  await page.keyboard.down('i');
  await page.waitForTimeout(300);
  await expect('held, i lays the labels and the note kept about the person over the thread, from whichever chat holds them', async () =>
    (await count('.info-card')) === 1 && (await cardLabels()) === 'friend|tools' && (await cardNote()) === 'Borrowed the drill in October.' && (await count('.info-veil')) === 1 && !(await blurred()),
  );
  await expect("at its top, the person's platforms and how they are reached on each, the one showing in ink", async () =>
    (await page.evaluate(() => [...document.querySelectorAll('.info-card .who > .reach')].map((r) => `${r.classList.contains('on') ? '*' : ''}${[...r.querySelectorAll('span:not(.primary), bdi')].map((e) => e.textContent).join('')}`).join('|'))) === `${(await tabOn()) === 'Signal' ? '*' : ''}Signalmarcus.bell|${(await tabOn()) === 'Instagram' ? '*' : ''}Instagrammarcus.bell`,
  );
  await expect('a glance: nothing in it focused, no keys said, nothing to type into, and the message box stays', async () =>
    (await count('.info-card.open, .info-card .focused')) === 0 &&
    (await page.evaluate(() => document.querySelector<HTMLTextAreaElement>('.info-card textarea')!.readOnly)) &&
    (await count('.box textarea')) === 1,
  );
  await shot('labels-notes-peek');
  await press('j');
  await expect('held, j still moves through the chats, and the glance goes along', async () => !(await row()).startsWith('Marcus Bell') && (await count('.info-card')) === 1);
  await press('k');
  await page.keyboard.up('i');
  await expect('let go, they are gone', async () => (await count('.info-card')) === 0 && (await count('.info-veil')) === 0 && (await row()).startsWith('Marcus Bell'));
  await press('i');
  await expect('tapped, they stay, with the labels focused; no keys are said in it (the key list says them); the row stays focused', async () =>
    (await count('.info-card.open')) === 1 && (await count('.info-card .labels.focused')) === 1 && (await count('.info-card .hint')) === 0 && (await row()).startsWith('Marcus Bell'),
  );
  const whoFocused = (): Promise<string> => page.evaluate(() => document.querySelector('.info-card .who > .reach.focused')?.textContent ?? '');
  const platformWas = await tabOn();
  await press('k', 'k');
  await expect('k goes up from the labels through the platforms, one at a time', async () => (await whoFocused()).startsWith('Signal') && (await count('.info-card .labels.focused')) === 0);
  await press('Enter');
  await expect('Enter on a platform goes to it; the card stays, focus still on that platform', async () => (await tabOn()) === 'Signal' && (await count('.info-card.open')) === 1 && (await whoFocused()).startsWith('Signal'));
  await press('j');
  await expect('j to the next platform', async () => (await whoFocused()).startsWith('Instagram'));
  if (platformWas === 'Instagram') await press('Enter');
  await press('j');
  await expect('and on down to the labels, on the platform it began on', async () => (await count('.info-card .labels.focused')) === 1 && (await whoFocused()) === '' && (await tabOn()) === platformWas);
  await press('j');
  await expect('open, they take the keys: j goes to the notes, not to the next chat', async () => (await count('.info-card .notes.focused')) === 1 && (await row()).startsWith('Marcus Bell'));
  await press('k', 'Enter');
  await type('wo');
  await expect('typing a label offers the ones in use that start that way, the first in the focused grey', async () =>
    (await focused()) === 'INPUT' && (await text('.info-card .offered')) === 'work' &&
    (await page.evaluate(() => {
      const chip = getComputedStyle(document.querySelector('.info-card .labels > .tag')!);
      const first = getComputedStyle(document.querySelector('.info-card .offered > .tag.focused')!);
      return chip.backgroundImage === 'none' && first.backgroundImage.startsWith('linear-gradient');
    })),
  );
  await press('Tab');
  await expect('Tab takes the one offered', async () => (await cardLabels()) === 'friend|tools|work');
  await type('Old_Flat');
  await press('Enter');
  await expect('a new label is made by typing it: lower case, one word', async () => (await cardLabels()) === 'friend|tools|work|old-flat');
  await shot('labels-notes');
  await press('Backspace', 'Backspace');
  await expect('Backspace in the empty field takes the last label off', async () => (await cardLabels()) === 'friend|tools');
  await press('Escape', 'j', 'Enter');
  await page.keyboard.press('End');
  await type(' Returned it.');
  await press('Escape');
  await expect('the note is saved as it is typed, and none of this is sent anywhere but core', async () =>
    ((await sent('PATCH')) as { notes?: string }[]).some((b) => b.notes === 'Borrowed the drill in October. Returned it.') && (await focused()) === 'BODY' && (await count('.info-card .notes.focused')) === 1,
  );
  await press('x');
  await expect('x splits the platform showing off: a person of its own, a row of its own; what stays is shown (one network now: no tabs), the card still up', async () =>
    (await count('.tabs > .tab')) === 0 && (await text('.head .who .muted')) === 'marcus.bell' && (await row()).startsWith('Marcus Bell Signal') &&
    (await page.evaluate(() => [...document.querySelectorAll('.list .row')].filter((r) => r.textContent!.startsWith('Marcus Bell')).length)) === 2 &&
    (await count('.info-card.open')) === 1,
  );
  await press('m');
  await expect('m opens search to find who to merge with', async () => (await page.locator('input.search').getAttribute('placeholder')) === 'Merge with…');
  await type('marcus bell');
  await expect('both are found, as two people', async () => (await page.evaluate(() => [...document.querySelectorAll('.list .row')].slice(0, 2).every((r) => r.textContent!.startsWith('Marcus Bell')))));
  await press('ArrowDown', 'Enter');
  await expect('Enter merges the person found into this one: one row again, both platforms, and the card still up', async () =>
    (await tabs()) === 'Signal|Instagram' &&
    (await page.evaluate(() => [...document.querySelectorAll('.list .row')].filter((r) => r.textContent!.startsWith('Marcus Bell')).length)) === 1 &&
    (await count('.info-card.open')) === 1,
  );
  await press('Escape');
  await expect('Esc puts them away', async () => (await count('.info-card')) === 0 && (await row()).startsWith('Marcus Bell'));
  await press('i');
  await expect('tapped again, the card opens on the part it was left on (the notes), with nothing being typed into', async () =>
    (await count('.info-card.open .notes.focused')) === 1 && (await focused()) === 'BODY',
  );
  await press('Control+o');
  await expect('a jump puts the card away: it would keep the keys', async () => (await count('.info-card')) === 0);
  await press('Control+i');
  await expect('and forward again is back on the person, the card still away', async () => (await row()).startsWith('Marcus Bell') && (await count('.info-card')) === 0);
  await press('i', 'i');
  await expect('and i, tapped once more, puts it away', async () => (await count('.info-card')) === 0);
  await page.click('.head .info');
  await expect('the info mark at the right of the bar opens them by mouse, as a tap of i does, and shows it is on', async () =>
    (await count('.info-card.open')) === 1 && (await count('.head .info.on[aria-pressed="true"]')) === 1 &&
    (await page.evaluate(() => { const b = document.querySelector('.head .info')!.getBoundingClientRect(); const h = document.querySelector('.head')!.getBoundingClientRect(); return h.right - b.right < 24; })),
  );
  await page.click('.head .info');
  await expect('and again closes them', async () => (await count('.info-card')) === 0 && (await count('.head .info.on')) === 0);
  await press('x');
  await expect('x splits the platform showing off without the card too, from the row', async () =>
    (await count('.tabs > .tab')) === 0 && (await count('.info-card')) === 0 &&
    (await page.evaluate(() => [...document.querySelectorAll('.list .row')].filter((r) => r.textContent!.startsWith('Marcus Bell')).length)) === 2,
  );
  await press('m');
  await expect('and m merges from the row', async () => (await page.locator('input.search').getAttribute('placeholder')) === 'Merge with…');
  await type('marcus bell');
  await expect('both are found again', async () => (await page.evaluate(() => [...document.querySelectorAll('.list .row')].slice(0, 2).every((r) => r.textContent!.startsWith('Marcus Bell')))));
  // The one split off is the row focus is on, so the other is first.
  await press('Enter');
  await expect('one person again, on both platforms; the one merged into is the primary, and leads', async () =>
    (await tabs()).split('|').sort().join('|') === 'Instagram|Signal' && (await tabs()).split('|')[0] === (await tabOn()) && (await primaryTab()) === (await tabOn()) && (await page.evaluate(() => [...document.querySelectorAll('.list .row')].filter((r) => r.textContent!.startsWith('Marcus Bell')).length)) === 1,
  );
  if ((await tabOn()) !== 'Signal') await press('L');
  await expect('back on Signal for what follows', async () => (await tabOn()) === 'Signal');
  await press('L');
  await expect('Shift+L goes to the next platform', async () => (await tabOn()) === 'Instagram');
  await press('L');
  await expect('and round: after the last, the first again', async () => (await tabOn()) === 'Signal');
  await press('H');
  await expect('and Shift+H back round to the last platform', async () => (await tabOn()) === 'Instagram');
  await press('j', 'k');
  await expect('the platform a person was left on is the one they come back on', async () => (await row()).startsWith('Marcus Bell') && (await tabOn()) === 'Instagram');
  await press('l');
  await expect('l goes in among the messages', async () => (await focusedText()).startsWith('is this still your account?'));
  await press('H');
  await expect('Shift+H from among the messages goes to the previous platform, and stays among the messages', async () =>
    (await tabOn()) === 'Signal' && (await focusedText()).startsWith('yes, come by whenever'),
  );
  await press('/');
  await type('account');
  await press('Enter');
  await expect('search within the chat covers every platform; on something it found, the pill says which platform that is', async () =>
    (await tabOn()) === 'Instagram' && (await text('.over .msg.focused .text')) === 'is this still your account?',
  );
  await shot('person-find');
  await press('Escape');
  await expect('back in the field, the pill is back on the platform showing', async () => (await tabOn()) === 'Signal');
  await press('Enter', 'Enter');
  await expect('Enter on what was found goes to it, on its platform', async () => (await tabOn()) === 'Instagram' && (await focusedText()).startsWith('is this still your account?'));
  await page.mouse.click(...(await page.evaluate(() => {
    const r = [...document.querySelectorAll('.tabs > .tab')].find((t) => t.getAttribute('data-label') === 'Signal')!.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number];
  })));
  await expect('a click on a tab shows that platform', async () => (await tabOn()) === 'Signal' && (await thread()).includes('still have that drill?'));
  await press('Escape', 'Escape');

  // ── A group has no pill of platforms: everyone in it instead ──
  await press('ControlOrMeta+k');
  await type('climbing crew');
  await press('Enter');
  await expect('a group has no tabs; under its name, the network and who is in it, by first name, with room up to the info mark', async () =>
    (await count('.tabs > .tab')) === 0 && (await text('.head .who .muted')) === 'Signal · Kenji, Sofia, Oskar and Rhea' &&
    (await page.evaluate(() => document.querySelector('.head .id')!.getBoundingClientRect().right > document.querySelector('.head')!.getBoundingClientRect().left + document.querySelector('.head')!.getBoundingClientRect().width * 0.8)),
  );
  await shot('group-members');
  await press('i');
  await expect('a group has labels and notes too, hanging from the bar, but nothing to merge or split', async () =>
    (await count('.info-card.open')) === 1 &&
    (await page.evaluate(() => [...document.querySelectorAll('.info-card .members > .reach')].map((m) => m.textContent).join('|'))) === 'Kenji Mori|Sofia Alvarez|Oskar Nyberg|Rhea Banerjee' &&
    (await page.evaluate(() => document.querySelector('.info-card')!.getBoundingClientRect().top >= document.querySelector('.head')!.getBoundingClientRect().bottom)),
  );
  // Let the card finish arriving, so the picture is of it at rest.
  await page.waitForTimeout(200);
  await expect('an empty part says so; the one focus is on invites instead', async () =>
    (await page.evaluate(() => `${document.querySelector<HTMLInputElement>('.info-card .labels input')!.placeholder}|${document.querySelector<HTMLTextAreaElement>('.info-card textarea')!.placeholder}`)) ===
    ((await count('.info-card .labels.focused')) === 1 ? 'Add a label|No notes' : 'No labels|Anything worth remembering'),
  );
  await shot('group-card');
  await expect("a group's people are one to a line", async () =>
    page.evaluate(() => new Set([...document.querySelectorAll('.info-card .members > .reach')].map((r) => Math.round(r.getBoundingClientRect().left))).size === 1),
  );
  await press(...(((await count('.info-card .labels.focused')) === 1 ? ['k'] : ['k', 'k']) as string[]));
  await expect('k from the labels goes onto the people, the last first', async () => (await whoFocused()) === 'Rhea Banerjee');
  await press('x');
  await expect('there is nothing of a group to split', async () => (await count('.info-card.open')) === 1 && (await row()).startsWith('Climbing crew'));
  await press('Enter');
  await expect('Enter on someone there is no chat with on this network says so, and stays', async () =>
    (await status()).includes('no chat with Rhea Banerjee') && (await count('.info-card.open')) === 1 && (await row()).startsWith('Climbing crew'),
  );
  await press('k', 'k', 'k');
  await expect('k goes up through them', async () => (await whoFocused()) === 'Kenji Mori');
  await press('Enter');
  await expect('Enter on a person goes to the chat with them, and the card is put away', async () => (await row()).startsWith('Kenji Mori') && (await count('.info-card')) === 0);
  await press('Control+o');
  await expect('a leap: Ctrl+O is back on the group', async () => (await row()).startsWith('Climbing crew'));
  await press('Escape', 'Escape');

  // ── Labels in search: label:xxx, completed, becomes a chip ──
  const found = (): Promise<string> => page.evaluate(() => [...document.querySelectorAll('.list .row .name')].map((r) => r.textContent).join('|'));
  const bar = (): Promise<string> => page.evaluate(() => document.querySelector<HTMLInputElement>('input.search')!.value);
  const chipsIn = (): Promise<string> => page.evaluate(() => [...document.querySelectorAll('.finder > .chips > .tag')].map((t) => `${t.textContent}${t.classList.contains('focused') ? '*' : ''}`).join('|'));
  await press('/');
  await type('label:wo');
  await expect('typing label: offers the labels in use that start that way, and finds nothing yet', async () => (await text('.offer')) === 'work' && (await count('.list .row')) > 5 && (await chipsIn()) === '');
  await press('Tab');
  await expect('Tab (or Enter) takes it: the label is a chip in the bar, focused because the caret is right after it, and only people with that label are found', async () =>
    (await chipsIn()) === 'work*' && (await bar()) === '' && (await found()) === 'Tobias Renner|Hanna Sato' && (await count('.offer')) === 0,
  );
  await expect('a chip is in the grey of a received bubble, and in the grey of a focused one when focused; the text starts after it', () =>
    page.evaluate(() => {
      const chip = document.querySelector('.finder > .chips > .tag')!;
      const input = document.querySelector<HTMLInputElement>('input.search')!;
      const tint = getComputedStyle(document.documentElement).getPropertyValue('--tint').trim();
      const probe = document.createElement('i');
      probe.style.color = tint;
      document.body.append(probe);
      const grey = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(chip).backgroundColor === grey && getComputedStyle(chip).backgroundImage.startsWith('linear-gradient') && parseFloat(getComputedStyle(input).paddingLeft) >= chip.getBoundingClientRect().right - input.getBoundingClientRect().left;
    }),
  );
  await shot('label-chip');
  await type(' ');
  await expect('a space moves past the chip: it is no longer focused, and nothing was typed', async () => (await chipsIn()) === 'work' && (await bar()) === '');
  await type('tob');
  await expect('a name after it narrows within the label', async () => (await found()) === 'Tobias Renner');
  await press('Backspace', 'Backspace', 'Backspace');
  await type('label:friend ');
  await expect('a label typed in full becomes a chip at the space; two labels mean both', async () => (await chipsIn()) === 'work|friend' && (await bar()) === '' && (await found()) === 'Tobias Renner');
  await press('ArrowLeft', 'ArrowLeft');
  await expect('the caret can go onto any chip, not only the last: left from the text, and left again', async () => (await chipsIn()) === 'work*|friend');
  await page.mouse.click(...(await page.evaluate(() => {
    const r = [...document.querySelectorAll('.finder > .chips > .tag')].pop()!.getBoundingClientRect();
    return [r.left + r.width / 2, r.top + r.height / 2] as [number, number];
  })));
  await expect('a click on a chip puts the caret on it, and the keys stay with the bar', async () => (await chipsIn()) === 'work|friend*' && (await focused()) === 'INPUT');
  await press('ArrowLeft', 'ArrowRight', 'ArrowRight');
  await expect('right past the last chip is the text again', async () => (await chipsIn()) === 'work|friend');
  await press('ArrowLeft', 'ArrowLeft', 'Backspace');
  await expect('Backspace on the first chip erases that one, and the caret is on the one now first', async () => (await chipsIn()) === 'friend*' && (await found()).includes('Tobias Renner') && !(await found()).includes('Hanna Sato'));
  await type('s');
  await expect('a letter on it edits it', async () => (await chipsIn()) === '' && (await bar()) === 'label:friends');
  await press('Backspace', 'Enter', 'Backspace');
  await expect('completed, then erased: nothing is left', async () => (await chipsIn()) === '' && (await bar()) === '');
  await type('label:work label:friend ');
  await expect('both written again', async () => (await chipsIn()) === 'work|friend' && (await found()) === 'Tobias Renner');
  await press('Backspace');
  await expect('Backspace from just past a chip goes back onto it', async () => (await chipsIn()) === 'work|friend*');
  await press('Backspace');
  await expect('and Backspace on a chip erases it; the caret is then right after the one before', async () => (await chipsIn()) === 'work*' && (await found()) === 'Tobias Renner|Hanna Sato');
  await type('s');
  await expect('a letter on a chip makes it text again and edits it', async () => (await chipsIn()) === '' && (await bar()) === 'label:works' && (await count('.offer')) === 0);
  await press('Backspace');
  await expect('editing it offers labels again', async () => (await bar()) === 'label:work' && (await text('.offer')) === 'work');
  await press('Enter');
  await expect('Enter completes it too', async () => (await chipsIn()) === 'work*' && (await bar()) === '');
  await press('Escape');
  await expect('Esc closes search as ever', async () => (await count('input.search')) === 0);

  // ── n: a new chat, its people gathered by search, made by its first message (in live mode: there is nothing to try it on in a dry run) ──
  await press('/');
  await type('>live');
  await press('Enter', 'Enter');
  await expect('live, for making chats', async () => (await count('.search')) === 0 && (await count('.status')) === 0);
  const people = (): Promise<string> => page.evaluate(() => [...document.querySelectorAll('.finder .chips > .tag.person')].map((t) => t.textContent).join('|'));
  const note = (): Promise<string> => text('.side .note');
  const postsBefore = (await sent('POST')).length;
  await press('n');
  await expect('n opens search for a new chat', async () => (await page.evaluate(() => document.querySelector<HTMLInputElement>('input.search')?.placeholder)) === 'New chat with…' && (await people()) === '');
  await press('Enter');
  await expect('Enter with nobody chosen says someone is needed, and makes nothing', async () => (await note()) === 'choose someone first' && (await count('input.search')) === 1);
  await type('priya');
  await expect('someone is found', async () => (await text('.list .row.focused')).startsWith('Priya Raman'));
  await press('Enter');
  await expect('Enter puts them in the bar as a chip, and the bar is empty for the next', async () => (await people()) === 'Priya' && (await bar()) === '' && (await count('input.search')) === 1 && (await note()) === 'Enter opens the chat, or add someone for a group');
  await type('priya');
  await expect('found again', async () => (await text('.list .row.focused')).startsWith('Priya Raman'));
  await press('Enter');
  await expect('nobody is in a group twice', async () => (await people()) === 'Priya' && (await note()) === 'Priya Raman is already in it');
  await press('ControlOrMeta+a', 'Backspace');
  await type('kenji mori');
  await expect('someone on another platform is found', async () => (await text('.list .row.focused')).startsWith('Kenji Mori'));
  await press('Enter');
  await expect('someone on no platform the others are on is refused, with why', async () => (await people()) === 'Priya' && (await note()) === 'Kenji Mori is on no platform the others are all on');
  await press('ControlOrMeta+a', 'Backspace');
  await type('climbing');
  await expect('a group is found', async () => (await text('.list .row.focused')).startsWith('Climbing crew'));
  await press('Enter');
  await expect('a group is not put in a group', async () => (await people()) === 'Priya' && (await note()) === 'a group is made of people, not of groups');
  await press('ControlOrMeta+a', 'Backspace');
  await type('tobias');
  await expect('a third is found', async () => (await text('.list .row.focused')).startsWith('Tobias Renner'));
  await press('Enter');
  await press('Backspace');
  await expect('Backspace at the start takes the last one out', async () => (await people()) === 'Priya');
  await type('mara lind');
  await expect('another is found', async () => (await text('.list .row.focused')).startsWith('Mara Lindqvist'));
  await press('Enter');
  await expect('two chosen: the bar says Enter makes the group', async () => (await people()) === 'Priya|Mara' && (await note()) === 'Enter makes the group');
  await shot('group-gathering');
  await press('Enter');
  await expect('Enter on the empty bar: the group is on screen, a draft, with the caret in its message box', async () =>
    (await count('input.search')) === 0 &&
    (await focused()) === 'TEXTAREA' &&
    (await text('.head .who')) === 'Priya and MaraWhatsApp · new group, made when you send' &&
    (await text('.row.focused .name')) === 'Priya and Mara' &&
    (await text('.row.focused .under')).startsWith('New group · WhatsApp'),
  );
  await expect('nothing has been asked of core yet', async () => (await sent('POST')).length === postsBefore);
  await shot('group-draft');
  await type('dinner friday?');
  await press('Enter');
  await expect('the first message makes the group, in one request: who is in it, and the words', async () => {
    const made = (await sent('POST')).slice(postsBefore) as Array<{ with?: Array<{ chatId: string }>; text?: string }>;
    return made.length === 1 && made[0]!.with?.length === 2 && made[0]!.with.every((m) => typeof m.chatId === 'string') && made[0]!.text === 'dinner friday?';
  });
  await expect('the group takes the draft\'s place: one row, its message in it, the caret still in the message box', async () =>
    (await focused()) === 'TEXTAREA' &&
    (await text('.head .who')) === 'Priya and MaraWhatsApp · Priya and Mara' &&
    (await text('.row.focused .under')).startsWith('You: dinner friday?') &&
    (await thread()).includes('dinner friday?') &&
    (await page.evaluate(() => [...document.querySelectorAll('.list .row .name')].filter((n) => n.textContent === 'Priya and Mara').length)) === 1,
  );
  await shot('group-made');
  await press('Escape', 'n');
  await type('priya raman');
  await expect('found once more', async () => (await text('.list .row.focused')).startsWith('Priya Raman'));
  await press('Enter');
  await type('mara lind');
  await expect('and the other', async () => (await text('.list .row.focused')).startsWith('Mara Lindqvist'));
  await press('Enter', 'Enter');
  await expect('a second draft is on screen', async () => (await text('.row.focused .under')).startsWith('New group'));
  await press('Escape', 'j');
  await expect('a draft left with nothing written in it is gone', async () => (await page.evaluate(() => [...document.querySelectorAll('.list .row .under')].filter((u) => u.textContent!.startsWith('New group')).length)) === 0);
  // One person there is a chat with: n is a way to their chat, the caret in the message box.
  const postsAfterGroup = (await sent('POST')).length;
  await press('n');
  await type('priya raman');
  await expect('someone there is a chat with is found', async () => (await text('.list .row.focused')).startsWith('Priya Raman'));
  await press('Enter', 'Enter');
  await expect('one person chosen, Enter: their chat, the caret in its message box, nothing made', async () =>
    (await count('input.search')) === 0 && (await focused()) === 'TEXTAREA' && (await text('.head .who')).startsWith('Priya Raman') && (await sent('POST')).length === postsAfterGroup,
  );
  // Someone there is no chat with yet: found after the chats, on each platform they are on.
  const noChatYet = (): Promise<string[]> =>
    page.evaluate(() => [...document.querySelectorAll('.list .row')].filter((r) => r.querySelector('.under')?.textContent?.startsWith('No chat yet')).map((r) => r.querySelector('.under')!.textContent!));
  await press('Escape', 'n');
  await type('zofia');
  await expect('someone there is no chat with is found, once for each platform they are on, each saying how they are reached there', async () => {
    const found = await noChatYet();
    return found.length === 2 && found[0]!.startsWith('No chat yet · Signal · +1 415 555 0142') && found[1]!.startsWith('No chat yet · WhatsApp · +1 415 555 0142');
  });
  await expect('the first of them is focused, and shown: nothing said, and how the chat comes to be', async () =>
    (await text('.list .row.focused')).startsWith('Zofia Kellerman') && (await text('.head .who')) === 'Zofia Kellerman+1 415 555 0142 · no chat yet, made when you send',
  );
  await shot('newchat-found');
  await press('Enter');
  await expect('Enter chooses them like anyone', async () => (await people()) === 'Zofia' && (await note()) === 'Enter opens the chat, or add someone for a group');
  await press('Enter');
  await expect('Enter on the empty bar: a draft of the chat, in the list, the caret in its message box', async () =>
    (await count('input.search')) === 0 &&
    (await focused()) === 'TEXTAREA' &&
    (await text('.head .who')) === 'Zofia Kellerman+1 415 555 0142 · no chat yet, made when you send' &&
    (await text('.row.focused .name')).startsWith('Zofia Kellerman') &&
    (await text('.row.focused .under')).startsWith('No chat yet · Signal'),
  );
  await expect('the one not chosen is gone, and nothing has been asked of core', async () => (await noChatYet()).length === 1 && (await sent('POST')).length === postsAfterGroup);
  await shot('newchat-draft');
  await type('hello zofia');
  await press('Enter');
  await expect('the first message makes the chat, in one request: who, as the platform knows them, and the words', async () => {
    const made = (await sent('POST')).slice(postsAfterGroup) as Array<{ with?: Array<{ account?: string; id?: string }>; text?: string }>;
    return made.length === 1 && JSON.stringify(made[0]!.with) === '[{"account":"signal","id":"@zofia.kellerman:signal"}]' && made[0]!.text === 'hello zofia';
  });
  await expect('the chat takes the draft\'s place: one row, its message in it, the caret still in the message box', async () =>
    (await focused()) === 'TEXTAREA' &&
    (await text('.head .who')) === 'Zofia Kellerman+1 415 555 0142' &&
    (await text('.row.focused .under')).startsWith('You: hello zofia') &&
    (await noChatYet()).length === 0 &&
    (await page.evaluate(() => [...document.querySelectorAll('.list .row .name')].filter((n) => n.textContent!.startsWith('Zofia Kellerman')).length)) === 1,
  );
  await shot('newchat-made');
  await press('Escape', 'n');
  await type('zofia');
  await expect('found again: the chat there now is, and the platform there is still none on', async () => {
    const found = await noChatYet();
    return found.length === 1 && found[0]!.startsWith('No chat yet · WhatsApp') && (await text('.list .row.focused .under')).startsWith('You: hello zofia');
  });
  await press('Escape');
  await expect('Esc: those found and not chosen are no chats at all', async () => (await count('input.search')) === 0 && (await noChatYet()).length === 0);
  // A group with someone there is no chat with.
  const postsAfterChat = (await sent('POST')).length;
  await press('n');
  await type('priyanka');
  await expect('a stranger is found', async () => (await text('.list .row.focused')).startsWith('Priyanka Nair') && (await noChatYet()).length === 1);
  await press('Enter');
  await type('mara lind');
  await expect('and someone known', async () => (await text('.list .row.focused')).startsWith('Mara Lindqvist'));
  await press('Enter', 'Enter');
  await expect('a draft group with both', async () => (await text('.head .who')) === 'Priyanka and MaraWhatsApp · new group, made when you send' && (await noChatYet()).length === 0);
  await type('welcome');
  await press('Enter');
  await expect('made in one request: the stranger as the platform knows them, the other by their chat', async () => {
    const made = (await sent('POST')).slice(postsAfterChat) as Array<{ with?: Array<{ account?: string; id?: string; chatId?: string }> }>;
    return made.length === 1 && made[0]!.with?.length === 2 && made[0]!.with[0]!.id === '@priyanka.nair:whatsapp' && typeof made[0]!.with[1]!.chatId === 'string';
  });
  await expect('the group is there', async () => (await text('.head .who')) === 'Priyanka and MaraWhatsApp · Priyanka and Mara' && (await thread()).includes('welcome'));
  // Dry mode: a chat cannot be made, and says so before and after.
  await press('Escape', '/');
  await type('>dry');
  await press('Enter');
  await expect('dry again', async () => (await status()).includes('dry'));
  await press('n');
  await type('quintana');
  await expect('found in dry mode too: looking is only reading', async () => (await noChatYet()).length === 1);
  await press('Enter', 'Enter');
  await expect('the draft says a chat is made in live mode', async () => (await text('.head .who')) === 'Tomás Quintana@tomasq · no chat yet, made when you send in live mode');
  await type('hola');
  await press('Enter');
  await expect('sent in dry mode: not made, said why, and the words are back in the message box', async () =>
    (await page.evaluate(() => document.body.textContent!.includes('the chat was not made: a new chat is made in live mode only'))) && (await box()) === 'hola' && (await noChatYet()).length === 1,
  );
  await shot('newchat-dry');
  await press('ControlOrMeta+a', 'Backspace', 'Escape', 'j');
  await expect('emptied and left, the draft is gone', async () => (await noChatYet()).length === 0);
  await page.click('.finder .compose');
  await expect('the compose button at the end of the search field does what n does', async () =>
    (await page.evaluate(() => document.querySelector<HTMLInputElement>('input.search')?.placeholder)) === 'New chat with…' && (await focused()) === 'INPUT' && (await count('.finder .compose')) === 0,
  );
  await press('Escape');
  await expect('and is back when search closes', async () => (await count('.finder .compose')) === 1);
  await press('n', 'Escape');
  await expect('Esc calls a new chat off', async () => (await count('input.search')) === 0 && (await focused()) === 'BODY');
  await press('/');
  await expect('and search is just search again', async () => (await page.evaluate(() => document.querySelector<HTMLInputElement>('input.search')?.placeholder)) === 'Search');
  await press('Escape');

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
// Chrome where Linux has it, or where macOS does.
const chrome = ['/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((path) => existsSync(path));
if (!chrome) throw new Error('Google Chrome is not installed where shots.ts looks for it');
const browser = await chromium.launch({ executablePath: chrome });

for (const colorScheme of one ? THEMES.slice(0, 1) : THEMES) {
  for (const viewport of one ? SIZES.slice(0, 1) : SIZES) {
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
