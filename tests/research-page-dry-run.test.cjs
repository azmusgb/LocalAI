'use strict';
// The A42 D7 dry run's core, with a fake fetcher: no network. What matters most is the exact set of URLs it asks for.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { MIN_TEXT_CHARS } = require('../app/research/reader-job');

const SCRIPT = path.join(__dirname, '../scripts/research-page-dry-run.mjs');
const load = () => import(pathToFileURL(SCRIPT).href);

const FEED = 'https://example.com/feed.xml';
const LONG = 'Plenty of words here. '.repeat(20); // 440 characters
const entry = (id, link, text = 'teaser') => `<entry><id>${id}</id><title>t</title>${link ? `<link href="${link}"/>` : ''}<summary>${text}</summary></entry>`;
const atom = (...entries) => `<feed xmlns="http://www.w3.org/2005/Atom"><title>Example</title>${entries.join('')}</feed>`;
const html = words => `<html><head><script>fetch("https://example.com/from-script")</script></head><body><nav><a href="https://example.com/nav">Nav</a></nav>`
  + `<article><p>${words}</p><a href="https://example.com/inside-page">more</a> <a href="https://elsewhere.test/out">out</a><img src="https://example.com/i.png"></article></body></html>`;
const ok = body => ({ ok: true, status: 200, body, etag: '', lastModified: '', bytes: body.length });
const failed = (code, status) => ({ ok: false, reason: code, code, ...(status ? { status } : {}) });

// routes: url -> result, or a function. An unlisted URL fails the test by answering 'unexpected'.
function fakeFetcher(routes) {
  const calls = [];
  return { calls, urls: () => calls.map(c => c.url), fetchText: async (url, o = {}) => {
    calls.push({ url, kind: o.kind || 'feed', allowHosts: o.allowHosts });
    const r = routes[url];
    if (r === undefined) return failed('unexpected');
    const result = typeof r === 'function' ? r() : r;
    return result.ok ? { finalUrl: url, ...result } : result;
  } };
}
const noSleep = () => { const waits = []; return { waits, sleep: async ms => { waits.push(ms); } }; };

test('the floor is the reader\'s own constant', async () => {
  const { dryRun } = await load();
  assert.equal(MIN_TEXT_CHARS, 200);
  const run = await dryRun([], { fetcher: fakeFetcher({}) });
  assert.equal(run.floor, MIN_TEXT_CHARS);
});

test('thin entries on the feed\'s host are fetched as pages; the exact set of requests is the feed, robots.txt and those links', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({
    [FEED]: ok(atom(
      entry('1', 'https://example.com/posts/1'),
      entry('2', 'https://example.com/posts/2', LONG),        // enough text: never page-fetched
      entry('3', 'https://elsewhere.test/posts/3'),           // another host: counted, never requested
      entry('4', '/posts/4'),                                 // relative: resolves to the feed's host
      entry('5', ''),                                         // no link
      entry('6', 'http://example.com/posts/6'),               // not https: parseFeed drops the link
      entry('7', 'https://example.com:8443/posts/7'),         // another port is another origin
      entry('8', 'https://sub.example.com/posts/8'),          // a subdomain is another host
      entry('9', 'https://example.com/posts/1'))),            // the same page again: fetched once
    'https://example.com/robots.txt': ok('User-agent: *\nDisallow: /private/\n'),
    'https://example.com/posts/1': ok(html(LONG)),
    'https://example.com/posts/4': ok(html('Too short.')),
  });
  const s = noSleep();
  const r = await dryRunSource(FEED, { fetcher: f, sleep: s.sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/posts/1', 'https://example.com/posts/4']);
  assert.deepEqual(f.calls.map(c => c.kind), ['feed', 'robots', 'page', 'page']);
  for (const c of f.calls) assert.deepEqual(c.allowHosts, ['example.com']);
  assert.deepEqual(r.feed, { state: 'ok' });
  assert.equal(r.entries, 9); assert.equal(r.thin, 8);
  assert.equal(r.thinOtherHost, 3); assert.equal(r.thinNoLink, 2); assert.equal(r.thinSameHost, 2);
  assert.deepEqual(r.robots, { state: 'rules' });
  assert.equal(r.allowedByRobots, 2); assert.equal(r.disallowedByRobots, 0);
  assert.equal(r.pagesFetched, 2); assert.deepEqual(r.pagesFailed, { count: 0, codes: {} });
  assert.equal(r.wouldGain, 1);
  assert.equal(r.lengths.max, (LONG.trim() + ' more out').length); assert.equal(r.lengths.min, 'Too short. more out'.length);
  assert.deepEqual(s.waits, [1000]); // no Crawl-delay: the default pause, between the two pages only
});

test('a page robots.txt disallows is never requested', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({
    [FEED]: ok(atom(entry('1', 'https://example.com/private/1'), entry('2', 'https://example.com/open/2'), entry('3', 'https://example.com/private/3?x=1'))),
    'https://example.com/robots.txt': ok('User-agent: *\nAllow: /\n\nUser-agent: LocalAI-feed-reader\nDisallow: /private/\n'),
    'https://example.com/open/2': ok(html(LONG)),
  });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/open/2']);
  assert.equal(r.allowedByRobots, 1); assert.equal(r.disallowedByRobots, 2); assert.equal(r.pagesFetched, 1); assert.equal(r.wouldGain, 1);
});

