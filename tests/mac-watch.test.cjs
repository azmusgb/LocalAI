'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync, execFile } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'host', 'mac-watch', 'watch.py');
const python = (() => { for (const p of ['/opt/homebrew/bin/python3', '/usr/bin/python3', 'python3']) { try { execFileSync(p, ['-c', 'pass']); return p; } catch {} } return null; })();

function home() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-watch-'));
  fs.mkdirSync(path.join(dir, '.claude', 'localai-chat'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'localai-chat', 'mac.key'), 'secret-key');
  // No deploy key until a test gives one (keychain()), so no test reads the real Keychain or reaches the real Pi Hub.
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'security'), '#!/bin/sh\nexit 44\n', { mode: 0o755 });
  return dir;
}
// Async, so the test's own HTTP server keeps answering while the script runs.
const run = (dir, url) => new Promise((resolve) => {
  execFile(python, ['-I', SCRIPT], { env: { HOME: dir, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, LOCALAI_URL: url, PI_HUB_URL: 'http://127.0.0.1:9', MAC_WATCH_PRINT_NOTICES: '1' }, encoding: 'utf8', timeout: 30000 },
    (error, stdout, stderr) => resolve({ status: error ? error.code ?? 1 : 0, stdout, stderr }));
});

test('posts the disk and bridge to /api/watch/heartbeat with the Mac key', { skip: !python, timeout: 30000 }, async (t) => {
  const seen = [];
  const server = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { seen.push({ url: req.url, key: req.headers['x-localai-mac-key'], body: JSON.parse(b) }); res.end('{"ok":true}'); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const dir = home();
  const out = await run(dir, `http://127.0.0.1:${server.address().port}`);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/api/watch/heartbeat');
  assert.equal(seen[0].key, 'secret-key');
  assert.ok(seen[0].body.disk.totalBytes > 0);
  assert.equal(typeof seen[0].body.bridge.installed, 'boolean');
  assert.ok(!out.stdout.includes('secret-key'), 'never prints the key');
});

test('three missed runs show one "isn\'t answering" notice, then one "back" notice', { skip: !python, timeout: 60000 }, async () => {
  const dir = home();
  const dead = 'http://127.0.0.1:9';
  const outs = [];
  for (let i = 0; i < 4; i++) outs.push((await run(dir, dead)).stdout);
  assert.deepEqual(outs.map((o) => o.includes("Local AI isn't answering")), [false, false, true, false]);
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => res.end('{}')); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const back = await run(dir, `http://127.0.0.1:${server.address().port}`);
  server.close();
  assert.match(back.stdout, /Local AI is back/);
});

test('a 5xx from a live proxy counts as a miss; a 4xx counts as answered', { skip: !python, timeout: 60000 }, async () => {
  let code = 502;
  const server = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.statusCode = code; res.end('{}'); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const dir = home();
    const outs = [];
    for (let i = 0; i < 3; i++) outs.push(await run(dir, url));
    assert.deepEqual(outs.map((o) => o.stdout.includes("Local AI isn't answering")), [false, false, true]);
    assert.match(outs[0].stderr, /HTTP 502/);
    code = 401;
    const answered = await run(dir, url);
    assert.match(answered.stdout, /Local AI is back/);
    assert.match(answered.stderr, /HTTP 401/);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'Library', 'Application Support', 'LocalAI', 'mac-watch.json'), 'utf8'));
    assert.equal(state.misses, 0);
  } finally { server.close(); }
});

test('a missing CA file for an https URL is reported on stderr', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  const out = await run(dir, 'https://127.0.0.1:9');
  assert.match(out.stderr, /CA file not found/);
  assert.equal(out.status, 0);
});

test('with Pi Hub unreachable the state is still saved and the notice waits', { skip: !python, timeout: 60000 }, async () => {
  const dir = home();
  for (let i = 0; i < 3; i++) await run(dir, 'http://127.0.0.1:9');
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'Library', 'Application Support', 'LocalAI', 'mac-watch.json'), 'utf8'));
  assert.equal(state.misses, 3);
  assert.equal(state.notified, true);
  const [n] = noticesOf(dir);
  assert.deepEqual([n.kind, n.title], ['outage', "Local AI isn't answering"]);
});

