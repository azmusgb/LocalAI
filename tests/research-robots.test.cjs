'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRobots, isAllowed, crawlDelayFor, readRobots, TOKEN } = require('../app/research/robots');

const UA = 'LocalAI-feed-reader';
const ok = (text, path, ua = UA) => isAllowed(parseRobots(text), ua, path);

test('our token is the product token of the fetcher\'s user agent', () => {
  assert.equal(TOKEN, UA);
});
test('allowed and disallowed', () => {
  const t = 'User-agent: *\nDisallow: /private/\n';
  assert.equal(ok(t, '/blog/post'), true);
  assert.equal(ok(t, '/private/x'), false);
  assert.equal(ok(t, '/private'), true); // the rule ends with a slash
  assert.equal(ok('User-agent: *\nDisallow: /\n', '/anything?x=1'), false);
});
test('the longest match wins, and Allow wins a tie', () => {
  const t = 'User-agent: *\nDisallow: /a/\nAllow: /a/public/\nDisallow: /a/public/secret\n';
  assert.equal(ok(t, '/a/x'), false);
  assert.equal(ok(t, '/a/public/x'), true);
  assert.equal(ok(t, '/a/public/secret/y'), false);
  assert.equal(ok('User-agent: *\nDisallow: /page\nAllow: /page\n', '/page'), true);
  assert.equal(ok('User-agent: *\nAllow: /page\nDisallow: /page\n', '/page'), true);
});
test('* matches any run and $ anchors the end', () => {
  const t = 'User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*/x\nDisallow: /exact$\nDisallow: /*?print=\n';
  assert.equal(ok(t, '/docs/a.pdf'), false);
  assert.equal(ok(t, '/docs/a.pdf?x=1'), true);
  assert.equal(ok(t, '/docs/a.pdfx'), true);
  assert.equal(ok(t, '/tmp123/x/y'), false);
  assert.equal(ok(t, '/tmp/y'), true);
  assert.equal(ok(t, '/exact'), false);
  assert.equal(ok(t, '/exact/more'), true);
  assert.equal(ok(t, '/post?print=1'), false);
  assert.equal(ok('User-agent: *\nDisallow: /a*b$\n', '/ab'), false);
  assert.equal(ok('User-agent: *\nDisallow: /a*bb$\n', '/ab'), true); // the two parts may not overlap
  assert.equal(ok('User-agent: *\nDisallow: *\n', '/x'), false);
});
test('our token\'s group is used instead of *, compared without case', () => {
  const t = 'User-agent: *\nDisallow: /\n\nUser-agent: localai-FEED-reader\nDisallow: /only-this/\n';
  assert.equal(ok(t, '/blog'), true);
  assert.equal(ok(t, '/only-this/x'), false);
  assert.equal(ok(t, '/blog', 'SomeOtherBot'), false);
  // Another crawler's group is not ours, and a longer name that starts with ours is not ours either.
  const other = 'User-agent: Googlebot\nDisallow: /\n\nUser-agent: LocalAI-feed-reader-beta\nDisallow: /\n';
  assert.equal(ok(other, '/blog'), true);
});
test('several User-agent lines share one group, and a group written twice is merged', () => {
  const t = 'User-agent: a\nUser-agent: LocalAI-feed-reader\nDisallow: /one\n\nUser-agent: LocalAI-feed-reader\nDisallow: /two\n';
  assert.equal(ok(t, '/one'), false); assert.equal(ok(t, '/two'), false); assert.equal(ok(t, '/three'), true);
});
test('an empty Disallow, no matching group, no groups and rules before any group all allow', () => {
  assert.equal(ok('User-agent: *\nDisallow:\n', '/x'), true);
  assert.equal(ok('User-agent: Googlebot\nDisallow: /\n', '/x'), true);
  assert.equal(ok('', '/x'), true);
  assert.equal(ok('Disallow: /\nSitemap: https://example.com/s.xml\n', '/x'), true);
  assert.equal(isAllowed(parseRobots(''), UA, undefined), true);
});
test('no rules object is never "allowed"', () => {
  for (const rules of [undefined, null, false, 0, '', 'User-agent: *\nAllow: /', [], {}, { groups: null }, { groups: 'x' }, { state: 'none' }, { state: 'unreadable' }]) assert.equal(isAllowed(rules, UA, '/x'), false, JSON.stringify(rules));
  for (const text of [undefined, null, 7, {}, ['User-agent: *']]) { assert.equal(parseRobots(text), null); assert.equal(isAllowed(parseRobots(text), UA, '/x'), false); }
  assert.equal(crawlDelayFor(null, UA), null);
});
test('a group that names our product token with a version is ours', () => {
  const t = 'User-agent: LocalAI-feed-reader/1\nDisallow: /\n\nUser-agent: *\nAllow: /\n';
  assert.equal(ok(t, '/blog'), false);
  assert.equal(ok(t, '/blog', 'SomeOtherBot'), true);
  assert.equal(ok('User-agent: localai-feed-reader/2.0 (+https://example.com)\nDisallow: /x\n\nUser-agent: *\nDisallow: /\n', '/blog'), true);
  assert.equal(ok('User-agent: LocalAI-feed-reader/1\nCrawl-delay: 7\n', '/blog'), true);
  assert.equal(crawlDelayFor(parseRobots('User-agent: LocalAI-feed-reader/1\nCrawl-delay: 7\n\nUser-agent: *\nCrawl-delay: 1\n'), UA), 7);
  assert.equal(ok('User-agent: LocalAI-feed-reader-beta/1\nDisallow: /\n', '/blog'), true); // another product
});
test('a rule written raw matches the path as a URL writes it (RFC 9309 2.2.2)', () => {
  const cases = [['/caf\u00E9', '/caf%C3%A9/x'], ['/a b', '/a%20b/x'], ['/a"b', '/a%22b/x'], ['/a{b', '/a%7Bb/x'], ['/caf%C3%A9', '/caf%C3%A9/x'], ['/caf%c3%a9', '/caf%C3%A9/x'],
    ['/a^b|c', '/a%5Eb|c'], ['/\u65E5\u672C/*.html$', '/%E6%97%A5%E6%9C%AC/a.html'], ['/\uD83D\uDE00', '/%F0%9F%98%80']];
  for (const [rule, path] of cases) {
    assert.equal(ok(`User-agent: *\nDisallow: ${rule}\n`, path), false, rule);
    // And as Node's own URL parser writes that path, which is what the fetcher sends.
    if (!/[*$]/.test(rule)) assert.equal(ok(`User-agent: *\nDisallow: ${rule}\n`, new URL('https://example.com' + rule + '/x').pathname), false, rule);
    assert.equal(ok(`User-agent: *\nDisallow: /\nAllow: ${rule}\n`, path), true, rule);
  }
  // The path may arrive raw too, and what a rule escapes stays distinct from the character itself where that matters.
  assert.equal(ok('User-agent: *\nDisallow: /caf%C3%A9\n', '/caf\u00E9/x'), false);
  assert.equal(ok('User-agent: *\nDisallow: /a%2Fb\n', '/a/b'), true);
  assert.equal(ok('User-agent: *\nDisallow: /a%3Fb\n', '/a?b'), true);
  assert.equal(ok('User-agent: *\nDisallow: /caf\u00E9\n', '/cafe/x'), true);
  assert.equal(ok('User-agent: *\nDisallow: /100%\n', '/100%/x'), false); // a % that starts no escape is itself
});
test('Crawl-delay is read for the chosen group', () => {
  const t = 'User-agent: *\nCrawl-delay: 10\nDisallow: /x\n\nUser-agent: LocalAI-feed-reader\nCrawl-delay: 2.5\n';
  const rules = parseRobots(t);
  assert.equal(crawlDelayFor(rules, UA), 2.5);
  assert.equal(crawlDelayFor(rules, 'Other'), 10);
  assert.equal(crawlDelayFor(parseRobots('User-agent: *\nDisallow: /x\n'), UA), null);
  assert.equal(crawlDelayFor(parseRobots('User-agent: *\nCrawl-delay: soon\nCrawl-delay: -1\nCrawl-delay: 1e9\n'), UA), null);
  assert.equal(isAllowed(rules, UA, '/x'), true); // our group has no rule for /x
});
test('CRLF, comments, blank lines, case and a BOM', () => {
  const t = '\uFEFF# robots for example\r\nUSER-AGENT : *   # everyone\r\n\r\ndisallow: /private/ # keep out\r\n  Allow:/private/ok\r\n';
  assert.equal(ok(t, '/private/x'), false);
  assert.equal(ok(t, '/private/ok'), true);
  assert.equal(ok('User-agent: *\rDisallow: /old-mac\r', '/old-mac'), false);
});
test('percent-escapes compare the same however they are written', () => {
  const t = 'User-agent: *\nDisallow: /a%2fb\nDisallow: /%7Euser/\n';
  assert.equal(ok(t, '/a%2Fb'), false);
  assert.equal(ok(t, '/~user/x'), false);
  assert.equal(ok(t, '/a/b'), true);
});
test('parsing never throws and is bounded', () => {
  for (const v of [null, 7, {}, '\u0000\u0001', '<html>', 'x'.repeat(100000), ':::\n:\n', 'User-agent\nDisallow']) assert.doesNotThrow(() => isAllowed(parseRobots(v), UA, '/x'));
  const big = 'User-agent: *\n' + 'Disallow: /' + '*a'.repeat(2000) + '\n';
  const started = Date.now();
  assert.equal(ok(big, '/' + 'a'.repeat(50000) + 'b'), false);
  assert.ok(Date.now() - started < 2000);
});

