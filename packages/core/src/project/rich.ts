import type { RichBlock, RichRun } from '@bxs/contract';

/**
 * Beeper gives a message's text as an HTML fragment, always: `&amp;` for `&` even in a message that
 * has no formatting, and tags for what the network formatted (links, bold, lists, quotes, people
 * named, custom emoji). Nothing of it is ever handed on as HTML. It is read here into runs of plain
 * text with a closed set of marks, and the UI draws those; a tag this does not know contributes its
 * words and nothing else.
 */

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** `&amp;` `&#39;` `&#x27;` to what they stand for; anything else is left as written. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (whole, body: string) => {
    if (body[0] !== '#') return NAMED[body.toLowerCase()] ?? whole;
    const code = body[1] === 'x' || body[1] === 'X' ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
    if (!Number.isInteger(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
    return String.fromCodePoint(code);
  });
}

type Marks = Omit<RichRun, 'text'>;

const MARK_OF: Record<string, keyof Pick<RichRun, 'bold' | 'italic' | 'strike' | 'code' | 'small'>> = {
  b: 'bold', strong: 'bold',
  i: 'italic', em: 'italic',
  s: 'strike', del: 'strike', strike: 'strike',
  code: 'code', tt: 'code',
  sup: 'small', sub: 'small', small: 'small',
};
const BLOCKS = new Set(['p', 'div', 'blockquote', 'ul', 'ol', 'li', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'tr', 'hr']);
/** Their words are not the message's. */
const DROPPED = new Set(['script', 'style', 'head', 'title', 'template', 'mx-reply']);
const VOID = new Set(['br', 'img', 'hr']);

const TOKEN = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const ATTR = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

function attrsOf(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of source.matchAll(ATTR)) out[m[1]!.toLowerCase()] ??= decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  return out;
}

/** An absolute http(s) address, or null: nothing else is ever a link. */
function webHref(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

/** Matrix names a person with a link to matrix.to; it is a name, not somewhere to go. */
const isMention = (href: string) => /^https:\/\/matrix\.to\/#\/(@|%40)/i.test(href);

const sameMarks = (a: RichRun, b: Marks) =>
  a.bold === b.bold && a.italic === b.italic && a.strike === b.strike && a.code === b.code && a.small === b.small &&
  a.href === b.href && a.mention === b.mention && a.emoji === undefined && b.emoji === undefined;

/**
 * Some of Beeper's bridges (Slack, Instagram, Discord) hand over a link or bold text as Markdown
 * written out in the words: `[the doc](https://…)`, `**name**`. Those two are read here; nothing
 * else of Markdown is.
 */
const MARKDOWN = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^\s*](?:[^*\n]*[^\s*])?)\*\*/g;

function markdownIn(run: RichRun): RichRun[] {
  if (run.href !== undefined || run.mention || run.emoji !== undefined || run.code || !/\]\(https?:|\*\*/.test(run.text)) return [run];
  const out: RichRun[] = [];
  const { text, ...marks } = run;
  let at = 0;
  for (const m of text.matchAll(MARKDOWN)) {
    if (m.index > at) out.push({ text: text.slice(at, m.index), ...marks });
    at = m.index + m[0].length;
    // An address that arrives escaped twice (`&amp;` still in it after one reading) means `&`.
    const href = m[2] === undefined ? null : webHref(decodeEntities(m[2]));
    if (m[2] !== undefined) out.push(href ? { text: decodeEntities(m[1]!), ...marks, href } : { text: m[0], ...marks });
    else out.push(...markdownIn({ text: m[3]!, ...marks, bold: true }));
  }
  if (at < text.length) out.push({ text: text.slice(at), ...marks });
  return out;
}

interface Frame {
  tag: string;
  marks: Marks;
}

export interface Rich {
  blocks: RichBlock[];
  /** The addresses of the custom emoji pictures, in the order their runs appear: run.emoji is an index into this until the caller turns it into a url. */
  emoji: string[];
}

/**
 * Reads a fragment into blocks. `emojiUrl` gives the address the picture of the n-th custom emoji
 * is served at; without it a custom emoji is only its name.
 */