// Release reports (platform step 3): installers queue them, each run sends them to Pi Hub with the mac deploy key.
const DEPLOY_KEY = 'd'.repeat(64);
const A = 'a'.repeat(40), B = 'b'.repeat(40);
function keychain(dir, key = DEPLOY_KEY) {  // a stand-in for macOS `security`, so the test never reads the real Keychain
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'security'), key ? `#!/bin/sh\necho ${key}\n` : '#!/bin/sh\nexit 44\n', { mode: 0o755 });
  return bin;
}
const runWith = (dir, url, args = [], extra = {}) => new Promise((resolve) => {
  execFile(python, ['-I', SCRIPT, ...args], {
    env: { HOME: dir, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, LOCALAI_URL: url, PI_HUB_URL: url, MAC_WATCH_PRINT_NOTICES: '1', ...extra },
    encoding: 'utf8', timeout: 30000,
  }, (error, stdout, stderr) => resolve({ status: error ? error.code ?? 1 : 0, stdout, stderr }));
});
const noticesOf = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'localai-chat', 'notice-outbox.json'), 'utf8')); } catch { return []; } };
const outboxOf = (dir) => { try { return JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'localai-chat', 'release-outbox.json'), 'utf8')); } catch { return []; } };
async function hubServer(t, statuses, noticeStatuses = []) {
  const got = [], notices = [];
  const server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c));
    req.on('end', () => {
      if (req.url.startsWith('/api/releases/')) {
        got.push({ url: req.url, key: req.headers['x-hub-deploy-key'], body: JSON.parse(b) });
        res.statusCode = statuses.length ? statuses.shift() : 200;
      } else if (req.url.startsWith('/api/notify/')) {
        notices.push({ url: req.url, key: req.headers['x-hub-deploy-key'], body: JSON.parse(b) });
        res.statusCode = noticeStatuses.length ? noticeStatuses.shift() : 200;
      }
      res.end('{}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { got, notices, url: `http://127.0.0.1:${server.address().port}` };
}

test('--queue-release adds an installer report; a bad commit queues nothing', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  assert.equal((await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'mac-watch', A, '1'])).status, 0);
  const [r] = outboxOf(dir);
  assert.deepEqual([r.target, r.commit, r.result, r.mechanism, r.dirty, r.message],
    ['mac-watch', A, 'deployed', 'mac-install', true, 'installed from uncommitted changes']);
  assert.match(r.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
  const bad = await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'x2d-bridge-mac', 'nope', '0']);
  assert.equal(bad.status, 1);
  assert.equal((await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'pi-hub', A, '0'])).status, 1);
  assert.equal(outboxOf(dir).length, 1);
});

test('--queue-release --monorepo-commit adds monorepo_commit; absent adds nothing; a malformed one queues nothing', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  assert.equal((await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'mac-watch', A, '0'])).status, 0);
  assert.ok(!('monorepo_commit' in outboxOf(dir)[0]));
  assert.equal((await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'mac-watch', A, '0', '--monorepo-commit', B])).status, 0);
  assert.equal(outboxOf(dir)[1].monorepo_commit, B);
  for (const bad of [[], ['abc1234'], ['B'.repeat(40)]]) {
    assert.equal((await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'mac-watch', A, '0', '--monorepo-commit', ...bad])).status, 1);
  }
  assert.equal(outboxOf(dir).length, 2);
});

test('--queue-release print-lab is a lab-pull report', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  assert.equal((await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'print-lab', A, '1'])).status, 0);
  const [r] = outboxOf(dir);
  assert.deepEqual([r.target, r.commit, r.mechanism, r.dirty, r.message],
    ['print-lab', A, 'lab-pull', true, 'running uncommitted changes']);
});

test('test_outbox_flush_drops_on_201: sent oldest first with the deploy key, then the outbox is empty', { skip: !python, timeout: 30000 }, async (t) => {
  const dir = home(); keychain(dir);
  const hub = await hubServer(t, [201, 201]);
  await runWith(dir, hub.url, ['--queue-release', 'mac-watch', A, '0']);
  await runWith(dir, hub.url, ['--queue-release', 'x2d-bridge-mac', B, '0']);
  const out = await runWith(dir, hub.url);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(hub.got.map((g) => [g.url, g.body.commit]), [['/api/releases/mac-watch', A], ['/api/releases/x2d-bridge-mac', B]]);
  assert.equal(hub.got[0].key, DEPLOY_KEY);
  assert.ok(!('target' in hub.got[0].body));
  assert.deepEqual(outboxOf(dir), []);
  assert.ok(!(out.stdout + out.stderr).includes(DEPLOY_KEY), 'never prints the key');
});

