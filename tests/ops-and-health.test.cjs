'use strict';
const { describe: _describe } = require('node:test');

// ==== windows-powershell-quoting.test.cjs ====
_describe("windows-powershell-quoting.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Windows PowerShell 5.1 (what the host runs) drops double quotes inside an argument it passes to a native program,
// so docker --format '{{index .Config.Labels "com.docker.compose.project"}}' reaches docker without them and fails
// ("function "com" not defined"). Templates must avoid double quotes: use {{json ...}} and read it in PowerShell.
test('no docker --format template in a host script contains a double quote', () => {
  const root = path.join(__dirname, '..');
  const files = [];
  (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) walk(p); else if (e.name.endsWith('.ps1')) files.push(p); } })(root);
  const bad = [];
  for (const f of files) fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
    for (const m of line.matchAll(/--format\s+'([^']*)'/g)) if (m[1].includes('"')) bad.push(`${path.relative(root, f)}:${i + 1}`);
  });
  assert.deepEqual(bad, []);
});
});

// ==== powershell-stale.test.cjs ====
_describe("powershell-stale.test.cjs", () => {
// A job the Windows host claimed but never reported on is failed once it is past its timeout plus a grace period.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPowerShell } = require('../app/server/powershell');

const { failStaleRunning } = createPowerShell({ nowIso: () => '2026-11-01T00:00:00.000Z' });
const at = (ms) => new Date(ms).toISOString();

test('a running job past its timeout and the grace period is failed with a reason', () => {
  const now = Date.parse('2026-11-01T00:00:00Z');
  const items = [
    { id: 'ps-old', status: 'running', timeoutSec: 60, hostStartedAt: at(now - (60 + 5 * 60 + 1) * 1000) },
    { id: 'ps-new', status: 'running', timeoutSec: 60, hostStartedAt: at(now - 30 * 1000) },
    { id: 'ps-done', status: 'completed', timeoutSec: 60, hostStartedAt: at(now - 86400000) },
  ];
  assert.equal(failStaleRunning(items, now), true);
  assert.equal(items[0].status, 'failed');
  assert.equal(items[0].exitCode, -1);
  assert.match(items[0].stderr, /never reported a result/);
  assert.equal(items[1].status, 'running');
  assert.equal(items[2].status, 'completed');
  assert.equal(failStaleRunning(items, now), false, 'nothing left to change');
});

test('a running job with no start time is left alone', () => {
  const items = [{ id: 'ps-x', status: 'running', timeoutSec: 60 }];
  assert.equal(failStaleRunning(items, Date.now()), false);
});
});

// ==== notifications-api.test.cjs ====
_describe("notifications-api.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

test('Inbox badge counts what needs the owner, not routine updates', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-notes-'));
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, APP_VERSION: '1.18' } });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = await ready;

  const post = (body) => fetch(base + '/api/notifications/system', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  assert.equal((await post({ kind: 'deploy', title: 'Local AI updated to abc', meta: { outcome: 'deployed' } })).item.level, 'info');
  assert.equal((await post({ kind: 'backup', title: 'Backup finished', meta: { outcome: 'ok' } })).item.level, 'info');
  assert.equal((await post({ kind: 'deploy', title: 'Automatic update failed', meta: { outcome: 'failed' } })).item.level, 'attention');
  assert.equal((await post({ kind: 'monitor', title: 'Search is down' })).item.level, 'attention');
  assert.equal((await post({ kind: 'monitor', title: 'Search is down', meta: { outcome: 'down' } })).item.level, 'attention');
  const inbox = await (await fetch(base + '/api/notifications')).json();
  assert.equal(inbox.items.length, 5);
  assert.equal(inbox.unread, 3);
});
});

// ==== service-impact.test.cjs ====
_describe("service-impact.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

// Home › Needs you shows a down service's impact: it says what stops working, never "Core capability affected".
test('a down core service says what stops working; an optional one says the rest is fine', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-impact-'));
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: off, SEARXNG_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off, GRIDCRAFT_URL: off }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const { services } = await (await fetch(`${base}/api/capabilities`)).json();
  const impact = name => services.find(s => s.name === name)?.impact;
  assert.equal(impact('ollama'), 'Chat, research and missions are unavailable.');
  assert.equal(impact('comfy'), 'Images are unavailable.');
  assert.equal(impact('home'), 'Core appliance unaffected');
  assert.ok(services.every(s => !/capability/i.test(s.impact || '')), 'no developer words');
});
});