// readRobots: three states that are never mixed.
const fetcherOf = result => { const calls = []; return { calls, fetchText: async (url, o) => { calls.push({ url, o }); if (result instanceof Error) throw result; return result; } }; };
const body = text => ({ ok: true, status: 200, body: text, etag: '', lastModified: '', finalUrl: 'https://example.com/robots.txt', bytes: text.length });

test('readRobots asks for the host\'s robots.txt with the robots kind and the host as the only allowed host', async () => {
  const f = fetcherOf(body('User-agent: *\nDisallow: /private/\nCrawl-delay: 3\n'));
  const r = await readRobots(f, 'example.com');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://example.com/robots.txt');
  assert.equal(f.calls[0].o.kind, 'robots'); assert.deepEqual(f.calls[0].o.allowHosts, ['example.com']);
  assert.equal(r.state, 'rules'); assert.equal(r.crawlDelay, 3);
  assert.equal(isAllowed(r.rules, TOKEN, '/private/x'), false);
  assert.equal(isAllowed(r.rules, TOKEN, '/blog'), true);
});
test('readRobots: 404 is none', async () => {
  assert.deepEqual(await readRobots(fetcherOf({ ok: false, reason: 'server answered 404', code: 'http_status', status: 404 }), 'example.com'), { state: 'none' });
});
test('readRobots: a timeout, a 500, a 403, a refused host and a status-less failure are unreadable, never none or rules', async () => {
  const cases = [
    [{ ok: false, reason: 'no complete answer within 20000 ms', code: 'timeout' }, 'timeout'],
    [{ ok: false, reason: 'server answered 500', code: 'http_status', status: 500 }, 'http_status'],
    [{ ok: false, reason: 'server answered 403', code: 'http_status', status: 403 }, 'http_status'],
    [{ ok: false, reason: 'server answered 404', code: 'http_status' }, 'http_status'], // no status: not proven to be a 404
    [{ ok: false, reason: 'host is not on the allow list', code: 'host_not_allowed' }, 'host_not_allowed'],
    [{ ok: false, reason: 'not a plain text content type', code: 'bad_content_type' }, 'bad_content_type'],
    [{ ok: false }, 'fetch_failed'],
    [{ ok: true, status: 304, notModified: true, finalUrl: 'https://example.com/robots.txt' }, 'no_body'],
    [{ ok: true, status: 200 }, 'no_body'],
    [null, 'internal'],
    [new Error('boom'), 'internal'],
  ];
  for (const [result, code] of cases) {
    const r = await readRobots(fetcherOf(result), 'example.com');
    assert.equal(r.state, 'unreadable', code); assert.equal(r.code, code); assert.ok(r.reason);
    assert.equal(r.rules, undefined);
  }
});
test('readRobots: a body that is not robots.txt text is unreadable', async () => {
  const bad = ['<!doctype html><html><body>Not found</body></html>', '  <html>\nUser-agent: *\nDisallow:\n</html>', '\uFEFF<?xml version="1.0"?><x/>',
    'Sitemap: gone\nplease go away', 'Sitemap: https://example.com/s.xml\nSitemap: https://example.com/t.xml\nSitemap: https://example.com/u.xml\nsorry, we are closed',
    'Crawl-delay: 5\nHost: example.com\n???\n', 'PK\u0003\u0004\u0000\u0000binary', '\uFFFD\uFFFD\uFFFDJFIF', 'Welcome to our site.\nNothing to see here.', '{"error": "not found"}\nmore\nlines here\n', 'Page: one\nTitle: two\n'];
  for (const text of bad) {
    const r = await readRobots(fetcherOf(body(text)), 'example.com');
    assert.deepEqual(r, { state: 'unreadable', reason: 'the answer is not robots.txt text', code: 'robots_unparsable' }, text);
  }
});
test('readRobots: an empty file, comments only, and a file with a few stray lines are rules', async () => {
  for (const text of ['', '\n\n', '# nothing here\n', 'Sitemap: https://example.com/sitemap.xml\n', 'Sitemap: https://example.com/s.xml\nHost: example.com\n', 'User-agent: *\nDisallow: /x\nContent-Signal: search=yes\nstray line\n']) {
    const r = await readRobots(fetcherOf(body(text)), 'example.com');
    assert.equal(r.state, 'rules', JSON.stringify(text)); assert.equal(r.crawlDelay, null);
  }
});
test('readRobots needs a fetcher and a host', async () => {
  await assert.rejects(() => readRobots(null, 'example.com'), TypeError);
  const f = fetcherOf(body(''));
  assert.equal((await readRobots(f, '')).state, 'unreadable'); assert.equal(f.calls.length, 0);
});
