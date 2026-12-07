'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const server = require('./server-source.cjs').serverSource(); // server.js and app/server/*.js
const hostRunner = fs.readFileSync(path.join(root, 'host', 'powershell-bridge', 'Run-LocalAI-PowerShellHost.ps1'), 'utf8');
const bridge = fs.readFileSync(path.join(root, 'host', 'gridcraft-bridge.py'), 'utf8');

test('child processes never inherit the appliance environment wholesale', () => {
  assert.doesNotMatch(server, /env:\s*\{\s*\.\.\.process\.env/);
  const start = server.indexOf('const SECRET_ENV=');
  assert.ok(start > 0, 'SECRET_ENV filter missing');
  const factory = new Function(`${server.slice(start, server.indexOf('function allowedCommand', start))}; return childEnv;`);
  process.env.POWERSHELL_UI_TOKEN = 'ui-secret';
  process.env.POWERSHELL_BRIDGE_TOKEN = 'bridge-secret';
  process.env.SOME_API_KEY = 'k';
  const env = factory()({ CI: '1' });
  assert.equal(env.POWERSHELL_UI_TOKEN, undefined);
  assert.equal(env.POWERSHELL_BRIDGE_TOKEN, undefined);
  assert.equal(env.SOME_API_KEY, undefined);
  assert.equal(env.CI, '1');
  assert.equal(env.PATH, process.env.PATH);
});

// LA-01: the filter is an allow-list first, so a secret whose name the pattern doesn't know (a printer key, the materials
// key) is still left out, and the pattern is the second check.
const SECRET_SHAPED = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;
function childEnvFrom(env, call) {
  const start = server.indexOf('const SECRET_ENV=');
  const childEnv = new Function(`${server.slice(start, server.indexOf('function allowedCommand', start))}; return childEnv;`)();
  const saved = { ...process.env };
  try { Object.assign(process.env, env); return call(childEnv); }
  finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
}
// Every environment name the server's code reads: env.NAME, env['NAME'], envInt('NAME') and quoted LOCALAI_ names.
function settingNames() {
  const names = new Set();
  const walk = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'public' && e.name !== 'node_modules') walk(full); continue; }
    if (!e.name.endsWith('.js')) continue;
    for (const m of fs.readFileSync(full, 'utf8').matchAll(/\benv(?:\.|\[['"]|Int\(['"])([A-Z][A-Z0-9_]+)|['"](LOCALAI_[A-Z0-9_]+)['"]/g)) names.add(m[1] || m[2]);
  } };
  walk(path.join(root, 'app'));
  return [...names].sort();
}
const SECRETS = ['LOCALAI_BAMBUDDY_CONTROL_KEY', 'LOCALAI_BAMBUDDY_STATUS_KEY', 'LOCALAI_MATERIALS_KEY', 'LOCALAI_HUB_KEY_SHA256', 'LOCALAI_GROQ_API_KEY',
  'LOCALAI_PI_HUB_TOKEN', 'N8N_ENCRYPTION_KEY', 'SSH_PRIVATE_KEY', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'npm_config__authToken'];

test('a child process gets only allow-listed variables, and none whose name looks like a secret', () => {
  const names = settingNames();
  assert.ok(names.includes('LOCALAI_MATERIALS_KEY') && names.includes('WORKSPACE_ROOT') && names.length > 60, 'the scan found the settings the server reads');
  const fake = Object.fromEntries([...SECRETS, ...names, 'LOCALAI_NOT_A_SETTING', 'UNLISTED_VARIABLE', 'LC_ALL', 'TMPDIR'].map(k => [k, `value-of-${k}`]));
  for (const forServer of [false, true]) {
    const env = childEnvFrom(fake, childEnv => childEnv({ CI: '1' }, forServer));
    const leaked = Object.keys(env).filter(k => SECRET_SHAPED.test(k));
    assert.deepEqual(leaked, [], `secret-shaped names reached a child (server=${forServer})`);
    for (const k of SECRETS) assert.equal(env[k], undefined, k);
    assert.equal(env.LOCALAI_NOT_A_SETTING, undefined, 'a name nobody listed is left out');
    assert.equal(env.UNLISTED_VARIABLE, undefined, 'a name nobody listed is left out');
    assert.equal(env.CI, '1');
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.LC_ALL, 'value-of-LC_ALL');
    assert.equal(env.TMPDIR, 'value-of-TMPDIR');
    // A command (npm, git, python3) gets the system's variables only; the staged copy of this server also gets the
    // appliance's own settings, every one that isn't a secret, so it reads the same services as the running one.
    for (const k of names.filter(n => !SECRET_SHAPED.test(n) && !['TZ'].includes(n)))
      assert.equal(env[k], forServer ? `value-of-${k}` : undefined, `${k} (server=${forServer}): list it in SERVER_ENV, or give a secret a name the filter knows`);
  }
});

test('the staged smoke server starts and answers with the allow-listed environment', async () => {
  const { spawn } = require('node:child_process');
  const os = require('node:os');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-smoke-'));
  const dead = 'http://127.0.0.1:9';
  // A stand-in ComfyUI: the staged server finds it only because COMFY_URL is on the allow-list.
  let comfyAsked = 0;
  const comfy = require('node:http').createServer((req, res) => { comfyAsked++; res.setHeader('content-type', 'application/json'); res.end('{}'); });
  await new Promise(r => comfy.listen(0, '127.0.0.1', r));
  comfy.unref(); // a failed check before the server starts must not leave the run waiting on this listener
  const comfyUrl = `http://127.0.0.1:${comfy.address().port}`;
  const fake = { ...Object.fromEntries(SECRETS.map(k => [k, 'secret'])), WORKSPACE_ROOT: data, COMFY_URL: comfyUrl, OLLAMA_URL: dead, LOCALAI_WORKSHOP_URL: dead, LOCALAI_PI_HUB_URL: dead,
    LOCALAI_BAMBUDDY_URL: dead, LOCALAI_MATERIALS_URL: dead, N8N_URL: dead, PROXY_URL: dead, SEARXNG_URL: dead, LOCALAI_ATLAS_URL: dead };
  // The same call the staging check makes (validateStagedChange in app/server/changes.js).
  assert.match(server, /env:childEnv\(\{PORT:String\(smokePort\),LOCAL_UI_PORT:'',APP_VERSION:`\$\{APP_VERSION\}-stage`,DATA_DIR:stageData\},true\)/);
  // PORT 0: the system picks the port and the server prints it (no probed port: tests/server-spawn.test.cjs). Not
  // spawnAppServer(), which hands the child this process's whole environment; the point here is the filtered one.
  const env = childEnvFrom(fake, childEnv => childEnv({ PORT: '0', LOCAL_UI_PORT: '', APP_VERSION: '0.0-stage', DATA_DIR: data }, true));
  assert.deepEqual(Object.keys(env).filter(k => SECRET_SHAPED.test(k)), []);
  assert.equal(env.WORKSPACE_ROOT, data);
  assert.equal(env.COMFY_URL, comfyUrl);
  const child = spawn(process.execPath, [path.join(root, 'app', 'server.js')], { cwd: path.join(root, 'app'), env, shell: false });
  let out = ''; child.stderr.on('data', d => { out += d; });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the server did not start: ${out.slice(-1500)}`)), 20000);
      child.stdout.on('data', d => { out += d; const m = /listening on 0\.0\.0\.0:(\d+)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]); } });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`the server exited (${code}) before listening: ${out.slice(-1500)}`)); });
    });
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
    assert.equal(health.status, 'ok');
    assert.equal(health.version, '0.0-stage');
    const models = await fetch(`http://127.0.0.1:${port}/api/images/models`);
    assert.equal(models.ok, true, `image model discovery answered ${models.status}`);
    assert.ok(comfyAsked > 0, 'the staged server read the image service it was pointed at');
  } finally {
    comfy.closeAllConnections(); comfy.close();
    child.kill('SIGKILL');
    await new Promise(r => child.once('close', r));
    fs.rmSync(data, { recursive: true, force: true });
  }
});