// ==== status-checked-at.test.cjs ====
_describe("status-checked-at.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

// The Connections page shows, per service, when the appliance last asked it. That time comes from the probe itself, and a
// probe that could not connect still has one (the page says "No answer at ...", never a healthy-looking blank).
test('/api/status: every service carries the time it was probed, answered or not', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-checked-at-'));
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: off, SEARXNG_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const before = Date.now();
  const status = await (await fetch(`${base}/api/status`)).json();
  const after = Date.now();
  assert.ok(status.services.length >= 5);
  for (const service of status.services) {
    assert.equal(service.state, 'DOWN', `${service.name} is unreachable here`);
    assert.equal(service.statusCode, null);
    const at = Date.parse(service.checkedAt);
    assert.ok(at >= before - 1000 && at <= after + 1000, `${service.name} checkedAt is when it was probed: ${service.checkedAt}`);
  }
});
});

// ==== health-tick.test.cjs ====
_describe("health-tick.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

async function listen(handler) { const s = http.createServer(handler); s.listen(0, '127.0.0.1'); await once(s, 'listening'); return s; }

test('an outage reaches the phone without any page open', { timeout: 30000 }, async t => {
  // Every core service, faked by one server that answers 200 until it is closed.
  const services = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
  const svc = `http://127.0.0.1:${services.address().port}`;
  const pushes = [];
  const pushService = await listen((req, res) => { req.resume(); req.on('end', () => { pushes.push(Date.now()); res.writeHead(201); res.end(); }); });
  const host = `127.0.0.1:${pushService.address().port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-tick-'));
  const { child, ready } = spawnAppServer({ env: {
    DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, PUSH_TEST_ENDPOINT_HOST: host,
    OLLAMA_URL: svc, COMFY_URL: svc, N8N_URL: svc, PROXY_URL: svc, SEARXNG_URL: svc, MAC_AI_HOME_URL: '', MAC_DSH_URL: '',
    HEALTH_SETTLE_MS: '0', HEALTH_TICK_MS: '300', TZ: 'UTC'
  } });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } services.close(); pushService.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = await ready;
  const ua = crypto.createECDH('prime256v1'); ua.generateKeys();
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const { device } = await (await post('/api/push/subscribe', { subscription: { endpoint: `http://${host}/phone`, keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } }, name: 'iPhone' })).json();
  await post('/api/push/devices/update', { id: device.id, quiet: { on: false } });

  await new Promise(r => setTimeout(r, 1200)); // a few healthy ticks
  assert.equal(pushes.length, 0, 'no push while healthy');
  services.closeAllConnections(); await new Promise(r => services.close(r));
  for (let i = 0; i < 60 && !pushes.length; i++) await new Promise(r => setTimeout(r, 200));
  assert.ok(pushes.length >= 1, 'a Down push arrived with no page open');
});
});

// ==== ssrf-guard.test.cjs ====
_describe("ssrf-guard.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Extract and test the validation logic
const workbenchSrc = fs.readFileSync(path.join(__dirname, '../app/server/workbench.js'), 'utf8');

// Test via evaluating isolated functions
const net = require('net');
const dns = require('dns');

test('validateExternalUrl blocks loopback, private RFC1918, and tailnet addresses', async () => {
  // Extract isPrivateIp and validateExternalUrl
  const fnMatch = workbenchSrc.match(/function isPrivateIp[\s\S]*?async function validateExternalUrl[\s\S]*?\n {2}\}/);
  assert.ok(fnMatch, 'Found validation functions');
  
  const evalScope = new Function('net', 'dns', `${fnMatch[0]}; return { isPrivateIp, validateExternalUrl };`);
  const { isPrivateIp, validateExternalUrl } = evalScope(net, dns);

  // Private IPs
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.1.5'), true);
  assert.equal(isPrivateIp('172.16.0.1'), true);
  assert.equal(isPrivateIp('192.168.1.1'), true);
  assert.equal(isPrivateIp('100.80.0.5'), true); // Tailscale/CGNAT
  assert.equal(isPrivateIp('169.254.1.1'), true); // Link local
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('fe80::1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  assert.equal(isPrivateIp('1.1.1.1'), false);

  // Direct IP URL checks
  await assert.rejects(async () => await validateExternalUrl('http://127.0.0.1/test'), /blocked/);
  await assert.rejects(async () => await validateExternalUrl('http://192.168.1.1/admin'), /blocked/);
  await assert.rejects(async () => await validateExternalUrl('http://10.0.0.1:8080'), /blocked/);
  await assert.rejects(async () => await validateExternalUrl('http://localhost:3000'), /blocked/);

  // Allowed public URL
  const u = await validateExternalUrl('https://example.com');
  assert.equal(u.hostname, 'example.com');
});
});