test('a same-host redirect into a path robots.txt disallows is refused: the target is never requested and no page is counted', async () => {
  const { dryRunSource, formatReport } = await load();
  const { createFetcher } = require('../app/research/fetcher');
  const { EventEmitter } = require('node:events');
  // The real fetcher over a fake transport, so the redirect is followed (or not) by the code that ships.
  const answers = {
    '/feed.xml': { status: 200, type: 'application/atom+xml', body: atom(entry('1', '/posts/1'), entry('2', '/posts/2'), entry('3', '/posts/3')) },
    '/robots.txt': { status: 200, type: 'text/plain', body: 'User-agent: *\nDisallow: /private/\n' },
    '/posts/1': { status: 302, location: '/private/secret' },
    '/posts/2': { status: 302, location: '/moved/2?ref=feed' },
    '/moved/2?ref=feed': { status: 200, type: 'text/html', body: html(LONG) },
    '/posts/3': { status: 302, location: '/hop' }, '/hop': { status: 302, location: 'https://example.com/private/3' },
    '/private/secret': { status: 200, type: 'text/html', body: html(LONG) }, '/private/3': { status: 200, type: 'text/html', body: html(LONG) },
  };
  const requested = [];
  const transport = (options, onResponse) => {
    requested.push(options.path);
    const a = answers[options.path] || { status: 500 };
    const req = new EventEmitter(); req.destroy = () => {}; req.end = () => setImmediate(() => {
      const res = new EventEmitter(); res.statusCode = a.status; res.headers = { ...(a.type ? { 'content-type': a.type } : {}), ...(a.location ? { location: a.location } : {}) };
      onResponse(res); if (a.body) res.emit('data', Buffer.from(a.body)); res.emit('end'); });
    return req;
  };
  const fetcher = createFetcher({ lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport });
  const r = await dryRunSource(FEED, { fetcher, sleep: noSleep().sleep });
  assert.deepEqual(requested, ['/feed.xml', '/robots.txt', '/posts/1', '/posts/2', '/moved/2?ref=feed', '/posts/3', '/hop']);
  assert.equal(r.allowedByRobots, 3);
  assert.equal(r.pagesFetched, 1); assert.equal(r.redirectDisallowed, 2);
  assert.deepEqual(r.pagesFailed, { count: 0, codes: {} });
  assert.equal(r.wouldGain, 1); assert.equal(r.lengths.min, r.lengths.max);
  assert.match(formatReport({ floor: 200, maxPages: 5, userAgentToken: 'x', sources: [r] }), /redirected to a path robots\.txt does not allow\s+2 \(not fetched\)/);
});

test('everything disallowed means no page request, and that is not "would gain 0 of some"', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({ [FEED]: ok(atom(entry('1', 'https://example.com/a'))), 'https://example.com/robots.txt': ok('User-agent: *\nDisallow: /\n') });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt']);
  assert.equal(r.allowedByRobots, 0); assert.equal(r.pagesFetched, 0); assert.equal(r.lengths, null); assert.equal(r.wouldGain, 0);
});

test('an unreadable robots.txt means zero page requests and is reported as unreadable, never as allowed or as zero', async () => {
  const { dryRunSource, formatReport, dryRun } = await load();
  for (const [robots, code] of [[failed('timeout'), 'timeout'], [failed('http_status', 500), 'http_status'], [ok('<html><body>Not found</body></html>'), 'robots_unparsable'], [failed('bad_content_type'), 'bad_content_type']]) {
    const routes = { [FEED]: ok(atom(entry('1', 'https://example.com/a'), entry('2', 'https://example.com/b'))), 'https://example.com/robots.txt': robots };
    const f = fakeFetcher(routes);
    const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
    assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt'], code);
    assert.equal(r.robots.state, 'unreadable'); assert.equal(r.robots.code, code);
    assert.equal(r.allowedByRobots, null); assert.equal(r.disallowedByRobots, null);
    assert.equal(r.pagesFetched, 0); assert.equal(r.lengths, null); assert.equal(r.wouldGain, null);
    assert.equal(r.thin, 2); assert.equal(r.thinSameHost, 2); // what the feed alone showed is still reported
    const text = formatReport(await dryRun([FEED], { fetcher: fakeFetcher(routes), sleep: noSleep().sleep }));
    assert.match(text, /robots\.txt\s+COULD NOT BE READ/); assert.match(text, /allowed by robots\s+not measured/); assert.match(text, /would gain.*not measured/);
  }
});

