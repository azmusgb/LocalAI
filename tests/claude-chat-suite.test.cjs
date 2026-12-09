'use strict';
const { describe: _describe } = require('node:test');

// ==== claude-chat-cli.test.cjs ====
_describe("claude-chat-cli.test.cjs", () => {
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { makeTlsFixture, OPENSSL_MISSING } = require('./tls-fixture.cjs');

const CLI = path.resolve(__dirname, '../host/claude-chat/localai-chat');
const CLI_JS = path.resolve(__dirname, '../host/claude-chat/cli.mjs');
let server, base, home, handler, calls = [];

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-cli-'));
  handler = (req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, key: req.headers['x-localai-mac-key'], body: raw ? JSON.parse(raw) : null });
      const send = (s, o) => { res.writeHead(s, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (req.headers['x-localai-mac-key'] !== 'k1') return send(401, { error: 'Unauthorized' });
      if (req.url === '/api/claude/chat/pair/approve') return send(JSON.parse(raw).code === 'GOOD22' ? 200 : 404, { deviceId: 'dev-abcdef012345' });
      if (req.url === '/api/claude/chat/devices') return send(200, { items: [{ id: 'dev-abcdef012345', name: 'Phone', pairedAt: 1, lastSeenAt: 2, current: false }] });
      if (req.url === '/api/claude/chat/devices/revoke') return send(JSON.parse(raw).id === 'dev-abcdef012345' ? 200 : 404, { ok: true });
      send(404, {});
    });
  };
  server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const command = process.platform === 'win32' ? process.execPath : CLI;
    const commandArgs = process.platform === 'win32'
      ? [CLI_JS, ...args]
      : args;

    const c = spawn(command, commandArgs, {
      env: {
        ...process.env,
        LOCALAI_CHAT_HOME: home,
        LOCALAI_URL: base,
        ...env,
      },
    });

    let out = '', err = '';

    c.stdout.on('data', d => out += d);
    c.stderr.on('data', d => err += d);
    c.on('error', reject);
    c.on('close', code => resolve({ code, out, err }));
  });
}
const writeKey = k => fs.writeFileSync(path.join(home, 'mac.key'), k);

test('without a key: pair/devices fail with the installer hint; status reports it missing', async () => {
  fs.rmSync(path.join(home, 'mac.key'), { force: true });
  const p = await run(['pair', 'GOOD22']);
  assert.notEqual(p.code, 0); assert.match(p.err, /install\.sh/);
  const s = await run(['status']);
  assert.equal(s.code, 0); assert.match(s.out, /Mac key:\s+missing.*install\.sh/);
});

test('pair, devices and revoke call the right endpoints with the key', async () => {
  writeKey('k1\n');
  calls = [];
  const p = await run(['pair', 'GOOD22', 'My', 'Phone']);
  assert.equal(p.code, 0, p.err); assert.match(p.out, /dev-abcdef012345/);
  assert.deepEqual(calls[0], { method: 'POST', url: '/api/claude/chat/pair/approve', key: 'k1', body: { code: 'GOOD22', name: 'My Phone' } });
  const d = await run(['devices']);
  assert.equal(d.code, 0); assert.match(d.out, /dev-abcdef012345\s+Phone/);
  assert.equal(calls[1].method, 'GET'); assert.equal(calls[1].url, '/api/claude/chat/devices'); assert.equal(calls[1].key, 'k1');
  const r = await run(['revoke', 'dev-abcdef012345']);
  assert.equal(r.code, 0);
  assert.deepEqual(calls[2].body, { id: 'dev-abcdef012345' });
  assert.notEqual((await run(['pair', 'BAD222'])).code, 0);
  assert.notEqual((await run(['revoke', 'dev-000000000000'])).code, 0);
});

test('status reports reachability, key acceptance, and only live bridges; never prints the key', async () => {
  writeKey('k1');
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  fs.writeFileSync(path.join(home, 'run', 'live-1.pid'), String(process.pid));
  fs.writeFileSync(path.join(home, 'run', 'live-1.last'), '2026-10-15T10:00:00.000Z');
  fs.writeFileSync(path.join(home, 'run', 'dead-1.pid'), '2147483646');
  let s = await run(['status']);
  assert.match(s.out, /Relay:\s+reachable/); assert.match(s.out, /Key:\s+accepted/);
  assert.match(s.out, /live-1.*2026-10-15T10:00:00/); assert.doesNotMatch(s.out, /dead-1/);
  assert.doesNotMatch(s.out + s.err, /k1/);
  writeKey('wrong');
  s = await run(['status']);
  assert.match(s.out, /Key:\s+rejected/);
  s = await run(['status'], { LOCALAI_URL: 'http://127.0.0.1:9' });
  assert.match(s.out, /Relay:\s+unreachable/);
});

