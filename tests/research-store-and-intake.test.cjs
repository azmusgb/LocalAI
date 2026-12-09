'use strict';

// ==== research-intake.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Storage } = require('../app/storage');
const { createResearchStore } = require('../app/research/store');
const { createIntake } = require('../app/research/intake');

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Example releases</title>
 <entry><id>tag:example.com,2026:v2</id><title>v2.0</title><link href="/releases/v2"/>
  <updated>2026-11-18T10:00:00Z</updated><content type="html">&lt;p&gt;Adds fts5.&lt;/p&gt;</content></entry>
 <entry><id>tag:example.com,2026:v1</id><title>v1.9</title><link href="https://example.com/releases/v1.9"/>
  <updated>2026-10-01T00:00:00Z</updated><summary>Fixes.</summary></entry>
</feed>`;
const MIN = 60000, HOUR = 60 * MIN;
let T = Date.parse('2026-11-19T15:00:00Z');

function setup(opts = {}, script = () => ({ ok: true, status: 200, body: ATOM, etag: '"e1"', lastModified: 'LM1', finalUrl: 'https://example.com/feed.atom', bytes: ATOM.length })) {
  T = Date.parse('2026-11-19T15:00:00Z');
  const storage = new Storage({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'intake-')) });
  const store = createResearchStore({ db: storage.db, now: () => T, timeZone: 'America/New_York' });
  const calls = [];
  const ctl = { script };
  const fetcher = { fetchText: async (url, o) => { calls.push({ url, o }); return ctl.script(url, calls.length); } };
  const intake = createIntake({ store, fetcher, enabled: true, now: () => T, ...opts });
  return { storage, store, calls, ctl, fetcher, intake };
}
const add = (store, n = 0, over = {}) => store.addSource({ name: `S${n}`, url: `https://example.com/feed${n}.atom`, ...over });
const docs = (store, id) => store.listDocuments({ sourceId: id });

test('off: no fetcher call ever', async () => {
  const { store, calls, intake } = setup({ enabled: false });
  const s = add(store);
  assert.deepEqual(await intake.tick(), { ran: 0, skipped: 'off' });
  const r = await intake.fetchSource(s.id);
  assert.equal(r.ok, false); assert.equal(r.code, 'off');
  assert.equal(calls.length, 0);
  assert.equal(intake.state().enabled, false);
});

test('paused: no calls, and the pause survives a new intake', async () => {
  const { store, calls, intake, fetcher } = setup();
  add(store);
  intake.setPaused(true);
  assert.deepEqual(await intake.tick(), { ran: 0, skipped: 'paused' });
  assert.equal((await intake.fetchSource(store.listSources()[0].id)).code, 'paused');
  assert.equal(calls.length, 0);
  assert.equal(createIntake({ store, fetcher, enabled: true }).state().paused, true);
  intake.setPaused(false);
  assert.equal(intake.state().paused, false);
});

test('happy path stores documents and sends etag and lastModified next time', async () => {
  const { store, calls, intake } = setup();
  const s = add(store);
  assert.deepEqual(await intake.tick(), { ran: 1, skipped: '' });
  assert.equal(docs(store, s.id).length, 2);
  assert.notEqual(store.getSource(s.id).lastOkAt, '');
  assert.deepEqual(calls[0].o.allowHosts, ['example.com']);
  T += 7 * HOUR;
  assert.deepEqual(await intake.tick(), { ran: 1, skipped: '' });
  assert.equal(calls[1].o.etag, '"e1"'); assert.equal(calls[1].o.lastModified, 'LM1');
  assert.deepEqual(calls[1].o.allowHosts, ['example.com']);
  assert.notEqual(intake.state().lastTickAt, '');
});

test('304 is a success that adds nothing', async () => {
  const { store, ctl, intake } = setup();
  const s = add(store);
  await intake.tick();
  T += 7 * HOUR;
  ctl.script = () => ({ ok: true, status: 304, notModified: true, finalUrl: s.url });
  assert.deepEqual(await intake.fetchSource(s.id), { ok: true, added: 0, revised: 0, notModified: true });
  assert.equal(store.getSource(s.id).failures, 0);
  assert.equal(docs(store, s.id).length, 2);
  const row = store.listFetches(s.id)[0];
  assert.equal(row.ok, true); assert.equal(row.added, 0);
});