test('test_outbox_flush_keeps_on_error: a 5xx or no answer keeps that report and the rest', { skip: !python, timeout: 60000 }, async (t) => {
  const dir = home(); keychain(dir);
  const hub = await hubServer(t, [503]);
  await runWith(dir, hub.url, ['--queue-release', 'mac-watch', A, '0']);
  await runWith(dir, hub.url, ['--queue-release', 'x2d-bridge-mac', B, '0']);
  await runWith(dir, hub.url);
  assert.equal(hub.got.length, 1, 'stops at the first report Pi Hub did not take');
  assert.deepEqual(outboxOf(dir).map((r) => r.commit), [A, B]);
  await runWith(dir, hub.url, [], { PI_HUB_URL: 'http://127.0.0.1:9' });
  assert.deepEqual(outboxOf(dir).map((r) => r.commit), [A, B]);
  await runWith(dir, hub.url);
  assert.deepEqual(outboxOf(dir), []);
});

test('a report Pi Hub refuses as invalid (400) is dropped; with no key yet, nothing is sent', { skip: !python, timeout: 60000 }, async (t) => {
  const dir = home(); keychain(dir, '');
  const hub = await hubServer(t, [400]);
  await runWith(dir, hub.url, ['--queue-release', 'mac-watch', A, '0']);
  const waiting = await runWith(dir, hub.url);
  assert.match(waiting.stderr, /no deploy key in the Keychain yet; 1 release report/);
  assert.equal(hub.got.length, 0);
  keychain(dir);
  await runWith(dir, hub.url);
  assert.equal(hub.got.length, 1);
  assert.deepEqual(outboxOf(dir), []);
});

// Phone notices (platform step 5, D2): Pi Hub is the one phone channel, so the outage notice posts to it.
test('an outage and its recovery post to /api/notify/mac-watch with the deploy key', { skip: !python, timeout: 60000 }, async (t) => {
  const dir = home();
  keychain(dir);
  const hub = await hubServer(t, []);
  const dead = { LOCALAI_URL: 'http://127.0.0.1:9' };
  for (let i = 0; i < 4; i++) await runWith(dir, hub.url, [], dead);
  assert.deepEqual(hub.notices.map((n) => [n.url, n.key, n.body.kind, n.body.title]),
    [['/api/notify/mac-watch', DEPLOY_KEY, 'outage', "Local AI isn't answering"]]);
  assert.match(hub.notices[0].body.dedupe, /^outage-\d+$/);
  await runWith(dir, hub.url);  // the fake hub answers the heartbeat too: Local AI is back
  assert.deepEqual(hub.notices.map((n) => n.body.kind), ['outage', 'back']);
  assert.deepEqual(noticesOf(dir), []);
});

test('a notice Pi Hub did not take is kept and sent once on the next run; a 400 is dropped', { skip: !python, timeout: 60000 }, async (t) => {
  const dir = home();
  keychain(dir);
  const hub = await hubServer(t, [], [502, 200]);
  const dead = { LOCALAI_URL: 'http://127.0.0.1:9' };
  for (let i = 0; i < 3; i++) await runWith(dir, hub.url, [], dead);
  assert.equal(noticesOf(dir).length, 1);
  await runWith(dir, hub.url, [], dead);
  assert.equal(hub.notices.length, 2);
  assert.equal(hub.notices[0].body.dedupe, hub.notices[1].body.dedupe);  // the same occurrence, so Pi Hub can dedupe it
  assert.deepEqual(noticesOf(dir), []);
  const bad = await hubServer(t, [], [400]);
  fs.writeFileSync(path.join(dir, '.claude', 'localai-chat', 'notice-outbox.json'),
    JSON.stringify([{ kind: 'outage', title: 'x', body: '', dedupe: 'outage-1', at: Math.floor(Date.now() / 1000) }]));
  const out = await runWith(dir, bad.url);
  assert.match(out.stderr, /refused as invalid; dropped/);
  assert.deepEqual(noticesOf(dir), []);
});