test('HTTPS from config.json: works with the configured CA, and says clearly when the certificate is not trusted', async (t) => {
  const tls = makeTlsFixture();
  if (!tls) return t.skip(OPENSSL_MISSING);
  const secure = https.createServer({ key: tls.key, cert: tls.cert }, handler);
  secure.listen(0, '127.0.0.1');
  await once(secure, 'listening');
  const url = `https://127.0.0.1:${secure.address().port}`;
  const config = path.join(home, 'config.json');
  t.after(() => { secure.close(); fs.rmSync(config, { force: true }); tls.cleanup(); });
  writeKey('k1');
  const noEnv = { LOCALAI_URL: '', NODE_EXTRA_CA_CERTS: '' };

  fs.writeFileSync(config, JSON.stringify({ url, ca: tls.caPath }));
  let s = await run(['status'], noEnv);
  assert.match(s.out, new RegExp(`Relay:\\s+reachable \\(${url.replace(/[.]/g, '\\.')}\\)`));
  assert.match(s.out, /Key:\s+accepted/);
  assert.match(s.out, new RegExp(`CA:\\s+${tls.caPath.replace(/[.]/g, '\\.')}`));
  calls = [];
  const p = await run(['pair', 'GOOD22'], noEnv);
  assert.equal(p.code, 0, p.err);
  assert.equal(calls[0].url, '/api/claude/chat/pair/approve');

  fs.writeFileSync(config, JSON.stringify({ url, ca: tls.otherCaPath }));
  calls = [];
  s = await run(['status'], noEnv);
  assert.match(s.out, /Relay:\s+certificate not trusted/);
  assert.match(s.out, /install\.sh/);
  const bad = await run(['devices'], noEnv);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /tls \S+: the certificate of https:\/\/127\.0\.0\.1:\d+ is not trusted \(CA: .*other\.crt\)/);
  assert.equal(calls.length, 0, 'the key was never sent');
});

test('an unreadable config.json makes the CLI refuse instead of falling back to HTTP', async (t) => {
  const config = path.join(home, 'config.json');
  t.after(() => fs.rmSync(config, { force: true }));
  writeKey('k1');
  fs.writeFileSync(config, 'not json');
  calls = [];
  const d = await run(['devices']);
  assert.notEqual(d.code, 0);
  assert.match(d.err, /config\.json unreadable/);
  const s = await run(['status']);
  assert.match(s.out, /Relay:\s+config\.json unreadable/);
  assert.equal(calls.length, 0);
});
});

// ==== claude-chat-hook.test.cjs ====
_describe("claude-chat-hook.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { makeTlsFixture, OPENSSL_MISSING } = require('./tls-fixture.cjs');

const HOOK = path.join(__dirname, '..', 'host', 'claude-chat', 'hook.py');
const SID = '0123456789abcdef-session';
const PYTHON = process.env.LOCALAI_TEST_PYTHON
  || (process.platform === 'win32' ? 'python' : 'python3');

async function relay(t, { tls = null } = {}) {
  const requests = [];
  const listener = (req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      res.setHeader('Content-Type', 'application/json');
      res.end('{"ok":true}');
    });
  };
  const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, listener) : http.createServer(listener);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const handle = {
    requests,
    url: `${tls ? 'https' : 'http'}://127.0.0.1:${server.address().port}`,
    close: async () => {
      if (!server.listening) return;

      await new Promise((resolve, reject) => {
        let settled = false;

        const finish = (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        };

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new Error('test relay did not close within 2 seconds'));
        }, 2000);

        server.close(finish);
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
      });
    },
  };

  if (t) t.after(async () => {
    await handle.close();
  });

  return handle;
}

function setup({ key = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-hook-'));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  if (key) fs.writeFileSync(path.join(home, 'mac.key'), 'secret-key\n');
  const out = path.join(dir, 'bridge-argv.json');
  const bridgeOut = out.replaceAll('\\', '/');
  const bridge = `${PYTHON} -X utf8 -I -c 'import sys,json;open(sys.argv[1],"w",encoding="utf-8").write(json.dumps(sys.argv[2:]))' "${bridgeOut}"`;
  return { dir, home, out, bridge };
}

function runHook(input, env, hook = HOOK) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(timer); resolve({ ms: Date.now() - started, ...v }); };
    const child = spawn(PYTHON, ['-X', 'utf8', '-I', hook], {
      env: { PATH: process.env.PATH, ...env },
    });
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ code: null }); }, 8000);
    child.stdin.on('error', () => {});
    child.on('error', (error) => finish({ code: null, error }));
    child.on('close', (code) => finish({ code }));
    child.stdin.end(JSON.stringify(input));
  });
}