test('a robots.txt 404 allows everything', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({ [FEED]: ok(atom(entry('1', 'https://example.com/a'))), 'https://example.com/robots.txt': failed('http_status', 404), 'https://example.com/a': ok(html(LONG)) });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a']);
  assert.deepEqual(r.robots, { state: 'none' }); assert.equal(r.allowedByRobots, 1); assert.equal(r.wouldGain, 1);
});

test('a failed feed is reported as failed with its code, never as 0 entries, and nothing else is requested', async () => {
  const { dryRunSource, dryRun, formatReport } = await load();
  const cases = [[failed('timeout'), 'timeout'], [failed('http_status'), 'http_status'], [failed('blocked_address'), 'blocked_address'],
    [ok('<html><body>hello</body></html>'), 'not_a_feed'], [{ ok: true, status: 304, notModified: true }, 'no_body'], [() => { throw new Error('boom'); }, 'internal']];
  for (const [feed, code] of cases) {
    const f = fakeFetcher({ [FEED]: feed });
    const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
    assert.deepEqual(f.urls(), [FEED], code);
    assert.equal(r.feed.state, 'failed'); assert.equal(r.feed.code, code);
    for (const k of ['entries', 'thin', 'thinOtherHost', 'thinNoLink', 'thinSameHost', 'allowedByRobots', 'lengths', 'wouldGain']) assert.equal(r[k], null, `${code} ${k}`);
    assert.deepEqual(r.robots, { state: 'not_read' });
  }
  const text = formatReport(await dryRun([FEED], { fetcher: fakeFetcher({ [FEED]: failed('timeout') }) }));
  assert.match(text, /feed\s+FAILED \(timeout\)/); assert.doesNotMatch(text, /entries\s+0/);
  // A URL that is not https is refused here, before the fetcher is asked.
  for (const bad of ['http://example.com/feed.xml', 'not a url', 'file:///etc/passwd']) {
    const f = fakeFetcher({});
    const r = await dryRunSource(bad, { fetcher: f });
    assert.deepEqual(f.urls(), []); assert.equal(r.feed.state, 'failed'); assert.equal(r.feed.code, 'bad_url'); assert.equal(r.entries, null);
  }
});

test('page failures are counted by code and are not lengths of zero', async () => {
  const { dryRunSource, formatReport } = await load();
  const f = fakeFetcher({
    [FEED]: ok(atom(entry('1', 'https://example.com/a'), entry('2', 'https://example.com/b'), entry('3', 'https://example.com/c'), entry('4', 'https://example.com/d'))),
    'https://example.com/robots.txt': failed('http_status', 404),
    'https://example.com/a': failed('bad_content_type'), 'https://example.com/b': failed('host_not_allowed'), 'https://example.com/c': failed('bad_content_type'),
    'https://example.com/d': ok(html(LONG)),
  });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.equal(r.pagesFetched, 1); assert.deepEqual(r.pagesFailed, { count: 3, codes: { bad_content_type: 2, host_not_allowed: 1 } });
  assert.equal(r.lengths.min, r.lengths.max); assert.equal(r.wouldGain, 1);
  assert.match(formatReport({ floor: 200, maxPages: 5, userAgentToken: 'x', sources: [r] }), /pages failed\s+3 \(bad_content_type x2, host_not_allowed x1\)/);
});

test('--max-pages bounds the page requests, and 0 fetches none', async () => {
  const { dryRunSource } = await load();
  const links = Array.from({ length: 8 }, (_, i) => `https://example.com/p/${i}`);
  const routes = { [FEED]: ok(atom(...links.map((l, i) => entry(String(i), l)))), 'https://example.com/robots.txt': ok('User-agent: *\nDisallow:\n') };
  for (const l of links) routes[l] = ok(html(LONG));
  for (const [maxPages, expected] of [[undefined, 5], [2, 2], [0, 0], [-1, 5], [2.5, 5]]) {
    const f = fakeFetcher(routes);
    const r = await dryRunSource(FEED, { fetcher: f, maxPages, sleep: noSleep().sleep });
    assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', ...links.slice(0, expected)], String(maxPages));
    assert.equal(r.allowedByRobots, 8); assert.equal(r.pagesFetched, expected);
  }
});

