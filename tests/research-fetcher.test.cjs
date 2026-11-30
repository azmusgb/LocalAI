'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFetcher } = require('../app/research/fetcher');

const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];
function fake(script) { // script: array of { status, headers, chunks, hang } consumed one per request
  const calls = [], reqs = [];
  const transport = (options, onResponse) => {
    calls.push(options);
    const step = script[calls.length - 1];
    const req = new EventEmitter();
    reqs.push(req);
    req.setTimeout = () => req; req.destroy = err => { req.destroyed = true; if (err) setImmediate(() => req.emit('error', err)); };
    req.end = () => { if (step.hang) return; setImmediate(() => {
      const res = new EventEmitter(); res.statusCode = step.status; res.headers = step.headers || {}; res.destroy = () => {}; res.resume = () => {};
      onResponse(res); for (const c of step.chunks || []) res.emit('data', Buffer.from(c));
      if (step.resError) return res.emit('error', new Error('socket reset'));
      if (!step.noEnd) res.emit('end'); }); };
    return req;
  };
  return { transport, calls, reqs };
}
const xml = { 'content-type': 'application/atom+xml; charset=utf-8' };
const opts = { allowHosts: ['example.com'] };

test('200 returns the body and validators', async () => {
  const f = fake([{ status: 200, headers: { ...xml, etag: '"a1"', 'last-modified': 'Wed, 18 Nov 2026 10:00:00 GMT' }, chunks: ['<feed/>'] }]);
  const r = await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/feed', opts);
  assert.deepEqual(r, { ok: true, status: 200, body: '<feed/>', etag: '"a1"', lastModified: 'Wed, 18 Nov 2026 10:00:00 GMT', finalUrl: 'https://example.com/feed', bytes: 7 });
  assert.equal(f.calls[0].headers['Accept-Encoding'], 'identity');
  assert.equal(f.calls[0].headers['User-Agent'], 'LocalAI-feed-reader/1');
  assert.equal(f.calls[0].servername, 'example.com');
});
test('the connection is pinned to the vetted address, in both lookup forms', async () => {
  const f = fake([{ status: 200, headers: xml, chunks: ['<feed/>'] }]);
  await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/feed', opts);
  const one = await new Promise(res => f.calls[0].lookup('example.com', {}, (e, address, family) => res([e, address, family])));
  assert.deepEqual(one, [null, '93.184.216.34', 4]);
  const all = await new Promise(res => f.calls[0].lookup('example.com', { all: true }, (e, list) => res([e, list])));
  assert.deepEqual(all, [null, [{ address: '93.184.216.34', family: 4 }]]);
});
test('the all form offers every vetted address and the single form the first', async () => {
  const two = async () => [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:220:1::1', family: 6 }];
  const f = fake([{ status: 200, headers: xml, chunks: ['<feed/>'] }]);
  await createFetcher({ lookup: two, transport: f.transport }).fetchText('https://example.com/feed', opts);
  const all = await new Promise(res => f.calls[0].lookup('example.com', { all: true }, (e, list) => res([e, list])));
  assert.deepEqual(all, [null, [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800:220:1::1', family: 6 }]]);
  const one = await new Promise(res => f.calls[0].lookup('example.com', {}, (e, address, family) => res([e, address, family])));
  assert.deepEqual(one, [null, '93.184.216.34', 4]);
});
test('validators are sent and 304 is not a failure', async () => {
  const f = fake([{ status: 304, headers: {} }]);
  const r = await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/feed', { ...opts, etag: '"a1"', lastModified: 'x' });
  assert.deepEqual(r, { ok: true, status: 304, notModified: true, finalUrl: 'https://example.com/feed' });
  assert.equal(f.calls[0].headers['If-None-Match'], '"a1"');
  assert.equal(f.calls[0].headers['If-Modified-Since'], 'x');
});
test('a private address is refused before any request', async () => {
  const f = fake([]);
  const r = await createFetcher({ lookup: async () => [{ address: '10.0.0.80', family: 4 }], transport: f.transport }).fetchText('https://example.com/feed', opts);
  assert.equal(r.ok, false); assert.equal(r.code, 'blocked_address'); assert.equal(f.calls.length, 0);
});
test('a redirect off the allow-list is refused; one on it is followed and re-vetted', async () => {
  const off = fake([{ status: 302, headers: { location: 'https://evil.test/x' } }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: off.transport }).fetchText('https://example.com/feed', opts)).code, 'host_not_allowed');
  const http = fake([{ status: 301, headers: { location: 'http://example.com/feed' } }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: http.transport }).fetchText('https://example.com/feed', opts)).code, 'bad_scheme');
  let n = 0; const flip = async () => (++n === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }]);
  const rebind = fake([{ status: 302, headers: { location: '/feed2' } }]);
  assert.equal((await createFetcher({ lookup: flip, transport: rebind.transport }).fetchText('https://example.com/feed', opts)).code, 'blocked_address');
  const on = fake([{ status: 302, headers: { location: '/feed2' } }, { status: 200, headers: xml, chunks: ['<feed/>'] }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: on.transport }).fetchText('https://example.com/feed', opts)).finalUrl, 'https://example.com/feed2');
});
test('more than three redirects fails', async () => {
  const f = fake(Array.from({ length: 4 }, () => ({ status: 302, headers: { location: '/again' } })));
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/feed', opts)).code, 'too_many_redirects');
});
test('oversize, wrong type, error status and timeout are each their own failure', async () => {
  const mk = step => createFetcher({ lookup: PUBLIC, transport: fake([step]).transport });
  assert.equal((await mk({ status: 200, headers: xml, chunks: ['x'.repeat(60), 'x'.repeat(60)] }).fetchText('https://example.com/feed', { ...opts, maxBytes: 100 })).code, 'too_large');
  assert.equal((await mk({ status: 200, headers: { ...xml, 'content-length': '999' }, chunks: [] }).fetchText('https://example.com/feed', { ...opts, maxBytes: 100 })).code, 'too_large');
  assert.equal((await mk({ status: 200, headers: { 'content-type': 'text/html' }, chunks: ['<html>'] }).fetchText('https://example.com/feed', opts)).code, 'bad_content_type');
  const s = await mk({ status: 503, headers: xml, chunks: [] }).fetchText('https://example.com/feed', opts);
  assert.equal(s.code, 'http_status'); assert.match(s.reason, /503/);
  assert.equal((await mk({ hang: true }).fetchText('https://example.com/feed', { ...opts, timeoutMs: 30 })).code, 'timeout');
});