async function waitFor(file, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8')) return fs.readFileSync(file, 'utf8');
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

const line = (o) => JSON.stringify(o);
const user = (content) => line({ type: 'user', message: { role: 'user', content } });
const asst = (content) => line({ type: 'assistant', message: { role: 'assistant', content } });
const writeTranscript = (dir, lines) => { const p = path.join(dir, 't.jsonl'); fs.writeFileSync(p, lines.join('\n') + '\n'); return p; };

function envFor(s, r, extra = {}) {
  return { LOCALAI_CHAT: '1', LOCALAI_CHAT_HOME: s.home, LOCALAI_URL: r.url, LOCALAI_CHAT_BRIDGE_CMD: s.bridge, ...extra };
}

test('without LOCALAI_CHAT=1 nothing happens on any event', async (t) => {
  const r = await relay(t); const s = setup();
  const tr = writeTranscript(s.dir, [user('hi'), asst([{ type: 'text', text: 'yo' }])]);
  for (const ev of [
    { hook_event_name: 'SessionStart', session_id: SID, cwd: '/a/b' },
    { hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/a/b', prompt: 'hi' },
    { hook_event_name: 'Stop', session_id: SID, cwd: '/a/b', transcript_path: tr },
  ]) {
    const e = envFor(s, r); delete e.LOCALAI_CHAT;
    assert.equal((await runHook(ev, e)).code, 0);
  }
  await new Promise((x) => setTimeout(x, 300));
  assert.equal(r.requests.length, 0);
  assert.equal(fs.existsSync(s.out), false);
});

test('SessionStart starts the bridge with sessionId, title and cwd', async (t) => {
  const r = await relay(t); const s = setup();
  const res = await runHook({ hook_event_name: 'SessionStart', session_id: SID, cwd: '/Users/x/my proj' }, envFor(s, r));
  assert.equal(res.code, 0);
  const argv = JSON.parse(await waitFor(s.out));
  assert.deepEqual(argv, [SID, 'my proj · 01234567', '/Users/x/my proj']);
});

test('UserPromptSubmit posts the prompt as a terminal user message', async (t) => {
  const r = await relay(t); const s = setup();
  const res = await runHook({ hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/a', prompt: 'do <b>it</b> 🎉' }, envFor(s, r));
  assert.equal(res.code, 0);
  assert.equal(r.requests.length, 1);
  const q = r.requests[0];
  assert.equal(q.method, 'POST');
  assert.equal(q.url, '/api/claude/chat/mirror');
  assert.equal(q.headers['x-localai-mac-key'], 'secret-key');
  assert.equal(q.headers['content-type'], 'application/json');
  assert.deepEqual(q.body, { sessionId: SID, role: 'user', source: 'terminal', text: 'do <b>it</b> 🎉' });
});

test('a prompt starting with "[LocalAI web · " is not posted; missing key does nothing', async (t) => {
  const r = await relay(t); const s = setup();
  await runHook({ hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/a', prompt: '[LocalAI web · iPhone] hello' }, envFor(s, r));
  assert.equal(r.requests.length, 0);
  const n = setup({ key: false });
  await runHook({ hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/a', prompt: 'x' }, envFor(n, r));
  assert.equal(r.requests.length, 0);
});

test('long prompts are truncated to 50,000 characters', async (t) => {
  const r = await relay(t); const s = setup();
  await runHook({ hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/a', prompt: 'a'.repeat(60000) }, envFor(s, r));
  assert.equal(r.requests[0].body.text.length, 50000);
});

test('Stop posts the assistant text after the last user entry', async (t) => {
  const r = await relay(t); const s = setup();
  const tr = writeTranscript(s.dir, [
    user('first'), asst([{ type: 'text', text: 'OLD' }]),
    user([{ type: 'text', text: 'second' }]),
    asst([{ type: 'text', text: 'Part one' }, { type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
    user([{ type: 'tool_result', tool_use_id: 't1', content: 'out' }]),
    asst([{ type: 'text', text: 'Part two' }]),
  ]);
  const res = await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: tr }, envFor(s, r));
  assert.equal(res.code, 0);
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.requests[0].body, { sessionId: SID, role: 'assistant', source: 'reply', text: 'Part one\n\nPart two' });
});

test('Stop prefers last_assistant_message over a transcript that has not caught up', async (t) => {
  const r = await relay(t); const s = setup();
  const lagging = writeTranscript(s.dir, [user('go'), asst([{ type: 'text', text: 'Working on it' }])]);
  const res = await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: lagging, last_assistant_message: 'The final answer.' }, envFor(s, r));
  assert.equal(res.code, 0);
  assert.equal(r.requests.length, 1);
  assert.deepEqual(r.requests[0].body, { sessionId: SID, role: 'assistant', source: 'reply', text: 'The final answer.' });
});

test('Stop with an empty or non-string last_assistant_message falls back to the transcript', async (t) => {
  const r = await relay(t); const s = setup();
  const tr = writeTranscript(s.dir, [user('go'), asst([{ type: 'text', text: 'from transcript' }])]);
  for (const value of ['', '   ', null, 42]) {
    assert.equal((await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: tr, last_assistant_message: value }, envFor(s, r))).code, 0);
  }
  assert.deepEqual(r.requests.map((q) => q.body.text), ['from transcript', 'from transcript', 'from transcript', 'from transcript']);
});

test('Stop with a tool-only turn or a malformed transcript line posts nothing and exits 0', async (t) => {
  const r = await relay(t); const s = setup();
  const toolOnly = writeTranscript(s.dir, [user('go'), asst([{ type: 'tool_use', id: 't', name: 'Bash', input: {} }])]);
  assert.equal((await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: toolOnly }, envFor(s, r))).code, 0);
  const bad = writeTranscript(s.dir, [user('go'), '{not json', asst([{ type: 'tool_use', id: 't', name: 'X', input: {} }])]);
  assert.equal((await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: bad }, envFor(s, r))).code, 0);
  assert.equal((await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: '/nonexistent/t.jsonl' }, envFor(s, r))).code, 0);
  assert.equal(r.requests.length, 0);
});

test('relay down -> exit 0 within 10 s', async (t) => {
  const r = await relay(t); const s = setup();
  const url = r.url; await r.close();
  const res = await runHook({ hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/a', prompt: 'hi' }, envFor(s, { url }));
  assert.equal(res.code, 0);
  assert.ok(res.ms < 10000);
});

test('Stop skips malformed transcript lines and still posts the reply', async (t) => {
  const r = await relay(t); const s = setup();
  const a = writeTranscript(s.dir, [user('go'), '{not json', asst([{ type: 'text', text: 'ok' }])]);
  assert.equal((await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: a }, envFor(s, r))).code, 0);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].body.text, 'ok');
  const b = writeTranscript(s.dir, [user('go'), asst([{ type: 'text', text: 'one' }]), '{"broken', asst([{ type: 'text', text: 'two' }])]);
  assert.equal((await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/a', transcript_path: b }, envFor(s, r))).code, 0);
  assert.equal(r.requests.length, 2);
  assert.equal(r.requests[1].body.text, 'one\n\ntwo');
});

