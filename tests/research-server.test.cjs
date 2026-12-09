'use strict';
const { describe: _describe } = require('node:test');

// ==== research-api.test.cjs ====
_describe("research-api.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

// A spawned server, with and without LOCALAI_RESEARCH=on. The real fetcher would reach the network, so the test pauses
// the intake before any source exists: a paused intake makes no network call, whatever the tick finds due. Paths: /api/research/state, /api/research/pause,
// /api/research/sources, /api/research/sources/update, /api/research/sources/fetch, /api/research/documents.
const JSONH = { 'Content-Type': 'application/json' };

async function start(t, research) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-research-api-'));
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, SEARXNG_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off, LOCALAI_PI_HUB_URL: 'off',
      ...(research ? { LOCALAI_RESEARCH: 'on' } : { LOCALAI_RESEARCH: '' }) }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return ready;
}
const post = (base, route, body) => fetch(`${base}${route}`, { method: 'POST', headers: JSONH, body: JSON.stringify(body) });

test('without LOCALAI_RESEARCH the feature is off: state says so and writes are 409', { timeout: 30000 }, async t => {
  const base = await start(t, false);
  const state = await (await fetch(`${base}/api/research/state`)).json();
  assert.equal(state.enabled, false);
  const add = await post(base, '/api/research/sources', { name: 'Example', url: 'https://example.com/feed.atom' });
  assert.equal(add.status, 409); assert.deepEqual(await add.json(), { error: 'research is off' });
  assert.deepEqual(await (await fetch(`${base}/api/research/sources`)).json(), { enabled: false, sources: [] });
  assert.deepEqual(await (await fetch(`${base}/api/research/documents`)).json(), { enabled: false, documents: [] });
});

test('with LOCALAI_RESEARCH=on a source can be added, a private address is refused and the pause sticks', { timeout: 30000 }, async t => {
  const base = await start(t, true);
  const state = await (await fetch(`${base}/api/research/state`)).json();
  assert.equal(state.enabled, true); assert.equal(state.paused, false);
  assert.equal((await post(base, '/api/research/pause', { paused: true })).status, 200);
  const add = await post(base, '/api/research/sources', { name: 'Example', url: 'https://example.com/feed.atom' });
  assert.equal(add.status, 200);
  const { source } = await add.json();
  assert.equal(source.host, 'example.com');
  assert.equal((await post(base, '/api/research/sources', { name: 'LAN', url: 'https://10.0.0.80/feed' })).status, 400);
  const list = await (await fetch(`${base}/api/research/sources`)).json();
  assert.equal(list.sources.length, 1);
  assert.equal((await post(base, '/api/research/sources/update', { id: 'src-none', name: 'x' })).status, 404);
  assert.equal((await post(base, '/api/research/pause', { paused: true })).status, 200);
  assert.equal((await (await fetch(`${base}/api/research/state`)).json()).paused, true);
  // Paused: a fetch is refused before any network call.
  const f = await post(base, '/api/research/sources/fetch', { id: source.id });
  assert.equal(f.status, 409); assert.equal((await f.json()).code, 'paused');
  assert.deepEqual((await (await fetch(`${base}/api/research/documents`)).json()), { enabled: true, documents: [] });
});

test('compose passes both research switches to the container and the env example lists them', () => {
  const root = path.resolve(__dirname, '..');
  const compose = fs.readFileSync(path.join(root, 'deploy/stack/compose.yml'), 'utf8');
  const example = fs.readFileSync(path.join(root, 'deploy/stack/stack.env.example'), 'utf8');
  for (const k of ['LOCALAI_RESEARCH', 'LOCALAI_RESEARCH_READER']) {
    assert.match(compose, new RegExp(`^\\s+${k}: \\$\\{${k}:-\\}$`, 'm'), `${k} is passed through`);
    assert.match(example, new RegExp(`^${k}=$`, 'm'), `${k} is in stack.env.example`);
  }
});
});