test('a redirect hop is closed, whether the next hop succeeds or fails', async () => {
  const ok = fake([{ status: 302, headers: { location: '/b' } }, { status: 200, headers: xml, chunks: ['<feed/>'] }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: ok.transport }).fetchText('https://example.com/a', opts)).ok, true);
  assert.equal(ok.reqs[0].destroyed, true);
  const bad = fake([{ status: 302, headers: { location: '/b' } }, { status: 503, headers: xml }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: bad.transport }).fetchText('https://example.com/a', opts)).code, 'http_status');
  assert.equal(bad.reqs[0].destroyed, true);
  const slow = fake([{ status: 302, headers: { location: '/b' } }, { hang: true }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: slow.transport }).fetchText('https://example.com/a', { ...opts, timeoutMs: 30 })).code, 'timeout');
  assert.equal(slow.reqs[0].destroyed, true);
});
test('maxBytes and maxRedirects are validated', async () => {
  const big = fake([{ status: 200, headers: xml, chunks: ['x'.repeat(3 * 1024 * 1024)] }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: big.transport }).fetchText('https://example.com/feed', { ...opts, maxBytes: NaN })).code, 'too_large');
  const f = fake(Array.from({ length: 10 }, () => ({ status: 302, headers: { location: '/again' } })));
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/feed', { ...opts, maxRedirects: Infinity })).code, 'too_many_redirects');
  assert.equal(f.calls.length, 4);
});
test('a content-encoding other than identity is refused', async () => {
  const mk = h => createFetcher({ lookup: PUBLIC, transport: fake([{ status: 200, headers: { ...xml, ...h }, chunks: ['<feed/>'] }]).transport });
  const r = await mk({ 'content-encoding': 'gzip' }).fetchText('https://example.com/feed', opts);
  assert.equal(r.ok, false); assert.equal(r.code, 'bad_content_type'); assert.equal(r.reason, 'unexpected content-encoding: gzip');
  assert.equal((await mk({ 'content-encoding': 'identity' }).fetchText('https://example.com/feed', opts)).ok, true);
});
test('content type is matched on the media type exactly', async () => {
  const mk = type => createFetcher({ lookup: PUBLIC, transport: fake([{ status: 200, headers: { 'content-type': type }, chunks: ['<feed/>'] }]).transport });
  assert.equal((await mk('application/xmlfoo').fetchText('https://example.com/feed', opts)).code, 'bad_content_type');
  assert.equal((await mk('Application/Atom+XML; charset=utf-8').fetchText('https://example.com/feed', opts)).ok, true);
});
test('validators are sent on the first hop only', async () => {
  const f = fake([{ status: 302, headers: { location: '/b' } }, { status: 200, headers: xml, chunks: ['<feed/>'] }]);
  await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/a', { ...opts, etag: '"a1"', lastModified: 'x' });
  assert.equal(f.calls[0].headers['If-None-Match'], '"a1"');
  assert.equal(f.calls[1].headers['If-None-Match'], undefined);
  assert.equal(f.calls[1].headers['If-Modified-Since'], undefined);
});
test('a response error mid-body, a redirect with no Location, and a stalled body are each their own failure', async () => {
  const mk = step => createFetcher({ lookup: PUBLIC, transport: fake([step]).transport });
  assert.equal((await mk({ status: 200, headers: xml, chunks: ['<fe'], resError: true }).fetchText('https://example.com/feed', opts)).code, 'network');
  assert.equal((await mk({ status: 302, headers: {} }).fetchText('https://example.com/feed', opts)).code, 'bad_url');
  assert.equal((await mk({ status: 200, headers: xml, chunks: ['<fe'], noEnd: true }).fetchText('https://example.com/feed', { ...opts, timeoutMs: 30 })).code, 'timeout');
});