test('SessionStart without mac.key does not start the bridge', async (t) => {
  const r = await relay(t); const s = setup({ key: false });
  assert.equal((await runHook({ hook_event_name: 'SessionStart', session_id: SID, cwd: '/a/b' }, envFor(s, r))).code, 0);
  assert.equal(await waitFor(s.out, 700), null);
});

test('runHook fails fast (no hang) when the hook cannot run', async () => {
  const res = await runHook({ hook_event_name: 'Stop' }, {}, '/nonexistent/hook.py');
  assert.notEqual(res.code, 0);
  assert.ok(res.ms < 5000);
});

// ---- HTTPS: config.json url + the LocalAI CA -------------------------------------------------------------------------
const tlsFixture = makeTlsFixture();
const tlsSkip = tlsFixture ? false : OPENSSL_MISSING;
test.after(() => tlsFixture?.cleanup());
const hookLog = (s) => { try { return fs.readFileSync(path.join(s.home, 'hook.log'), 'utf8'); } catch { return ''; } };
const prompt = { hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/a', prompt: 'over tls' };
// No LOCALAI_URL: the URL comes from config.json, as after install.sh.
const configEnv = (s) => ({ LOCALAI_CHAT: '1', LOCALAI_CHAT_HOME: s.home, LOCALAI_CHAT_BRIDGE_CMD: s.bridge });

test('HTTPS: config.json url + CA -> the hook verifies the relay with that CA and posts', { skip: tlsSkip }, async (t) => {
  const r = await relay(t, { tls: tlsFixture }); const s = setup();
  fs.writeFileSync(path.join(s.home, 'config.json'), JSON.stringify({ url: r.url, ca: tlsFixture.caPath }));
  assert.equal((await runHook(prompt, configEnv(s))).code, 0);
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].url, '/api/claude/chat/mirror');
  assert.equal(r.requests[0].headers['x-localai-mac-key'], 'secret-key');
  assert.equal(r.requests[0].body.text, 'over tls');
  assert.equal(hookLog(s), '');
});

test('HTTPS: no CA or a different CA -> nothing is posted, exit 0, and hook.log says why', { skip: tlsSkip }, async (t) => {
  const r = await relay(t, { tls: tlsFixture });
  for (const ca of [undefined, tlsFixture.otherCaPath]) {
    const s = setup();
    fs.writeFileSync(path.join(s.home, 'config.json'), JSON.stringify({ url: r.url, ...(ca ? { ca } : {}) }));
    assert.equal((await runHook(prompt, configEnv(s))).code, 0);
    assert.match(hookLog(s), new RegExp(`tls .*: the certificate of https://127\\.0\\.0\\.1:\\d+ is not trusted \\(CA: ${ca ? ca.replace(/[.]/g, '\\.') : 'none configured'}\\); re-run host/claude-chat/install\\.sh`));
  }
  assert.equal(r.requests.length, 0, 'the Mac key never left over an unverified connection');
});

test('HTTPS: a configured CA file that is missing is reported, never silently replaced by system roots', { skip: tlsSkip }, async (t) => {
  const r = await relay(t, { tls: tlsFixture }); const s = setup();
  const missing = path.join(s.dir, 'nope.crt');
  fs.writeFileSync(path.join(s.home, 'config.json'), JSON.stringify({ url: r.url, ca: missing }));
  assert.equal((await runHook(prompt, configEnv(s))).code, 0);
  assert.match(hookLog(s), new RegExp(`CA file unreadable: ${missing.replace(/[.]/g, '\\.')}`));
  assert.equal(r.requests.length, 0);
});

test('LOCALAI_URL overrides config.json in the hook', async (t) => {
  const r = await relay(t); const s = setup();
  fs.writeFileSync(path.join(s.home, 'config.json'), JSON.stringify({ url: 'https://127.0.0.1:9', ca: '/nope.crt' }));
  assert.equal((await runHook(prompt, envFor(s, r))).code, 0);
  assert.equal(r.requests.length, 1);
});

test('an unreadable config.json: nothing is posted and hook.log says why', async (t) => {
  const r = await relay(t);
  for (const bad of ['{"url": ', '[1, 2]']) {
    const s = setup();
    fs.writeFileSync(path.join(s.home, 'config.json'), bad);
    assert.equal((await runHook(prompt, envFor(s, r))).code, 0);
    assert.match(hookLog(s), /config\.json unreadable/, bad);
  }
  assert.equal(r.requests.length, 0);
});