test('a failed fetch keeps what was there', async () => {
  const { store, ctl, intake } = setup();
  const s = add(store);
  await intake.tick();
  const good = store.getSource(s.id).lastOkAt;
  T += 7 * HOUR;
  ctl.script = () => ({ ok: false, reason: 'HTTP 503', code: 'http_status' });
  await intake.tick();
  const now = store.getSource(s.id);
  assert.equal(docs(store, s.id).length, 2);
  assert.equal(now.lastOkAt, good); assert.equal(now.lastError, 'HTTP 503'); assert.equal(now.failures, 1);
});

test('not a feed is a failure', async () => {
  const { store, intake } = setup({}, () => ({ ok: true, status: 200, body: '<html>502</html>', finalUrl: 'https://example.com/feed.atom', bytes: 16 }));
  const s = add(store);
  await intake.tick();
  const row = store.listFetches(s.id)[0];
  assert.equal(row.ok, false); assert.equal(row.code, 'not_a_feed'); assert.equal(row.reason, 'not a feed');
  assert.equal(docs(store, s.id).length, 0);
  assert.equal(store.getSource(s.id).failures, 1);
});

test('a throwing fetcher is an internal failure and the next source still runs', async () => {
  const { store, ctl, intake, calls } = setup();
  const a = add(store, 1), b = add(store, 2);
  ctl.script = (url, n) => { if (n === 1) throw new Error('boom'); return { ok: true, status: 200, body: ATOM, finalUrl: url, bytes: 1 }; };
  assert.deepEqual(await intake.tick(), { ran: 2, skipped: '' });
  assert.equal(calls.length, 2);
  assert.equal(store.listFetches(a.id)[0].code, 'internal');
  assert.equal(store.getSource(a.id).failures, 1);
  assert.equal(docs(store, b.id).length, 2);
});

// Seven sources, all due, with nextDueAt staggered so source 0 has been due longest.
function seven(ctx) {
  const ids = [];
  for (let i = 0; i < 7; i++) {
    const s = add(ctx.store, i); ids.push(s.id);
    ctx.storage.db.prepare('UPDATE research_sources SET next_due_at = ? WHERE id = ?').run(new Date(T - (100 - i) * MIN).toISOString(), s.id);
  }
  return ids;
}
const called = calls => calls.map(c => Number(/feed(\d)/.exec(c.url)[1]));

test('per-tick cap and order after sleep', async () => {
  const ctx = setup();
  seven(ctx);
  assert.deepEqual(await ctx.intake.tick(), { ran: 3, skipped: '' });
  assert.deepEqual(called(ctx.calls), [0, 1, 2]);
  assert.equal((await ctx.intake.tick()).ran, 3);
  assert.deepEqual(called(ctx.calls), [0, 1, 2, 3, 4, 5]);
  assert.equal((await ctx.intake.tick()).ran, 1);
  assert.deepEqual(called(ctx.calls), [0, 1, 2, 3, 4, 5, 6]);
});

test('daily cap, and a new local day runs again', async () => {
  const ctx = setup({ dailyFetches: 4 });
  seven(ctx);
  assert.equal((await ctx.intake.tick()).ran, 3);
  assert.equal((await ctx.intake.tick()).ran, 1);
  assert.deepEqual(await ctx.intake.tick(), { ran: 0, skipped: 'daily_cap' });
  assert.equal(ctx.calls.length, 4);
  assert.equal((await ctx.intake.fetchSource(ctx.store.listSources()[6].id)).code, 'daily_cap');
  T += 24 * HOUR;
  assert.ok((await ctx.intake.tick()).ran > 0);
});

test('ticks never overlap', async () => {
  let release;
  const gate = new Promise(r => { release = r; });
  const ctx = setup({}, async () => { await gate; return { ok: false, reason: 'HTTP 503', code: 'http_status' }; });
  const s = add(ctx.store);
  const first = ctx.intake.tick();
  assert.deepEqual(await ctx.intake.tick(), { ran: 0, skipped: 'busy' });
  const r = await ctx.intake.fetchSource(s.id);
  assert.equal(r.ok, false); assert.equal(r.code, 'busy');
  assert.equal(ctx.intake.state().running, true);
  release();
  assert.deepEqual(await first, { ran: 1, skipped: '' });
  assert.equal(ctx.intake.state().running, false);
});

test('five failures quarantine a source and it is never called again', async () => {
  const ctx = setup({}, () => ({ ok: false, reason: 'HTTP 500', code: 'http_status' }));
  const s = add(ctx.store);
  for (let i = 0; i < 5; i++) { assert.equal((await ctx.intake.tick()).ran, 1); T += 25 * HOUR; }
  assert.equal(ctx.store.getSource(s.id).status, 'quarantined');
  assert.deepEqual(await ctx.intake.tick(), { ran: 0, skipped: '' });
  assert.equal(ctx.calls.length, 5);
  const r = await ctx.intake.fetchSource(s.id);
  assert.equal(r.ok, false); assert.equal(r.code, 'not_active');
  assert.equal(ctx.intake.state().sources.quarantined, 1);
});

