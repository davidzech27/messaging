import { afterEach, describe, expect, test } from 'bun:test';
import { decodeEntities, isPlain, parseRich, plainOf, plainText } from '../src/project/rich.ts';
import { ME, makeRig, msgPath, stopAll, waitFor } from './helpers.ts';

afterEach(stopAll);

const blocks = (html: string) => parseRich(html, (i) => `/emoji/${i}`).blocks;

describe('Beeper\'s text is an HTML fragment: reading it', () => {
  test('entities are what they stand for, once; an unknown one is left as written', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#x27; &nbsp;')).toBe('a & b <c> "d" \'e\'  ');
    expect(decodeEntities('&amp;lt; &bogus; &#0; &#xD800; & alone')).toBe('&lt; &bogus; &#0; &#xD800; & alone');
    expect(plainText('Tom &amp; Jerry said &quot;hi&quot;')).toBe('Tom & Jerry said "hi"');
    expect(plainText(null)).toBe('');
  });

  test('a message with no formatting is one plain paragraph, and says so', () => {
    const b = blocks('just words &amp; more\nsecond line');
    expect(b).toEqual([{ kind: 'para', runs: [{ text: 'just words & more\nsecond line' }] }]);
    expect(isPlain(b)).toBe(true);
    expect(isPlain(blocks('one<br>two'))).toBe(true);
    expect(isPlain(blocks('<p>one</p>'))).toBe(true);
    expect(isPlain(blocks('<p>one</p><p>two</p>'))).toBe(false);
    expect(isPlain(blocks('a <strong>b</strong>'))).toBe(false);
    expect(isPlain([])).toBe(true);
  });

  test('marks nest and adjacent text of one style is one run', () => {
    expect(blocks('a <strong>b <em>c</em></strong> <del>d</del> <code>e</code> <sup>f</sup>')).toEqual([
      {
        kind: 'para',
        runs: [
          { text: 'a ' },
          { text: 'b ', bold: true },
          { text: 'c', bold: true, italic: true },
          { text: ' ' },
          { text: 'd', strike: true },
          { text: ' ' },
          { text: 'e', code: true },
          { text: ' ' },
          { text: 'f', small: true },
        ],
      },
    ]);
  });

  test('a link keeps its words and its address; only http(s) is ever a link; a matrix.to link to a person is their name', () => {
    expect(blocks('see <a href="https://example.com/a?b=1&amp;c=2" rel="noopener" target="_blank">the <strong>doc</strong></a> now')).toEqual([
      {
        kind: 'para',
        runs: [
          { text: 'see ' },
          { text: 'the ', href: 'https://example.com/a?b=1&c=2' },
          { text: 'doc', bold: true, href: 'https://example.com/a?b=1&c=2' },
          { text: ' now' },
        ],
      },
    ]);
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '/relative', '', 'mxc://x/y']) {
      expect(blocks(`<a href="${bad}">click</a>`)).toEqual([{ kind: 'para', runs: [{ text: 'click' }] }]);
    }
    expect(blocks('hi <a href="https://matrix.to/#/@slackgo_u1:beeper.local">Ada Hale</a>!')).toEqual([
      { kind: 'para', runs: [{ text: 'hi ' }, { text: 'Ada Hale', mention: true }, { text: '!' }] },
    ]);
  });

  test('paragraphs, lists (numbered, nested), quotes, headings and code are blocks, in order', () => {
    const html =
      '<h2><strong>Plan</strong></h2><p>first<br>still first</p><ul><li>one</li><li><strong>two</strong><ul><li>inner</li></ul></li></ul>' +
      '<ol start="3"><li>three</li><li>four</li></ol><blockquote><p>said</p><p>again</p></blockquote><pre><code>x = 1\n  y</code></pre>';
    const b = blocks(html);
    expect(b).toEqual([
      { kind: 'heading', runs: [{ text: 'Plan', bold: true }] },
      { kind: 'para', runs: [{ text: 'first\nstill first' }] },
      { kind: 'item', ordered: false, number: 1, depth: 0, runs: [{ text: 'one' }] },
      { kind: 'item', ordered: false, number: 2, depth: 0, runs: [{ text: 'two', bold: true }] },
      { kind: 'item', ordered: false, number: 1, depth: 1, runs: [{ text: 'inner' }] },
      { kind: 'item', ordered: true, number: 3, depth: 0, runs: [{ text: 'three' }] },
      { kind: 'item', ordered: true, number: 4, depth: 0, runs: [{ text: 'four' }] },
      { kind: 'quote', runs: [{ text: 'said' }] },
      { kind: 'quote', runs: [{ text: 'again' }] },
      { kind: 'code', runs: [{ text: 'x = 1\n  y', code: true }] },
    ]);
    expect(plainOf(b)).toBe('Plan\nfirst\nstill first\n• one\n• two\n  • inner\n3. three\n4. four\nsaid\nagain\nx = 1\n  y');
  });

  test('a custom emoji is its name and a picture; any other image is only its words', () => {
    const { blocks: b, emoji } = parseRich(
      'nice <img data-mx-emoticon src="mxc://local.beeper.com/abc" alt=":parrot:" title=":parrot:" height="32"> <img src="https://evil.example/x.png" alt="pic">',
      (i) => `/emoji/${i}`,
    );
    expect(b).toEqual([{ kind: 'para', runs: [{ text: 'nice ' }, { text: ':parrot:', emoji: '/emoji/0' }, { text: ' pic' }] }]);
    expect(emoji).toEqual(['mxc://local.beeper.com/abc']);
    expect(plainOf(b)).toBe('nice :parrot: pic');
  });

  test('a link or bold written out as Markdown by a bridge is read; nothing else of Markdown is', () => {
    expect(blocks('see [the doc](https://example.com/a?b=1&amp;amp;c=2) and **sway_philly** said _hi_')).toEqual([
      {
        kind: 'para',
        runs: [
          { text: 'see ' },
          { text: 'the doc', href: 'https://example.com/a?b=1&c=2' },
          { text: ' and ' },
          { text: 'sway_philly', bold: true },
          { text: ' said _hi_' },
        ],
      },
    ]);
    expect(blocks('[x](javascript:alert(1)) [y](ftp://z) 2 ** 3 ** 4')).toEqual([{ kind: 'para', runs: [{ text: '[x](javascript:alert(1)) [y](ftp://z) 2 ** 3 ** 4' }] }]);
    expect(blocks('<code>[a](https://b.example)</code>')).toEqual([{ kind: 'para', runs: [{ text: '[a](https://b.example)', code: true }] }]);
  });

  test('nothing in the markup survives but words: scripts are dropped whole, unknown tags and attributes leave only their text, broken markup does not throw', () => {
    expect(blocks('<script>alert(1)</script>a<style>p{}</style><span onclick="x()" style="color:red">b</span><iframe src="//x">c</iframe>')).toEqual([
      { kind: 'para', runs: [{ text: 'abc' }] },
    ]);
    expect(blocks('<strong>never closed <em>or this')).toEqual([{ kind: 'para', runs: [{ text: 'never closed ', bold: true }, { text: 'or this', bold: true, italic: true }] }]);
    expect(blocks('</p></strong>stray closes<a>')).toEqual([{ kind: 'para', runs: [{ text: 'stray closes' }] }]);
    expect(blocks('<!-- hidden -->shown')).toEqual([{ kind: 'para', runs: [{ text: 'shown' }] }]);
    expect(blocks('1 &lt; 2 and <b>3 &gt; 2</b>')).toEqual([{ kind: 'para', runs: [{ text: '1 < 2 and ' }, { text: '3 > 2', bold: true }] }]);
    expect(blocks('<p>  </p><ul><li></li></ul>')).toEqual([]);
    expect(JSON.stringify(blocks('<a href="https://x.example/" onmouseover="steal()">t</a>'))).not.toContain('steal');
  });
});