// A bridge dies when its session's messaging socket goes away (the session reconnected). The next prompt or reply
// starts one for the current socket unless a live bridge for this session already holds that socket's lock.
const crypto = require('node:crypto');
const SOCK = '/tmp/cc-socks/test-current.sock';
function writeLock(s, { pid, sessionId = SID, socket = SOCK }) {
  const run = path.join(s.home, 'run'); fs.mkdirSync(run, { recursive: true });
  const name = 'sock-' + crypto.createHash('sha256').update(socket).digest('hex').slice(0, 16) + '.json';
  fs.writeFileSync(path.join(run, name), JSON.stringify({ pid, sessionId }));
}
const deadPid = () => { const c = require('node:child_process').spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']); return Number(c.stdout); };
const promptEv = { hook_event_name: 'UserPromptSubmit', session_id: SID, cwd: '/Users/x/proj', prompt: 'hello' };

test('a prompt starts a bridge when none holds the current socket', async (t) => {
  const r = await relay(t); const s = setup();
  assert.equal((await runHook(promptEv, envFor(s, r, { CLAUDE_CODE_MESSAGING_SOCKET: SOCK }))).code, 0);
  assert.deepEqual(JSON.parse(await waitFor(s.out)), [SID, 'proj · 01234567', '/Users/x/proj']);
});

test('a prompt leaves a live bridge for this session alone', async (t) => {
  const r = await relay(t); const s = setup();
  writeLock(s, { pid: process.pid });
  await runHook(promptEv, envFor(s, r, { CLAUDE_CODE_MESSAGING_SOCKET: SOCK }));
  assert.equal(await waitFor(s.out, 600), null);
});

test('a lock whose bridge is dead, or that belongs to another session, gets a new bridge', async (t) => {
  for (const lock of [{ pid: deadPid() }, { pid: process.pid, sessionId: 'another-session' }]) {
    const r = await relay(t); const s = setup();
    writeLock(s, lock);
    await runHook(promptEv, envFor(s, r, { CLAUDE_CODE_MESSAGING_SOCKET: SOCK }));
    assert.ok(await waitFor(s.out), JSON.stringify(lock));
  }
});

test('without a known socket nothing is started; a reply checks the same way as a prompt', async (t) => {
  const r = await relay(t); const s = setup();
  await runHook(promptEv, envFor(s, r));
  assert.equal(await waitFor(s.out, 600), null);
  const tr = writeTranscript(s.dir, [user('hi'), asst([{ type: 'text', text: 'yo' }])]);
  await runHook({ hook_event_name: 'Stop', session_id: SID, cwd: '/Users/x/proj', transcript_path: tr }, envFor(s, r, { CLAUDE_CODE_MESSAGING_SOCKET: SOCK }));
  assert.ok(await waitFor(s.out));
});
});

// ==== claude-chat-install.test.cjs ====
_describe("claude-chat-install.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const https = require('node:https');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { makeTlsFixture, OPENSSL_MISSING } = require('./tls-fixture.cjs');

const INSTALL = path.resolve(__dirname, '../host/claude-chat/install.sh');
const CMD = '/opt/homebrew/bin/python3 -I ~/.claude/localai-chat/hook.py';
const CA_FETCH = 'windows type C:\\LocalAI\\https\\localai-ca.crt';
const HASH_PUSH = 'windows docker exec -i local-ai-appliance tee /data/claude-chat-mac-key.sha256';
// Never let a test reach the real appliance: the HTTPS probe goes to a closed local port unless a test sets its own.
const NO_HTTPS = 'https://127.0.0.1:9';

// An ssh stand-in: logs its arguments; the CA fetch (`type ...`) prints caFile (or fails if it does not exist), and
// anything else (the hash push) has its stdin saved to <log>.stdin.
function writeSshStub(stub, log, caFile) {
  fs.writeFileSync(stub, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  *" type "*) echo "** WARNING: connection is not using a post-quantum key exchange algorithm." >&2
    if [ -f "${caFile}" ]; then echo "junk before the certificate"; cat "${caFile}"; echo "junk after"; else echo "The system cannot find the file specified." >&2; exit 1; fi ;;
  *) cat > "${log}.stdin" ;;
esac
`, { mode: 0o755 });
}
function runInstall(home, stubs, env = {}, args = []) {
  return new Promise((resolve) => {
    const c = spawn('bash', [INSTALL, ...args], { env: { ...process.env, HOME: home, PATH: `${stubs}:${process.env.PATH}`, LOCALAI_HTTPS_URL: NO_HTTPS, ...env } });
    let stdout = '', stderr = '';
    c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
    c.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}
const readConfig = (home) => JSON.parse(fs.readFileSync(path.join(home, '.claude', 'localai-chat', 'config.json'), 'utf8'));

// ---- HTTPS: the CA comes over ssh (authenticated), is checked, and the relay is probed with it -----------------------
function sandbox(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-install-tls-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const home = path.join(tmp, 'home'), stubs = path.join(tmp, 'stubs');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(stubs);
  const log = path.join(tmp, 'ssh.log'), caOut = path.join(tmp, 'ca-out.pem');
  writeSshStub(path.join(stubs, 'ssh'), log, caOut);
  return { tmp, home, stubs, log, caOut, dest: path.join(home, '.claude', 'localai-chat') };
}
async function httpsRelay(t, tls) {
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end('{"status":"ok"}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `https://127.0.0.1:${server.address().port}`;
}
const tls = makeTlsFixture();
const tlsSkip = tls ? false : OPENSSL_MISSING;
test.after(() => tls?.cleanup());

test('install.sh fetches the CA over ssh, verifies HTTPS with it, and writes config.json', { skip: tlsSkip }, async (t) => {
  const s = sandbox(t);
  const url = await httpsRelay(t, tls);
  fs.writeFileSync(s.caOut, tls.caPem.replace(/\n/g, '\r\n')); // Windows `type` output has CRLF line endings
  const r = await runInstall(s.home, s.stubs, { LOCALAI_HTTPS_URL: url });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.readFileSync(s.log, 'utf8').split('\n').includes(CA_FETCH), 'the CA comes over ssh');
  const caPath = path.join(s.dest, 'localai-ca.crt');
  assert.ok(fs.readFileSync(caPath, 'utf8').startsWith('-----BEGIN CERTIFICATE-----'), 'ssh banner and junk lines are dropped');
  assert.equal(fs.readFileSync(caPath, 'utf8'), tls.caPem);
  assert.deepEqual(readConfig(s.home), { url, ca: caPath });
  assert.deepEqual(fs.readdirSync(s.dest).filter((n) => n.startsWith('localai-ca.') && n !== 'localai-ca.crt'), [], 'no temp CA left behind');
  assert.doesNotMatch(r.stderr, /warning/i);
  assert.match(r.stdout, new RegExp(`Relay: ${url.replace(/[.]/g, '\\.')} \\(HTTPS, verified with the LocalAI CA\\)`));
});