test('a notice older than an hour is dropped unsent; with no key one waits', { skip: !python, timeout: 60000 }, async (t) => {
  const dir = home();
  const hub = await hubServer(t, []);
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(dir, '.claude', 'localai-chat', 'notice-outbox.json'), JSON.stringify([
    { kind: 'outage', title: 'old', body: '', dedupe: 'outage-1', at: now - 3700 },
    { kind: 'back', title: 'new', body: '', dedupe: 'back-2', at: now - 60 }]));
  const waiting = await runWith(dir, hub.url);
  assert.match(waiting.stderr, /older than an hour dropped/);
  assert.match(waiting.stderr, /no deploy key in the Keychain yet; 1 phone notice/);
  assert.deepEqual(noticesOf(dir).map((n) => n.title), ['new']);
  keychain(dir);
  await runWith(dir, hub.url);
  assert.deepEqual(hub.notices.map((n) => n.body.title), ['new']);
});

test('install.sh queues its report before the first run', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'host', 'mac-watch', 'install.sh'), 'utf8');
  assert.match(src, /--queue-release mac-watch/);
  assert.ok(src.indexOf('--queue-release') < src.indexOf('launchctl bootstrap'));
});

// --main (print-lab's lab pull): where the running checkout stands against GitHub main, after the three positionals.
const C = 'c'.repeat(40);
const mainOf = (over = {}) => JSON.stringify({ state: 'behind', reason: null, github_main: C, live: A,
  behind: { commits: 3, prs: [101, 102], prs_more: 0 }, fetched_at: 1764600000, ...over });
const queueMain = (dir, ...extra) => runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'print-lab', A, '0', ...extra]);

test('--main behind: the report carries main, and head is GitHub main', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  const out = await queueMain(dir, '--main', mainOf());
  assert.equal(out.status, 0, out.stderr);
  const [r] = outboxOf(dir);
  assert.equal(r.head, C);
  assert.deepEqual(r.main, JSON.parse(mainOf()));
  assert.equal(r.commit, A);
});

test('--main current: the report carries main and no head', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  assert.equal((await queueMain(dir, '--main', mainOf({ state: 'current', github_main: A, behind: { commits: 0, prs: [], prs_more: 0 } }))).status, 0);
  const [r] = outboxOf(dir);
  assert.equal(r.main.state, 'current');
  assert.ok(!('head' in r));
});

test('--main unknown keeps its reason and error, with no head', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  const unknown = { state: 'unknown', reason: 'fetch_failed', github_main: C, error: 'could not resolve host', fetched_at: 1764600000.5 };
  assert.equal((await queueMain(dir, '--main', mainOf(unknown))).status, 0);
  const [r] = outboxOf(dir);
  assert.deepEqual([r.main.state, r.main.reason, r.main.error, r.main.github_main], ['unknown', 'fetch_failed', 'could not resolve host', C]);
  assert.ok(!('head' in r));
});

test('malformed or invalid --main queues the report without main, logs why, and never says current', { skip: !python, timeout: 60000 }, async () => {
  const bad = [
    '{not json',
    '[]',
    mainOf({ state: 'ahead' }),
    mainOf({ github_main: 'ZZZZZZZ' }),
    mainOf({ github_main: null }),                                       // behind with no GitHub main to name
    mainOf({ live: B }),                                                 // about another commit
    mainOf({ behind: { commits: 3, prs: ['101'], prs_more: 0 } }),
    mainOf({ behind: { commits: 3, prs: [true], prs_more: 0 } }),
    mainOf({ behind: { commits: 0, prs: [], prs_more: 0 } }),            // behind by nothing
    mainOf({ state: 'current', github_main: A, behind: { commits: 2, prs: [], prs_more: 0 } }),
    mainOf({ fetched_at: 'yesterday' }),
    mainOf({ state: ['behind'] }),                                       // not a string: once a TypeError that lost the report
    mainOf({ state: { behind: true } }),
    mainOf({ state: 5 }),
    '['.repeat(1500) + ']'.repeat(500),                                 // deeply nested and unbalanced
    mainOf({ state: 'current', github_main: C, behind: { commits: 0, prs: [], prs_more: 0 } }),  // current, but main isn't live
    mainOf({ github_main: A }),                                          // behind, but main is live
    mainOf({ github_main: 'aaaaaaa' }),                                  // the same, with main short
  ];
  for (const raw of bad) {
    const dir = home();
    const out = await queueMain(dir, '--main', raw);
    assert.equal(out.status, 0, `${raw}: ${out.stderr}`);
    assert.match(out.stderr, /--main not used \(.+\); release report queued without it/, raw);
    const [r] = outboxOf(dir);
    assert.equal(r.commit, A, raw);
    assert.ok(!('main' in r) && !('head' in r), raw);
  }
  const dir = home();
  const out = await queueMain(dir, '--main');
  assert.equal(out.status, 0);
  assert.match(out.stderr, /--main not used \(no value\)/);
  assert.ok(!('main' in outboxOf(dir)[0]));
});