describe('a message as core hands it on', () => {
  test('text is always plain; rich is there only when there is formatting; previews, replies and search use the plain text', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', 'Tom &amp; Jerry said &quot;hi&quot;');
        b.addMessage('a', '<p>read <a href="https://example.com/doc">the <strong>doc</strong></a></p><ul><li>one &amp; two</li></ul>');
      },
    });
    const [plain, rich] = await rig.thread('a');
    expect(plain).toMatchObject({ text: 'Tom & Jerry said "hi"', rich: null });
    expect(rich!.text).toBe('read the doc\n• one & two');
    expect(rich!.rich).toEqual([
      { kind: 'para', runs: [{ text: 'read ' }, { text: 'the ', href: 'https://example.com/doc' }, { text: 'doc', bold: true, href: 'https://example.com/doc' }] },
      { kind: 'item', ordered: false, number: 1, depth: 0, runs: [{ text: 'one & two' }] },
    ]);
    expect((await rig.chat('a')).preview).toMatchObject({ text: 'read the doc • one & two' });
    const found = await rig.call('GET', '/api/search?q=jerry&chat=a');
    expect(JSON.stringify(found.body)).toContain('Tom & Jerry');
    expect(JSON.stringify(found.body)).not.toContain('&amp;');
  });

  test('an edit laid over a formatted message is plain until Beeper confirms it; a deleted one has no formatting', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', 'mine in <strong>bold</strong>', { isSender: true, senderID: ME });
        b.addMessage('a', 'gone in <em>italics</em>', { isSender: true, senderID: ME, isDeleted: true });
      },
    });
    const [mine, gone] = await rig.thread('a');
    expect(mine!.rich).not.toBeNull();
    expect(gone).toMatchObject({ deleted: true, text: '', rich: null });
    const edited = await rig.call('PATCH', msgPath('a', mine!.id), { text: 'reworded & plain' });
    expect(edited.body).toMatchObject({ text: 'reworded & plain', rich: null, edited: true, history: ['mine in bold'] });
  });

  test('what was sent comes back escaped and is still recognised as the same message: one row', async () => {
    const rig = await makeRig();
    await rig.live();
    const said = 'Q&A: is 1 < 2? "yes"';
    await rig.send('a', said);
    await rig.ready();
    await waitFor('the echo', async () => (await rig.thread('a')).some((m) => m.text === said && m.delivery === 'sent'));
    expect((await rig.thread('a')).filter((m) => m.text === said)).toHaveLength(1);
  });

  test('the picture of a custom emoji is served by core, by its place in the message', async () => {
    const rig = await makeRig({
      seed: (b) => {
        b.addChat('a');
        b.addMessage('a', 'look <img data-mx-emoticon src="mxc://x/parrot" alt=":parrot:" title=":parrot:">');
      },
    });
    rig.beeper.serveAsset = async () => new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]));
    const [m] = await rig.thread('a');
    const url = m!.rich![0]!.runs[1]!.emoji!;
    expect(url).toBe(`/api/chats/a/messages/${m!.id}/emoji/0`);
    const res = await rig.http.handle(new Request(`http://127.0.0.1:4747${url}`, { headers: { host: '127.0.0.1:4747' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect((await rig.call('GET', url.replace(/0$/, '1'))).status).toBe(404);
  });
});