// ==== install-metadata.test.cjs ====
_describe("install-metadata.test.cjs", () => {
// Added to the Home Screen, Local AI should look like one app: the status bar, the splash screen, the page and the
// manifest all on the page background (#0a111c), the page drawing under a translucent iOS status bar, a short name
// under the icon, and an icon Android can mask without cutting off the mark (critique §3.7).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'app', 'public');
const BG = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'ui', 'tokens.json'), 'utf8')).color.bg.dark; // the kit's dark canvas (Pi Hub one home, step 5)
const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.join(PUBLIC, 'manifest.json'), 'utf8'));
const meta = name => { const m = html.match(new RegExp(`<meta\\s+name="${name}"\\s+content="([^"]*)"`, 'i')); return m && m[1]; };
// Width and height from a PNG's IHDR chunk.
const pngSize = file => { const b = fs.readFileSync(file); assert.equal(b.toString('latin1', 1, 4), 'PNG', `${file} is a PNG`); return [b.readUInt32BE(16), b.readUInt32BE(20)]; };

test('the page, theme-color and the manifest share one background colour', () => {
  // The page paints the kit's bg, whose dark value is BG (it was app.css's own --ds-bg, kept equal to the kit's, until that name went).
  assert.match(fs.readFileSync(path.join(PUBLIC, 'app.css'), 'utf8'), /(^|\})html\{background:var\(--ui-bg\)\}/m, 'the page background');
  assert.match(fs.readFileSync(path.join(PUBLIC, 'ui', 'tokens.css'), 'utf8'), new RegExp(`--ui-bg:\\s*${BG}`, 'i'), 'the kit\'s bg');
  assert.equal(meta('theme-color')?.toLowerCase(), BG);
  assert.equal(manifest.background_color.toLowerCase(), BG);
  assert.equal(manifest.theme_color.toLowerCase(), BG);
});

test('iOS: the page runs under a translucent status bar, with a short name under the icon', () => {
  assert.equal(meta('apple-mobile-web-app-status-bar-style'), 'black-translucent');
  assert.equal(meta('apple-mobile-web-app-title'), 'Local AI');
  assert.match(html, /viewport-fit=cover/, 'the page may draw into the safe areas (the header pads itself)');
});

test('the manifest offers a 512px maskable icon whose mark sits inside the safe zone', () => {
  const masks = manifest.icons.filter(i => String(i.purpose || '').split(/\s+/).includes('maskable'));
  assert.ok(masks.length >= 1, 'a maskable icon');
  const icon = masks.find(i => i.sizes === '512x512');
  assert.ok(icon, 'at 512x512');
  const file = path.join(PUBLIC, icon.src.replace(/^\//, ''));
  assert.ok(fs.existsSync(file), `${icon.src} exists`);
  assert.deepEqual(pngSize(file), [512, 512]);
  assert.ok(manifest.icons.some(i => i.sizes === '512x512' && String(i.purpose || 'any').split(/\s+/).includes('any')), 'the plain icon stays for launchers that don\'t mask');
});
});