test('an oversized --main is dropped unread; a long PR list is capped at 20', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  const huge = mainOf({ error: 'x'.repeat(3000) });
  const out = await queueMain(dir, '--main', huge);
  assert.equal(out.status, 0);
  assert.match(out.stderr, /--main not used \(larger than 2048 bytes\)/);
  assert.ok(!('main' in outboxOf(dir)[0]));
  const many = Array.from({ length: 30 }, (_, i) => i + 1);
  const capped = home();
  assert.equal((await queueMain(capped, '--main', mainOf({ behind: { commits: 30, prs: many, prs_more: 5 } }))).status, 0);
  const [r] = outboxOf(capped);
  assert.deepEqual(r.main.behind, { commits: 30, prs: many.slice(-20), prs_more: 15 });
  assert.ok(Buffer.byteLength(JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'target')))) < 4096);
});

test('parse_main never raises: an unexpected failure is "malformed"', { skip: !python, timeout: 30000 }, () => {
  // argv is always a string, so call it directly with values that make the checks themselves fail
  const code = `import sys; sys.path.insert(0, ${JSON.stringify(path.dirname(SCRIPT))}); import watch
print(watch.parse_main(123, "${A}")); print(watch.parse_main('{"state":"current","github_main":"${A}","live":"${A}"}', 5))`;
  const out = execFileSync(python, ['-I', '-c', code], { encoding: 'utf8' });
  assert.deepEqual(out.trim().split('\n'), ["(None, 'malformed')", "(None, 'malformed')"]);
});

test('a short GitHub main that names the live commit is current', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  assert.equal((await queueMain(dir, '--main', mainOf({ state: 'current', github_main: 'aaaaaaa', behind: null }))).status, 0);
  assert.equal(outboxOf(dir)[0].main.state, 'current');
});

test('two --main flags are refused, both of them; the report still goes', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  const out = await queueMain(dir, '--main', mainOf(), '--main', mainOf({ state: 'current', github_main: A, behind: null }));
  assert.equal(out.status, 0);
  assert.match(out.stderr, /--main not used \(more than one --main\); release report queued without it/);
  const [r] = outboxOf(dir);
  assert.equal(r.commit, A);
  assert.ok(!('main' in r) && !('head' in r));
});

test('a report that would pass Pi Hub\'s size limit with main goes without main and head', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();  // a valid main can't reach 4096 bytes today, so the limit is lowered to show the guard holds
  const out = await runWith(dir, 'http://127.0.0.1:9', ['--queue-release', 'print-lab', A, '0', '--main', mainOf()], { MAC_WATCH_REPORT_MAX: '300' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /--main not used \(report would be \d+ bytes\); release report queued without it/);
  const [r] = outboxOf(dir);
  assert.equal(r.commit, A);
  assert.ok(!('main' in r) && !('head' in r));
});

test('without --main the report is exactly as before', { skip: !python, timeout: 30000 }, async () => {
  const dir = home();
  assert.equal((await queueMain(dir)).status, 0);
  const [r] = outboxOf(dir);
  assert.deepEqual(Object.keys(r).sort(), ['at', 'commit', 'dirty', 'mechanism', 'message', 'result', 'target']);
  const extra = home();  // an unknown extra argument is ignored, as it always was
  assert.equal((await queueMain(extra, '--later-flag', 'x')).status, 0);
  assert.deepEqual(Object.keys(outboxOf(extra)[0]).sort(), Object.keys(r).sort());
});

test('a queued main and head reach Pi Hub in the release report body', { skip: !python, timeout: 30000 }, async (t) => {
  const dir = home(); keychain(dir);
  const hub = await hubServer(t, [201]);
  await runWith(dir, hub.url, ['--queue-release', 'print-lab', A, '0', '--main', mainOf()]);
  await runWith(dir, hub.url);
  assert.equal(hub.got.length, 1);
  assert.equal(hub.got[0].body.head, C);
  assert.equal(hub.got[0].body.main.state, 'behind');
  assert.ok(!('target' in hub.got[0].body));
});
