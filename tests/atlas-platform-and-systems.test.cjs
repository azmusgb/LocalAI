'use strict';

// ==== atlas-platform.test.cjs ====
(() => {
// The platform map on Atlas (platform capture spec, design item 4): the four systems plus home-mcp and netmon as nodes,
// one link per consumer system and provider with a mark in words, every declared edge in the table, and the calls with
// no declared edge grouped by repository and calling module. The pure parts are tested here; tests/atlas-platform-ui.mjs
// drives the section in a browser.
const test = require('node:test');
const assert = require('node:assert/strict');

const platform = require('../app/public/atlas-platform.js');

const consumer = (repo, module, state, detail = '') => ({ repo, module, state, detail,
  check: { checked: 'confirmed', consumer_missing: 'consumer missing', not_checked: 'no snapshot' }[state] });
const edge = (id, path, consumers, providerState = 'checked', extra = {}) => {
  const c = consumers.map((x) => consumer(...x));
  let check = 'confirmed';
  if (providerState === 'provider_missing') check = 'provider missing';
  else if (c.some((x) => x.state === 'consumer_missing')) check = 'consumer missing';
  else if (providerState === 'not_checked' || c.some((x) => x.state === 'not_checked')) check = 'no snapshot';
  return { id, contract: null, label: null, state: 'checked', check,
    provider: { repo: 'pi-hub', module: 'hub/app.py', method: 'GET', path, state: providerState, detail: '' }, consumers: c, ...extra };
};
const contracts = (list, undeclared = []) => ({ contracts: list, undeclared, brokenCount: 0, commits: {} });

const FIXTURE = contracts([
  edge('records-v1', '/api/records', [['localai', 'app/pi-hub.js', 'checked'], ['home-mcp', 'src/home_mcp/server.py', 'not_checked', "home-mcp isn't mapped"]]),
  edge('now-summary', '/api/now', [['localai', 'app/pi-hub.js', 'consumer_missing', 'Declared but not found']]),
  edge('print-lab-sync', '/api/lab/{project}/sync', [['print-lab', 'lab/sync.py', 'checked']]),
  edge('display-feed', '/api/display/feed', [['bambuhelper-smart-display', 'firmware/feed.cpp', 'not_checked', 'firmware source, not parsed']]),
]);

test('the six platform nodes are always there, with the smart display and netmon notes', () => {
  const m = platform.platformModel(null, contracts([]));
  assert.deepEqual(m.nodes.map((n) => n.id), ['pi-hub', 'localai', 'print-lab', 'bambuhelper-smart-display', 'home-mcp', 'netmon']);
  assert.equal(m.nodes.find((n) => n.id === 'netmon').note, 'Writes files, no HTTP link');
  assert.equal(m.nodes.find((n) => n.id === 'bambuhelper-smart-display').note, 'Firmware source, not parsed');
  assert.equal(m.state, 'empty');
});

test('one link per consumer system and provider, its mark the worst of its routes, in words', () => {
  const m = platform.platformModel(null, FIXTURE);
  assert.equal(m.state, 'ready');
  const byId = Object.fromEntries(m.links.map((l) => [l.id, l]));
  assert.deepEqual(Object.keys(byId).sort(), ['bambuhelper-smart-display>pi-hub', 'home-mcp>pi-hub', 'localai>pi-hub', 'print-lab>pi-hub']);
  assert.equal(byId['localai>pi-hub'].mark.text, 'Missing');
  assert.equal(byId['localai>pi-hub'].routes.length, 2);
  assert.equal(byId['print-lab>pi-hub'].mark.text, 'Confirmed');
  assert.equal(byId['home-mcp>pi-hub'].mark.text, 'Not checked', 'home-mcp is judged by its own consumer, not the edge as a whole');
  assert.equal(byId['bambuhelper-smart-display>pi-hub'].mark.tone, 'unknown');
  assert.ok(!m.links.some((l) => l.from === 'netmon' || l.to === 'netmon'), 'netmon has no HTTP link');
});

test('a missing provider marks every consumer link missing', () => {
  const m = platform.platformModel(null, contracts([edge('x', '/api/x', [['localai', 'a.js', 'checked'], ['print-lab', 'b.py', 'checked']], 'provider_missing')]));
  assert.deepEqual(m.links.map((l) => l.mark.text), ['Missing', 'Missing']);
});

test('the layout gives one position per node and one path per link', () => {
  const m = platform.platformModel(null, FIXTURE);
  const lay = platform.platformLayout(m.nodes, m.links);
  assert.equal(lay.nodes.length, 6);
  assert.deepEqual(lay.nodes.map((n) => n.id).sort(), m.nodes.map((n) => n.id).sort());
  for (const n of lay.nodes) assert.ok(n.x > 0 && n.x < lay.width && n.y > 0 && n.y < lay.height, `${n.id} inside the frame`);
  assert.equal(new Set(lay.nodes.map((n) => `${n.x},${n.y}`)).size, 6, 'no two nodes share a place');
  assert.equal(lay.paths.length, m.links.length);
  for (const p of lay.paths) {
    assert.match(p.d, /^M[\d. -]+C[\d. -]+L[\d. -]+$/);
    assert.ok(Number.isFinite(p.mx) && Number.isFinite(p.my));
  }
  const pi = lay.nodes.find((n) => n.id === 'pi-hub'), lab = lay.nodes.find((n) => n.id === 'print-lab');
  assert.ok(pi.y < lab.y, 'the provider sits above its consumers');
  const marks = lay.paths.map((p) => p.mx).sort((a, b) => a - b);
  for (let i = 1; i < marks.length; i++) assert.ok(marks[i] - marks[i - 1] >= 100, 'marks never crowd each other');
});

test('a provider that is also a consumer (Pi Hub calling Local AI) keeps its mark clear of a second consumer of the same provider', () => {
  const local = (id, path, consumers) => ({ ...edge(id, path, consumers), provider: { repo: 'localai', module: 'app/server.js', method: 'GET', path, state: 'checked', detail: '' } });
  const m = platform.platformModel(null, contracts([
    edge('now-summary', '/api/now', [['localai', 'app/pi-hub.js', 'checked']]),
    edge('display-feed-hub', '/api/display/feed', [['bambuhelper-smart-display', 'firmware/feed.cpp', 'not_checked']]),
    local('display-feed', '/api/display/feed', [['bambuhelper-smart-display', 'firmware/feed.cpp', 'not_checked']]),
    local('pi-hub-status', '/api/contract/status', [['pi-hub', 'hub/assistant_api.py', 'not_checked']]),
    local('pi-hub-models', '/api/contract/models', [['pi-hub', 'hub/assistant_api.py', 'not_checked']])
  ]));
  const ids = m.links.map((l) => l.id);
  assert.ok(ids.includes('pi-hub>localai') && ids.includes('bambuhelper-smart-display>localai'), 'both consumers link to Local AI');
  const lay = platform.platformLayout(m.nodes, m.links);
  const pos = Object.fromEntries(lay.nodes.map((n) => [n.id, n]));
  const { MARK_W, MARK_H, MARK_GAP, FRAME_MIN_PX, CANVAS_PX } = platform.MARK;
  const same = lay.paths.find((p) => p.id === 'pi-hub>localai'), up = lay.paths.find((p) => p.id === 'bambuhelper-smart-display>localai');
  assert.ok(same.my > pos['pi-hub'].y, 'a link between two top-row nodes marks below its node, where the bottom row does not reach');
  for (const width of [FRAME_MIN_PX, 900, 1200]) {
    const gapX = Math.abs(same.mx - up.mx) * width / lay.width - MARK_W, gapY = Math.abs(same.my - up.my) * CANVAS_PX / lay.height - MARK_H;
    assert.ok(Math.max(gapX, gapY) >= MARK_GAP, `the two marks come within ${MARK_GAP}px at ${width}px wide`);
  }
});

test('a layout with no links still places every node', () => {
  const m = platform.platformModel(null, contracts([]));
  const lay = platform.platformLayout(m.nodes, m.links);
  assert.equal(lay.nodes.length, 6);
  assert.equal(lay.paths.length, 0);
});

test('120 edges still produce a complete table, one row per declared edge, in full', () => {
  const list = Array.from({ length: 120 }, (_, i) => edge(`edge-${i}`, `/api/route-${i}`, [['localai', `app/m${i}.js`, i % 3 ? 'checked' : 'consumer_missing']]));
  const rows = platform.tableRows(platform.platformModel(null, contracts(list)));
  assert.equal(rows.length, 120);
  assert.deepEqual(rows.map((r) => r.id), list.map((e) => e.id));
  const r0 = rows[0];
  assert.equal(r0.route, 'GET /api/route-0');
  assert.equal(r0.provider, 'Pi Hub · hub/app.py');
  assert.deepEqual(r0.consumers.map((c) => c.text), ['Local AI · app/m0.js']);
  assert.equal(r0.mark.text, 'Missing');
  assert.equal(rows[1].mark.text, 'Confirmed');
});

test('the edge mark reads the check: confirmed, missing (either side) and not checked', () => {
  assert.deepEqual(platform.markFor('confirmed'), { key: 'confirmed', text: 'Confirmed', tone: 'ok' });
  assert.equal(platform.markFor('provider missing').text, 'Missing');
  assert.equal(platform.markFor('consumer missing').text, 'Missing');
  assert.equal(platform.markFor('no snapshot').text, 'Not checked');
  assert.equal(platform.markFor('anything else').text, 'Not checked');
});

test('calls with no declared edge are grouped by repository, then by calling module, biggest first', () => {
  const und = [
    ...Array.from({ length: 6 }, (_, i) => ({ repo: 'localai', module: 'app/ollama.js', method: null, path: `/api/t${i}`, line: i + 1 })),
    { repo: 'localai', module: 'host/mac-watch/watch.py', method: 'POST', path: '/api/notify/mac-watch', line: 180 },
    ...Array.from({ length: 3 }, (_, i) => ({ repo: 'pi-hub', module: 'hub/bambuddy.py', method: 'GET', path: `/api/v1/x${i}`, line: 10 + i })),
  ];
  const groups = platform.groupUndeclared(und);
  assert.deepEqual(groups.map((g) => [g.repo, g.count]), [['localai', 7], ['pi-hub', 3]]);
  assert.deepEqual(groups[0].modules.map((m) => [m.module, m.calls.length]), [['app/ollama.js', 6], ['host/mac-watch/watch.py', 1]]);
  assert.equal(groups[0].label, 'Local AI');
  assert.deepEqual(platform.groupUndeclared(null), []);
});

test('loading, an error from the server and an error from the browser each say so', () => {
  assert.equal(platform.platformModel(null, null).state, 'loading');
  const server = platform.platformModel(null, { error: { code: 'contracts_load_error', message: 'Contracts file not found.' }, contracts: [] });
  assert.equal(server.state, 'error');
  assert.equal(server.message, 'Contracts file not found.');
  const browser = platform.platformModel(null, { error: 'HTTP 500', contracts: [] });
  assert.equal(browser.state, 'error');
  assert.equal(browser.message, 'HTTP 500');
});

test('a node takes its label and map freshness from the systems list when it has them', () => {
  const systems = { hosts: [{ id: 'pc', repos: [
    { repo: 'localai', label: 'Local AI', snapshot: { commit: 'a'.repeat(40) }, freshness: { state: 'current' } },
    { repo: 'print-lab', label: 'Print lab', snapshot: null, freshness: { state: 'no snapshot' } }] }] };
  const m = platform.platformModel(systems, FIXTURE);
  assert.equal(m.nodes.find((n) => n.id === 'localai').line, 'Map matches the running release');
  assert.equal(m.nodes.find((n) => n.id === 'print-lab').line, 'Not mapped yet');
  assert.equal(m.nodes.find((n) => n.id === 'pi-hub').line, '', 'no systems row, no line');
});

test('two consumers from one repository on one edge: the link, its route and the table all take the worst', () => {
  const m = platform.platformModel(null, contracts([edge('records-v1', '/api/records',
    [['localai', 'app/pi-hub.js', 'checked'], ['localai', 'app/atlas-releases.js', 'consumer_missing', 'Declared but not found']])]));
  const link = m.links.find((l) => l.id === 'localai>pi-hub');
  assert.equal(link.routes.length, 1, 'one route for the edge, not two');
  assert.equal(link.routes[0].mark.text, 'Missing');
  assert.equal(link.mark.text, 'Missing');
  assert.equal(platform.tableRows(m)[0].mark.text, 'Missing');
  const reversed = platform.platformModel(null, contracts([edge('records-v1', '/api/records',
    [['localai', 'app/atlas-releases.js', 'consumer_missing'], ['localai', 'app/pi-hub.js', 'checked']])]));
  assert.equal(reversed.links[0].routes[0].mark.text, 'Missing', 'order does not matter');
});

test('a route keeps the consumer system\'s mark and the whole edge\'s mark apart', () => {
  const m = platform.platformModel(null, FIXTURE);
  const route = m.links.find((l) => l.id === 'localai>pi-hub').routes.find((r) => r.edge.id === 'records-v1');
  assert.equal(route.mark.text, 'Confirmed', 'for Local AI');
  assert.equal(route.edge.mark.text, 'Not checked', 'the whole contract: home-mcp is not mapped');
});

test('a repository in the systems list that no contract names still gets a node', () => {
  const systems = { hosts: [{ id: 'mac', repos: [{ repo: 'garage-door', label: 'Garage door', snapshot: null }] }] };
  const m = platform.platformModel(systems, contracts([]));
  const n = m.nodes.find((x) => x.id === 'garage-door');
  assert.ok(n, 'appended');
  assert.equal(n.label, 'Garage door');
  assert.equal(m.nodes.length, 7);
  assert.equal(m.nodes.filter((x) => x.id === 'localai').length, 1, 'no repeats');
});

test('the table says why an edge is not confirmed, in the contract check\'s own words, and names the live commits', () => {
  const broken = edge('gone', '/api/gone', [['localai', 'app/x.js', 'checked']], 'provider_missing');
  broken.provider.detail = 'pi-hub does not serve /api/gone at e693e6e';
  const withCommits = { ...FIXTURE, contracts: [broken, ...FIXTURE.contracts], commits: { localai: '9cce9df000000000', 'pi-hub': 'e693e6e000000000' } };
  const m = platform.platformModel(null, withCommits);
  assert.deepEqual(m.commits, [{ repo: 'pi-hub', label: 'Pi Hub', commit: 'e693e6e' }, { repo: 'localai', label: 'Local AI', commit: '9cce9df' }]);
  const notes = Object.fromEntries(platform.tableRows(m).map((r) => [r.id, r.note]));
  assert.equal(notes.gone, 'pi-hub does not serve /api/gone at e693e6e');
  assert.equal(notes['now-summary'], 'Declared but not found');
  assert.equal(notes['records-v1'], "home-mcp isn't mapped");
  assert.equal(notes['print-lab-sync'], '', 'a confirmed edge has nothing to explain');
  assert.deepEqual(platform.platformModel(null, FIXTURE).commits, []);
});

test('table rows say which provider and consumer modules can be shown on the map, and why not when they cannot', () => {
  const rows = Object.fromEntries(platform.tableRows(platform.platformModel(null, FIXTURE)).map((r) => [r.id, r]));
  const ok = rows['print-lab-sync'];
  assert.deepEqual(ok.providerRef, { repo: 'pi-hub', module: 'hub/app.py', show: { enabled: true, label: 'Show on map: hub/app.py in Pi Hub', reason: '' } });
  assert.deepEqual(ok.consumers[0].show, { enabled: true, label: 'Show on map: lab/sync.py in Print lab', reason: '' });
  assert.equal(ok.consumers[0].repo, 'print-lab');
  const [local, hubMcp] = rows['records-v1'].consumers;
  assert.equal(local.show.enabled, true);
  assert.deepEqual(hubMcp.show, { enabled: false, label: 'Show on map: src/home_mcp/server.py in home-mcp', reason: 'no snapshot' });
  assert.deepEqual(rows['display-feed'].consumers[0].show.reason, 'firmware source, not parsed');
  assert.equal(rows['now-summary'].consumers[0].show.reason, 'module not in this map', 'a call the scanner did not find has no module to show');
  const ps = platform.platformModel(null, contracts([edge('ps', '/api/ps', [['localai', 'deploy/x.ps1', 'not_checked', 'deploy/x.ps1: PowerShell source, not scanned in localai at eeeeeee']])]));
  assert.equal(platform.tableRows(ps)[0].consumers[0].show.reason, 'source not scanned');
  const gone = edge('gone', '/api/gone', [['localai', 'app/x.js', 'checked']], 'provider_missing');
  gone.provider.detail = 'pi-hub does not serve /api/gone';
  const g = platform.tableRows(platform.platformModel(null, contracts([gone])))[0];
  assert.deepEqual([g.providerRef.show.enabled, g.providerRef.show.reason], [false, 'module not in this map']);
  const bare = platform.tableRows(platform.platformModel(null, contracts([edge('b', '/api/b', [['print-lab', 'lab/x.py', 'not_checked']])])))[0];
  assert.equal(bare.consumers[0].show.reason, 'no snapshot');
});

test('no two link marks overlap or touch, for every declared edge, at every width the graph is drawn', () => {
  const declared = require('../app/atlas/contracts.json').map((c) => ({ ...c, check: 'no snapshot',
    provider: { ...c.provider, state: 'checked' }, consumers: c.consumers.map((x) => ({ ...x, state: 'not_checked' })) }));
  const m = platform.platformModel(null, { contracts: declared, undeclared: [], brokenCount: 0, commits: {} });
  assert.equal(m.nodes.length, 6);
  const lay = platform.platformLayout(m.nodes, m.links);
  assert.equal(lay.paths.length, m.links.length, 'every link has a mark');
  const { MARK_W, MARK_H, MARK_GAP, FRAME_MIN_PX, CANVAS_PX } = platform.MARK;
  // The frame is 24rem tall for HEIGHT units and as wide as its container, which is at least FRAME_MIN_PX when drawn.
  for (const width of [FRAME_MIN_PX, 900, 1200]) {
    const boxes = lay.paths.map((p) => ({ id: p.id, x: p.mx * width / lay.width, y: p.my * CANVAS_PX / lay.height }));
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j];
      const apartX = Math.abs(a.x - b.x) - MARK_W, apartY = Math.abs(a.y - b.y) - MARK_H;
      assert.ok(Math.max(apartX, apartY) >= MARK_GAP, `${a.id} and ${b.id} marks come within ${MARK_GAP}px at ${width}px wide (x gap ${apartX.toFixed(1)}, y gap ${apartY.toFixed(1)})`);
    }
  }
});
})();