test('install.sh uses LOCALAI_SSH_HOST for every ssh call when set', { skip: tlsSkip }, async (t) => {
  const s = sandbox(t);
  const url = await httpsRelay(t, tls);
  fs.writeFileSync(s.caOut, tls.caPem);
  const r = await runInstall(s.home, s.stubs, { LOCALAI_HTTPS_URL: url, LOCALAI_SSH_HOST: 'other-host' });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(s.log, 'utf8').trim().split('\n');
  assert.deepEqual(calls, [HASH_PUSH, CA_FETCH].map((c) => c.replace(/^windows /, 'other-host ')));
});

test('install.sh stops, writing no config, when HTTPS is unreachable or not trusted with the CA', { skip: tlsSkip }, async (t) => {
  const url = await httpsRelay(t, tls);
  for (const [name, env, pem] of [['unreachable', {}, tls.caPem], ['wrong CA', { LOCALAI_HTTPS_URL: url }, fs.readFileSync(tls.otherCaPath, 'utf8')]]) {
    const s = sandbox(t);
    fs.writeFileSync(s.caOut, pem);
    const r = await runInstall(s.home, s.stubs, env);
    assert.notEqual(r.status, 0, name);
    assert.match(r.stderr, /install\.sh: error: HTTPS at https:\/\/127\.0\.0\.1:\d+ is not reachable or not trusted with the LocalAI CA\. .*left unchanged/, name);
    assert.equal(fs.existsSync(path.join(s.dest, 'config.json')), false, name);
    assert.equal(fs.existsSync(path.join(s.dest, 'localai-ca.crt')), false, name);
    assert.deepEqual(fs.readdirSync(s.dest).filter((n) => n.startsWith('localai-ca.')), [], `${name}: temp CA removed`);
  }
});

test('install.sh rejects a CA that is not a PEM certificate, or that ssh cannot fetch', { skip: tlsSkip }, async (t) => {
  const url = await httpsRelay(t, tls);
  for (const [name, content] of [['garbage', 'The system cannot find the path specified.\r\n'], ['missing', null]]) {
    const s = sandbox(t);
    if (content !== null) fs.writeFileSync(s.caOut, content);
    const r = await runInstall(s.home, s.stubs, { LOCALAI_HTTPS_URL: url });
    assert.notEqual(r.status, 0, name);
    assert.match(r.stderr, /install\.sh: error: could not get a valid LocalAI CA certificate over ssh/, name);
    assert.equal(fs.existsSync(path.join(s.dest, 'localai-ca.crt')), false, name);
    assert.equal(fs.existsSync(path.join(s.dest, 'config.json')), false, name);
  }
});

test('install.sh re-run replaces a stale CA and moves an old plain-HTTP config to HTTPS', { skip: tlsSkip }, async (t) => {
  const s = sandbox(t);
  const url = await httpsRelay(t, tls);
  fs.mkdirSync(s.dest, { recursive: true });
  fs.writeFileSync(path.join(s.dest, 'config.json'), JSON.stringify({ url: 'http://10.0.0.81:3080' }));
  fs.writeFileSync(path.join(s.dest, 'localai-ca.crt'), 'stale');
  fs.writeFileSync(s.caOut, tls.caPem);
  const r = await runInstall(s.home, s.stubs, { LOCALAI_HTTPS_URL: url });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readConfig(s.home), { url, ca: path.join(s.dest, 'localai-ca.crt') });
  assert.equal(fs.readFileSync(path.join(s.dest, 'localai-ca.crt'), 'utf8'), tls.caPem);
});

test('install.sh leaves a working HTTPS config and its CA untouched when HTTPS cannot be set up now', { skip: tlsSkip }, async (t) => {
  const url = await httpsRelay(t, tls);
  const failures = [
    ['CA fetch fails', (s) => fs.rmSync(s.caOut, { force: true }), { LOCALAI_HTTPS_URL: url }],
    ['HTTPS unreachable', () => {}, {}],
    ['CA does not verify HTTPS', (s) => fs.writeFileSync(s.caOut, fs.readFileSync(tls.otherCaPath, 'utf8')), { LOCALAI_HTTPS_URL: url }],
  ];
  for (const [name, breakIt, env] of failures) {
    const s = sandbox(t);
    fs.writeFileSync(s.caOut, tls.caPem);
    assert.equal((await runInstall(s.home, s.stubs, { LOCALAI_HTTPS_URL: url })).status, 0, name);
    const configPath = path.join(s.dest, 'config.json'), caPath = path.join(s.dest, 'localai-ca.crt');
    const config = fs.readFileSync(configPath, 'utf8'), ca = fs.readFileSync(caPath, 'utf8');
    assert.equal(JSON.parse(config).url, url);
    breakIt(s);

    const refused = await runInstall(s.home, s.stubs, env);
    assert.notEqual(refused.status, 0, name);
    assert.match(refused.stderr, /install\.sh: error: .*config\.json and .*localai-ca\.crt are left unchanged/, name);
    assert.equal(fs.readFileSync(configPath, 'utf8'), config, `${name}: config untouched`);
    assert.equal(fs.readFileSync(caPath, 'utf8'), ca, `${name}: CA untouched`);
    assert.deepEqual(fs.readdirSync(s.dest).filter((n) => n.startsWith('localai-ca.') && n !== 'localai-ca.crt'), [], `${name}: temp CA removed`);
  }
});