// ==== research-promote-server.test.cjs ====
_describe("research-promote-server.test.cjs", () => {
// Promote, outcome and the daily cap, through the real server wiring (app/server.js), not an injected fake.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Storage } = require('../app/storage');
const { createResearchStore } = require('../app/research/store');
const { createResearchRoutes } = require('../app/server/research');
const { guarded } = require('../app/signin');
const { spawnAppServer } = require('./spawn-server.cjs');

const QUOTE = 'async Lifespan state optimization';
function seedFindings(store, n) {
  const src = store.addSource({ name: 'FastAPI Releases', url: 'https://fastapi.tiangolo.com/release.xml' });
  store.saveEntries(src.id, [{ id: 'e1', title: 'FastAPI 0.165', text: `Adds ${QUOTE}.`, url: 'https://fastapi.tiangolo.com/0.165' }]);
  const doc = store.listDocuments({ sourceId: src.id })[0];
  return Array.from({ length: n }, (_, i) => store.addFinding({ documentId: doc.id, sourceId: src.id, claim: `Claim ${i}`, quote: QUOTE, targetProject: 'LocalAI', relevance: 'Direct' }));
}
const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));
const get = (base, p) => fetch(base + p).then(async r => ({ status: r.status, body: await r.json() }));

async function startServer(t, n) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-promote-'));
  const storage = new Storage({ dataDir });
  const ids = seedFindings(createResearchStore({ db: storage.db }), n).map(f => f.id);
  storage.close?.();
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9', LOCALAI_RESEARCH: 'on' } });
  t.after(async () => { child.kill(); await new Promise(r => child.once('exit', r)); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { base: await ready, ids };
}

test('promote on the real server makes an Improve backlog item that quotes the finding between the untrusted markers', { timeout: 40000 }, async t => {
  const { base, ids } = await startServer(t, 1);
  const r = await post(base, '/api/research/findings/promote', { id: ids[0] });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.changeId, 'an item id comes back');
  assert.equal(r.body.finding.status, 'promoted');
  assert.equal(r.body.finding.changeId, r.body.changeId);
  const { items } = (await get(base, '/api/improve/items')).body;
  const item = items.find(i => i.id === r.body.changeId);
  assert.ok(item, 'the item is on the Improve backlog');
  assert.equal(item.stage, 'backlog');
  assert.match(item.fix, /<<<UNTRUSTED_REQUEST\n[\s\S]*UNTRUSTED_REQUEST>>>/);
  const inside = item.fix.split('<<<UNTRUSTED_REQUEST\n')[1].split('\nUNTRUSTED_REQUEST>>>')[0];
  assert.ok(inside.includes(QUOTE), 'quote is inside the markers');
  assert.ok(inside.includes('https://fastapi.tiangolo.com/0.165'), 'source url is inside the markers');
  assert.ok(inside.includes('FastAPI Releases'), 'source name is inside the markers');
  assert.ok(!item.fix.replace(inside, '').includes(QUOTE), 'quote is not outside the markers');
  // The claim is page text too: only inside the markers, never in the title or summary an agent reads as plain text.
  assert.ok(inside.includes('Claim 0'), 'claim is inside the markers');
  assert.equal(item.title, `Research finding ${ids[0]}`);
  for (const k of Object.keys(item)) if (k !== 'fix') assert.ok(!JSON.stringify(item[k]).includes('Claim 0'), `claim leaked into ${k}`);
  assert.ok(!item.fix.replace(inside, '').includes('Claim 0'), 'claim is not outside the markers');
});

test('promote fails closed when no backlog item can be made', async () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:') });
  const [f] = seedFindings(store, 1);
  const base = { intake: { state: () => ({ enabled: true }) }, store, json: (res, s, b) => { res.statusCode = s; res.body = b; }, readBody: async req => req.body, storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; } };
  for (const changes of [undefined, {}, { addResearchItem: () => { throw new Error('disk full'); } }, { addResearchItem: () => null }]) {
    const res = {};
    await createResearchRoutes({ ...base, changes }).apiResearchFindingPromote({ body: { id: f.id } }, res);
    assert.ok(res.statusCode >= 500, `status ${res.statusCode}`);
    assert.ok(res.body.error);
    assert.equal(store.getFinding(f.id).status, 'extracted');
    assert.equal(store.getFinding(f.id).changeId, '');
  }
});

