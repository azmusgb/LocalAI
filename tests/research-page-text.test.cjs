'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pageText } = require('../app/research/page-text');
const { parseFeed } = require('../app/research/feed');

const page = body => `<!doctype html><html><head><title>Site title</title><style>body{color:red}</style></head><body>${body}</body></html>`;

test('body text comes out as plain text, with block boundaries as spaces', () => {
  assert.equal(pageText(page('<h1>Release 2.0</h1><p>Adds <code>fts5</code> support.</p><ul><li>one</li><li>two</li></ul>')), 'Release 2.0 Adds fts5 support. one two');
  assert.equal(pageText(page('<p>in<b>line</b> stays joined</p><dl><dt>term</dt><dd>meaning</dd></dl>')), 'inline stays joined term meaning');
});
test('script and style content never appear, wherever they are and however they are written', () => {
  const cases = [
    page('<p>before</p><script>alert("SECRET")</script><p>after</p>'),
    page('<p>before</p><SCRIPT type="module">const SECRET = "</p><p>";</SCRIPT ><p>after</p>'),
    page('<p>before</p><style media="x">.SECRET{}</style><p>after</p>'),
    page('<p>before</p><script>if (a < b) { SECRET() } // </scriptx>\n</script><p>after</p>'),
    page('<nav><script>var a = "</nav>"; SECRET()</script></nav><p>before after</p>'),
    page('<article><p>before</p><script>var a = "</article>"; SECRET()</script><p>after</p></article>'),
    page('<p>before</p><script>1</script-x> SECRET() </script><p>after</p>'),
    page('<p>before</p><script>1</scriptx> SECRET() </script\n><p>after</p>'),
    page('<p>before</p><style>a{}</style-x> .SECRET{} </style\t><p>after</p>'),
    page('<p>before</p><script><!--<script>x</script> SECRET() --></script><p>after</p>'),
    page('<p>before</p><script><!--<SCRIPT >x</SCRIPT > SECRET() </script><p>lost</p>--></script><p>after</p>'),
    page('<p>before</p><script><!-- SECRET() //--></script><p>after</p>'),
    page('<p>before</p><script><!--> SECRET("<script>") </script><p>after</p>'),
    page('<p>before</p><script><!-- <scriptx> SECRET() </script><p>after</p>'),
    page('<nav><script><!--<script></script> </nav> SECRET() --></script></nav><p>before after</p>'),
    page('<p>before</p><p>after</p><script><!--<script> SECRET() </script> never left'),
    page('<p>before</p><noscript><img src="SECRET.gif"><p>SECRET</p></noscript><template><p>SECRET</p></template><p>after</p>'),
    page('<p>before</p><svg viewBox="0 0 1 1"><title>SECRET</title><svg><text>SECRET</text></svg><text>SECRET</text></svg><p>after</p>'),
    page('<p>before</p><!-- SECRET <p>SECRET</p> --><p>after</p>'),
    page('<p>before</p><p>after</p><script>SECRET never closed'),
    page('<p>before</p><p>after</p><style>SECRET'),
    page('<p>before</p><p>after</p><!-- SECRET never closed'),
    page('<p>before</p><p>after</p><script SECRET'),
    page('<p>before</p>&lt;script&gt;SECRET()&lt;/script&gt;<p>after</p>'),
  ];
  for (const html of cases) {
    const text = pageText(html);
    assert.doesNotMatch(text, /SECRET|color:red/, html);
    assert.match(text, /before/, html); assert.match(text, /after/, html);
    assert.doesNotMatch(text, /<[A-Za-z/!?]/, html);
  }
});
test('nav, header, footer, aside and form are dropped with their content, nested ones too', () => {
  const html = page('<header><h1>Brand</h1><nav><a href="/">Home</a></nav></header><aside>Related <aside>deeper</aside> links</aside>'
    + '<div><p>The actual words.</p></div><form action="/s"><label>Search</label><input value="q"></form><footer>Copyright</footer>');
  assert.equal(pageText(html), 'The actual words.');
  assert.equal(pageText(page('<nav>a<nav>b</nav>c</nav><p>kept</p>')), 'kept');
  assert.equal(pageText(page('<p>kept</p></nav></footer><p>also</p>')), 'kept also'); // a stray closing tag drops nothing
});
test('an element that starts with a dropped name is not dropped', () => {
  assert.equal(pageText(page('<navigation>kept</navigation><headers>too</headers>')), 'kepttoo');
});
test('article or main is preferred over the rest of the body, and the largest one wins', () => {
  assert.equal(pageText(page('<div>Sidebar words</div><article><h1>Title</h1><p>Body of the post.</p></article><div>More chrome</div>')), 'Title Body of the post.');
  assert.equal(pageText(page('<p>chrome</p><main><p>Main words here.</p></main>')), 'Main words here.');
  assert.equal(pageText(page('<article>short</article><article>the much longer second article</article><article>mid length</article>')), 'the much longer second article');
  assert.equal(pageText(page('<main><p>intro</p><article>one</article><article>two</article></main>')), 'intro one two');
  assert.equal(pageText(page('<article>outer <article>inner</article> tail</article><p>chrome</p>')), 'outer inner tail');
  assert.equal(pageText(page('<p>chrome</p><ARTICLE class="a>b">never closed <p>to the end')), 'b">never closed to the end'); // a > inside an attribute ends the tag, as in feed text
  assert.equal(pageText(page('<article><header>byline</header><p>words</p><footer>tags</footer></article>')), 'words');
});
test('without a body tag the head is left out when it is closed', () => {
  assert.equal(pageText('<html><head><title>Site title</title></head><p>words</p></html>'), 'words');
  assert.equal(pageText('<p>just a fragment</p>'), 'just a fragment');
  assert.equal(pageText('no markup at all'), 'no markup at all');
});
test('entities are decoded once', () => {
  assert.equal(pageText(page('<p>Fish &amp; chips &#8212; &#x2019;tis &quot;good&quot;&nbsp;&mdash; caf&eacute; 5 &lt; 6 &copy;</p>')), 'Fish & chips \u2014 \u2019tis "good" \u2014 caf&eacute; 5 < 6 \u00A9');
  assert.equal(pageText(page('<p>&amp;lt;b&amp;gt; and &amp;nbsp; stay written</p>')), '&lt;b&gt; and &nbsp; stay written');
  assert.equal(pageText(page('<p>a &#0; b &#xD800; c &bogus; d &constructor; e</p>')), 'a &#0; b &#xD800; c &bogus; d &constructor; e');
});
test('whitespace and control characters collapse to single spaces', () => {
  assert.equal(pageText(page('  <p>a\n\n\tb</p>\r\n<p>   c\u0000d  </p> ')), 'a b c d');
});
test('malformed input does not throw and a lone < in prose stays', () => {
  assert.equal(pageText(page('<p>if a < b and c > d</p>')), 'if a < b and c > d');
  assert.equal(pageText(page('<p>unclosed <b>bold <i>italic<p>next')), 'unclosed bold italic next');
  const odd = ['<', '<<<<', '>', '<>', '</>', '< p>x', '<p', '<p x="', '<!', '<!-', '<!--', '<!-->', '<?php x ?>', '<![CDATA[x]]>', '</', '</p', '<a href=">">x</a>',
    '<script', '<script>', '</script>', '<style>', '<svg/>after', '<svg', '<nav>', '<nav><nav>', '<article>', '<article><article>', '</article>', '<main', '<body', '<body><body>x',
    '</head>', '<head>', '&', '&#', '&#x;', '&#99999999;', '&amp', '\uD800', '\uDFFF<p>\uD83D', '\u0000', 'İ<SCRIPT>x</SCRIPT>İ', '<article>a</article><main>'];
  for (const s of odd) assert.equal(typeof pageText(s), 'string', s);
  assert.equal(pageText('<svg/>after'), 'after');
  assert.equal(pageText('İ<SCRIPT>x</SCRIPT>İ'), 'İ İ');
  // Every pair and a few thousand pseudo-random strings built from the pieces above.
  let seed = 42; const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  for (let i = 0; i < 3000; i++) {
    let s = ''; for (let j = 0, n = 1 + next() % 6; j < n; j++) s += odd[next() % odd.length] + (next() % 3 ? '' : ' SECRETless text ');
    const out = pageText(s);
    assert.equal(typeof out, 'string'); assert.doesNotMatch(out, /<[A-Za-z/!?]/, s);
  }
});
test('empty and non-string input give an empty string', () => {
  for (const v of ['', undefined, null, 0, 42, true, {}, [], ['<p>x</p>'], Buffer.from('<p>x</p>'), Symbol('x'), () => '<p>x</p>']) assert.equal(pageText(v), '');
  assert.equal(pageText('   \n '), '');
  assert.equal(pageText(page('<script>only()</script>')), '');
});
test('work is bounded: hostile shapes at the 2 MiB limit finish quickly, and input past the limit is not read', () => {
  const MIB2 = 2097152;
  const shapes = ['<', '<a', '<a ', '<nav>', '<article>', '<svg>', '<script>', '<!--', '</nav>', '<p x="', '&amp;', '&lt;p', '<nav><script>', '<article></article>', '<a>&lt;'];
  for (const piece of shapes) {
    const s = piece.repeat(Math.ceil(MIB2 / piece.length));
    const started = Date.now();
    assert.equal(typeof pageText(s), 'string');
    assert.ok(Date.now() - started < 5000, `${JSON.stringify(piece)} took ${Date.now() - started} ms`);
  }
  const long = '<p>' + 'a'.repeat(MIB2) + 'TAIL</p>';
  assert.doesNotMatch(pageText(long), /TAIL/);
});
test('feed text is unchanged by the helpers page-text shares with feed.js', () => {
  // dt, dd and main are block tags for pages only; in feed text they still leave no space, as before.
  const rss = '<rss><channel><item><guid>1</guid><description>&lt;dl&gt;&lt;dt&gt;a&lt;/dt&gt;&lt;dd&gt;b&lt;/dd&gt;&lt;/dl&gt;&lt;p&gt;c&lt;/p&gt;&lt;p&gt;d&amp;nbsp;e&lt;/p&gt;</description></item></channel></rss>';
  assert.equal(parseFeed(rss, { baseUrl: 'https://example.com/f' }).entries[0].text, 'ab c d&nbsp;e');
});