test('Crawl-delay up to 10 s is waited between pages; a longer one means one page for that host in the whole run, and the report says why', async () => {
  const { dryRunSource, dryRun, formatReport, MAX_WAIT_MS } = await load();
  assert.equal(MAX_WAIT_MS, 10000);
  const routes = delay => ({ [FEED]: ok(atom(entry('1', 'https://example.com/a'), entry('2', 'https://example.com/b'), entry('3', 'https://example.com/c'))),
    'https://example.com/robots.txt': ok(`User-agent: *\nCrawl-delay: ${delay}\nDisallow: /x\n`),
    'https://example.com/a': ok(html(LONG)), 'https://example.com/b': ok(html(LONG)), 'https://example.com/c': ok(html(LONG)) });
  let s = noSleep();
  let r = await dryRunSource(FEED, { fetcher: fakeFetcher(routes(2)), sleep: s.sleep });
  assert.deepEqual(s.waits, [2000, 2000]); assert.equal(r.crawlDelaySeconds, 2); assert.equal(r.onePageOnly, false); assert.equal(r.pagesFetched, 3);
  s = noSleep();
  r = await dryRunSource(FEED, { fetcher: fakeFetcher(routes(10)), sleep: s.sleep });
  assert.deepEqual(s.waits, [10000, 10000]); assert.equal(r.onePageOnly, false); assert.equal(r.pagesFetched, 3);
  s = noSleep();
  let f = fakeFetcher(routes(120));
  r = await dryRunSource(FEED, { fetcher: f, sleep: s.sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a']);
  assert.deepEqual(s.waits, []); assert.equal(r.crawlDelaySeconds, 120); assert.equal(r.onePageOnly, true); assert.equal(r.waitBetweenPagesMs, null);
  assert.equal(r.pagesFetched, 1); assert.equal(r.allowedByRobots, 3); assert.equal(r.notFetchedForCrawlDelay, 2);
  assert.match(formatReport({ floor: 200, maxPages: 5, userAgentToken: 'x', sources: [r] }), /crawl-delay\s+120 s: longer than 10 s, so one page only for this host in this run \(2 allowed pages not fetched\)/);
  // Two feeds on that host: the second fetches no page at all.
  const second = 'https://example.com/other.xml';
  f = fakeFetcher({ ...routes(10.5), [second]: ok(atom(entry('9', 'https://example.com/c'))) });
  s = noSleep();
  const run = await dryRun([FEED, second], { fetcher: f, sleep: s.sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a', second]);
  assert.deepEqual(s.waits, []); assert.equal(run.sources[1].pagesFetched, 0); assert.equal(run.sources[1].onePageOnly, true); assert.equal(run.sources[1].notFetchedForCrawlDelay, 1);
  assert.equal(run.sources[1].wouldGain, null); // nothing was fetched for it, so nothing was measured
});

test('robots.txt is read once per host across feeds, and not at all when no thin entry links to the host', async () => {
  const { dryRun } = await load();
  const second = 'https://example.com/other.xml', third = 'https://third.test/feed.xml';
  const f = fakeFetcher({
    [FEED]: ok(atom(entry('1', 'https://example.com/a'))), [second]: ok(atom(entry('2', 'https://example.com/b'))),
    [third]: ok(atom(entry('3', 'https://third.test/c', LONG), entry('4', 'https://example.com/d'))),
    'https://example.com/robots.txt': ok('User-agent: *\nDisallow: /b\n'), 'https://example.com/a': ok(html(LONG)),
  });
  const run = await dryRun([FEED, second, third], { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a', second, third]);
  assert.equal(run.sources[1].disallowedByRobots, 1);
  assert.deepEqual(run.sources[2].robots, { state: 'not_read' }); assert.equal(run.sources[2].thinOtherHost, 1); assert.equal(run.sources[2].allowedByRobots, null);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(run)));
});

test('the command line is parsed strictly', async () => {
  const { parseArgs } = await load();
  assert.deepEqual(parseArgs(['https://a.test/f', 'https://b.test/f', '--max-pages', '3', '--json']), { urls: ['https://a.test/f', 'https://b.test/f'], maxPages: 3, json: true });
  assert.deepEqual(parseArgs(['https://a.test/f']), { urls: ['https://a.test/f'], maxPages: 5, json: false });
  for (const bad of [[], ['--json'], ['https://a.test/f', '--max-pages'], ['https://a.test/f', '--max-pages', 'x'], ['https://a.test/f', '--max-pages', '51'], ['https://a.test/f', '--store']]) assert.ok(parseArgs(bad).error, bad.join(' '));
});

test('the dry run stores nothing: it loads no store and writes no file', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]).sort();
  assert.deepEqual(imports, ['../app/research/feed.js', '../app/research/fetcher.js', '../app/research/page-text.js', '../app/research/reader-job.js', '../app/research/robots.js', 'node:url']);
  assert.doesNotMatch(src, /require\(|import\(|node:fs|node:sqlite|writeFile|store\.js/);
});