test('install.sh installs files, key, hash push, hooks and shell function, idempotently', { skip: tlsSkip }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-install-'));
  try {
    const home = path.join(tmp, 'home'), stubs = path.join(tmp, 'stubs');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.local', 'bin'), { recursive: true });
    fs.mkdirSync(stubs);
    const other = { type: 'command', command: '/opt/homebrew/bin/python3 -I ~/.claude/hooks/localai-progress.py', async: true, timeout: 10 };
    const original = { statusLine: { type: 'command', command: 'x' }, hooks: { SessionStart: [{ hooks: [other] }], PostToolUse: [{ matcher: '*', hooks: [other] }] } };
    fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(original, null, 2));
    const log = path.join(tmp, 'ssh.log'), ca = path.join(tmp, 'ca.pem');
    fs.writeFileSync(ca, tls.caPem);
    writeSshStub(path.join(stubs, 'ssh'), log, ca);
    const url = await httpsRelay(t, tls);
    const run = () => runInstall(home, stubs, { LOCALAI_HTTPS_URL: url });

    const first = await run();
    assert.equal(first.status, 0, first.stderr);
    const dest = path.join(home, '.claude', 'localai-chat');
    for (const f of ['bridge.mjs', 'cli.mjs', 'hook.py', 'localai-chat']) assert.ok(fs.existsSync(path.join(dest, f)), f);
    assert.ok(fs.statSync(path.join(dest, 'localai-chat')).mode & 0o100);
    assert.ok(fs.statSync(path.join(dest, 'run')).isDirectory());
    assert.equal(fs.readlinkSync(path.join(home, '.local', 'bin', 'localai-chat')), path.join(dest, 'localai-chat'));
    const key = fs.readFileSync(path.join(dest, 'mac.key'), 'utf8');
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(fs.statSync(path.join(dest, 'mac.key')).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(`${log}.stdin`, 'utf8'), crypto.createHash('sha256').update(key).digest('hex'));
    assert.equal(fs.readFileSync(log, 'utf8').trim(), `${HASH_PUSH}\n${CA_FETCH}`);
    assert.ok(fs.existsSync(path.join(dest, 'relay.mjs')));
    assert.match(first.stdout, /source ~\/\.zshrc/); assert.match(first.stdout, /localai-chat status/); assert.match(first.stdout, /claude-chat --resume/);

    const second = await run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(fs.readFileSync(path.join(dest, 'mac.key'), 'utf8'), key);

    const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    assert.deepEqual(settings.statusLine, original.statusLine);
    assert.deepEqual(settings.hooks.PostToolUse, original.hooks.PostToolUse);
    assert.deepEqual(settings.hooks.SessionStart[0], original.hooks.SessionStart[0]);
    for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) {
      const ours = settings.hooks[event].flatMap(g => g.hooks).filter(h => h.command === CMD);
      assert.equal(ours.length, 1, event);
      assert.equal(ours[0].async, true); assert.equal(ours[0].timeout, 10);
    }
    assert.equal(settings.hooks.SessionStart.length, 2);
    const backups = fs.readdirSync(path.join(home, '.claude')).filter(n => n.startsWith('settings.json.bak-localai-chat-'));
    assert.ok(backups.length >= 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, '.claude', backups.sort()[0]), 'utf8')), original);
    const zshrc = fs.readFileSync(path.join(home, '.zshrc'), 'utf8');
    assert.equal(zshrc.split('# >>> localai-chat >>>').length - 1, 1);
    assert.match(zshrc, /claude-chat\(\) \{ LOCALAI_CHAT=1 claude "\$@"; \}/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('install.sh reports a failed hash push, keeps the key, leaves settings alone, and a re-run completes', { skip: tlsSkip }, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-install-fail-'));
  try {
    const home = path.join(tmp, 'home'), stubs = path.join(tmp, 'stubs');
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(stubs);
    const settingsPath = path.join(home, '.claude', 'settings.json');
    const before = JSON.stringify({ hooks: {} }, null, 2);
    fs.writeFileSync(settingsPath, before);
    const log = path.join(tmp, 'ssh.log'), ca = path.join(tmp, 'ca.pem');
    fs.writeFileSync(ca, tls.caPem);
    const stub = path.join(stubs, 'ssh');
    fs.writeFileSync(stub, '#!/bin/sh\ncat > /dev/null\nexit 255\n', { mode: 0o755 });
    const url = await httpsRelay(t, tls);
    const run = () => runInstall(home, stubs, { LOCALAI_HTTPS_URL: url });
    const keyPath = path.join(home, '.claude', 'localai-chat', 'mac.key');

    const failed = await run();
    assert.notEqual(failed.status, 0);
    assert.match(failed.stderr, /install\.sh: created .*mac\.key but could not push its hash to the appliance \(ssh windows failed\)\. Fix ssh access and re-run install\.sh/);
    const key = fs.readFileSync(keyPath, 'utf8');
    assert.match(key, /^[0-9a-f]{64}$/);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), before);

    writeSshStub(stub, log, ca);
    const ok = await run();
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(fs.readFileSync(keyPath, 'utf8'), key);
    assert.equal(fs.readFileSync(`${log}.stdin`, 'utf8'), crypto.createHash('sha256').update(key).digest('hex'));
    assert.ok(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).hooks.Stop);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('install.sh rejects unknown arguments', () => {
  const r = spawnSync('bash', [INSTALL, '--bogus'], { env: { ...process.env, HOME: '/nonexistent-home' }, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage: install\.sh$/m);
});
});