test('a changed URL host is the only host allowed', async () => {
  const ctx = setup();
  const s = add(ctx.store);
  ctx.store.updateSource(s.id, { url: 'https://new.example.org/feed' });
  await ctx.intake.tick();
  assert.deepEqual(ctx.calls[0].o.allowHosts, ['new.example.org']);
});

test('pausing between sources stops the tick', async () => {
  const ctx = setup();
  ctx.ctl.script = url => { if (ctx.calls.length === 1) ctx.intake.setPaused(true); return { ok: true, status: 200, body: ATOM, finalUrl: url, bytes: 1 }; };
  for (let i = 0; i < 3; i++) add(ctx.store, i);
  assert.deepEqual(await ctx.intake.tick(), { ran: 1, skipped: 'paused' });
  assert.equal(ctx.calls.length, 1);
});

// ---- fix round 1: unrecorded fetches and unreadable state ----
const MSG_UNREAD = 'research state could not be read', MSG_UNRECORDED = 'the last fetch could not be recorded';
function withStore(ctx, over, opts = {}) {
  const store = { ...ctx.store, ...over };
  return createIntake({ store, fetcher: ctx.fetcher, enabled: true, now: () => T, ...opts });
}
const boom = () => { throw new Error('disk full'); };

test('recordFetch throwing stops the tick after one call, then holds for 15 minutes', async () => {
  const ctx = setup();
  for (let i = 0; i < 3; i++) add(ctx.store, i);
  const logs = [];
  const intake = withStore(ctx, { recordFetch: boom }, { log: (...a) => logs.push(a.join(' ')) });
  assert.deepEqual(await intake.tick(), { ran: 1, skipped: 'error' });
  assert.equal(ctx.calls.length, 1);
  assert.ok(logs.some(l => /disk full/.test(l)));
  assert.equal(intake.state().error, MSG_UNRECORDED);
  assert.deepEqual(await intake.tick(), { ran: 0, skipped: 'error' });
  const r = await intake.fetchSource(ctx.store.listSources()[1].id);
  assert.deepEqual(r, { ok: false, code: 'error', reason: MSG_UNRECORDED });
  assert.equal(ctx.calls.length, 1);
  T += 15 * MIN;
  assert.equal(intake.state().error, '');
  assert.deepEqual(await intake.tick(), { ran: 1, skipped: 'error' });
  assert.equal(ctx.calls.length, 2);
});

test('a success whose record fails is not reported as ok', async () => {
  const ctx = setup();
  const s = add(ctx.store);
  const intake = withStore(ctx, { recordFetch: boom });
  const r = await intake.fetchSource(s.id);
  assert.deepEqual(r, { ok: false, code: 'record_failed', reason: 'could not record the fetch' });
  assert.equal(ctx.calls.length, 1);
});

test('unrecorded calls count toward the daily cap', async () => {
  const ctx = setup();
  const s = add(ctx.store);
  const intake = withStore(ctx, { recordFetch: boom }, { dailyFetches: 2 });
  assert.equal((await intake.fetchSource(s.id)).code, 'record_failed'); T += 15 * MIN;
  assert.equal((await intake.fetchSource(s.id)).code, 'record_failed'); T += 15 * MIN;
  assert.equal(intake.state().fetchesToday, 2);
  assert.equal((await intake.fetchSource(s.id)).code, 'daily_cap');
  assert.deepEqual(await intake.tick(), { ran: 0, skipped: 'daily_cap' });
  assert.equal(ctx.calls.length, 2);
});

test('an enabled() that throws does nothing and says so', async () => {
  const ctx = setup();
  const s = add(ctx.store);
  const intake = withStore(ctx, {}, { enabled: boom });
  assert.deepEqual(await intake.tick(), { ran: 0, skipped: 'error' });
  assert.deepEqual(await intake.fetchSource(s.id), { ok: false, code: 'error', reason: MSG_UNREAD });
  const st = intake.state();
  assert.equal(st.enabled, false); assert.equal(st.paused, true); assert.equal(st.error, MSG_UNREAD);
  assert.equal(ctx.calls.length, 0);
});

test('an unreadable pause flag does nothing and says so', async () => {
  const ctx = setup();
  const s = add(ctx.store);
  const intake = withStore(ctx, { getMeta: boom });
  assert.deepEqual(await intake.tick(), { ran: 0, skipped: 'error' });
  assert.equal((await intake.fetchSource(s.id)).code, 'error');
  assert.equal(intake.state().error, MSG_UNREAD);
  assert.equal(ctx.calls.length, 0);
});