test('/api/improve/outcome needs the sign-in guard like the other research routes', () => {
  assert.equal(guarded('/api/improve/outcome'), true);
  assert.equal(guarded('/api/research/findings'), true);
});

test('recording an outcome moves the finding to validated or refuted, and inconclusive leaves it', () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:') });
  const [a, b, c] = seedFindings(store, 3);
  for (const f of [a, b, c]) store.decideFinding(f.id, 'promoted');
  store.recordOutcome({ writer: 'host', findingId: a.id, metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'validated' });
  store.recordOutcome({ writer: 'host', findingId: b.id, metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'refuted' });
  store.recordOutcome({ writer: 'host', findingId: c.id, metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'inconclusive' });
  assert.equal(store.getFinding(a.id).status, 'validated');
  assert.equal(store.getFinding(b.id).status, 'refuted');
  assert.equal(store.getFinding(c.id).status, 'promoted', 'inconclusive leaves it as the owner decided it');
  assert.throws(() => store.recordOutcome({ writer: 'host', findingId: a.id, metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'great' }), e => e.status === 400);
});

test('the inbox shows at most 10 new findings a day, with the counts, and dismissing does not release more', async () => {
  let clock = Date.parse('2026-11-20T15:00:00Z');
  const store = createResearchStore({ db: new DatabaseSync(':memory:'), now: () => clock, timeZone: 'UTC' });
  const all = seedFindings(store, 14);
  const routes = createResearchRoutes({ intake: { state: () => ({ enabled: true }) }, store, json: (res, s, b) => { res.statusCode = s; res.body = b; }, readBody: async () => ({}), storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; } });
  const list = async q => { const res = {}; await routes.apiResearchFindings({}, res, new URL('http://x/api/research/findings' + q)); return res.body; };
  let r = await list('?status=extracted');
  assert.equal(r.findings.length, 10);
  assert.deepEqual(r.counts, { newToday: 10, cap: 10, waiting: 4 });
  for (const f of r.findings) store.decideFinding(f.id, 'dismissed');
  r = await list('?status=extracted');
  assert.equal(r.findings.length, 0, 'the cap is for the day, not for the screen');
  assert.deepEqual(r.counts, { newToday: 10, cap: 10, waiting: 4 });
  clock = Date.parse('2026-11-21T15:00:00Z');
  r = await list('?status=extracted');
  assert.equal(r.findings.length, 4);
  assert.deepEqual(r.counts, { newToday: 4, cap: 10, waiting: 0 });
  assert.equal(all.length, 14);
});

test('the inbox returns the released findings even when more than 100 are waiting', async () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:'), now: () => Date.parse('2026-11-20T15:00:00Z'), timeZone: 'UTC' });
  seedFindings(store, 150);
  const routes = createResearchRoutes({ intake: { state: () => ({ enabled: true }) }, store, json: (res, s, b) => { res.statusCode = s; res.body = b; }, readBody: async () => ({}), storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; } });
  const res = {};
  await routes.apiResearchFindings({}, res, new URL('http://x/api/research/findings?status=extracted'));
  assert.equal(res.body.findings.length, 10);
  assert.deepEqual(res.body.counts, { newToday: 10, cap: 10, waiting: 140 });
  assert.deepEqual(res.body.findings.map(f => f.claim).sort(), Array.from({ length: 10 }, (_, i) => `Claim ${i}`).sort());
});

// Review of #614: the five defects, each pinned.
const routesFor = (store, changes) => createResearchRoutes({ intake: { state: () => ({ enabled: true }) }, store, changes, json: (res, s, b) => { res.statusCode = s; res.body = b; }, readBody: async req => req.body, storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; } });

test('the unfiltered list shows the day\'s new findings before decided ones', async () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:'), now: () => Date.parse('2026-11-20T15:00:00Z'), timeZone: 'UTC' });
  const all = seedFindings(store, 15);
  for (const f of all.slice(0, 12)) store.decideFinding(f.id, 'kept');
  const res = {};
  await routesFor(store).apiResearchFindings({}, res, new URL('http://x/api/research/findings'));
  const fresh = res.body.findings.filter(f => f.status === 'extracted');
  assert.equal(fresh.length, 3, 'all 3 released findings are in the first page');
  assert.equal(res.body.counts.newToday, 3);
});