// ==== atlas-releases.test.cjs ====
(() => {
// Step 10 (platform baseline 6.4): Atlas snapshots each live release's commit, from Pi Hub's release records.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createAtlasReleaseTrigger, liveCommits } = require('../app/atlas-releases.js');

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), D = 'd'.repeat(40);
const records = (...rows) => ({ records: rows.map(([target, commit]) => ({ id: `release:${target}`, detail: { commit } })) });
const REPOS = ['localai', 'pi-hub', 'print-lab'];

function harness({ body, have = [], answers = [], clock = 1_000_000 } = {}) {
  const asked = [], fetched = [];
  let t = clock;
  const trigger = createAtlasReleaseTrigger({
    hubUrl: 'http://hub.test',
    fetchImpl: async (url) => { fetched.push(String(url)); if (body instanceof Error) throw body; return { ok: true, json: async () => body }; },
    snapshots: { list: () => ({ repos: REPOS, snapshots: have.map(([repo, commit]) => ({ repo, commit })) }) },
    requestSnapshot: async (repo, commit) => { asked.push([repo, commit]); return answers.length ? answers.shift() : { ok: true, status: 202 }; },
    now: () => t
  });
  return { trigger, asked, fetched, advance: (ms) => { t += ms; } };
}

test('maps release targets to repositories, once per commit, skipping repos Atlas does not keep', () => {
  const body = records(['pi-hub', A], ['localai', B], ['mac-watch', B], ['print-lab', C], ['firmware', D], ['netmon', D], ['x2d-bridge-mac', D]);
  assert.deepEqual(liveCommits(body, new Set(REPOS)).map((x) => [x.repo, x.commit]), [['pi-hub', A], ['localai', B], ['print-lab', C]]);
  assert.deepEqual(liveCommits({ records: [{ id: 'release:localai', detail: { commit: 'abc1234' } }, { id: 'printer', detail: {} }] }, new Set(REPOS)), []);
  assert.deepEqual(liveCommits(null, new Set(REPOS)), []);
});

test('the firmware release record maps to the smart display repository', () => {
  assert.deepEqual(liveCommits(records(['firmware', D]), new Set([...REPOS, 'bambuhelper-smart-display'])),
    [{ target: 'firmware', repo: 'bambuhelper-smart-display', commit: D }]);
  assert.deepEqual(liveCommits(records(['firmware', D]), new Set(REPOS)), []); // still skipped while Atlas keeps no such repo
});

test('asks for a snapshot of each live commit it has not got, from GET /api/records', async () => {
  const h = harness({ body: records(['pi-hub', A], ['localai', B], ['print-lab', C]), have: [['localai', B]] });
  assert.deepEqual(await h.trigger.tick(), [`pi-hub@${A}`, `print-lab@${C}`]);
  assert.deepEqual(h.fetched, ['http://hub.test/api/records']);
  assert.deepEqual(h.asked, [['pi-hub', A], ['print-lab', C]]);
});

test('does not ask again while a requested snapshot is pending; asks again after 30 minutes', async () => {
  const h = harness({ body: records(['pi-hub', A]) });
  await h.trigger.tick();
  await h.trigger.tick();
  assert.equal(h.asked.length, 1);
  h.advance(31 * 60 * 1000);
  await h.trigger.tick();
  assert.equal(h.asked.length, 2);
});

test('a refused request is retried next pass; a full queue (429) stops this pass', async () => {
  const h = harness({ body: records(['pi-hub', A], ['localai', B]), answers: [{ ok: false, status: 502 }, { ok: false, status: 429 }] });
  assert.deepEqual(await h.trigger.tick(), []);
  assert.deepEqual(h.asked, [['pi-hub', A], ['localai', B]]);
  assert.deepEqual(await h.trigger.tick(), [`pi-hub@${A}`, `localai@${B}`]);
});

test('Pi Hub unreachable, or off, asks for nothing and never throws', async () => {
  const h = harness({ body: new Error('ECONNREFUSED') });
  assert.deepEqual(await h.trigger.tick(), []);
  assert.equal(h.asked.length, 0);
  const off = createAtlasReleaseTrigger({ hubUrl: 'off', snapshots: { list: () => ({ repos: [], snapshots: [] }) }, requestSnapshot: async () => ({ ok: true }) });
  assert.deepEqual(await off.tick(), []);
  assert.equal(off.start(), null);
});

test('the Architecture page opens #architecture?repo=&commit= (Pi Hub Versions links there)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '../app/public/architecture.js'), 'utf8');
  assert.match(src, /function fromHash\(\)/);
  assert.match(src, /addEventListener\('hashchange'/);
  const server = fs.readFileSync(path.resolve(__dirname, '../app/server.js'), 'utf8');
  assert.match(server, /require\('\.\/atlas-releases'\)\.createAtlasReleaseTrigger\(/);
});
})();