// ==== claude-chat-pairing.test.cjs ====
_describe("claude-chat-pairing.test.cjs", () => {
// Pairing slots with a frozen clock: requests made in the same millisecond must still give way oldest first.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { createClaudeChat } = require('../app/claude-chat');

test('with every request in the same millisecond, the sixth still replaces the first, not a random one', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-pair-'));
  const storage = new Storage({ dataDir });
  t.after(() => { storage.close?.(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const json = (res, status, body) => { res.status = status; res.body = body; };
  const chat = createClaudeChat({ storage, dataDir, json, readBody: async () => ({}), now: () => 1800000000000 });
  const call = async (method, p) => {
    const res = {};
    const req = { method, headers: { host: 'localai.test', 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } };
    await chat.handle(req, res, new URL('http://localai.test' + p), p.split('?')[0]);
    return res;
  };
  const ids = [];
  for (let i = 0; i < 6; i++) { const r = await call('POST', '/api/claude/chat/pair-request'); assert.equal(r.status, 201); ids.push(r.body.id); }
  const status = async id => (await call('GET', `/api/claude/chat/pair-status?id=${id}`)).body.status;
  assert.equal(await status(ids[0]), 'expired');
  for (const id of ids.slice(1)) assert.equal(await status(id), 'pending');
});

// Devices say what they are, and the Mac can rename them.
const crypto = require('node:crypto');
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';
function harness(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-dev-'));
  const storage = new Storage({ dataDir });
  t.after(() => { storage.close?.(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dataDir, 'claude-chat-mac-key.sha256'), crypto.createHash('sha256').update('mac-secret').digest('hex'));
  const json = (res, status, body) => { res.status = status; res.body = body; };
  let bodyNext = {};
  const chat = createClaudeChat({ storage, dataDir, json, readBody: async () => bodyNext, now: () => Date.now() });
  const call = async (method, p, { b = {}, ua = MAC, mac = false, cookie = '' } = {}) => {
    bodyNext = b; const res = { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
    const headers = { host: 'localai.test', 'content-type': 'application/json', 'user-agent': ua, ...(mac ? { 'x-localai-mac-key': 'mac-secret' } : {}), ...(cookie ? { cookie } : {}) };
    await chat.handle({ method, headers, socket: { remoteAddress: '127.0.0.1' } }, res, new URL('http://localai.test' + p), p.split('?')[0]);
    return res;
  };
  const pair = async (ua, name) => {
    const r = await call('POST', '/api/claude/chat/pair-request', { ua });
    await call('POST', '/api/claude/chat/pair/approve', { mac: true, b: name ? { code: r.body.code, name } : { code: r.body.code } });
    const s = await call('GET', `/api/claude/chat/pair-status?id=${r.body.id}`, { ua });
    return { id: s.body.device.id, cookie: String(s.headers['set-cookie']).split(';')[0] };
  };
  return { call, pair, storage };
}

test('a device paired without a name is named after what it is, and the list says its kind', async t => {
  const h = harness(t);
  await h.pair(IPHONE); await h.pair(MAC, 'Office Mac');
  const list = (await h.call('GET', '/api/claude/chat/devices', { mac: true })).body.items.map(d => [d.name, d.kind]);
  assert.deepEqual(list, [['iPhone', 'iPhone'], ['Office Mac', 'Mac']]);
});

test('the Mac renames a device; a device cookie or no key cannot; bad ids and names are refused', async t => {
  const h = harness(t);
  const d = await h.pair(IPHONE);
  assert.equal((await h.call('POST', '/api/claude/chat/devices/rename', { b: { id: d.id, name: 'Nope' }, cookie: d.cookie })).status, 401);
  assert.equal((await h.call('POST', '/api/claude/chat/devices/rename', { b: { id: d.id, name: 'Nope' } })).status, 401);
  assert.equal((await h.call('POST', '/api/claude/chat/devices/rename', { mac: true, b: { id: 'dev-000000000000', name: 'X' } })).status, 404);
  assert.equal((await h.call('POST', '/api/claude/chat/devices/rename', { mac: true, b: { id: d.id, name: '  ' } })).status, 400);
  assert.equal((await h.call('POST', '/api/claude/chat/devices/rename', { mac: true, b: { id: d.id, name: 'x'.repeat(61) } })).status, 400);
  const ok = await h.call('POST', '/api/claude/chat/devices/rename', { mac: true, b: { id: d.id, name: "  Bill's iPhone " } });
  assert.equal(ok.status, 200);
  assert.equal((await h.call('GET', '/api/claude/chat/devices', { mac: true })).body.items[0].name, "Bill's iPhone");
  // The device still works after the rename.
  assert.equal((await h.call('GET', '/api/claude/chat/whoami', { cookie: d.cookie })).body.paired, true);
});

test('a device paired before kinds were recorded gets its kind the next time it is used', async t => {
  const h = harness(t);
  const d = await h.pair(MAC);
  const k = `claudeChat:device:${d.id}`;
  const { kind, ...old } = h.storage.readSetting(k, null);
  h.storage.writeSetting(k, old);
  await h.call('GET', '/api/claude/chat/whoami', { cookie: d.cookie, ua: IPHONE });
  assert.equal((await h.call('GET', '/api/claude/chat/devices', { mac: true })).body.items[0].kind, 'iPhone');
});
});