// ==== quality-events-api.test.cjs ====
_describe("quality-events-api.test.cjs", () => {
// Browser error reports (/api/quality/client-event): opaque "Script error." is dropped, real errors are kept.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

async function startServer(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-glance-'));
  const chats = [];
  const mock = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'test-model' }] }));
      if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
      if (req.url === '/api/chat') { try { chats.push(JSON.parse(body)); } catch {} }
      res.end(JSON.stringify({ message: { content: 'It is sunny.' } }));
    });
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: `http://127.0.0.1:${mock.address().port}`, MODEL: 'test-model',
      COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    if (child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    mock.closeAllConnections(); await new Promise(r => mock.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  return { base, chats };
}

test('opaque script errors are ignored; real errors are stored with the browser that sent them', { timeout: 30000 }, async t => {
  const { base } = await startServer(t);
  const send = (body, ua = 'TestBrowser/1.0') => fetch(`${base}/api/quality/client-event`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': ua }, body: JSON.stringify(body) });
  const opaque = await send({ type: 'error', message: 'Script error.', source: '/', url: 'https://10.0.0.81/' });
  assert.equal(opaque.status, 202);
  assert.deepEqual(await opaque.json(), { ignored: true, reason: 'opaque script error' });
  const real = await send({ type: 'error', message: 'TypeError: x is undefined', source: '/ui.js', line: 12, stack: 'at f (/ui.js:12:3)', url: 'http://h/' });
  assert.equal(real.status, 201);
  assert.equal((await real.json()).item.userAgent, 'TestBrowser/1.0');
  // A "Script error." that does carry a location is still kept: it came from our own code.
  assert.equal((await send({ type: 'error', message: 'Script error.', source: '/ui.js', line: 40, url: 'http://h/' })).status, 201);
  const events = (await (await fetch(`${base}/api/quality`)).json()).events;
  assert.equal(events.filter(e => e.message === 'Script error.').length, 1);
  assert.ok(events.some(e => e.message === 'TypeError: x is undefined'));
});
});

// ==== search-health.test.cjs ====
_describe("search-health.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

// Web research health: the status check asks SearXNG's /healthz, never runs a search of its own each time (that got
// the engines rate-limiting us), and turns DEGRADED when searches find nothing, naming the engines that did not answer.
async function fakeSearx(t, answer) {
  const hits = { healthz: 0, search: 0 };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/healthz') { hits.healthz++; res.end('OK'); return; }
    if (u.pathname === '/search') { hits.search++; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(answer())); return; }
    res.statusCode = 404; res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, hits };
}

async function start(t, searxUrl, env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-search-health-'));
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, SEARXNG_URL: searxUrl, OLLAMA_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off, HEALTH_TICK_MS: '600000', ...env } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  return async () => (await (await fetch(base + '/api/status')).json()).services.find(s => s.name === 'search');
}

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 50)); }
}

test('search is DEGRADED when searches find nothing, and status checks run one test search, not one each', { timeout: 30000 }, async t => {
  const searx = await fakeSearx(t, () => ({ results: [], unresponsive_engines: [['google', 'too many requests'], ['brave', 'timeout']] }));
  const search = await start(t, searx.url);
  const degraded = await until(async () => { const s = await search(); return s.state === 'DEGRADED' && s; });
  assert.match(degraded.error, /Searches find nothing \(not answering: google, brave\)/);
  for (let i = 0; i < 5; i++) await search();
  assert.equal(searx.hits.search, 1, 'one test search, however often status is checked');
  assert.ok(searx.hits.healthz >= 6);
});

test('search stays HEALTHY when searches find results; the test search repeats only after SEARCH_CHECK_MS', { timeout: 30000 }, async t => {
  const searx = await fakeSearx(t, () => ({ results: [{ title: 'a', url: 'https://a.example', content: '' }], unresponsive_engines: [] }));
  const search = await start(t, searx.url, { SEARCH_CHECK_MS: '1500' });
  await search();
  await until(() => searx.hits.search === 1);
  assert.equal((await search()).state, 'HEALTHY');
  await new Promise(r => setTimeout(r, 1700));
  await search();
  await until(() => searx.hits.search === 2);
});
});

// ==== delete-api.test.cjs ====
_describe("delete-api.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnAppServer } = require('./spawn-server.cjs');
const { once } = require('node:events');

// POST /api/items/delete and /api/items/restore against a server whose runs, Library and projects are seeded first.
async function startServer(t, seed) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-delete-'));
  const { Storage } = require('../app/storage');
  const { RunLedger } = require('../app/run-ledger');
  const storage = new Storage({ dataDir });
  const ids = seed(storage, new RunLedger({ storage }));
  storage.close?.();
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, SEARXNG_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const get = async url => (await fetch(base + url)).json();
  return { base, post, get, ids };
}