test('an outcome needs a decided finding: extracted or dismissed is refused and left as it was', () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:') });
  const [a, b] = seedFindings(store, 2);
  store.decideFinding(b.id, 'dismissed');
  for (const f of [a, b]) {
    const before = store.getFinding(f.id).status;
    assert.throws(() => store.recordOutcome({ writer: 'host', findingId: f.id, metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'validated' }), e => e.status === 409);
    assert.equal(store.getFinding(f.id).status, before);
    assert.equal(store.listOutcomes(f.id).length, 0);
  }
});

test('an outcome keeps the finding linked to its backlog item; the outcome row holds its own change', () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:') });
  const [f] = seedFindings(store, 1);
  store.decideFinding(f.id, 'promoted', { changeId: 'research-' + f.id });
  store.recordOutcome({ writer: 'host', findingId: f.id, changeId: 'chg-789', metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'validated' });
  assert.equal(store.getFinding(f.id).changeId, 'research-' + f.id);
  assert.equal(store.getFinding(f.id).status, 'validated');
  assert.equal(store.listOutcomes(f.id)[0].changeId, 'chg-789');
});

test('promote refuses a finding that is already promoted, dismissed or has a verdict, and makes no item', async () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:') });
  const [p, d, v] = seedFindings(store, 3);
  store.decideFinding(p.id, 'promoted', { changeId: 'research-' + p.id });
  store.decideFinding(d.id, 'dismissed');
  store.decideFinding(v.id, 'promoted', { changeId: 'research-' + v.id });
  store.recordOutcome({ writer: 'host', findingId: v.id, metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'refuted' });
  let made = 0;
  const routes = routesFor(store, { addResearchItem: () => ({ id: `item-${++made}` }) });
  for (const f of [p, d, v]) {
    const before = store.getFinding(f.id);
    const res = {};
    await routes.apiResearchFindingPromote({ body: { id: f.id } }, res);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.deepEqual(store.getFinding(f.id), before);
  }
  assert.equal(made, 0, 'no backlog item was made');
});

// Follow-ups to the #614 review: the four findings left open there.
test('promoting again after its backlog item was rejected is refused, not answered with the closed item', { timeout: 40000 }, async t => {
  const { base, ids } = await startServer(t, 1);
  const first = await post(base, '/api/research/findings/promote', { id: ids[0] });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const rej = await post(base, '/api/improve/item', { id: first.body.changeId, action: 'reject' });
  assert.equal(rej.status, 200, JSON.stringify(rej.body));
  const kept = await post(base, '/api/research/findings/decide', { id: ids[0], status: 'kept' });
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  const again = await post(base, '/api/research/findings/promote', { id: ids[0] });
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.match(again.body.error, /rejected/);
  const { body: { finding } } = { body: { finding: (await get(base, '/api/research/findings?status=kept')).body.findings.find(f => f.id === ids[0]) } };
  assert.equal(finding.status, 'kept', 'the finding is left as it was');
});

test('reading kept or dismissed findings does not use up the day\'s inbox release', async () => {
  const store = createResearchStore({ db: new DatabaseSync(':memory:'), now: () => Date.parse('2026-11-20T15:00:00Z'), timeZone: 'UTC' });
  seedFindings(store, 3);
  const routes = routesFor(store);
  const res = {};
  await routes.apiResearchFindings({}, res, new URL('http://x/api/research/findings?status=kept'));
  assert.equal(res.statusCode ?? 200, 200);
  assert.equal(res.body.counts, undefined, 'no inbox counts for a list that is not the inbox');
  assert.equal(store.getMeta('inbox_released'), null, 'nothing was released by reading kept findings');
});

test('the promoted item keeps the whole evidence quote even with a long claim and long sources', () => {
  const { researchItem } = require('../app/improve');
  const quote = 'q'.repeat(400);
  const longUrl = 'https://example.com/' + 'p'.repeat(280);
  const item = researchItem({ id: 'fnd_1', claim: 'c'.repeat(900), quote, targetProject: 'LocalAI', relevance: 'Direct' },
    [{ name: 'Feed', url: longUrl }, { name: 'Doc', url: longUrl }], '', '2026-11-21T00:00:00Z');
  assert.ok(item.fix.includes(quote), 'the quote is whole inside the markers');
});
});