test('a store throw in dueSources or fetchesToday gives skipped error and releases the flag', async () => {
  const ctx = setup();
  const s = add(ctx.store);
  for (const over of [{ dueSources: boom }, { fetchesToday: boom }]) {
    const intake = withStore(ctx, over);
    assert.deepEqual(await intake.tick(), { ran: 0, skipped: 'error' });
    assert.equal(intake.state().running, false);
  }
  const intake = withStore(ctx, { getSource: boom });
  const r = await intake.fetchSource(s.id);
  assert.equal(r.ok, false); assert.equal(r.code, 'error');
  assert.notEqual((await intake.fetchSource(s.id)).code, 'busy');
  const intake2 = withStore(ctx, { dueSources: boom });
  await intake2.tick();
  assert.notEqual((await intake2.tick()).skipped, 'busy');
  assert.equal(ctx.calls.length, 0);
});

test('enabled() flipping to false between sources stops the tick', async () => {
  const ctx = setup();
  for (let i = 0; i < 3; i++) add(ctx.store, i);
  const intake = withStore(ctx, {}, { enabled: () => ctx.calls.length < 1 });
  assert.deepEqual(await intake.tick(), { ran: 1, skipped: 'off' });
  assert.equal(ctx.calls.length, 1);
});

test('state counts sources by status', async () => {
  const ctx = setup();
  const a = add(ctx.store, 1), b = add(ctx.store, 2), c = add(ctx.store, 3); add(ctx.store, 4);
  ctx.store.updateSource(a.id, { status: 'paused' });
  ctx.store.updateSource(b.id, { status: 'retired' });
  ctx.storage.db.prepare("UPDATE research_sources SET status = 'quarantined' WHERE id = ?").run(c.id);
  assert.deepEqual(ctx.intake.state().sources, { active: 1, paused: 1, quarantined: 1, retired: 1 });
  assert.equal(ctx.intake.state().error, '');
});

test('state reports why the last tick stopped, and whether the state was readable', async () => {
  const ctx = setup();
  assert.equal(ctx.intake.state().lastTickSkipped, ''); assert.equal(ctx.intake.state().unreadable, false);
  const intake = withStore(ctx, { dueSources: boom });
  await intake.tick();
  assert.equal(intake.state().lastTickSkipped, 'error');
  ctx.intake.setPaused(true);
  await ctx.intake.tick();
  assert.equal(ctx.intake.state().lastTickSkipped, 'paused');
  const broken = withStore(ctx, { listSources: boom });
  assert.equal(broken.state().unreadable, true);
});

test('a URL edited while its fetch is in flight: nothing is saved, the new URL stays due, no validators', async () => {
  const ctx = setup();
  const s = add(ctx.store);
  ctx.ctl.script = () => { ctx.store.updateSource(s.id, { url: 'https://example.com/moved.atom' }); return { ok: true, status: 200, body: ATOM, etag: '"e1"', lastModified: 'LM1', finalUrl: 'x', bytes: ATOM.length }; };
  await ctx.intake.tick();
  assert.equal(docs(ctx.store, s.id).length, 0);
  const after = ctx.store.getSource(s.id);
  assert.equal(after.etag, ''); assert.equal(after.lastModified, ''); assert.equal(after.nextDueAt, ''); assert.equal(after.lastOkAt, '');
  assert.equal(ctx.store.fetchesToday(), 1);
  assert.equal(ctx.store.dueSources(5).length, 1);
});

test('after a URL moves from host A to host B, a redirect back to A is refused', async () => {
  const { createFetcher } = require('../app/research/fetcher');
  const ctx = setup();
  const s = add(ctx.store);
  const moved = ctx.store.updateSource(s.id, { url: 'https://new.example.org/feed' });
  const seen = [];
  const transport = (options, onResponse) => {
    seen.push(options.host);
    const { EventEmitter } = require('node:events');
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => setImmediate(() => { const res = new EventEmitter(); res.statusCode = 302; res.headers = { location: 'https://example.com/feed0.atom' }; onResponse(res); });
    return req;
  };
  const fetcher = createFetcher({ lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport });
  const r = await fetcher.fetchText(moved.url, { allowHosts: [moved.host] });
  assert.equal(r.ok, false); assert.equal(r.code, 'host_not_allowed');
  assert.deepEqual(seen, ['new.example.org']);
});
})();