function seed(storage, ledger) {
  const chat = (title, threadId) => { const r = ledger.create({ type: 'chat', title, threadId }); ledger.complete(r.id, { summary: 'ok' }); return r; };
  const first = chat('Plan the garden'), second = chat('And the watering?', first.threadId), other = chat('Unrelated');
  const live = ledger.create({ type: 'change', title: 'Waiting for your OK' }); ledger.update(live.id, { status: 'awaiting_approval' }); // a running run is marked interrupted at startup; one waiting for approval is not
  for (const it of [
    { id: 'lib-garden', kind: 'conversation', title: 'Plan the garden', status: 'saved', kept: true, createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', meta: { threadId: first.threadId }, data: {} },
    { id: 'lib-note', kind: 'research', title: 'A note', status: 'saved', kept: true, createdAt: '2026-10-18T09:00:00Z', updatedAt: '2026-10-18T09:00:00Z', meta: {}, data: {} }
  ]) storage.upsert('library', it);
  storage.upsert('projects', { id: 'proj-garden', title: 'Garden', name: 'Garden', status: 'active', createdAt: '2026-10-18T08:00:00Z', updatedAt: '2026-10-18T08:00:00Z' });
  ledger.file(other.id, { projectId: 'proj-garden' });
  return { thread: first.threadId, second: second.id, other: other.id, live: live.threadId };
}

test('Delete takes a whole chat out of Work and Library, and Undo brings it back', { timeout: 30000 }, async t => {
  const { post, get, ids } = await startServer(t, seed);
  const runIds = async () => (await get('/api/runs?limit=50')).items.map(x => x.id);
  const libIds = async () => (await get('/api/library')).items.map(x => x.id);
  assert.ok((await runIds()).includes(ids.second));

  const del = await post('/api/items/delete', { items: [{ kind: 'thread', id: ids.thread }] });
  assert.equal(del.status, 200);
  const { trashId, deleted } = await del.json();
  assert.deepEqual(deleted, { runs: 2, library: 1, projects: 0 });
  assert.equal((await runIds()).includes(ids.second), false);
  assert.deepEqual(await libIds(), ['lib-note']);

  const undo = await post('/api/items/restore', { trashId });
  assert.equal(undo.status, 200);
  assert.ok((await runIds()).includes(ids.second));
  assert.deepEqual((await libIds()).sort(), ['lib-garden', 'lib-note']);
  assert.equal((await post('/api/items/restore', { trashId })).status, 404, 'Undo works once');
});

test('Delete refuses a running chat, unknown items, and requests from other sites', { timeout: 30000 }, async t => {
  const { post, base, ids } = await startServer(t, seed);
  const live = await post('/api/items/delete', { items: [{ kind: 'thread', id: ids.live }] });
  assert.equal(live.status, 409);
  assert.match((await live.json()).error, /isn't finished yet\. Stop it first/);
  assert.equal((await post('/api/items/delete', { items: [{ kind: 'thread', id: 'run-nope' }] })).status, 404);
  assert.equal((await post('/api/items/delete', { items: [] })).status, 400);
  assert.equal((await post('/api/items/delete', { items: [{ kind: 'thread', id: ids.thread }] }, { Origin: 'http://evil.example' })).status, 403);
  const form = await fetch(base + '/api/items/delete', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.equal(form.status, 415);
});

test('Deleting a project keeps its chats, under no project; Library items delete on their own', { timeout: 30000 }, async t => {
  const { post, get, ids } = await startServer(t, seed);
  const del = await post('/api/items/delete', { items: [{ kind: 'project', id: 'proj-garden' }, { kind: 'library', id: 'lib-note' }] });
  assert.equal(del.status, 200);
  assert.deepEqual((await del.json()).deleted, { runs: 0, library: 1, projects: 1 });
  const projects = await get('/api/projects');
  assert.equal((projects.items || projects.projects || []).some(p => p.id === 'proj-garden'), false);
  const run = (await get('/api/runs?limit=50')).items.find(x => x.id === ids.other);
  assert.ok(run, 'the chat is still in Work');
  assert.equal(run.projectId ?? null, null);
});
});