// ==== research-routes.test.cjs ====
_describe("research-routes.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Readable } = require('node:stream');
const { Storage } = require('../app/storage');
const { createResearchStore } = require('../app/research/store');
const { createIntake } = require('../app/research/intake');
const { createTopicManager } = require('../app/research/topics');
const { createBudget } = require('../app/research/budget');
const { createOutcomes } = require('../app/research/outcomes');
const { createMeasures } = require('../app/research/measures');
const { createResearchRoutes } = require('../app/server/research');
const { json, readBody, storageError } = require('../app/server/http');

const dirs = [];
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

// The seven routes (each is guarded in app/signin.js): GET /api/research/state, POST /api/research/pause,
// GET /api/research/sources, POST /api/research/sources, POST /api/research/sources/update,
// POST /api/research/sources/fetch, GET /api/research/documents.
const ATOM = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>T</title>
 <entry><id>tag:example.com,2026:a</id><title>Alpha release</title><link href="https://example.com/a"/><updated>2026-11-18T10:00:00Z</updated><summary>Adds things.</summary></entry></feed>`;
const T = Date.parse('2026-11-19T15:00:00Z');

function setup({ enabled = true, script, withBudget = false, withMeasures = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'research-routes-'));
  dirs.push(dir);
  const storage = new Storage({ dataDir: dir });
  const store = createResearchStore({ db: storage.db, now: () => T, timeZone: 'UTC' });
  const calls = [];
  const fetcher = { fetchText: async url => { calls.push(url); return script ? script(url) : { ok: true, status: 200, body: ATOM, finalUrl: url, bytes: ATOM.length }; } };
  const intake = createIntake({ store, fetcher, enabled, now: () => T });
  const topics = createTopicManager({ db: storage.db, now: () => T });
  const budget = withBudget ? createBudget({ db: storage.db, store, topics, now: () => T, timeZone: 'UTC' }) : undefined;
  const outcomes = createOutcomes({ db: storage.db, now: () => T });
  const routes = createResearchRoutes({ outcomes, measures: withMeasures ? createMeasures({ db: storage.db }) : undefined, budget, intake, json, readBody, store, storageError, topics });
  return { store, intake, routes, calls, storage, topics };
}
const reqOf = body => Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]), { method: 'POST', headers: {} });
function call(handler, body, url = 'http://x/') {
  return new Promise((resolve, reject) => {
    const res = { writeHead(status) { this.status = status; }, end(text) { resolve({ status: this.status, body: text ? JSON.parse(text) : null }); } };
    Promise.resolve(handler(reqOf(body), res, new URL(url))).catch(reject);
  });
}
const FEED = 'https://example.com/feed.atom';

test('GET /api/research/state answers intake.state()', async () => {
  const { routes, intake } = setup();
  const r = await call(routes.apiResearchState);
  assert.equal(r.status, 200); const { budget, reader, measures, ...rest } = r.body; assert.deepEqual(rest, intake.state()); assert.equal(r.body.enabled, true);
  assert.equal(budget.unreadable, true, 'no budget configured is shown as unreadable, never as nothing used');
  assert.equal(reader.unreadable, true, 'no reader configured is shown as unreadable, never as idle');
  assert.equal(measures.unreadable, true, 'no measures configured is shown as unreadable, never as zero');
});

test('POST /api/research/pause sets and clears the pause; a non-boolean is 400', async () => {
  const { routes } = setup();
  const on = await call(routes.apiResearchPause, { paused: true });
  assert.equal(on.status, 200); assert.equal(on.body.paused, true);
  assert.equal((await call(routes.apiResearchPause, { paused: false })).body.paused, false);
  assert.equal((await call(routes.apiResearchPause, { paused: 'yes' })).status, 400);
  assert.equal((await call(routes.apiResearchPause, {})).status, 400);
});

test('POST /api/research/sources adds; GET /api/research/sources lists; a private address is 400 and stores nothing', async () => {
  const { routes, store } = setup();
  const added = await call(routes.apiResearchSourceAdd, { name: 'Example', url: FEED, topics: ['x'] });
  assert.equal(added.status, 200); assert.equal(added.body.source.name, 'Example');
  const bad = await call(routes.apiResearchSourceAdd, { name: 'x', url: 'https://10.0.0.80/f' });
  assert.equal(bad.status, 400); assert.ok(bad.body.error);
  assert.equal(store.listSources().length, 1);
  assert.equal((await call(routes.apiResearchSourceAdd, { name: 'Again', url: FEED })).status, 409);
  const list = await call(routes.apiResearchSources);
  assert.equal(list.status, 200); assert.equal(list.body.enabled, true); assert.equal(list.body.sources.length, 1);
});

test('POST /api/research/sources/update changes a source; an unknown id is 404; a bad value is 400', async () => {
  const { routes } = setup();
  const { body: { source } } = await call(routes.apiResearchSourceAdd, { name: 'Example', url: FEED });
  const ok = await call(routes.apiResearchSourceUpdate, { id: source.id, name: 'Renamed', status: 'paused' });
  assert.equal(ok.status, 200); assert.equal(ok.body.source.name, 'Renamed'); assert.equal(ok.body.source.status, 'paused');
  const none = await call(routes.apiResearchSourceUpdate, { id: 'src-none', name: 'x' });
  assert.equal(none.status, 404); assert.deepEqual(none.body, { error: 'No such source' });
  assert.equal((await call(routes.apiResearchSourceUpdate, { id: source.id, scheduleMinutes: 5 })).status, 400);
});

test('POST /api/research/sources/fetch stores entries; GET /api/research/documents lists them', async () => {
  const { routes, calls } = setup();
  const { body: { source } } = await call(routes.apiResearchSourceAdd, { name: 'Example', url: FEED });
  const f = await call(routes.apiResearchSourceFetch, { id: source.id });
  assert.equal(f.status, 200); assert.equal(f.body.ok, true); assert.equal(f.body.added, 1); assert.equal(calls.length, 1);
  const d = await call(routes.apiResearchDocuments, undefined, 'http://x/api/research/documents?source=' + source.id);
  assert.equal(d.status, 200); assert.equal(d.body.enabled, true); assert.equal(d.body.documents.length, 1);
  assert.equal((await call(routes.apiResearchDocuments, undefined, 'http://x/?q=alpha&limit=5')).body.documents.length, 1);
  assert.equal((await call(routes.apiResearchDocuments, undefined, 'http://x/?q=zzzz')).body.documents.length, 0);
});

test('fetch outcomes map to statuses: paused 409, unknown 404, not active 409, feed failure 502', async () => {
  const { routes, intake } = setup({ script: () => ({ ok: false, reason: 'timed out', code: 'timeout' }) });
  const { body: { source } } = await call(routes.apiResearchSourceAdd, { name: 'Example', url: FEED });
  const bad = await call(routes.apiResearchSourceFetch, { id: source.id });
  assert.equal(bad.status, 502); assert.equal(bad.body.code, 'timeout');
  assert.equal((await call(routes.apiResearchSourceFetch, { id: 'src-none' })).status, 404);
  await call(routes.apiResearchSourceUpdate, { id: source.id, status: 'paused' });
  const idle = await call(routes.apiResearchSourceFetch, { id: source.id });
  assert.equal(idle.status, 409); assert.equal(idle.body.code, 'not_active');
  intake.setPaused(true);
  const p = await call(routes.apiResearchSourceFetch, { id: source.id });
  assert.equal(p.status, 409); assert.equal(p.body.code, 'paused');
});

test('feature off: GETs answer 200 enabled:false with empty lists, POSTs 409, and nothing is fetched', async () => {
  const { routes, store, calls } = setup({ enabled: false });
  const s = store.addSource({ name: 'Example', url: FEED });
  assert.equal((await call(routes.apiResearchState)).body.enabled, false);
  const src = await call(routes.apiResearchSources);
  assert.equal(src.status, 200); assert.deepEqual(src.body, { enabled: false, sources: [] });
  const docs = await call(routes.apiResearchDocuments, undefined, 'http://x/');
  assert.equal(docs.status, 200); assert.deepEqual(docs.body, { enabled: false, documents: [] });
  for (const [h, b] of [[routes.apiResearchPause, { paused: true }], [routes.apiResearchSourceAdd, { name: 'n', url: 'https://example.org/f' }],
    [routes.apiResearchSourceUpdate, { id: s.id, name: 'x' }], [routes.apiResearchSourceFetch, { id: s.id }]]) {
    const r = await call(h, b);
    assert.equal(r.status, 409); assert.deepEqual(r.body, { error: 'research is off' });
  }
  assert.equal(calls.length, 0); assert.equal(store.listSources().length, 1); assert.equal(store.getSource(s.id).name, 'Example');
});

test('an approved field in a request body changes nothing', async () => {
  const { routes } = setup();
  const plain = await call(routes.apiResearchSourceAdd, { name: 'A', url: FEED });
  const withApproved = await call(routes.apiResearchSourceAdd, { name: 'B', url: 'https://example.com/other.atom', approved: true });
  assert.equal(withApproved.status, 200); assert.equal('approved' in withApproved.body.source, false);
  assert.deepEqual(Object.keys(withApproved.body.source), Object.keys(plain.body.source));
  const upd = await call(routes.apiResearchSourceUpdate, { id: plain.body.source.id, approved: true });
  assert.equal(upd.status, 200); assert.equal('approved' in upd.body.source, false);
  assert.equal((await call(routes.apiResearchPause, { paused: true, approved: true })).status, 200);
});

test('a store that throws is an error status, never an empty list', async () => {
  const { routes, store } = setup();
  store.listSources = () => { throw new Error('database is locked'); };
  const r = await call(routes.apiResearchSources);
  assert.equal(r.status, 503); assert.equal('sources' in r.body, false); assert.match(r.body.error, /could not be read/);
  const s = await call(routes.apiResearchState);
  assert.equal(s.status, 503); assert.equal('enabled' in s.body, false, 'an unreadable state is not shown as off');
  assert.equal((await call(routes.apiResearchSourceAdd, { name: 'n', url: 'https://example.org/f' })).status, 503);
  const { routes: r2, store: st2 } = setup();
  st2.listDocuments = () => { throw new Error('disk I/O error'); };
  const d = await call(r2.apiResearchDocuments, undefined, 'http://x/');
  assert.equal(d.status, 500); assert.equal('documents' in d.body, false);
});

const POSTS = [['apiResearchPause', { paused: true }], ['apiResearchSourceAdd', { name: 'n', url: 'https://example.org/f' }],
  ['apiResearchSourceUpdate', { id: 'x' }], ['apiResearchSourceFetch', { id: 'x' }]];

test('a body that is not valid JSON is 400 on every POST route; too large stays 413', async () => {
  const { routes } = setup();
  for (const [name] of POSTS) {
    const r = await call(routes[name], '{"name": ');
    assert.equal(r.status, 400, name); assert.ok(r.body.error, name);
  }
  const big = await call(routes.apiResearchPause, JSON.stringify({ paused: true, pad: 'x'.repeat(20 * 1024) }));
  assert.equal(big.status, 413);
});

test('feature off: a malformed body on a POST is still 409 research is off', async () => {
  const { routes, calls } = setup({ enabled: false });
  for (const [name] of POSTS) {
    const r = await call(routes[name], '{"name": ');
    assert.equal(r.status, 409, name); assert.deepEqual(r.body, { error: 'research is off' }, name);
  }
  assert.equal(calls.length, 0);
});

test('a document cursor that no longer exists is 410 cursor expired', async () => {
  const { routes } = setup();
  const r = await call(routes.apiResearchDocuments, undefined, 'http://x/?before=doc-gone');
  assert.equal(r.status, 410); assert.deepEqual(r.body, { error: 'cursor expired' });
});

test('fetch codes error and record_failed are 503; a feed failure stays 502', async () => {
  const { routes, store, intake } = setup();
  const { body: { source } } = await call(routes.apiResearchSourceAdd, { name: 'Example', url: FEED });
  // record_failed: the store refuses to write the fetch row.
  const real = store.recordFetch;
  store.recordFetch = () => { throw new Error('database is locked'); };
  const rec = await call(routes.apiResearchSourceFetch, { id: source.id });
  assert.equal(rec.status, 503); assert.equal(rec.body.code, 'record_failed');
  store.recordFetch = real;
  // error: the source lookup throws inside fetchSource (the intake still reads state fine).
  const { routes: r2, store: s2 } = setup();
  const { body: { source: src2 } } = await call(r2.apiResearchSourceAdd, { name: 'Example', url: FEED });
  s2.getSource = () => { throw new Error('disk I/O error'); };
  const err = await call(r2.apiResearchSourceFetch, { id: src2.id });
  assert.equal(err.status, 503); assert.equal(err.body.code, 'error');
  assert.equal(intake.state().unreadable, false);
});

test('an unreadable state is flagged by unreadable:true and answered 503 by the flag, not by wording', async () => {
  const { routes, intake, store } = setup();
  store.listSources = () => { throw new Error('boom'); };
  assert.equal(intake.state().unreadable, true);
  const r = await call(routes.apiResearchState);
  assert.equal(r.status, 503);
});

test('GET /api/research/state carries every model budget cap; a failed read is unreadable, not zero used', async () => {
  const { routes, storage, topics } = setup({ withBudget: true });
  let r = await call(routes.apiResearchState);
  assert.equal(r.status, 200); assert.equal(r.body.budget.unreadable, false);
  const day = r.body.budget.caps.find(c => c.name === 'day.calls');
  assert.deepEqual([day.limit, day.used], [20, 0]); assert.ok(Date.parse(day.resetsAt) > T);
  storage.db.exec('DROP TABLE research_events');
  r = await call(routes.apiResearchState);
  assert.equal(r.status, 200); assert.equal(r.body.budget.unreadable, true); assert.deepEqual(r.body.budget.caps, []);
  void topics;
});

test('POST /api/research/ship-outcome and /defects record as owner and feed the measures on state', async () => {
  const { routes, storage } = setup({ withBudget: true, withMeasures: true });
  assert.equal((await call(routes.apiResearchShipOutcome, { changeId: 'chg-1', outcome: 'shipped' })).status, 200);
  const r = await call(routes.apiResearchShipOutcome, { changeId: 'chg-1', outcome: 'reverted', gateShouldHaveCaught: true, by: 'code' });
  assert.equal(r.status, 200);
  assert.equal(storage.db.prepare("SELECT by FROM research_events WHERE to_state = 'reverted'").get().by, 'owner', 'the body cannot name the writer');
  assert.equal((await call(routes.apiResearchDefect, { defectId: 'd1', source: 'seeded', flaggedByCheck: false })).status, 200);
  const m = (await call(routes.apiResearchState)).body.measures.measures;
  assert.deepEqual([m.regressionEscapes.num, m.regressionEscapes.den], [1, 1]);
  assert.deepEqual([m.defectDetection.num, m.defectDetection.den], [0, 1]);
});

test('record routes (/api/research/ship-outcome, /api/research/defects): invalid 400, unshipped revert 409, not JSON 400, off 409, nothing stored on refusal', async () => {
  const on = setup();
  assert.equal((await call(on.routes.apiResearchShipOutcome, { changeId: 'c', outcome: 'reverted', gateShouldHaveCaught: true })).status, 409);
  assert.equal((await call(on.routes.apiResearchShipOutcome, { changeId: 'c', outcome: 'nope' })).status, 400);
  assert.equal((await call(on.routes.apiResearchDefect, { source: 'seeded' })).status, 400);
  assert.equal((await call(on.routes.apiResearchDefect, 'not json{')).status, 400);
  const off = setup({ enabled: false });
  assert.equal((await call(off.routes.apiResearchDefect, { source: 'seeded', flaggedByCheck: true })).status, 409);
  for (const s of [on, off]) assert.equal(s.storage.db.prepare("SELECT count(*) AS n FROM research_events WHERE entity_type IN ('ship_record','defect_record')").get().n, 0);
});

test('record routes: a failing store is an error status, not success', async () => {
  const { routes, storage } = setup();
  storage.db.exec('DROP TABLE research_events');
  assert.ok((await call(routes.apiResearchDefect, { source: 'seeded', flaggedByCheck: true })).status >= 500);
});
});