// ==== research-store.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Storage } = require('../app/storage');
const { createResearchStore } = require('../app/research/store');

let T = Date.parse('2026-11-19T15:00:00Z');
const MIN = 60000;
function open() {
  const storage = new Storage({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'research-')) });
  return { storage, store: createResearchStore({ db: storage.db, now: () => T, timeZone: 'America/New_York' }) };
}
const src = (store, over = {}) => store.addSource({ name: 'SQLite', url: 'https://example.com/feed.atom', ...over });
const e = (id, title = 'T', text = 'body') => ({ id, url: 'https://example.com/' + id, title, text, published: '2026-11-18T10:00:00.000Z' });
const iso = ms => new Date(ms).toISOString();
const count = (storage, table) => storage.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;

test('addSource returns an active source with defaults', () => {
  T = Date.parse('2026-11-19T15:00:00Z');
  const { store } = open();
  const s = src(store);
  assert.match(s.id, /^src-[0-9a-f]{12}$/);
  assert.equal(s.status, 'active');
  assert.equal(s.host, 'example.com');
  assert.equal(s.scheduleMinutes, 360);
  assert.equal(s.failures, 0);
  assert.equal(s.documents, 0);
  assert.equal(s.nextDueAt, '');
});

test('addSource rejects bad input with 400 and a duplicate URL with 409', () => {
  const { store } = open();
  for (const over of [{ name: '' }, { url: 'http://example.com/f' }, { url: 'https://10.0.0.80/f' }, { kind: 'page' },
    { trust: 'gospel' }, { scheduleMinutes: 59 }, { scheduleMinutes: 10081 }]) {
    assert.throws(() => src(store, over), err => err.status === 400, JSON.stringify(over));
  }
  src(store);
  assert.throws(() => src(store), err => err.status === 409);
});

test('saveEntries adds, then ignores unchanged entries', () => {
  const { storage, store } = open();
  const s = src(store);
  assert.deepEqual(store.saveEntries(s.id, [e('a'), e('b')]), { added: 2, revised: 0 });
  assert.deepEqual(store.saveEntries(s.id, [e('a'), e('b')]), { added: 0, revised: 0 });
  assert.equal(count(storage, 'research_documents'), 2);
});

test('a changed entry becomes a new revision and listDocuments shows only the latest', () => {
  const { store } = open();
  const s = src(store);
  store.saveEntries(s.id, [e('a'), e('b')]);
  assert.deepEqual(store.saveEntries(s.id, [e('a', 'T', 'changed')]), { added: 0, revised: 1 });
  const docs = store.listDocuments({ sourceId: s.id });
  assert.equal(docs.length, 2);
  const a = docs.find(d => d.ref === `${s.id}:a`);
  assert.equal(a.revision, 2);
  assert.equal(a.text, 'changed');
});

test('saved text is redacted and clamped', () => {
  const { store } = open();
  const s = src(store);
  const key = 'sk-ant-abcdefghijklmnopqrstuvwxyz0123456789';
  store.saveEntries(s.id, [e('k', 'T', `token ${key} end`), e('t', 'x'.repeat(400)), e('l', 'T', 'y'.repeat(30000))]);
  const docs = store.listDocuments({ sourceId: s.id });
  const by = id => docs.find(d => d.ref === `${s.id}:${id}`);
  assert.ok(!by('k').text.includes(key));
  assert.equal(by('t').title.length, 300);
  assert.equal(by('l').text.length, 20000);
});

test('listDocuments searches with FTS and survives hostile queries', () => {
  const { store } = open();
  const s = src(store);
  store.saveEntries(s.id, [e('a'), e('b')]);
  store.saveEntries(s.id, [e('a', 'T', 'changed')]);
  const hits = store.listDocuments({ q: 'changed' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].revision, 2);
  assert.deepEqual(store.listDocuments({ q: 'nomatch' }), []);
  assert.deepEqual(store.listDocuments({ q: '"' }), []);
});

test('a successful fetch schedules the next one', () => {
  T = Date.parse('2026-11-19T15:00:00Z');
  const { store } = open();
  const s = src(store);
  const r = store.recordFetch(s.id, { ok: true, status: 200, added: 2 });
  assert.equal(r.failures, 0);
  assert.equal(r.lastOkAt, iso(T));
  assert.equal(r.nextDueAt, iso(T + 360 * MIN));
  assert.deepEqual(store.dueSources(10), []);
  T += 361 * MIN;
  assert.equal(store.dueSources(10).length, 1);
});