// Fetch kinds (pi-hub amendment A42 D1, D3): the kind decides the accepted media types and nothing else.
const html = { 'content-type': 'text/html; charset=utf-8' };
const one = (step, lookup = PUBLIC) => { const f = fake([step]); return { f, fetcher: createFetcher({ lookup, transport: f.transport }) }; };
test('the page kind accepts text/html only: XHTML, a feed type and a PDF are refused', async () => {
  const ok = one({ status: 200, headers: html, chunks: ['<html>hi</html>'] });
  const r = await ok.fetcher.fetchText('https://example.com/post', { ...opts, kind: 'page' });
  assert.deepEqual(r, { ok: true, status: 200, body: '<html>hi</html>', etag: '', lastModified: '', finalUrl: 'https://example.com/post', bytes: 15 });
  assert.equal(ok.f.calls[0].headers.Accept, 'text/html');
  assert.equal(ok.f.calls[0].headers['User-Agent'], 'LocalAI-feed-reader/1');
  assert.equal(ok.f.calls[0].headers['Accept-Encoding'], 'identity');
  assert.equal(ok.f.calls[0].headers.Cookie, undefined); assert.equal(ok.f.calls[0].headers.Authorization, undefined);
  for (const type of ['application/xhtml+xml', 'application/atom+xml', 'text/xml', 'application/pdf', 'text/plain', 'text/htmlx', '']) {
    const bad = await one({ status: 200, headers: { 'content-type': type }, chunks: ['x'] }).fetcher.fetchText('https://example.com/post', { ...opts, kind: 'page' });
    assert.deepEqual(bad, { ok: false, reason: 'not an HTML content type', code: 'bad_content_type' }, type);
  }
});
test('the robots kind accepts plain text only', async () => {
  const ok = one({ status: 200, headers: { 'content-type': 'text/plain' }, chunks: ['User-agent: *\nDisallow:\n'] });
  const r = await ok.fetcher.fetchText('https://example.com/robots.txt', { ...opts, kind: 'robots' });
  assert.equal(r.ok, true); assert.equal(r.body, 'User-agent: *\nDisallow:\n');
  assert.equal(ok.f.calls[0].headers.Accept, 'text/plain');
  for (const type of ['text/html', 'application/atom+xml', 'application/octet-stream']) {
    const bad = await one({ status: 200, headers: { 'content-type': type }, chunks: ['x'] }).fetcher.fetchText('https://example.com/robots.txt', { ...opts, kind: 'robots' });
    assert.equal(bad.code, 'bad_content_type', type); assert.equal(bad.reason, 'not a plain text content type');
  }
});
test('the default kind is the feed kind: unchanged, and it still refuses HTML and plain text', async () => {
  const f = fake([{ status: 200, headers: xml, chunks: ['<feed/>'] }]);
  assert.equal((await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/feed', opts)).ok, true);
  assert.equal(f.calls[0].headers.Accept, 'application/atom+xml, application/rss+xml, application/xml, text/xml');
  for (const o of [opts, { ...opts, kind: 'feed' }]) for (const type of ['text/html', 'application/xhtml+xml', 'text/plain']) {
    const bad = await one({ status: 200, headers: { 'content-type': type }, chunks: ['x'] }).fetcher.fetchText('https://example.com/feed', o);
    assert.deepEqual(bad, { ok: false, reason: 'not an Atom or RSS content type', code: 'bad_content_type' });
  }
  // A feed failure carries no status, as before.
  assert.deepEqual(await one({ status: 404, headers: xml }).fetcher.fetchText('https://example.com/feed', opts), { ok: false, reason: 'server answered 404', code: 'http_status' });
});
test('an unknown kind is refused before anything is resolved or sent', async () => {
  for (const kind of ['html', 'Page', '', null, 7, 'constructor', '__proto__']) {
    let looked = 0; const f = fake([]);
    const r = await createFetcher({ lookup: async () => { looked++; return PUBLIC(); }, transport: f.transport }).fetchText('https://example.com/x', { ...opts, kind });
    assert.deepEqual(r, { ok: false, reason: 'unknown fetch kind', code: 'bad_kind' });
    assert.equal(looked, 0); assert.equal(f.calls.length, 0);
  }
});
test('a refused status is on the failure for the robots and page kinds, so a 404 can be told from other failures', async () => {
  const get = (status, kind) => one({ status, headers: { 'content-type': 'text/plain' } }).fetcher.fetchText('https://example.com/robots.txt', { ...opts, kind });
  assert.deepEqual(await get(404, 'robots'), { ok: false, reason: 'server answered 404', code: 'http_status', status: 404 });
  assert.deepEqual(await get(500, 'robots'), { ok: false, reason: 'server answered 500', code: 'http_status', status: 500 });
  assert.deepEqual(await get(403, 'page'), { ok: false, reason: 'server answered 403', code: 'http_status', status: 403 });
  const slow = await one({ hang: true }).fetcher.fetchText('https://example.com/robots.txt', { ...opts, kind: 'robots', timeoutMs: 30 });
  assert.equal(slow.code, 'timeout'); assert.equal(slow.status, undefined);
});
test('the host, address, scheme, redirect and size rules hold for the page kind', async () => {
  const page = { ...opts, kind: 'page' };
  const get = (script, o = page, lookup = PUBLIC, url = 'https://example.com/post') => { const f = fake(script); return createFetcher({ lookup, transport: f.transport }).fetchText(url, o).then(r => ({ r, f })); };
  let x = await get([{ status: 302, headers: { location: 'https://other.test/post' } }]);
  assert.equal(x.r.code, 'host_not_allowed'); assert.equal(x.f.calls.length, 1);
  assert.equal((await get([{ status: 301, headers: { location: 'http://example.com/post' } }])).r.code, 'bad_scheme');
  for (const address of ['10.1.2.3', '127.0.0.1', '100.64.0.1', '192.168.1.5', '169.254.1.1']) {
    x = await get([], page, async () => [{ address, family: 4 }]);
    assert.equal(x.r.code, 'blocked_address', address); assert.equal(x.f.calls.length, 0);
  }
  x = await get([], page, async () => [{ address: '::1', family: 6 }]);
  assert.equal(x.r.code, 'blocked_address');
  let n = 0;
  x = await get([{ status: 302, headers: { location: '/moved' } }], page, async () => (++n === 1 ? PUBLIC() : [{ address: '100.64.0.1', family: 4 }]));
  assert.equal(x.r.code, 'blocked_address'); assert.equal(x.f.calls.length, 1);
  for (const [url, code] of [['http://example.com/post', 'bad_scheme'], ['https://other.test/post', 'host_not_allowed'], ['https://example.com:8443/post', 'bad_port'], ['https://93.184.216.34/post', 'ip_literal'], ['https://u:p@example.com/post', 'bad_url']]) {
    x = await get([], page, PUBLIC, url);
    assert.equal(x.r.code, code, url); assert.equal(x.f.calls.length, 0);
  }
  x = await get(Array.from({ length: 4 }, () => ({ status: 302, headers: { location: '/again' } })));
  assert.equal(x.r.code, 'too_many_redirects'); assert.equal(x.f.calls.length, 4);
  x = await get([{ status: 302, headers: { location: '/b' } }, { status: 200, headers: html, chunks: ['<p>x</p>'] }]);
  assert.equal(x.r.finalUrl, 'https://example.com/b'); assert.equal(x.f.calls[1].headers.Accept, 'text/html');
  assert.equal((await get([{ status: 200, headers: html, chunks: ['x'.repeat(3 * 1024 * 1024)] }])).r.code, 'too_large');
  assert.equal((await get([{ status: 200, headers: { ...html, 'content-length': String(2097153) }, chunks: [] }])).r.code, 'too_large');
  assert.equal((await get([{ status: 200, headers: { ...html, 'content-encoding': 'gzip' }, chunks: ['x'] }])).r.code, 'bad_content_type');
  assert.equal((await get([{ hang: true }], { ...page, timeoutMs: 30 })).r.code, 'timeout');
});

// checkHop (A42 D3): the caller's say on every redirect target, after the guard and before the request.
test('checkHop is asked about each redirect target and a refused target is never requested', async () => {
  const seen = [];
  const f = fake([{ status: 302, headers: { location: '/b?x=1' } }, { status: 301, headers: { location: '/private/secret' } }, { status: 200, headers: html, chunks: ['<p>secret</p>'] }]);
  const checkHop = url => { seen.push(url.pathname + url.search); return url.pathname.startsWith('/private/') ? { code: 'robots_disallowed', reason: 'robots.txt does not allow the redirect target' } : true; };
  const r = await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/a', { ...opts, kind: 'page', checkHop });
  assert.deepEqual(r, { ok: false, reason: 'robots.txt does not allow the redirect target', code: 'robots_disallowed' });
  assert.deepEqual(seen, ['/b?x=1', '/private/secret']); // the first URL is the caller's own: it is not asked about
  assert.deepEqual(f.calls.map(c => c.path), ['/a', '/b?x=1']);
  assert.equal(f.reqs[1].destroyed, true);
});
test('checkHop that allows every hop changes nothing, and without one redirects are followed as before', async () => {
  const script = () => fake([{ status: 302, headers: { location: '/b' } }, { status: 200, headers: html, chunks: ['<p>x</p>'] }]);
  const a = script(), b = script();
  const withCheck = await createFetcher({ lookup: PUBLIC, transport: a.transport }).fetchText('https://example.com/a', { ...opts, kind: 'page', checkHop: () => true });
  const without = await createFetcher({ lookup: PUBLIC, transport: b.transport }).fetchText('https://example.com/a', { ...opts, kind: 'page' });
  assert.deepEqual(withCheck, without); assert.equal(without.finalUrl, 'https://example.com/b');
});
test('the guard still runs before checkHop: a redirect off the allow-list never reaches it', async () => {
  let asked = 0;
  const f = fake([{ status: 302, headers: { location: 'https://other.test/x' } }]);
  const r = await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/a', { ...opts, kind: 'page', checkHop: () => { asked++; return true; } });
  assert.equal(r.code, 'host_not_allowed'); assert.equal(asked, 0);
});
test('checkHop fails closed: anything but true refuses the hop, and a checkHop that is not a function refuses the fetch', async () => {
  for (const answer of [false, undefined, null, 1, 'yes', {}, { code: 7 }, () => { throw new Error('boom'); }]) {
    const f = fake([{ status: 302, headers: { location: '/b' } }, { status: 200, headers: html, chunks: ['<p>x</p>'] }]);
    const checkHop = typeof answer === 'function' ? answer : () => answer;
    const r = await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/a', { ...opts, kind: 'page', checkHop });
    assert.deepEqual(r, { ok: false, reason: 'the redirect target was refused', code: 'hop_refused' }); assert.equal(f.calls.length, 1);
  }
  for (const checkHop of [true, 'x', {}, null]) {
    const f = fake([]);
    const r = await createFetcher({ lookup: PUBLIC, transport: f.transport }).fetchText('https://example.com/a', { ...opts, kind: 'page', checkHop });
    assert.deepEqual(r, { ok: false, reason: 'checkHop must be a function', code: 'bad_option' }); assert.equal(f.calls.length, 0);
  }
});