test('PowerShell jobs need a signature that only the Windows host verifies', () => {
  assert.match(server, /approval signature is required/);
  assert.match(server, /signature:item\.approvalSignature/);
  assert.match(hostRunner, /Test-JobSignature \$job/);
  assert.match(hostRunner, /localai-ps-v1/);
});

test('the Windows host runs each signed PowerShell job once, from its own ledger, and stops the whole tree on timeout', () => {
  assert.match(hostRunner, /ran-jobs\.txt/);
  const check = hostRunner.indexOf('Test-JobAlreadyRan ([string]$job.id)');
  const record = hostRunner.indexOf('Add-RanJob ([string]$job.id)');
  const start = hostRunner.indexOf("Start-Process -FilePath 'powershell.exe'");
  assert.ok(hostRunner.indexOf('Test-JobSignature $job') < check && check < record && record < start, 'signature, then the ledger check, then the record, then the run');
  assert.match(hostRunner, /taskkill\.exe \/PID \$proc\.Id \/T \/F/);
});

test('GridCraft bridge rejects cross-site and non-JSON posts and runs the agent in UTF-8', () => {
  assert.match(bridge, /Origin not allowed/);
  assert.match(bridge, /Content-Type must be application\/json/);
  assert.match(bridge, /'PYTHONUTF8': '1'/);
});

test('the browser app never calls native confirm() or prompt()', () => {
  const dir = path.join(root, 'app', 'public');
  const re = /(^|[^.\w])(window\.)?(confirm|prompt)\(/m;
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js'));
  assert.ok(files.includes('app.js'));
  for (const f of files) assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), re, `${f} uses a native dialog; use LocalAIUI.ask`);
  assert.ok(re.test('if(!confirm(x))'), 'regex catches confirm(');
  assert.ok(!re.test('await LocalAIUI.ask({})') && !re.test('x.confirm(1)') && !re.test('onConfirm(1)'), 'regex ignores ask( and methods');
});