test('failures back off, never move lastOkAt, and quarantine at five', () => {
  T = Date.parse('2026-11-19T15:00:00Z');
  const { store } = open();
  const s = src(store);
  const okAt = iso(T);
  store.recordFetch(s.id, { ok: true, status: 200 });
  T += 400 * MIN;
  const fail = () => store.recordFetch(s.id, { ok: false, reason: 'HTTP 503', code: 'http_status' });
  let r = fail();
  assert.equal(r.failures, 1);
  assert.equal(r.lastError, 'HTTP 503');
  assert.equal(r.nextDueAt, iso(T + 720 * MIN));
  assert.equal(r.lastOkAt, okAt);
  fail(); fail();
  r = fail();
  assert.equal(r.nextDueAt, iso(T + 1440 * MIN));
  assert.equal(r.status, 'active');
  r = fail();
  assert.equal(r.status, 'quarantined');
  assert.equal(r.lastOkAt, okAt);
  T += 100 * 24 * 60 * MIN;
  assert.deepEqual(store.dueSources(10), []);
});

test('setting a quarantined source active clears failures and the due time', () => {
  const { store } = open();
  const s = src(store);
  for (let i = 0; i < 5; i++) store.recordFetch(s.id, { ok: false, reason: 'x', code: 'c' });
  assert.equal(store.getSource(s.id).status, 'quarantined');
  const r = store.updateSource(s.id, { status: 'active' });
  assert.equal(r.status, 'active');
  assert.equal(r.failures, 0);
  assert.equal(r.nextDueAt, '');
  assert.throws(() => store.updateSource(s.id, { status: 'quarantined' }), err => err.status === 400);
  assert.equal(store.updateSource('src-nope', { name: 'x' }), null);
});

test('changing the URL updates the host and keeps saved documents', () => {
  const { store } = open();
  const s = src(store);
  store.saveEntries(s.id, [e('a')]);
  const r = store.updateSource(s.id, { url: 'https://other.example.org/feed' });
  assert.equal(r.host, 'other.example.org');
  assert.equal(store.listDocuments({ sourceId: s.id })[0].url, 'https://example.com/a');
});

test('retention keeps 2,000 documents (and their FTS rows) and 50 fetch rows', () => {
  const { storage, store } = open();
  const s = src(store);
  const title = i => `docq${String(i).padStart(5, '0')}`;
  const all = Array.from({ length: 2005 }, (_, i) => e('e' + i, title(i), 'body'));
  store.saveEntries(s.id, all.slice(0, 1000));
  store.saveEntries(s.id, all.slice(1000));
  assert.equal(count(storage, 'research_documents'), 2000);
  for (let i = 0; i < 5; i++) assert.deepEqual(store.listDocuments({ q: title(i) }), []);
  assert.equal(store.listDocuments({ q: title(2004) }).length, 1);
  T = Date.parse('2026-11-19T15:00:00Z');
  for (let i = 0; i < 30; i++) store.recordFetch(s.id, { ok: true, status: 200 });
  T += 24 * 60 * MIN; // rows of today are never trimmed, so spread the 60 over two days
  for (let i = 0; i < 30; i++) store.recordFetch(s.id, { ok: true, status: 200 });
  assert.equal(count(storage, 'research_fetches'), 50);
  assert.equal(store.listFetches(s.id, 500).length, 50);
});

test('fetchesToday counts only the current local day', () => {
  T = Date.parse('2026-11-19T15:00:00Z');
  const { store } = open();
  const s = src(store);
  store.recordFetch(s.id, { ok: true, status: 200 });
  store.recordFetch(s.id, { ok: true, status: 200 });
  T += 24 * 60 * MIN;
  store.recordFetch(s.id, { ok: true, status: 200 });
  assert.equal(store.fetchesToday(), 1);
});

test('meta stores strings and reports missing keys as null', () => {
  const { store } = open();
  store.setMeta('paused', '1');
  assert.equal(store.getMeta('paused'), '1');
  assert.equal(store.getMeta('missing'), null);
});

test('a second store on the same database sees the same sources', () => {
  const { storage, store } = open();
  const s = src(store);
  const again = createResearchStore({ db: storage.db, now: () => T, timeZone: 'America/New_York' });
  assert.deepEqual(again.listSources().map(x => x.id), [s.id]);
});

test('the daily fetch count survives trimming', () => {
  T = Date.parse('2026-11-19T15:00:00Z');
  const { storage, store } = open();
  const s = src(store);
  for (let i = 0; i < 60; i++) store.recordFetch(s.id, { ok: true, status: 200 });
  assert.equal(store.fetchesToday(), 60);
  T += 24 * 60 * MIN;
  store.recordFetch(s.id, { ok: true, status: 200 });
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM research_fetches WHERE source_id = ?').get(s.id).n, 50);
  assert.equal(store.fetchesToday(), 1);
});

