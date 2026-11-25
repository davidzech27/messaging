/**
 * What "matches" means in search, for core and for the UI alike (the UI uses it
 * to mark what matched). Forgiving of typing, not of meaning:
 *
 *  - Case and accents do not count.
 *  - The query is split into words; every word must match some word of the text.
 *  - A query word matches a text word when it is that word, starts it, or is
 *    inside it; or, for longer query words, when it is a typo away from it (or
 *    from its beginning) or its letters appear in it in order.
 *  - With `initials`, a query word may also be the first letters of the text's
 *    words in order ("ml" for "Mara Lindqvist"). For names.
 *
 * Better matches score higher; the score is only for ranking.
 */

export interface FuzzyMatch {
  score: number;
  /** What matched, as [start, end) offsets into the text given; in order, not overlapping. */
  ranges: Array<[number, number]>;
}

/** A query, prepared once to be matched against many texts. */
export interface FuzzyQuery {
  words: string[];
  /** The whole query, folded: used when it has no letters or digits at all (an emoji). */
  raw: string;
}

/** A query word this long may be one typo away; this long, two. */
const ONE_TYPO = 5;
const TWO_TYPOS = 9;
/** A query word this long may match as letters in order inside a word. */
const IN_ORDER = 3;

const SCORE = { same: 100, starts: 80, initials: 55, inside: 50, typo: 40, inOrder: 20 } as const;

const ASCII = /^[\x00-\x7f]*$/;
const MARKS = /\p{M}+/gu;

interface Folded {
  text: string;
  /** For each folded character, the offset of the character it came from; null when nothing moved. */
  at: number[] | null;
}

function fold(s: string): Folded {
  if (ASCII.test(s)) return { text: s.toLowerCase(), at: null };
  let text = '';
  const at: number[] = [];
  for (let i = 0; i < s.length; ) {
    const ch = String.fromCodePoint(s.codePointAt(i) as number);
    const folded = ch.normalize('NFKD').replace(MARKS, '').toLowerCase();
    for (let k = 0; k < folded.length; k++) at.push(i);
    text += folded;
    i += ch.length;
  }
  at.push(s.length);
  return { text, at };
}

function wordsOf(folded: string): Array<{ word: string; start: number }> {
  const out: Array<{ word: string; start: number }> = [];
  const re = /[\p{L}\p{N}]+/gu;
  for (let m = re.exec(folded); m !== null; m = re.exec(folded)) out.push({ word: m[0], start: m.index });
  return out;
}

export function fuzzyQuery(query: string): FuzzyQuery {
  const { text } = fold(query.trim());
  return { words: wordsOf(text).map((w) => w.word), raw: text };
}

/**
 * How many edits (insert, delete, change, swap two neighbours) turn `a` into `b`,
 * or more than `max` (any such number) once that is certain.
 */
function edits(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let before: number[] = [];
  let row: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    let least = i;
    for (let j = 1; j <= b.length; j++) {
      let d = Math.min((row[j] as number) + 1, (next[j - 1] as number) + 1, (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, (before[j - 2] as number) + 1);
      next.push(d);
      if (d < least) least = d;
    }
    if (least > max) return max + 1;
    before = row;
    row = next;
  }
  return row[b.length] as number;
}

function inOrder(q: string, w: string): boolean {
  let i = 0;
  for (let j = 0; j < w.length && i < q.length; j++) if (w[j] === q[i]) i++;
  return i === q.length;
}

/** How well query word `q` matches text word `w`: [score, start, end) within `w`, or null. */
function rate(q: string, w: string): [number, number, number] | null {
  if (w === q) return [SCORE.same, 0, w.length];
  if (w.startsWith(q)) return [SCORE.starts, 0, q.length];
  if (q.length >= 2) {
    const i = w.indexOf(q);
    if (i > 0) return [SCORE.inside, i, i + q.length];
  }
  // The rest is guesswork, and a guess that gets the first letter wrong is rarely right.
  if (q.length < IN_ORDER || w[0] !== q[0]) return null;
  if (q.length >= ONE_TYPO) {
    const max = q.length >= TWO_TYPOS ? 2 : 1;
    // Against the whole word, and against its beginning (the word may still be being typed).
    const whole = edits(q, w, max);
    if (whole <= max) return [SCORE.typo - 10 * whole, 0, w.length];
    if (w.length > q.length) {
      const head = edits(q, w.slice(0, q.length), max);
      if (head <= max) return [SCORE.typo - 10 * head - 5, 0, q.length];
    }
  }
  if (w.length <= q.length * 2 + 2 && inOrder(q, w)) return [SCORE.inOrder, 0, w.length];
  return null;
}

/** The match of `query` in `text`, or null when some word of the query matches nothing. */
export function fuzzyMatch(query: string | FuzzyQuery, text: string, options: { initials?: boolean } = {}): FuzzyMatch | null {
  const q = typeof query === 'string' ? fuzzyQuery(query) : query;
  if (q.raw === '') return null;
  const folded = fold(text);
  const original = (i: number): number => (folded.at ? (folded.at[i] as number) : i);
  if (q.words.length === 0) {
    const i = folded.text.indexOf(q.raw);
    return i < 0 ? null : { score: SCORE.inside, ranges: [[original(i), original(i + q.raw.length)]] };
  }
  const words = wordsOf(folded.text);
  const firsts = options.initials ? words.map((w) => w.word[0]).join('') : '';
  let score = 0;
  const found: Array<[number, number]> = [];
  for (const qw of q.words) {
    // Every word that matches as well as the best one does is marked: all the places a word occurs.
    let best: { score: number; ranges: Array<[number, number]> } | null = null;
    for (const w of words) {
      const r = rate(qw, w.word);
      if (!r || (best !== null && r[0] < best.score)) continue;
      const range: [number, number] = [w.start + r[1], w.start + r[2]];
      if (best === null || r[0] > best.score) best = { score: r[0], ranges: [range] };
      else best.ranges.push(range);
    }
    if (qw.length >= 2 && (best === null || best.score < SCORE.initials)) {
      const i = firsts.indexOf(qw);
      if (i >= 0) {
        best = {
          // Initials from the first word on are what one means by them.
          score: SCORE.initials + (i === 0 ? 5 : 0),
          ranges: words.slice(i, i + qw.length).map((w) => [w.start, w.start + 1] as [number, number]),
        };
      }
    }
    if (best === null) return null;
    score += best.score;
    found.push(...best.ranges);
  }
  found.sort((a, b) => a[0] - b[0]);
  const ranges: Array<[number, number]> = [];
  for (const [start, end] of found) {
    const last = ranges[ranges.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return { score, ranges: ranges.map(([start, end]) => [original(start), original(end)]) };
}
