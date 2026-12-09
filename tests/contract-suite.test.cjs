'use strict';
const { describe: _describe } = require('node:test');

// ==== contract-entries.test.cjs ====
_describe("contract-entries.test.cjs", () => {
// The `pi-hub` consumer entries of app/atlas/contracts.json (amendment A34, P1a): what Pi Hub may rely on from Local AI.
// A breaking change (a documented field removed from a reply, a route dropped from the hub-key allow-list) fails here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createContract } = require('../app/server/contract');

const contracts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'atlas', 'contracts.json'), 'utf8'));
const mine = contracts.filter(c => c.consumers.some(x => x.repo === 'pi-hub') && c.provider.repo === 'localai');
const byRoute = (method, p) => mine.find(c => c.provider.method === method && c.provider.path === p);
const SIX = [['GET', '/api/contract/status'], ['GET', '/api/contract/models'], ['POST', '/api/agents/missions/start'], ['GET', '/api/runs'], ['POST', '/api/runs/cancel'], ['GET', '/api/agents/mission']];

test('each of the six routes has a pi-hub consumer entry with its key, cache and reply fields', () => {
  assert.equal(mine.length, 6);
  for (const [method, p] of SIX) {
    const c = byRoute(method, p);
    assert.ok(c, `${method} ${p} is declared`);
    assert.deepEqual(c.consumers, [{ repo: 'pi-hub', module: 'hub/assistant_api.py' }]);
    assert.equal(c.key, 'hub', `${p} is on the hub key`);
    assert.ok(c.request && typeof c.request === 'object');
    assert.ok(Array.isArray(c.response.fields) && c.response.fields.length > 0);
  }
  assert.equal(byRoute('GET', '/api/contract/status').cache, 'owner');
  assert.equal(byRoute('GET', '/api/contract/models').cache, 'owner');
  for (const [method, p] of SIX.slice(2)) assert.equal(byRoute(method, p).cache, 'none', `${p} is never cached`);
});

test('no route that stays off the hub key is declared for pi-hub', () => {
  const paths = mine.map(c => c.provider.path);
  for (const never of ['/api/runs/retry', '/api/runs/update', '/api/runs/feedback', '/api/agents/run', '/api/chat/stream', '/api/models/pull', '/api/powershell/create', '/api/atlas/ask']) assert.ok(!paths.includes(never), never);
});

function reads() {
  const c = createContract({
    getStatus: async () => ({ overall: 'HEALTHY', services: [], serviceSummary: {} }), gridcraftHealthRead: async () => ({}), artcraftStatusRead: async () => ({}),
    workshopStatusRead: async () => ({ online: true, portalUrl: 'http://x' }), watchRead: () => ({}), ollamaUrl: 'http://o.test', defaultModel: 'm', protectedModels: () => [],
    pullsList: () => [], routingRead: () => ({}), fetchWithTimeout: async () => ({ ok: true, json: async () => ({ models: [] }) })
  });
  return { 'GET /api/contract/status': c.status(), 'GET /api/contract/models': c.models() };
}

test('a documented field removed from a contract read fails; so does a source dropped from it', async () => {
  const out = reads();
  for (const [key, pending] of Object.entries(out)) {
    const [method, p] = key.split(' ');
    const entry = byRoute(method, p), reply = await pending;
    for (const f of entry.response.fields) assert.ok(f in reply, `${p} no longer carries ${f}`);
    assert.deepEqual(Object.keys(reply.sources).sort(), [...entry.response.sources].sort(), `${p} sources`);
    // And a field the code adds is documented, so the entry is the whole contract.
    assert.deepEqual(Object.keys(reply).sort(), [...entry.response.fields].sort(), `${p} fields are exactly the documented ones`);
  }
});

test('the breaking-change check itself catches a removed field', async () => {
  const entry = byRoute('GET', '/api/contract/models');
  const reply = { ...(await reads()['GET /api/contract/models']) };
  delete reply.loaded;
  assert.ok(entry.response.fields.some(f => !(f in reply)), 'a reply without "loaded" is flagged');
});