test('leaving quarantine through paused still resets failures and the due time', () => {
  const { store } = open();
  const s = src(store);
  for (let i = 0; i < 5; i++) store.recordFetch(s.id, { ok: false, reason: 'x', code: 'c' });
  let r = store.updateSource(s.id, { status: 'paused' });
  assert.equal(r.status, 'paused');
  assert.equal(r.failures, 5);
  r = store.updateSource(s.id, { status: 'active' });
  assert.equal(r.status, 'active');
  assert.equal(r.failures, 0);
  assert.equal(r.nextDueAt, '');
  const q = src(store, { url: 'https://example.com/other.atom' });
  for (let i = 0; i < 5; i++) store.recordFetch(q.id, { ok: false, reason: 'x', code: 'c' });
  assert.equal(store.updateSource(q.id, { status: 'retired' }).failures, 5);
});

test('listDocuments pages with a cursor and an unknown cursor is a 410', () => {
  const { store } = open();
  const s = src(store);
  store.saveEntries(s.id, Array.from({ length: 5 }, (_, i) => e('p' + i)));
  const one = store.listDocuments({ sourceId: s.id, limit: 3 });
  const two = store.listDocuments({ sourceId: s.id, limit: 3, before: one[2].id });
  assert.deepEqual(one.map(d => d.ref.split(':')[1]), ['p4', 'p3', 'p2']);
  assert.deepEqual(two.map(d => d.ref.split(':')[1]), ['p1', 'p0']);
  assert.throws(() => store.listDocuments({ sourceId: s.id, before: 'doc-000000000000' }), err => err.status === 410 && err.message === 'cursor expired');
});

test('search does not match a superseded revision', () => {
  const { store } = open();
  const s = src(store);
  store.saveEntries(s.id, [e('a', 'T', 'oldwording')]);
  store.saveEntries(s.id, [e('a', 'T', 'newwording')]);
  assert.deepEqual(store.listDocuments({ q: 'oldwording' }), []);
  assert.equal(store.listDocuments({ q: 'newwording' }).length, 1);
});

test('the same id twice in one batch', () => {
  const { storage, store } = open();
  const s = src(store);
  assert.deepEqual(store.saveEntries(s.id, [e('a'), e('a')]), { added: 1, revised: 0 });
  assert.deepEqual(store.saveEntries(s.id, [e('b', 'T', 'one'), e('b', 'T', 'two')]), { added: 1, revised: 1 });
  assert.equal(count(storage, 'research_documents'), 3);
});

test('a throw part-way through saveEntries leaves nothing from the batch', () => {
  const { storage, store } = open();
  const s = src(store);
  const bad = { id: 'bad', url: 'https://example.com/bad', get title() { throw new Error('boom'); }, text: 'x', published: '' };
  assert.throws(() => store.saveEntries(s.id, [e('a'), e('b'), bad]), /boom/);
  assert.equal(count(storage, 'research_documents'), 0);
  assert.equal(store.listDocuments({ q: 'body' }).length, 0);
  assert.deepEqual(store.saveEntries(s.id, [e('a')]), { added: 1, revised: 0 });
});

test('listDocuments clamps the limit to 1..200', () => {
  const { store } = open();
  const s = src(store);
  store.saveEntries(s.id, Array.from({ length: 250 }, (_, i) => e('l' + i)));
  assert.equal(store.listDocuments({ limit: 0 }).length, 1);
  assert.equal(store.listDocuments({ limit: 999 }).length, 200);
});

test('a failed fetch leaves documents and lastOkAt alone', () => {
  T = Date.parse('2026-11-19T15:00:00Z');
  const { storage, store } = open();
  const s = src(store);
  store.saveEntries(s.id, [e('a'), e('b')]);
  const ok = store.recordFetch(s.id, { ok: true, status: 200 });
  T += 400 * MIN;
  const r = store.recordFetch(s.id, { ok: false, reason: 'boom', code: 'net' });
  assert.equal(count(storage, 'research_documents'), 2);
  assert.equal(r.lastOkAt, ok.lastOkAt);
  assert.equal(r.documents, 2);
});

test('fetch code and document published are clamped to 40 characters', () => {
  const { store } = open();
  const s = src(store);
  store.recordFetch(s.id, { ok: false, reason: 'x', code: 'c'.repeat(100) });
  assert.equal(store.listFetches(s.id)[0].code.length, 40);
  store.saveEntries(s.id, [{ ...e('a'), published: 'p'.repeat(100) }]);
  assert.equal(store.listDocuments({ sourceId: s.id })[0].published.length, 40);
});