// ==== atlas-systems-strip.test.cjs ====
(() => {
// The Systems strip on Architecture (Atlas redesign spec, PR 4): one card per host, its services in one line, and its
// repositories as "mapped · <commit> · <age>" or "no snapshot yet". The pure parts are tested here; tests/atlas-map-ui.mjs
// drives the strip in a browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const strip = require('../app/public/atlas-systems.js');
const NOW = Date.parse('2026-11-05T00:00:00Z');
const A = 'a'.repeat(40), B = 'b'.repeat(40);
const svc = (id, label, state, severity, extra = {}) => ({ id, label, state, severity, headline: '', stale: false, ...extra });

test('a host with every service fine says so in one calm line', () => {
  assert.deepEqual(strip.hostHealth({ services: [svc('hub', 'Hub', 'ok', 'ok'), svc('pi', 'Raspberry Pi', 'ok', 'ok')] }),
    { text: '2 services · all fine', tone: 'ok' });
  assert.deepEqual(strip.hostHealth({ services: [svc('backups', 'Backups', 'ok', 'ok')] }), { text: '1 service · fine', tone: 'ok' });
  assert.deepEqual(strip.hostHealth({ services: [] }), { text: '', tone: '' });
});

test('services that need a look are named, a problem outranks attention, and info is fine', () => {
  const h = { services: [svc('hub', 'Hub', 'ok', 'ok'), svc('adguard', 'Ad blocking', 'paused', 'attention'),
    svc('plex', 'Movies', 'playing', 'info'), svc('pc', 'Windows PC', 'off', 'problem')] };
  assert.deepEqual(strip.hostHealth(h), { text: '2 of 4 need a look: Windows PC (off), Ad blocking (paused)', tone: 'error' });
});

test('a stale or unknown reading is not called fine', () => {
  const h = { services: [svc('hub', 'Hub', 'ok', 'ok', { stale: true }), svc('pi', 'Raspberry Pi', 'unknown', 'attention')] };
  assert.deepEqual(strip.hostHealth(h), { text: '2 of 2 need a look: Raspberry Pi (unknown), Hub (old reading)', tone: 'warn' });
});

const F = (state, extra = {}) => ({ live: A, scanned: B, behind: null, scanAgeSeconds: 345600, state, ...extra });
const snapB = { commit: B, generatedAt: '2026-10-31T12:00:00Z' };

test('a repository says in words whether its map matches the running release', () => {
  assert.equal(strip.repoLine({ snapshot: null, liveCommit: A, freshness: F('no snapshot', { scanned: null, scanAgeSeconds: null }) }, NOW), 'Not mapped yet');
  assert.equal(strip.repoLine({ snapshot: { commit: A, generatedAt: '2026-11-04T23:00:00Z' }, liveCommit: A, freshness: F('current', { scanned: A, scanAgeSeconds: 3600 }) }, NOW),
    'Map matches the running release · aaaaaaa · today');
  assert.equal(strip.repoLine({ snapshot: snapB, liveCommit: A, freshness: F('behind') }, NOW),
    'Map is of a different commit than the running release · map bbbbbbb, live aaaaaaa · 4 days old');
  assert.equal(strip.repoLine({ snapshot: snapB, liveCommit: null, freshness: F('no release', { live: null }) }, NOW),
    'No release recorded · map bbbbbbb · 4 days old');
});

test('a known commit count is said, an unknown one is left out, and ahead never shows a number', () => {
  assert.equal(strip.repoLine({ snapshot: snapB, liveCommit: A, freshness: F('behind', { behind: 1 }) }, NOW),
    'Map is 1 commit behind the running release · map bbbbbbb, live aaaaaaa · 4 days old');
  assert.equal(strip.repoLine({ snapshot: snapB, liveCommit: A, freshness: F('behind', { behind: 3 }) }, NOW),
    'Map is 3 commits behind the running release · map bbbbbbb, live aaaaaaa · 4 days old');
  for (const behind of [null, -2, 0, NaN]) {
    const line = strip.repoLine({ snapshot: snapB, liveCommit: A, freshness: F('ahead', { behind }) }, NOW);
    assert.equal(line, 'Map is newer than the running release · map bbbbbbb, live aaaaaaa · 4 days old');
    assert.doesNotMatch(line, /-\d/);
  }
  assert.doesNotMatch(strip.repoLine({ snapshot: snapB, liveCommit: A, freshness: F('behind', { behind: -4 }) }, NOW), /-\d|commits/);
});

test('a different commit never reads newer, and says when a map of the running release exists', () => {
  const line = strip.repoLine({ snapshot: snapB, liveCommit: A, atLive: true, freshness: F('behind') }, NOW);
  assert.equal(line, 'Map is of a different commit than the running release · map bbbbbbb, live aaaaaaa · 4 days old · a map of the running release exists');
  assert.doesNotMatch(line, /newer|matches/);
});

test('a repository from an older copy without freshness still reads', () => {
  assert.equal(strip.repoLine({ snapshot: null, liveCommit: A }, NOW), 'Not mapped yet');
  assert.equal(strip.repoLine({ snapshot: snapB, liveCommit: A, atLive: true }, NOW),
    'Map is of a different commit than the running release · map bbbbbbb, live aaaaaaa · 4 days old · a map of the running release exists');
  assert.equal(strip.repoLine({ snapshot: { commit: A, generatedAt: null }, liveCommit: A }, NOW), 'Map matches the running release · aaaaaaa');
  assert.match(strip.repoLine({ snapshot: snapB, liveCommit: A, freshness: F('odd') }, NOW), /^Freshness unknown/);
  assert.equal(strip.repoLine({ snapshot: { commit: B, generatedAt: null }, liveCommit: null }, NOW), 'No release recorded · map bbbbbbb');
});

test('choosing a repository opens its newest snapshot; Local AI opens the latest scan', () => {
  assert.equal(strip.commitFor({ repo: 'localai', snapshot: { commit: B } }), '');
  assert.equal(strip.commitFor({ repo: 'pi-hub', snapshot: { commit: A } }), A);
  assert.equal(strip.commitFor({ repo: 'print-lab', snapshot: null }), '');
});

test('the note says where the list came from and, for a kept copy, how old it is and why', () => {
  assert.deepEqual(strip.sourceNote({ source: 'live', fetchedAt: '2026-11-04T23:59:30Z' }, NOW), { text: 'From Pi Hub, just now.', tone: '' });
  assert.deepEqual(strip.sourceNote({ source: 'cache', fetchedAt: '2026-11-04T22:00:00Z', error: 'Pi Hub could not be reached (timeout).' }, NOW),
    { text: 'Pi Hub could not be reached (timeout). Showing its list from 2 hours ago.', tone: 'warn' });
  assert.deepEqual(strip.sourceNote({ error: { message: 'Pi Hub could not be reached (refused).' } }, NOW),
    { text: 'Pi Hub could not be reached (refused). The map below still works.', tone: 'error' });
});

test('the page loads the strip before the map, it has its own region, and the service worker keeps it', () => {
  const pub = path.join(__dirname, '..', 'app', 'public');
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert.ok(html.indexOf('src="/atlas-systems.js"') > 0 && html.indexOf('src="/atlas-systems.js"') < html.indexOf('src="/architecture.js"'));
  assert.match(html, /<section id="atlasSystems"[^>]*aria-labelledby="atlasSystemsTitle"/);
  assert.match(fs.readFileSync(path.join(pub, 'sw.js'), 'utf8'), /'\/atlas-systems\.js'/);
  const arch = fs.readFileSync(path.join(pub, 'architecture.js'), 'utf8');
  assert.match(arch, /atlas:choose/);
  assert.match(arch, /atlas:source/);
});
})();