export function parseRich(html: string, emojiUrl?: (index: number) => string): Rich {
  const blocks: RichBlock[] = [];
  const emoji: string[] = [];
  const stack: Frame[] = [];
  const lists: { ordered: boolean; next: number }[] = [];
  let item: { ordered: boolean; number: number; depth: number } | null = null;
  let quote = 0;
  let heading = false;
  let pre = false;
  let dropped = 0;
  /** A fragment with no block in it is the words as they were typed: nothing is trimmed from them. */
  let blocky = false;
  let runs: RichRun[] = [];

  const marks = (): Marks => stack[stack.length - 1]?.marks ?? {};

  const add = (text: string, extra: Marks = {}) => {
    if (text === '') return;
    const m = { ...marks(), ...extra };
    const last = runs[runs.length - 1];
    if (last && sameMarks(last, m)) last.text += text;
    else runs.push({ text, ...m });
  };

  const flush = () => {
    // The edges of a block are not part of what was said: `<p>\n  hello</p>` is "hello".
    while (blocky && runs[0] && runs[0].emoji === undefined && (runs[0].text = runs[0].text.replace(/^\s+/, '')) === '') runs.shift();
    for (let last = runs[runs.length - 1]; blocky && last && last.emoji === undefined && (last.text = last.text.replace(/\s+$/, '')) === ''; last = runs[runs.length - 1]) runs.pop();
    if (!pre) runs = runs.flatMap(markdownIn);
    if (runs.some((run) => run.emoji !== undefined || run.text !== '')) {
      if (item) blocks.push({ kind: 'item', ordered: item.ordered, number: item.number, depth: item.depth, runs });
      else if (pre) blocks.push({ kind: 'code', runs });
      else if (heading) blocks.push({ kind: 'heading', runs });
      else if (quote > 0) blocks.push({ kind: 'quote', runs });
      else blocks.push({ kind: 'para', runs });
    }
    runs = [];
  };

  const open = (tag: string, attrs: Record<string, string>) => {
    if (DROPPED.has(tag)) return void dropped++;
    if (dropped > 0) return;
    if (tag === 'br') return add('\n');
    if (tag === 'img') {
      const name = attrs.alt || attrs.title || '';
      const src = attrs.src ?? '';
      if ('data-mx-emoticon' in attrs && /^(mxc|localmxc):\/\//i.test(src) && name !== '') {
        emoji.push(src);
        runs.push({ text: name, ...marks(), ...(emojiUrl ? { emoji: emojiUrl(emoji.length - 1) } : {}) });
      } else add(name);
      return;
    }
    if (BLOCKS.has(tag)) {
      blocky = true;
      flush();
      if (tag === 'ul' || tag === 'ol') lists.push({ ordered: tag === 'ol', next: Number.parseInt(attrs.start ?? '', 10) || 1 });
      else if (tag === 'li') {
        const list = lists[lists.length - 1];
        item = { ordered: list?.ordered ?? false, number: list ? list.next++ : 1, depth: Math.max(0, lists.length - 1) };
      } else if (tag === 'blockquote') quote++;
      else if (tag === 'pre') pre = true;
      else if (/^h[1-6]$/.test(tag)) heading = true;
      if (VOID.has(tag)) return;
    }
    const next: Marks = { ...marks() };
    const mark = MARK_OF[tag];
    if (mark) next[mark] = true;
    if (tag === 'a') {
      const href = webHref(attrs.href);
      delete next.href;
      delete next.mention;
      if (href && isMention(href)) next.mention = true;
      else if (href) next.href = href;
    }
    stack.push({ tag, marks: next });
  };

  const close = (tag: string) => {
    if (DROPPED.has(tag)) return void (dropped = Math.max(0, dropped - 1));
    if (dropped > 0 || VOID.has(tag)) return;
    let at = stack.length - 1;
    while (at >= 0 && stack[at]!.tag !== tag) at--;
    if (BLOCKS.has(tag)) {
      flush();
      if (tag === 'ul' || tag === 'ol') lists.pop();
      else if (tag === 'li') item = null;
      else if (tag === 'blockquote') quote = Math.max(0, quote - 1);
      else if (tag === 'pre') pre = false;
      else if (/^h[1-6]$/.test(tag)) heading = false;
    }
    // A close with no open is ignored; one that skips over others closes them too, as a browser would.
    if (at >= 0) stack.length = at;
  };

  let at = 0;
  for (const m of html.matchAll(TOKEN)) {
    if (m.index > at && dropped === 0) add(decodeEntities(html.slice(at, m.index)));
    at = m.index + m[0].length;
    if (m[2] === undefined) continue; // a comment
    const tag = m[2].toLowerCase();
    if (m[1]) close(tag);
    else open(tag, attrsOf(m[3] ?? ''));
  }
  if (at < html.length && dropped === 0) add(decodeEntities(html.slice(at)));
  flush();
  return { blocks, emoji };
}

/** True when the blocks say no more than their words: one paragraph with no marks. The UI then needs only the text. */
export function isPlain(blocks: RichBlock[]): boolean {
  if (blocks.length === 0) return true;
  if (blocks.length > 1 || blocks[0]!.kind !== 'para') return false;
  return blocks[0]!.runs.every((run) => Object.keys(run).length === 1);
}

/**
 * The same message as plain text, for the row preview, search, a reply's quote and the message box
 * when it is edited: a line per block, list items marked, a custom emoji as its name.
 */
export function plainOf(blocks: RichBlock[]): string {
  return blocks
    .map((block) => {
      const words = block.runs.map((run) => run.text).join('');
      if (block.kind !== 'item') return words;
      return `${'  '.repeat(block.depth)}${block.ordered ? `${block.number}.` : '•'} ${words}`;
    })
    .join('\n');
}

/** Beeper's text as plain text. */
export function plainText(html: string | null | undefined): string {
  if (!html) return '';
  // Nearly every message: no tag at all, so only the entities need reading.
  if (!html.includes('<')) return decodeEntities(html);
  return plainOf(parseRich(html).blocks);
}