test('saveEntries and recordFetch given a url that is no longer the source url store nothing but the fetch row', () => {
  const { store, storage } = open();
  const s = src(store);
  const old = s.url;
  store.updateSource(s.id, { url: 'https://new.example.org/feed' });
  assert.deepEqual(store.saveEntries(s.id, [e('a')], { url: old }), { added: 0, revised: 0 });
  assert.equal(count(storage, 'research_documents'), 0);
  store.recordFetch(s.id, { ok: true, status: 200, etag: '"old"', lastModified: 'LM', url: old });
  const after = store.getSource(s.id);
  assert.equal(count(storage, 'research_fetches'), 1);
  assert.equal(store.fetchesToday(), 1);
  assert.equal(after.etag, ''); assert.equal(after.lastModified, ''); assert.equal(after.lastOkAt, ''); assert.equal(after.nextDueAt, ''); assert.equal(after.failures, 0);
  store.recordFetch(s.id, { ok: false, reason: 'boom', code: 'x', url: old });
  assert.equal(store.getSource(s.id).failures, 0); assert.equal(store.getSource(s.id).lastError, '');
  // The current url behaves as before.
  assert.equal(store.saveEntries(s.id, [e('a')], { url: after.url }).added, 1);
  store.recordFetch(s.id, { ok: true, status: 200, etag: '"new"', url: after.url });
  assert.equal(store.getSource(s.id).etag, '"new"');
});

test('an entry id longer than 512 characters is stored as a hash in ref', () => {
  const { store, storage } = open();
  const s = src(store);
  const a = e('x'.repeat(5000)), b = e('x'.repeat(4999) + 'y');
  assert.deepEqual(store.saveEntries(s.id, [a, b]), { added: 2, revised: 0 });
  const list = store.listDocuments({ sourceId: s.id });
  assert.equal(list.length, 2);
  for (const d of list) { assert.ok(d.ref.length < 120, d.ref.length); assert.match(d.ref, /^src-[0-9a-f]{12}:sha256:[0-9a-f]{64}$/); }
  assert.deepEqual(store.saveEntries(s.id, [a, b]), { added: 0, revised: 0 });
  assert.equal(count(storage, 'research_documents'), 2);
});
})();

// ==== research-store-step2.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createResearchStore } = require('../app/research/store');

test('research store findings and outcomes lifecycle', () => {
  const db = new DatabaseSync(':memory:');
  const store = createResearchStore({ db });

  // Add source and document
  const src = store.addSource({ name: 'Node.js Releases', url: 'https://nodejs.org/feed.xml' });
  store.saveEntries(src.id, [{
    id: 'entry-1',
    title: 'Node 27 Released',
    text: 'Node.js 27 brings new sqlite features and enhanced streams support.',
    url: 'https://nodejs.org/27'
  }]);

  const docs = store.listDocuments({ sourceId: src.id });
  assert.equal(docs.length, 1);
  const doc = docs[0];

  // Add finding
  const finding = store.addFinding({
    documentId: doc.id,
    sourceId: src.id,
    claim: 'Node 27 brings enhanced SQLite capabilities',
    quote: 'Node.js 27 brings new sqlite features',
    targetProject: 'LocalAI',
    relevance: 'Direct Dependency'
  });

  assert.ok(finding.id.startsWith('fnd-'));
  assert.equal(finding.status, 'extracted');
  assert.equal(finding.claim, 'Node 27 brings enhanced SQLite capabilities');

  // List findings
  const list = store.listFindings({ status: 'extracted' });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, finding.id);

  // Decide finding (keep)
  const kept = store.decideFinding(finding.id, 'kept');
  assert.equal(kept.status, 'kept');
  assert.ok(kept.decidedAt);

  // Record outcome
  const out = store.recordOutcome({ writer: 'host',
    findingId: finding.id,
    changeId: 'chg-123',
    metricName: 'sqlite_query_ms',
    beforeVal: 45.2,
    afterVal: 32.1,
    verdict: 'validated',
    notes: 'Upgrade to Node 27 reduced latency by 13ms'
  });

  assert.ok(out.id.startsWith('out-'));
  assert.equal(out.verdict, 'validated');

  const outcomes = store.listOutcomes(finding.id);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].metricName, 'sqlite_query_ms');
  assert.equal(outcomes[0].beforeVal, 45.2);
  assert.equal(outcomes[0].afterVal, 32.1);
});
})();