// ==== atlas-systems.test.cjs ====
(() => {
// What runs where (Atlas redesign spec, PR 4; decision 2): GET /api/atlas/systems reads Pi Hub's /api/systems (its list
// of hosts, with the status and release records' states), adds each repository's newest snapshot, and keeps the last good
// copy so the strip still draws, with that copy's age, when the Pi can't be reached.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSystems } = require('../app/server/atlas-systems');

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const HUB = {
  as_of: 1793834000.5,
  hosts: [
    { id: 'pi', label: 'Raspberry Pi', runs: 'Always on',
      services: [{ id: 'hub', label: "The hub's sources", state: 'ok', severity: 'ok', headline: 'All sources answer', stale: false }],
      targets: [{ id: 'pi-hub', label: 'Pi Hub', repo: 'azmusgb/pi-hub', atlas: 'pi-hub', state: 'live', commit: A, deployed_at: '2026-11-04T18:00:00-05:00', version: null },
        { id: 'netmon', label: 'netmon', repo: 'azmusgb/netmon', atlas: null, state: 'live', commit: B, deployed_at: null, version: null }] },
    { id: 'pc', label: 'Windows PC', runs: 'May sleep', services: [],
      targets: [{ id: 'localai', label: 'Local AI', repo: 'azmusgb/LocalAI', atlas: 'localai', state: 'live', commit: C, deployed_at: null, version: '2.0.1250' }] },
    { id: 'offsite', label: 'Off-site', runs: 'Google Drive, nightly', services: [], targets: [] },
  ],
};
const SNAPSHOTS = { repos: ['localai', 'pi-hub', 'print-lab'], snapshots: [
  { repo: 'pi-hub', commit: A, generatedAt: '2026-11-04T23:10:00Z' },
  { repo: 'localai', commit: B, generatedAt: '2026-10-31T12:00:00Z' },
] };

function setup({ hub = HUB, fail = false, hubUrl = 'http://hub.test', cache, snaps = SNAPSHOTS } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-systems-'));
  const cachePath = cache === null ? null : path.join(dir, 'atlas-systems.json');
  if (cache) fs.writeFileSync(cachePath, JSON.stringify(cache));
  const calls = [];
  const systems = createSystems({
    hubUrl, cachePath, now: () => Date.parse('2026-11-05T00:00:00Z'),
    snapshots: { list: () => snaps },
    fetchWithTimeout: async (url, opts, ms) => {
      calls.push({ url, ms });
      if (fail) throw new Error('connect ECONNREFUSED 10.0.0.80:80');
      return { ok: true, status: 200, json: async () => hub };
    },
  });
  return { systems, calls, cachePath };
}

test('it reads Pi Hub over the machine path and keeps the hosts in its order', async () => {
  const { systems, calls } = setup();
  const r = await systems.read();
  assert.equal(r.status, 200);
  assert.equal(calls[0].url, 'http://hub.test/api/systems');
  assert.ok(calls[0].ms <= 8000);
  assert.deepEqual(r.body.hosts.map((h) => h.id), ['pi', 'pc', 'offsite']);
  assert.equal(r.body.source, 'live');
  assert.equal(r.body.hubAsOf, '2026-11-04T23:13:20.500Z');
});

test('a mapped repository says its newest snapshot and whether that is the live commit', async () => {
  const { body } = await setup().systems.read();
  const [pi, pc, off] = body.hosts;
  assert.deepEqual(pi.repos, [{ repo: 'pi-hub', label: 'Pi Hub', liveCommit: A, snapshot: { commit: A, generatedAt: '2026-11-04T23:10:00Z' }, atLive: true,
    freshness: { live: A, scanned: A, behind: null, scanAgeSeconds: 3000, state: 'current' } }]);
  assert.deepEqual(pc.repos, [{ repo: 'localai', label: 'Local AI', liveCommit: C, snapshot: { commit: B, generatedAt: '2026-10-31T12:00:00Z' }, atLive: false,
    freshness: { live: C, scanned: B, behind: null, scanAgeSeconds: 388800, state: 'behind' } }]);
  assert.deepEqual(off.repos, []);
  assert.equal(pi.targets.find((t) => t.id === 'netmon').atlas, null, 'netmon is not mapped');
});

test('a repository Atlas keeps but has no snapshot of says so', async () => {
  const hub = structuredClone(HUB);
  hub.hosts[2].targets = [{ id: 'print-lab', label: 'Print lab', repo: 'azmusgb/print-lab', atlas: 'print-lab', state: 'unknown', commit: null }];
  const { body } = await setup({ hub }).systems.read();
  assert.deepEqual(body.hosts[2].repos, [{ repo: 'print-lab', label: 'Print lab', liveCommit: null, snapshot: null, atLive: false,
    freshness: { live: null, scanned: null, behind: null, scanAgeSeconds: null, state: 'no snapshot' } }]);
});

const fresh = async (target, rows) => {
  const hub = structuredClone(HUB);
  hub.hosts[2].targets = [{ id: 'pi-hub', label: 'Pi Hub', repo: 'azmusgb/pi-hub', atlas: 'pi-hub', state: 'live', deployed_at: null, ...target }];
  const { body } = await setup({ hub, snaps: { repos: ['pi-hub'], snapshots: rows } }).systems.read();
  return body.hosts[2].repos[0].freshness;
};

test('freshness: a map at the live commit is current', async () => {
  assert.deepEqual(await fresh({ commit: A }, [{ repo: 'pi-hub', commit: A, generatedAt: '2026-11-04T00:00:00Z' }]),
    { live: A, scanned: A, behind: null, scanAgeSeconds: 86400, state: 'current' });
});

test('freshness: a map older than the live commit is behind, and the count stays null without a distance', async () => {
  const f = await fresh({ commit: C }, [{ repo: 'pi-hub', commit: A, generatedAt: '2026-11-01T00:00:00Z' }]);
  assert.equal(f.state, 'behind');
  assert.equal(f.behind, null);
  assert.equal(f.live, C);
  assert.equal(f.scanned, A);
});

test('freshness: an older ref scanned after the deploy is behind, never newer', async () => {
  const f = await fresh({ commit: C, deployed_at: '2026-11-01T00:00:00Z' }, [{ repo: 'pi-hub', commit: B, generatedAt: '2026-11-04T00:00:00Z' }]);
  assert.equal(f.state, 'behind');
  assert.equal(f.behind, null);
  assert.equal(f.scanned, B);
});

test('freshness: a map of the live commit exists but the newest differs, still behind and never ahead', async () => {
  const f = await fresh({ commit: A }, [{ repo: 'pi-hub', commit: B, generatedAt: '2026-11-04T00:00:00Z' },
    { repo: 'pi-hub', commit: A, generatedAt: '2026-11-01T00:00:00Z' }]);
  assert.equal(f.state, 'behind');
  assert.equal(f.behind, null);
  assert.equal(f.scanned, B);
  const { body } = await setup({ hub: (() => { const h = structuredClone(HUB); h.hosts[2].targets = [{ id: 'pi-hub', label: 'Pi Hub', atlas: 'pi-hub', state: 'live', commit: A }]; return h; })(),
    snaps: { repos: ['pi-hub'], snapshots: [{ repo: 'pi-hub', commit: B, generatedAt: '2026-11-04T00:00:00Z' }, { repo: 'pi-hub', commit: A, generatedAt: '2026-11-01T00:00:00Z' }] } }).systems.read();
  assert.equal(body.hosts[2].repos[0].atLive, true, 'the page says a map of the running release exists');
});

test('freshness: a missing or odd deployed_at changes nothing', async () => {
  const rows = [{ repo: 'pi-hub', commit: B, generatedAt: '2026-11-04T00:00:00Z' }];
  const a = await fresh({ commit: C, deployed_at: null }, rows);
  const b = await fresh({ commit: C, deployed_at: '2030-01-01T00:00:00Z' }, rows);
  assert.deepEqual(a, b);
  assert.equal(a.state, 'behind');
});

test('freshness: a positive count on the row is passed through, a bad one is not', async () => {
  assert.equal((await fresh({ commit: C }, [{ repo: 'pi-hub', commit: B, behind: 3, generatedAt: '2026-11-04T00:00:00Z' }])).behind, 3);
  assert.equal((await fresh({ commit: C }, [{ repo: 'pi-hub', commit: B, behind: -3, generatedAt: '2026-11-04T00:00:00Z' }])).behind, null);
});

test('freshness: a repository with no release record says no release', async () => {
  const f = await fresh({ commit: null }, [{ repo: 'pi-hub', commit: A, generatedAt: '2026-11-04T00:00:00Z' }]);
  assert.deepEqual(f, { live: null, scanned: A, behind: null, scanAgeSeconds: 86400, state: 'no release' });
});

test('freshness: no snapshot says so and has no scan age', async () => {
  assert.deepEqual(await fresh({ commit: A }, []), { live: A, scanned: null, behind: null, scanAgeSeconds: null, state: 'no snapshot' });
});

test('when the Pi cannot be reached the last good copy is served, with its age and why', async () => {
  const first = setup();
  await first.systems.read();
  const saved = JSON.parse(fs.readFileSync(first.cachePath, 'utf8'));
  const { systems } = setup({ fail: true, cache: saved });
  const r = await systems.read();
  assert.equal(r.status, 200);
  assert.equal(r.body.source, 'cache');
  assert.equal(r.body.fetchedAt, '2026-11-05T00:00:00.000Z');
  assert.match(r.body.error, /Pi Hub could not be reached/);
  assert.deepEqual(r.body.hosts.map((h) => h.id), ['pi', 'pc', 'offsite']);
  assert.equal(r.body.hosts[1].repos[0].snapshot.commit, B, 'snapshots are read fresh, not from the copy');
});

test('with no Pi and no copy it says what failed', async () => {
  const r = await setup({ fail: true }).systems.read();
  assert.equal(r.status, 503);
  assert.equal(r.body.error.code, 'atlas_systems_unavailable');
  assert.match(r.body.error.message, /Pi Hub could not be reached/);
  const off = await setup({ hubUrl: 'off', cache: null }).systems.read();
  assert.equal(off.status, 503);
  assert.match(off.body.error.message, /not configured/);
});

test('an answer that is not a list of hosts is not trusted, and never replaces the copy', async () => {
  const first = setup();
  await first.systems.read();
  const saved = fs.readFileSync(first.cachePath, 'utf8');
  const bad = setup({ hub: { hosts: 'nope' }, cache: JSON.parse(saved) });
  const r = await bad.systems.read();
  assert.equal(r.body.source, 'cache');
  assert.match(r.body.error, /not a list of hosts/);
  assert.equal(fs.readFileSync(bad.cachePath, 'utf8'), saved);
});

test('odd fields are dropped or bounded: no unknown keys, no long strings, no bad commits', async () => {
  const hub = { hosts: [{ id: 'pi', label: 'x'.repeat(500), runs: 'Always on', extra: 'secret',
    services: [null, { id: 'hub', label: 'Hub', state: 'ok', severity: 'ok', headline: 'y'.repeat(900), detail: { token: 't' } }],
    targets: [{ id: 'pi-hub', label: 'Pi Hub', atlas: '../../etc', state: 'live', commit: 'not-a-commit' }] }] };
  const { body } = await setup({ hub }).systems.read();
  const [pi] = body.hosts;
  assert.equal(pi.extra, undefined);
  assert.ok(pi.label.length <= 80);
  assert.equal(pi.services.length, 1);
  assert.equal(pi.services[0].detail, undefined);
  assert.ok(pi.services[0].headline.length <= 200);
  assert.equal(pi.targets[0].commit, null);
  assert.equal(pi.targets[0].atlas, null, 'only repositories Atlas keeps are named');
  assert.deepEqual(pi.repos, []);
});

test('the route is served by the Atlas facade', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'server', 'atlas.js'), 'utf8');
  assert.match(src, /p === '\/api\/atlas\/systems'/);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'app', 'server.js'), 'utf8'), /atlas-systems\.json/);
});

test('invalid source timestamps do not discard a valid live host list', async () => {
  for (const as_of of [1e100, -1, null, true, {}, 'not a date']) {
    const { body, status } = await setup({ hub: { ...HUB, as_of } }).systems.read();
    assert.equal(status, 200);
    assert.equal(body.source, 'live');
    assert.equal(body.hubAsOf, null);
    assert.equal(body.hosts.length, HUB.hosts.length);
  }
});
})();
