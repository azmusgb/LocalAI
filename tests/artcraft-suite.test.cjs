'use strict';
const { describe: _describe } = require('node:test');

// ==== artcraft-bridge.test.cjs ====
_describe("artcraft-bridge.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// ArtCraft's status and open routes in the GridCraft bridge (host/gridcraft-bridge.py), loaded as a module.
const bridge = path.resolve(__dirname, '../host/gridcraft-bridge.py');
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0);

test('ArtCraft: the bridge reports installed and running, and opens only its fixed exe', { skip: !python && 'no python' }, () => {
  const fs = require('node:fs'), os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artcraft-'));
  const exe = path.join(dir, 'artcraft.exe');
  // Process checks and launches are replaced, so nothing real runs: each case says whether ArtCraft is running.
  const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
launched = []
m.subprocess.Popen = lambda args, **kw: launched.append(args)
out = []
cases = json.loads(sys.stdin.read())
m.ON_WINDOWS = cases['windows']
for running in cases['running']:
    m.process_running = lambda name, r=running: r
    out.append([m.artcraft_status(), list(m.open_artcraft())])
print(json.dumps({'out': out, 'launched': launched}))`;
  const run = (running, windows = false) => {
    const r = spawnSync(python, ['-I', '-c', code, bridge], { input: JSON.stringify({ running, windows }), encoding: 'utf8', env: { ...process.env, ARTCRAFT_EXE: exe } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  try {
    const missing = run([false]);
    assert.deepEqual(missing.out[0][0], { ok: true, installed: false, running: false, version: null });
    assert.equal(missing.out[0][1][0], 404);
    assert.deepEqual(missing.launched, []);

    fs.writeFileSync(exe, 'x');
    const { out, launched } = run([false, true]);
    for (const [status] of out) assert.deepEqual(Object.keys(status).sort(), ['installed', 'ok', 'running', 'version']);
    assert.equal(out[0][0].installed, true);
    assert.equal(out[0][0].running, false);
    assert.deepEqual(out[0][1], [200, { ok: true, alreadyRunning: false }]);
    assert.equal(out[1][0].running, true);
    assert.deepEqual(out[1][1], [200, { ok: true, alreadyRunning: true }]);
    assert.deepEqual(launched, [[exe]], 'launched once, the configured exe with no arguments');

    // On Windows it goes through explorer.exe, so ArtCraft runs un-elevated in the signed-in user's shell even under a
    // bridge that still runs elevated (installed before 19 Oct 2026). Exactly the exe path, nothing else.
    const win = run([false, true], true);
    assert.deepEqual(win.launched, [['explorer.exe', exe]]);
    assert.deepEqual(win.out[0][1], [200, { ok: true, alreadyRunning: false }]);
    assert.deepEqual(win.out[1][1], [200, { ok: true, alreadyRunning: true }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
});

// ==== artcraft-proxy.test.cjs ====
_describe("artcraft-proxy.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

test('Services › ArtCraft: status and open go through the appliance, which forwards nothing from the request', { timeout: 30000 }, async t => {
  // A stand-in for host/gridcraft-bridge.py's /artcraft routes.
  const seen = [];
  let running = false;
  const bridge = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, type: req.headers['content-type'], body });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/artcraft') return res.end(JSON.stringify({ ok: true, installed: true, running, version: '0.41.0', path: 'C:\\Users\\someone\\AppData\\Local\\ArtCraft\\artcraft.exe' }));
      if (req.url === '/artcraft/open' && req.method === 'POST') { const already = running; running = true; return res.end(JSON.stringify({ ok: true, alreadyRunning: already })); }
      res.statusCode = 404; res.end('{}');
    });
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-artcraft-'));
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, GRIDCRAFT_URL: `http://127.0.0.1:${bridge.address().port}`, OLLAMA_URL: off, SEARXNG_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    bridge.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;

  const status = await fetch(`${base}/api/artcraft/status`);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { ok: true, installed: true, running: false, version: '0.41.0' }, 'no host path');

  const post = (headers = {}, body = '{"exe":"C:\\\\Windows\\\\System32\\\\cmd.exe","args":["/c","x"]}') =>
    fetch(`${base}/api/artcraft/open`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body });
  const first = await post();
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ok: true, alreadyRunning: false });
  assert.deepEqual(await (await post()).json(), { ok: true, alreadyRunning: true });
  const forwarded = seen.filter(x => x.url === '/artcraft/open');
  assert.equal(forwarded.length, 2);
  assert.equal(forwarded[0].body, '{}', 'nothing from the request reaches the bridge');
  assert.equal(forwarded[0].type, 'application/json');

  assert.equal((await post({ Origin: 'http://evil.example' })).status, 403);
  assert.equal((await post({ 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await post({ 'Content-Type': 'text/plain' })).status, 415);
  await fetch(`${base}/api/artcraft/open`); // a GET is not a way to open it
  assert.equal(seen.filter(x => x.url === '/artcraft/open').length, 2, 'rejected requests never reach the bridge');

  bridge.close();
  await new Promise(r => setTimeout(r, 50));
  const down = await fetch(`${base}/api/artcraft/status`);
  assert.equal(down.status, 502);
  assert.equal((await down.json()).ok, false);
});

test('the Services card asks the appliance, not the bridge, and has no free-form launch', () => {
  const ui = fs.readFileSync(path.resolve(__dirname, '../app/public/ui.js'), 'utf8');
  assert.match(ui, /fetch\('\/api\/artcraft\/status'/);
  assert.match(ui, /url: '\/api\/artcraft\/open', label: 'Open on the Windows computer'/);
  assert.doesNotMatch(ui, /8787/);
  const bridge = fs.readFileSync(path.resolve(__dirname, '../host/gridcraft-bridge.py'), 'utf8');
  assert.match(bridge, /subprocess\.Popen\(artcraft_launch_args\(\), cwd=/, 'only the fixed exe, with no arguments');
  assert.match(bridge, /return \['explorer\.exe', str\(ARTCRAFT_EXE\)\]/, 'on Windows, un-elevated through the shell');
});
});