test('the hub-key allow-list in server.js carries the six routes by method and path, and no other route opens on the hub key alone', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'server.js'), 'utf8');
  const block = src.slice(src.indexOf('routeKeys: {'), src.indexOf('} });', src.indexOf('routeKeys: {')));
  for (const [method, p] of SIX) assert.match(block, new RegExp(`'${p}': req => req\\.method === '${method}' && hubKey\\.authorized\\(req\\)`), `${method} ${p}`);
  const hubOnly = [...block.matchAll(/'(\/api\/[^']+)': req => (?:req\.method === '[A-Z]+' && )?hubKey\.authorized\(req\)/g)].map(m => m[1]);
  assert.deepEqual(hubOnly.sort(), ['/api/agents/mission', '/api/agents/missions/start', '/api/attention', '/api/chat', '/api/contract/models', '/api/contract/status', '/api/display/ai-cards', '/api/lab/projects', '/api/runs', '/api/runs/cancel', '/api/world'].sort());
});
});

// ==== contract-reads.test.cjs ====
_describe("contract-reads.test.cjs", () => {
// Pi Hub's two merged reads (amendment A34, P1a): GET /api/contract/status and /api/contract/models.
// The merge (app/server/contract.js) with stubbed sources: every source up, each down singly, all down, a timeout.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createContract, CONTRACT_VERSION } = require('../app/server/contract');

const SERVICES = { overall: 'HEALTHY', services: [{ name: 'ollama', state: 'HEALTHY' }], serviceSummary: { core: 1, coreUnhealthy: 0 } };
const TAGS = { models: [{ name: 'test-model', digest: 'd1', size: 5 }, { name: 'other:7b' }] };
const PS = { models: [{ name: 'test-model', size_vram: 4 }] };
const boom = msg => () => { throw new Error(msg); };

// Each source is a stub a test can swap for one that throws or never answers.
function make({ stubs = {}, ollama = {}, timeouts = {}, clock } = {}) {
  const fetchWithTimeout = async (url) => {
    const path = new URL(url).pathname;
    const body = ollama[path] === undefined ? (path === '/api/tags' ? TAGS : PS) : ollama[path];
    if (body instanceof Error) throw body;
    if (typeof body === 'function') return body();
    return { ok: true, json: async () => body };
  };
  return createContract({
    now: clock,
    getStatus: async () => SERVICES,
    gridcraftHealthRead: async () => ({ ok: true, gridcraftConnected: true }),
    artcraftStatusRead: async () => ({ ok: true, installed: true, running: false, version: '1.0' }),
    workshopStatusRead: async () => ({ online: true, portalUrl: 'http://10.0.0.28', printer: null }),
    watchRead: () => ({ findings: [], display: null }),
    ollamaUrl: 'http://ollama.test', fetchWithTimeout, defaultModel: 'test-model', protectedModels: () => ['test-model'],
    pullsList: () => [], routingRead: () => ({ cloud: false, providers: [], table: [] }),
    timeouts, ...stubs
  });
}

const STATUS_SOURCES = ['services', 'gridcraft', 'artcraft', 'workshop', 'watch'];
const MODEL_SOURCES = ['installed', 'loaded', 'pulls', 'routing'];

function assertShape(r, names) {
  assert.deepEqual(Object.keys(r.sources).sort(), [...names].sort());
  assert.ok(!Number.isNaN(Date.parse(r.as_of)), 'as_of is an ISO timestamp');
  for (const s of Object.values(r.sources)) {
    assert.ok(['ok', 'failed', 'unknown'].includes(s.state));
    assert.ok(!Number.isNaN(Date.parse(s.checked_at)));
    assert.ok(Date.parse(r.as_of) >= Date.parse(s.checked_at), 'as_of is taken when the merge finished');
    if (s.state === 'ok') assert.equal(s.error, undefined);
    else assert.equal(typeof s.error, 'string');
    assert.equal(s.value, undefined, 'a source carries no data of its own');
  }
}

test('status: every source up', async () => {
  const r = await make().status();
  assertShape(r, STATUS_SOURCES);
  assert.ok(Object.values(r.sources).every(s => s.state === 'ok'));
  assert.equal(r.overall, 'HEALTHY');
  assert.equal(r.services.length, 1);
  assert.equal(r.serviceSummary.core, 1);
  assert.equal(r.gridcraft.gridcraftConnected, true);
  assert.equal(r.artcraft.installed, true);
  assert.equal(r.workshop.online, true);
  assert.deepEqual(r.watch.findings, []);
});

const DOWN = {
  services: { getStatus: boom('probe store unreadable') },
  gridcraft: { gridcraftHealthRead: boom('GridCraft bridge unavailable (ECONNREFUSED)') },
  artcraft: { artcraftStatusRead: boom('Windows computer bridge answered HTTP 500') },
  workshop: { workshopStatusRead: async () => ({ online: false, portalUrl: 'http://10.0.0.28' }) },
  watch: { watchRead: boom('watch store unreadable') }
};
test('status: a Workshop display with no address set is unknown, not failed and not ok', async () => {
  const r = await make({ stubs: { workshopStatusRead: async () => ({ online: false, portalUrl: null }) } }).status();
  assert.equal(r.sources.workshop.state, 'unknown');
  assert.equal(r.workshop, null);
});

test('status: every source down', async () => {
  const r = await make({ stubs: Object.assign({}, ...Object.values(DOWN)) }).status();
  assertShape(r, STATUS_SOURCES);
  assert.ok(Object.values(r.sources).every(s => s.state === 'failed'));
  assert.equal(r.overall, null);
  assert.equal(r.services, null);
  assert.equal(r.serviceSummary, null);
});

test('status: a source that outlives its deadline is failed, and the others still answer', async () => {
  const never = () => new Promise(() => {});
  const started = Date.now();
  const r = await make({ stubs: { gridcraftHealthRead: never }, timeouts: { gridcraft: 40 } }).status();
  assert.ok(Date.now() - started < 2000);
  assert.equal(r.sources.gridcraft.state, 'failed');
  assert.match(r.sources.gridcraft.error, /did not answer within/);
  assert.equal(r.gridcraft, null);
  assert.equal(r.sources.services.state, 'ok');
});

test('models: every source up, with loaded folded in from Ollama', async () => {
  const r = await make().models();
  assertShape(r, MODEL_SOURCES);
  assert.ok(Object.values(r.sources).every(s => s.state === 'ok'));
  assert.deepEqual(r.installed.map(x => x.name), ['test-model', 'other:7b']);
  assert.deepEqual(r.loaded.map(x => x.name), ['test-model']);
  assert.equal(r.defaultInstalled, true);
  assert.equal(r.defaultLoaded, true);
  assert.deepEqual(r.pulls, []);
  assert.equal(r.routing.cloud, false);
  assert.equal(r.default, 'test-model');
  assert.deepEqual(r.protectedModels, ['test-model']);
});

test('models: an installed list that is really empty is ok and empty; a failed one is null', async () => {
  const empty = await make({ ollama: { '/api/tags': { models: [] } } }).models();
  assert.equal(empty.sources.installed.state, 'ok');
  assert.deepEqual(empty.installed, []);
  assert.equal(empty.defaultInstalled, false);
  const down = await make({ ollama: { '/api/tags': new Error('fetch failed') } }).models();
  assert.equal(down.sources.installed.state, 'failed');
  assert.equal(down.installed, null);
  assert.equal(down.defaultInstalled, null);
});

const MODEL_DOWN = {
  installed: { ollama: { '/api/tags': new Error('fetch failed') } },
  loaded: { ollama: { '/api/ps': new Error('fetch failed') } },
  pulls: { stubs: { pullsList: boom('pull list unreadable') } },
  routing: { stubs: { routingRead: boom('routing setting unreadable') } }
};
test('models: an Ollama HTTP error or a malformed body is failed, not an empty list', async () => {
  const bad = { ok: false, status: 500, json: async () => ({}) };
  const r = await make({ ollama: { '/api/tags': () => bad, '/api/ps': () => ({ ok: true, json: async () => { throw new SyntaxError('Unexpected token'); } }) } }).models();
  assert.equal(r.sources.installed.state, 'failed');
  assert.match(r.sources.installed.error, /HTTP 500/);
  assert.equal(r.sources.loaded.state, 'failed');
  assert.equal(r.installed, null);
  assert.equal(r.loaded, null);
});

test('models: an /api/ps reply that parses but is not a model list is failed, not "nothing loaded"', async () => {
  for (const ps of [{}, { models: null }, { models: [{ size: 1 }] }]) {
    const r = await make({ ollama: { '/api/ps': ps } }).models();
    assert.equal(r.sources.loaded.state, 'failed', JSON.stringify(ps));
    assert.match(r.sources.loaded.error, /Malformed Ollama \/api\/ps/);
    assert.deepEqual([r.loaded, r.defaultLoaded], [null, null]);
    assert.equal(r.sources.installed.state, 'ok');
  }
  const none = await make({ ollama: { '/api/ps': { models: [] } } }).models();
  assert.deepEqual([none.sources.loaded.state, none.loaded, none.defaultLoaded], ['ok', [], false]);
});

test('models: every source down, and Ollama timing out', async () => {
  const r = await make({ ollama: { '/api/tags': new Error('fetch failed'), '/api/ps': new Error('fetch failed') }, stubs: { pullsList: boom('x'), routingRead: boom('y') } }).models();
  assertShape(r, MODEL_SOURCES);
  assert.ok(Object.values(r.sources).every(s => s.state === 'failed'));
  const slow = await make({ ollama: { '/api/tags': () => new Promise(() => {}) }, timeouts: { installed: 40 } }).models();
  assert.equal(slow.sources.installed.state, 'failed');
  assert.match(slow.sources.installed.error, /did not answer within/);
  assert.equal(slow.sources.loaded.state, 'ok');
});

test('a source error carries the cause code when the message is only "fetch failed"', async () => {
  const e = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  const r = await make({ ollama: { '/api/tags': e } }).models();
  assert.equal(r.sources.installed.error, 'fetch failed (ECONNREFUSED)');
});

// Every source of both reads, taken down one at a time (table-driven): the read still resolves (the route answers it with
// a fixed 200), that source is failed with its error text and null data, and every other source stays ok with its data.
const EACH = [
  ['status', 'services', DOWN.services, ['overall', 'services', 'serviceSummary']],
  ['status', 'gridcraft', DOWN.gridcraft, ['gridcraft']],
  ['status', 'artcraft', DOWN.artcraft, ['artcraft']],
  ['status', 'workshop', DOWN.workshop, ['workshop']],
  ['status', 'watch', DOWN.watch, ['watch']],
  ['models', 'installed', MODEL_DOWN.installed, ['installed', 'defaultInstalled']],
  ['models', 'loaded', MODEL_DOWN.loaded, ['loaded', 'defaultLoaded']],
  ['models', 'pulls', MODEL_DOWN.pulls, ['pulls']],
  ['models', 'routing', MODEL_DOWN.routing, ['routing']]
];
for (const [read, name, down, keys] of EACH) {
  test(`${read} read: only ${name} down -> it is failed with its error and null data, the rest ok`, async () => {
    const all = read === 'status' ? STATUS_SOURCES : MODEL_SOURCES;
    const r = await make(read === 'status' ? { stubs: down } : down)[read]();
    assertShape(r, all);
    for (const n of all) assert.equal(r.sources[n].state, n === name ? 'failed' : 'ok', `${n} state`);
    assert.match(r.sources[name].error, /\S/);
    for (const k of keys) assert.equal(r[k], null, `${k} is null for a failed source, not empty`);
    const up = await make()[read]();
    for (const k of Object.keys(up).filter(k => k !== 'as_of' && k !== 'sources' && !keys.includes(k))) assert.deepEqual(r[k], up[k], `${k} is unaffected by ${name} being down`);
  });
}

test('contract_version is an integer, the same in both reads, and present when every source is down', async () => {
  assert.equal(CONTRACT_VERSION, 1);
  const up = [await make().status(), await make().models()];
  const down = [await make({ stubs: Object.assign({}, ...Object.values(DOWN)) }).status(),
    await make({ ollama: { '/api/tags': new Error('x'), '/api/ps': new Error('x') }, stubs: { pullsList: boom('x'), routingRead: boom('y') } }).models()];
  for (const r of [...up, ...down]) {
    assert.ok(Number.isInteger(r.contract_version), 'an integer');
    assert.equal(r.contract_version, CONTRACT_VERSION);
  }
  assert.equal(up[0].contract_version, up[1].contract_version);
});
});
