'use strict';

// ==== atlas-snapshot-intelligence.test.cjs ====
(() => {
// System Atlas intelligence on a snapshot (plan PR 5): summary, findings, node, Ask and Goose take an optional repo
// and commit. The app matches both against its snapshot list and forwards only the listed repository and full commit;
// the service reads that snapshot's graph.json and answers from a clean copy of its commit, never a working tree.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { createAtlas } = require('../app/server/atlas');
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);
const GIT = spawnSync('git', ['--version']).status === 0;

const A = 'a'.repeat(40);
const B = 'ab' + 'c'.repeat(38);
const C = 'ab' + 'd'.repeat(38);

function store(rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-scope-'));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ snapshots: rows }));
  return dir;
}

// The app's proxy with a recording upstream: each call returns what reached the service, or the app's own answer.
function proxyWith(body = {}) {
  const sent = [];
  const calls = [];
  const atlas = createAtlas({
    snapshotsPath: store([
      { repo: 'pi-hub', commit: A, generatedAt: '2026-11-01T01:00:00Z' },
      { repo: 'print-lab', commit: B, generatedAt: '2026-11-01T02:00:00Z' },
      { repo: 'print-lab', commit: C, generatedAt: '2026-11-01T03:00:00Z' },
    ]),
    graphPath: path.join(os.tmpdir(), 'no-such-atlas', 'system-atlas.html'),
    json: (res, status, payload) => sent.push({ status, payload }),
    readBody: async () => body,
    fetchWithTimeout: async (url, options, timeoutMs) => {
      calls.push({ url: new URL(url), body: options.body ? JSON.parse(options.body) : null, timeoutMs });
      return { status: 200, text: async () => '{"ok":true}' };
    },
  });
  const call = async (method, url) => {
    await atlas.apiAtlas({ method, url }, {}, url.split('?')[0]);
    return { reply: sent.at(-1), upstream: calls.at(-1), calls: calls.length };
  };
  return call;
}

test('a GET names the snapshot by its full commit, after the app matched it against the list', async () => {
  const call = proxyWith();
  const r = await call('GET', '/api/atlas/node?path=hub%2Fapp.py&repo=Pi-Hub&commit=aaaaaaa');
  assert.equal(r.reply.status, 200);
  assert.equal(r.upstream.url.pathname, '/api/atlas/node');
  assert.equal(r.upstream.url.searchParams.get('path'), 'hub/app.py');
  assert.equal(r.upstream.url.searchParams.get('repo'), 'pi-hub');
  assert.equal(r.upstream.url.searchParams.get('commit'), A);
  assert.equal(r.upstream.timeoutMs, 60000);

  const latest = await call('GET', '/api/atlas/summary');
  assert.equal(latest.upstream.url.search, '');
  assert.equal(latest.upstream.timeoutMs, 10000);
});

test('an unknown, half-given, ambiguous or unlisted snapshot never reaches the service', async () => {
  const call = proxyWith();
  const cases = [
    ['/api/atlas/summary?repo=netmon&commit=aaaaaaa', 404, 'atlas_repo_unknown'],
    ['/api/atlas/findings?repo=pi-hub', 400, 'atlas_snapshot_query'],
    ['/api/atlas/findings?commit=aaaaaaa', 400, 'atlas_snapshot_query'],
    ['/api/atlas/summary?repo=pi-hub&commit=..%2F..%2Fetc', 400, 'atlas_commit_invalid'],
    ['/api/atlas/summary?repo=print-lab&commit=abcdddd', 404, 'atlas_snapshot_missing'],
    ['/api/atlas/summary?repo=print-lab&commit=ab' + 'c'.repeat(4) + 'd', 404, 'atlas_snapshot_missing'],
  ];
  for (const [url, status, code] of cases) {
    const r = await call('GET', url);
    assert.equal(r.calls, 0, url);
    assert.equal(r.reply.status, status, url);
    assert.equal(r.reply.payload.error.code, code, url);
  }
  const ambiguous = await call('GET', '/api/atlas/summary?repo=print-lab&commit=' + 'ab' + 'c'.repeat(5));
  assert.equal(ambiguous.reply.status, 200);  // a unique abbreviation is fine
  assert.equal(ambiguous.upstream.url.searchParams.get('commit'), B);
});

test('a POST carries the full commit in its body, and an unscoped one carries neither field', async () => {
  const scoped = await proxyWith({ question: 'why?', repo: 'pi-hub', commit: 'aaaaaaaa' })('POST', '/api/atlas/goose');
  assert.deepEqual(scoped.upstream.body, { question: 'why?', repo: 'pi-hub', commit: A });
  assert.equal(scoped.upstream.timeoutMs, 60000);
  const ask = await proxyWith({ question: 'why?', repo: 'pi-hub', commit: 'aaaaaaa' })('POST', '/api/atlas/ask');
  assert.equal(ask.upstream.timeoutMs, 315000);
  const plain = await proxyWith({ question: 'why?', repo: '', commit: '' })('POST', '/api/atlas/ask');
  assert.deepEqual(plain.upstream.body, { question: 'why?' });
  const refused = await proxyWith({ question: 'why?', repo: 'pi-hub', commit: 'f'.repeat(40) })('POST', '/api/atlas/ask');
  assert.equal(refused.calls, 0);
  assert.equal(refused.reply.status, 404);
  const odd = await proxyWith(['not', 'an', 'object'])('POST', '/api/atlas/ask');
  assert.deepEqual(odd.upstream.body, {});
});

function sh(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

// A repository whose only test runs a script by name (no import): that evidence needs the test file's text.
function fixture() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-src-'));
  sh(work, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(work, 'hub'));
  fs.mkdirSync(path.join(work, 'tests'));
  fs.writeFileSync(path.join(work, 'hub', 'backup_runner.py'), 'X = 1\n');
  fs.writeFileSync(path.join(work, 'tests', 'test_backup.py'), 'subprocess.run(["python", "hub/backup_runner.py"])\n');
  sh(work, 'add', '-A'); sh(work, 'commit', '-q', '-m', 'one');
  const commit = sh(work, 'rev-parse', 'HEAD');
  const mirrors = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-mirrors-'));
  sh(mirrors, 'clone', '-q', '--mirror', work, path.join(mirrors, 'pi-hub.git'));
  const snapshots = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-snaps-'));
  const graph = {
    generatedAt: '2026-11-01T00:00:00Z', stats: { files: 2 }, domains: [], edges: [],
    nodes: [
      { id: 'hub/backup_runner.py', label: 'backup_runner.py', domain: 'Hub', risk: 40, fanIn: 0, fanOut: 0, testRefs: 0 },
      { id: 'tests/test_backup.py', label: 'test_backup.py', domain: 'Tests', risk: 0, fanIn: 0, fanOut: 0, testRefs: 0 },
    ],
    snapshot: { repo: 'pi-hub', commit },
  };
  fs.mkdirSync(path.join(snapshots, 'pi-hub', commit), { recursive: true });
  fs.writeFileSync(path.join(snapshots, 'pi-hub', commit, 'graph.json'), JSON.stringify(graph));
  return { work, commit, mirrors, snapshots, trees: fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-trees-')) };
}

function py(code) {
  const r = spawnSync(PY, ['-I', '-c', `
import json, sys, pathlib
sys.path.insert(0, ${JSON.stringify(ROOT)})
import atlas_intelligence as m
${code}`], { encoding: 'utf8', timeout: 120000 });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('the service reads the snapshot graph and a clean copy of its commit, never the deploy checkout', { skip: !PY || !GIT }, () => {
  const f = fixture();
  const out = py(`
trees = m.SnapshotTrees(trees=pathlib.Path(${JSON.stringify(f.trees)}), mirrors=pathlib.Path(${JSON.stringify(f.mirrors)}))
state = m.AtlasState(m.ATLAS_HTML, snapshots=pathlib.Path(${JSON.stringify(f.snapshots)}), trees=trees)
graph, findings, root, scope = state.for_snapshot('pi-hub', ${JSON.stringify(f.commit)})
details = m.get_node_details(graph, findings, 'hub/backup_runner.py', root)
none = m.get_node_details(graph, findings, 'hub/backup_runner.py', None)
m.INVESTIGATION_DIR = m.ROOT / '.atlas' / 'investigations-pr5-test'
brief = m.build_goose_brief(graph=graph, findings=findings, question='q', root=root, scope=scope)
(m.ROOT / brief['briefPath']).unlink()
m.INVESTIGATION_DIR.rmdir()
codes = []
for repo, commit in [('pi-hub', 'aaaaaaa'), ('../pi-hub', ${JSON.stringify(f.commit)}), ('pi-hub', 'f' * 40)]:
    try: state.for_snapshot(repo, commit); codes.append('accepted')
    except m.AtlasError as e: codes.append([e.code, e.status])
print(json.dumps({'root': str(root), 'scope': scope, 'files': sorted(p.name for p in root.rglob('*.py')),
  'evidence': details['node'].get('testEvidence'), 'noSource': none['node'].get('testEvidence'),
  'prompt': brief['prompt'][:400], 'codes': codes, 'sameRoot': str(m.ROOT) in str(root)}))`);
  assert.deepEqual(out.scope, { repo: 'pi-hub', commit: f.commit, source: 'available' });
  assert.equal(out.root, path.join(f.trees, 'pi-hub', f.commit));
  assert.equal(out.sameRoot, false);
  assert.deepEqual(out.files, ['backup_runner.py', 'test_backup.py']);
  assert.ok(out.evidence.length >= 1, 'the test that runs the script by name counts once its text is read');
  assert.deepEqual(out.noSource, []);
  assert.match(out.prompt, new RegExp(`pi-hub repository at commit ${f.commit}`));
  assert.match(out.prompt, /clean copy at `.*atlas-trees-/);
  assert.deepEqual(out.codes, [['atlas_snapshot_query', 400], ['atlas_snapshot_query', 400], ['atlas_snapshot_missing', 404]]);
});

test('without a mirror the snapshot still answers from its graph, and says why its source is missing', { skip: !PY || !GIT }, () => {
  const f = fixture();
  const out = py(`
trees = m.SnapshotTrees(trees=pathlib.Path(${JSON.stringify(f.trees)}), mirrors=pathlib.Path(${JSON.stringify(f.trees)}) / 'none')
state = m.AtlasState(m.ATLAS_HTML, snapshots=pathlib.Path(${JSON.stringify(f.snapshots)}), trees=trees)
graph, findings, root, scope = state.for_snapshot('pi-hub', ${JSON.stringify(f.commit)})
print(json.dumps({'root': root, 'scope': scope, 'nodes': len(graph['nodes']), 'findings': isinstance(findings, list)}))`);
  assert.equal(out.root, null);
  assert.equal(out.scope.source, 'unavailable');
  assert.match(out.scope.reason, /no mirror of pi-hub/);
  assert.equal(out.nodes, 2);
  assert.equal(out.findings, true);
});

test('clean copies are kept for the newest three snapshots used', { skip: !PY || !GIT }, () => {
  const f = fixture();
  const commits = [f.commit];
  for (let i = 0; i < 3; i += 1) {
    fs.writeFileSync(path.join(f.work, 'hub', `m${i}.py`), 'Y = 1\n');
    sh(f.work, 'add', '-A'); sh(f.work, 'commit', '-q', '-m', `c${i}`);
    commits.push(sh(f.work, 'rev-parse', 'HEAD'));
  }
  sh(path.join(f.mirrors, 'pi-hub.git'), 'fetch', '-q', 'origin');
  const out = py(`
import time
trees = m.SnapshotTrees(trees=pathlib.Path(${JSON.stringify(f.trees)}), mirrors=pathlib.Path(${JSON.stringify(f.mirrors)}))
for c in ${JSON.stringify(commits)}:
    root, reason = trees.get('pi-hub', c); assert root, reason; time.sleep(0.02)
print(json.dumps(sorted(p.name for p in (pathlib.Path(${JSON.stringify(f.trees)}) / 'pi-hub').iterdir())))`);
  assert.deepEqual(out, commits.slice(1).sort());
});

test('a scoped GET needs the app token, because its first call writes a clean copy', { skip: !PY }, () => {
  const out = py(`
import os, threading, urllib.request, urllib.error
m.ATLAS_TOKEN = 'secret-for-test'
srv = m.ThreadingHTTPServer(('127.0.0.1', 0), m.AtlasHandler)
srv.atlas_state = m.AtlasState(m.ATLAS_HTML, snapshots=pathlib.Path(${JSON.stringify(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-none-')))}))
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f'http://127.0.0.1:{srv.server_address[1]}'
def call(p, headers=None):
    try:
        with urllib.request.urlopen(urllib.request.Request(base + p, headers=headers or {}), timeout=5) as r: return r.status
    except urllib.error.HTTPError as e: return e.code
q = '/api/atlas/summary?repo=pi-hub&commit=' + 'a' * 40
res = {'noToken': call(q), 'wrongToken': call(q, {'X-Atlas-Token': 'nope'}),
       'token': call(q, {'X-Atlas-Token': 'secret-for-test'})}
srv.shutdown()
print(json.dumps(res))`);
  assert.deepEqual(out, { noToken: 401, wrongToken: 401, token: 404 });
});
})();

// ==== atlas-snapshot-now.test.cjs ====
(() => {
// System Atlas "Snapshot now" (plan PR 4): the PC fetches a bare, fetch-only mirror of an allowed repository, resolves
// the ref and scans that commit; one run at a time, a repeated request while one waits is that request, and a request
// while one runs queues behind it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);
const GIT = spawnSync('git', ['--version']).status === 0;
const skip = !PY || !GIT;

function sh(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

function fixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-remote-'));
  sh(dir, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'hub'));
  fs.writeFileSync(path.join(dir, 'hub', 'app.py'), 'from hub import db\n');
  fs.writeFileSync(path.join(dir, 'hub', 'db.py'), 'X = 1\n');
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'one');
  return dir;
}

// Runs Python against the runner with a temporary store and mirror folder; the script prints one JSON line.
function py(code, env = {}) {
  const r = spawnSync(PY, ['-I', '-c', `
import json, sys, pathlib
sys.path.insert(0, ${JSON.stringify(ROOT)})
import atlas_snapshot_runner as m
${code}`], { encoding: 'utf8', timeout: 180000, env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('a snapshot clones the mirror on first use, then fetches it for the next one', { skip }, () => {
  const remote = fixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-store-'));
  const mirrors = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-mirrors-'));
  const first = sh(remote, 'rev-parse', 'HEAD');
  const out = py(`
r = m.SnapshotRunner(remotes={'pi-hub': ${JSON.stringify(remote)}}, mirrors=pathlib.Path(${JSON.stringify(mirrors)}))
job = r.request('pi-hub', 'main'); r.wait(120)
print(json.dumps({'job': job, 'status': r.status()}))`, { ATLAS_SNAPSHOTS: store });
  assert.equal(out.job.state, 'queued');
  const done = out.status.recent[0];
  assert.equal(done.state, 'done', done.error);
  assert.equal(done.commit, first);
  assert.ok(fs.existsSync(path.join(store, 'pi-hub', first, 'graph.json')));
  assert.ok(fs.existsSync(path.join(mirrors, 'pi-hub.git', 'HEAD')));  // a bare mirror, not a working tree
  assert.equal(fs.existsSync(path.join(mirrors, 'pi-hub.git', 'hub')), false);

  fs.writeFileSync(path.join(remote, 'hub', 'lab.py'), 'from hub import db\n');
  sh(remote, 'add', '-A'); sh(remote, 'commit', '-q', '-m', 'two');
  const second = sh(remote, 'rev-parse', 'HEAD');
  const again = py(`
r = m.SnapshotRunner(remotes={'pi-hub': ${JSON.stringify(remote)}}, mirrors=pathlib.Path(${JSON.stringify(mirrors)}))
r.request('pi-hub', 'main'); r.wait(120)
print(json.dumps(r.status()['recent'][0]))`, { ATLAS_SNAPSHOTS: store });
  assert.equal(again.state, 'done', again.error);
  assert.equal(again.commit, second);
  const graph = JSON.parse(fs.readFileSync(path.join(store, 'pi-hub', second, 'graph.json'), 'utf8'));
  assert.equal(graph.snapshot.changedSince, first);
});

test('unknown repositories and unsafe refs are refused before anything runs', { skip: !PY }, () => {
  const out = py(`
calls = []
r = m.SnapshotRunner(remotes={'pi-hub': 'x'}, run=lambda *a, **k: calls.append(a))
codes = []
for repo, ref in [('netmon', 'main'), ('../pi-hub', 'main'), ('pi-hub', '--upload-pack=x'), ('pi-hub', 'a..b'),
                  ('pi-hub', 'main; rm'), ('pi-hub', 'x' * 101)]:
    try: r.request(repo, ref); codes.append('accepted')
    except m.SnapshotRequestError as e: codes.append([e.code, e.status])
print(json.dumps({'codes': codes, 'calls': len(calls), 'status': r.status()}))`);
  assert.deepEqual(out.codes, [
    ['atlas_repo_unknown', 404], ['atlas_repo_unknown', 404], ['atlas_ref_invalid', 400],
    ['atlas_ref_invalid', 400], ['atlas_ref_invalid', 400], ['atlas_ref_invalid', 400],
  ]);
  assert.equal(out.calls, 0);
  assert.deepEqual(out.status.queued, []);
});

test('one run at a time: a repeat while waiting is the same job, a repeat while running queues once', { skip: !PY }, () => {
  const out = py(`
import threading, subprocess
gate = threading.Event(); started = threading.Event()
def run(args, **k):
    if args[0] != 'git': started.set(); gate.wait(10)
    elif 'clone' in args: pathlib.Path(args[-1]).mkdir(parents=True, exist_ok=True); (pathlib.Path(args[-1]) / 'HEAD').write_text('x')
    return subprocess.CompletedProcess(args, 0, 'a' * 40 + '\\n', '')
r = m.SnapshotRunner(remotes={'pi-hub': 'x', 'print-lab': 'y'}, mirrors=pathlib.Path(${JSON.stringify(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-fake-')))}), run=run)
a = r.request('pi-hub', 'main'); started.wait(10)
b = r.request('pi-hub', 'main')      # the same as the running one: queues behind it
c = r.request('pi-hub', 'main')      # the same as the waiting one: that job
d = r.request('print-lab', 'main')
mid = r.status()
gate.set(); r.wait(10)
print(json.dumps({'ids': [a['id'], b['id'], c['id'], d['id']], 'running': mid['running']['id'],
                  'queued': [j['id'] for j in mid['queued']], 'done': [j['state'] for j in r.status()['recent']]}))`);
  assert.deepEqual(out.ids, [1, 2, 2, 3]);
  assert.equal(out.running, 1);
  assert.deepEqual(out.queued, [2, 3]);
  assert.deepEqual(out.done, ['done', 'done', 'done']);
});

test('a failed fetch or scan is reported on its job and the next job still runs', { skip }, () => {
  const out = py(`
r = m.SnapshotRunner(remotes={'pi-hub': '/no/such/remote', 'print-lab': '/no/such/either'},
                     mirrors=pathlib.Path(${JSON.stringify(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-mirrors-')))}))
r.request('pi-hub', 'main'); r.request('print-lab', 'main'); r.wait(60)
print(json.dumps(r.status()['recent']))`);
  assert.deepEqual(out.map((j) => j.state), ['failed', 'failed']);
  assert.match(out[0].error, /git clone failed/);
});

test('extra repositories come from ATLAS_REPO_REMOTES, and only well-formed ones', { skip: !PY }, () => {
  const out = py(`print(json.dumps(sorted(m.remotes_from_env('netmon=git@github-atlas-netmon:azmusgb/netmon.git,bad name=x,evil=https://x.example/r.git'))))`);
  assert.deepEqual(out, ['bambuhelper-smart-display', 'localai', 'netmon', 'pi-hub', 'print-lab']);
});

test('the proxy forwards snapshot requests, and starting one needs sign-in', () => {
  const { guarded } = require('../app/signin');
  assert.equal(guarded('/api/atlas/snapshot', 'POST'), true);
  assert.equal(guarded('/api/atlas/snapshot', 'GET'), false);
  const js = fs.readFileSync(path.join(ROOT, 'app/server/atlas.js'), 'utf8');
  assert.match(js, /\['\/api\/atlas\/snapshot', '\/api\/atlas\/snapshot'\]/);
  const page = require('../app/public/architecture.js');
  assert.equal(page.snapshotStateText({ repo: 'pi-hub', ref: 'main', state: 'running' }), 'Taking a snapshot of Pi Hub at main…');
  assert.equal(page.snapshotStateText({ repo: 'pi-hub', state: 'done', commit: 'a'.repeat(40) }), 'The snapshot of Pi Hub at aaaaaaa is ready.');
  assert.equal(page.snapshotStateText({ repo: 'print-lab', state: 'failed', error: 'git clone failed' }), 'The snapshot of Print lab failed: git clone failed');
  assert.equal(page.snapshotStateText(null), '');
});

test('snapshot completion is published atomically for success and failure', { skip: !PY }, () => {
  const out = py(`
import threading
results = []
for fail in (False, True):
    finishing = threading.Event(); release = threading.Event()
    original_now = m.now
    calls = [0]
    def clock():
        calls[0] += 1
        if calls[0] == 3:
            finishing.set()
            if not release.wait(10):
                raise RuntimeError('test completion gate timed out')
        return original_now()
    def snapshot(repo, ref):
        if fail: raise RuntimeError('scan failed')
        return 'a' * 40
    m.now = clock
    r = m.SnapshotRunner(remotes={'pi-hub': 'x'})
    r._snapshot = snapshot
    try:
        r.request('pi-hub', 'main')
        assert finishing.wait(10), 'worker did not reach completion gate'
        mid = r.status()
    finally:
        release.set()
        r.wait(10)
        m.now = original_now
    results.append({'mid': mid, 'final': r.status()})
print(json.dumps(results))`);
  for (const [i, entry] of out.entries()) {
    assert.equal(entry.mid.running.state, 'running');
    assert.equal(entry.mid.running.finishedAt, undefined);
    assert.equal(entry.mid.running.commit, undefined);
    assert.equal(entry.mid.running.error, undefined);
    assert.deepEqual(entry.mid.recent, []);
    assert.equal(entry.final.running, null);
    assert.equal(entry.final.recent.length, 1);
    const job = entry.final.recent[0];
    assert.equal(job.state, i === 0 ? 'done' : 'failed');
    assert.ok(job.finishedAt);
    if (i === 0) assert.equal(job.commit, 'a'.repeat(40));
    else assert.equal(job.error, 'scan failed');
  }
});
})();

// ==== atlas-snapshot-picker.test.cjs ====
(() => {
// System Atlas snapshots, page side (plan PR 3): a repository and commit picker on the Architecture page. Local AI's
// latest scan stays the default and keeps findings, Ask and Goose; a snapshot shows its graph alone until PR 5.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { snapshotChoices, commitLabel, snapshotNote } = require('../app/public/architecture.js');

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const NOW = Date.parse('2026-11-01T12:00:00Z');

test('Local AI is always offered first, and only allowed repositories with full commits are kept', () => {
  const choices = snapshotChoices({
    repos: ['pi-hub', 'localai', 'print-lab'],
    snapshots: [
      { repo: 'pi-hub', commit: B }, { repo: 'pi-hub', commit: A },
      { repo: 'netmon', commit: A }, { repo: 'print-lab', commit: 'abc1234' }, null,
    ],
  });
  assert.deepEqual([...choices.keys()], ['localai', 'pi-hub', 'print-lab']);
  assert.deepEqual(choices.get('pi-hub').map((r) => r.commit), [B, A]);
  assert.deepEqual(choices.get('print-lab'), []);
});

test('with no snapshot list (error or old server) the page still offers Local AI', () => {
  for (const list of [null, undefined, {}, { repos: 'x', snapshots: 'y' }]) {
    assert.deepEqual([...snapshotChoices(list).keys()], ['localai']);
  }
});

test('a commit reads as its short form and its age, and the newest says so', () => {
  assert.equal(commitLabel({ commit: A, committedAt: '2026-11-01T11:30:00Z' }, true, NOW), 'aaaaaaa · 30 min ago (newest)');
  assert.equal(commitLabel({ commit: A, committedAt: '2026-10-29T12:00:00Z' }, false, NOW), 'aaaaaaa · 3 days ago');
  assert.equal(commitLabel({ commit: A }, false, NOW), 'aaaaaaa');
  assert.equal(commitLabel({ commit: A, committedAt: '2026-11-01T13:00:00Z' }, false, NOW), 'aaaaaaa · just now');  // clock skew
});

test('an older snapshot is marked stale and names the newer one', () => {
  const rows = [{ commit: B, committedAt: '2026-11-01T10:00:00Z' }, { commit: A, committedAt: '2026-10-30T12:00:00Z' }];
  assert.deepEqual(snapshotNote(rows[0], rows, NOW), { text: 'Commit bbbbbbb · committed 2 h ago', stale: false });
  assert.deepEqual(snapshotNote(rows[1], rows, NOW),
    { text: 'Commit aaaaaaa · committed 2 days ago · a newer snapshot exists (bbbbbbb)', stale: true });
  assert.equal(snapshotNote({ commit: A }, [{ commit: A }], NOW).text, 'Commit aaaaaaa · commit time unknown');
  assert.deepEqual(snapshotNote(undefined, rows, NOW), { text: '', stale: false });
});

test('the picker is labelled native selects, and the page reads snapshots by repository and commit', () => {
  const html = fs.readFileSync(path.join(ROOT, 'app/public/index.html'), 'utf8');
  for (const id of ['atlasRepo', 'atlasCommit']) {
    assert.match(html, new RegExp(`<label for="${id}">[^<]+</label><select id="${id}">`), id);
  }
  assert.match(html, /id="atlasSourceNote"/);
  const js = fs.readFileSync(path.join(ROOT, 'app/public/architecture.js'), 'utf8');
  assert.match(js, /\/api\/atlas\/snapshots/);
  assert.match(js, /\/api\/atlas\/graph\?repo=\$\{encodeURIComponent\(state\.repo\)\}&commit=\$\{encodeURIComponent\(state\.commit\)\}/);
  // Findings, the node, Ask and Goose follow the chosen snapshot (plan PR 5).
  assert.match(js, /scoped\('\/api\/atlas\/summary'\)/);
  assert.match(js, /scoped\(`\/api\/atlas\/node\?path=/);
  assert.equal((js.match(/\.\.\.scope\(\)/g) || []).length, 2);
});
})();

// ==== atlas-snapshots-server.test.cjs ====
(() => {
// System Atlas snapshots, server side (plan PR 2): list the snapshots and serve one by repository and commit, with
// nothing outside <snapshots>/<allowed repo>/<indexed commit>/graph.json ever opened.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { createAtlas } = require('../app/server/atlas');
const { guarded } = require('../app/signin');

const A = 'a'.repeat(40);
const B = 'ab' + 'c'.repeat(38);
const C = 'abd' + 'e'.repeat(37);

function store(rows, graphs = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-snapshots-'));
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ snapshots: rows }));
  for (const [key, body] of Object.entries(graphs)) {
    const [repo, commit] = key.split('@');
    fs.mkdirSync(path.join(dir, repo, commit), { recursive: true });
    fs.writeFileSync(path.join(dir, repo, commit, 'graph.json'), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

const g = (label) => ({ generatedAt: '2026-11-01T00:00:00Z', stats: { files: 1 }, domains: [], nodes: [{ id: label }], edges: [],
  snapshot: { repo: 'pi-hub', commit: A } });

function atlasWith(snapshotsPath, extra = {}) {
  const sent = [];
  const atlas = createAtlas({
    snapshotsPath,
    graphPath: path.join(os.tmpdir(), 'no-such-atlas', 'system-atlas.html'),
    json: (res, status, body) => sent.push({ status, body }),
    readBody: async () => ({}),
    fetchWithTimeout: async () => { throw new Error('offline'); },
    ...extra,
  });
  const get = async (url) => {
    const p = url.split('?')[0];
    await atlas.apiAtlas({ method: 'GET', url }, {}, p);
    return sent.at(-1);
  };
  return { atlas, get };
}

test('the list holds only allowed repositories and well-formed commits, newest first', async () => {
  const dir = store([
    { repo: 'pi-hub', commit: A, generatedAt: '2026-11-01T01:00:00Z' },
    { repo: 'pi-hub', commit: B, generatedAt: '2026-11-01T02:00:00Z' },
    { repo: 'secret-repo', commit: C, generatedAt: '2026-11-01T03:00:00Z' },
    { repo: 'bambuhelper-smart-display', commit: C, generatedAt: '2026-11-01T05:00:00Z' },
    { repo: 'print-lab', commit: '../../etc', generatedAt: '2026-11-01T04:00:00Z' },
  ]);
  const { get } = atlasWith(dir);
  const r = await get('/api/atlas/snapshots');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.repos, ['localai', 'pi-hub', 'print-lab', 'bambuhelper-smart-display']);
  assert.deepEqual(r.body.snapshots.map((s) => s.commit), [C, B, A]);
});

test('a snapshot graph carries the scanner skipped list through to the page, additive', async () => {
  const skipped = [{ path: 'src/main.cpp', reason: 'firmware source, not parsed' }];
  const dir = store([{ repo: 'pi-hub', commit: A }, { repo: 'pi-hub', commit: B }],
    { [`pi-hub@${A}`]: { ...g('hub/app.py'), skipped }, [`pi-hub@${B}`]: g('hub/app.py') });
  const { get } = atlasWith(dir);
  assert.deepEqual((await get(`/api/atlas/graph?repo=pi-hub&commit=${A}`)).body.skipped, skipped);
  assert.equal((await get(`/api/atlas/graph?repo=pi-hub&commit=${B}`)).body.skipped, undefined);
});

test('no index yet is an empty list, not an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-empty-'));
  const r = await atlasWith(dir).get('/api/atlas/snapshots');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.snapshots, []);
});

test('a snapshot is served by repository and full or abbreviated commit', async () => {
  const dir = store([{ repo: 'pi-hub', commit: A }], { [`pi-hub@${A}`]: g('hub/app.py') });
  const { get } = atlasWith(dir);
  for (const commit of [A, A.slice(0, 7), A.toUpperCase().slice(0, 10)]) {
    const r = await get(`/api/atlas/graph?repo=PI-HUB&commit=${commit}`);
    assert.equal(r.status, 200, commit);
    assert.deepEqual(r.body.nodes, [{ id: 'hub/app.py' }]);
    assert.equal(r.body.snapshot.commit, A);
  }
});

test('bad or unknown requests get a clear status and never touch the disk outside the store', async () => {
  const dir = store([{ repo: 'pi-hub', commit: B }, { repo: 'pi-hub', commit: C }], { [`pi-hub@${B}`]: g('x') });
  const { get } = atlasWith(dir);
  const cases = [
    ['/api/atlas/graph?repo=pi-hub', 400, 'atlas_snapshot_query'],
    ['/api/atlas/graph?commit=abcdef1', 400, 'atlas_snapshot_query'],
    ['/api/atlas/graph?repo=pi-hub&commit=../../etc', 400, 'atlas_commit_invalid'],
    ['/api/atlas/graph?repo=pi-hub&commit=abc', 400, 'atlas_commit_invalid'],
    ['/api/atlas/graph?repo=../x&commit=abcdef1', 404, 'atlas_repo_unknown'],
    ['/api/atlas/graph?repo=netmon&commit=abcdef1', 404, 'atlas_repo_unknown'],
    ['/api/atlas/graph?repo=pi-hub&commit=1234567', 404, 'atlas_snapshot_missing'],
    ['/api/atlas/graph?repo=pi-hub&commit=ab', 400, 'atlas_commit_invalid'],
  ];
  for (const [url, status, code] of cases) {
    const r = await get(url);
    assert.equal(r.status, status, url);
    assert.equal(r.body.error.code, code, url);
  }
  // Two snapshots sharing their first seven characters: that abbreviation is ambiguous.
  const both = store([{ repo: 'pi-hub', commit: 'abcdef0' + '1'.repeat(33) }, { repo: 'pi-hub', commit: 'abcdef0' + '2'.repeat(33) }]);
  const r = await atlasWith(both).get('/api/atlas/graph?repo=pi-hub&commit=abcdef0');
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'atlas_commit_ambiguous');
  // An indexed commit whose file is missing or broken is a 503 that names the problem.
  const broken = await get(`/api/atlas/graph?repo=pi-hub&commit=${C}`);
  assert.equal(broken.status, 503);
  assert.equal(broken.body.error.code, 'atlas_snapshot_unavailable');
});

test('the allowed repositories come from LOCALAI_ATLAS_REPOS when set', async () => {
  const dir = store([{ repo: 'netmon', commit: A }], { [`netmon@${A}`]: g('n') });
  const { get } = atlasWith(dir, { repos: 'netmon' });
  assert.equal((await get(`/api/atlas/graph?repo=netmon&commit=${A}`)).status, 200);
  assert.equal((await get(`/api/atlas/graph?repo=pi-hub&commit=${A}`)).status, 404);
});

test('with no query the graph route serves the single graph as before', async () => {
  const dir = store([]);
  const r = await atlasWith(dir).get('/api/atlas/graph');
  assert.equal(r.status, 503);  // this test's single graph doesn't exist: the old behaviour, unchanged
  assert.equal(r.body.error.code, 'atlas_graph_unavailable');
});

test('reading snapshots needs no sign-in, and the container mounts them read-only', () => {
  assert.equal(guarded('/api/atlas/snapshots', 'GET'), false);
  const compose = fs.readFileSync(path.join(ROOT, 'deploy/stack/compose.yml'), 'utf8');
  assert.match(compose, /\.atlas\/snapshots:\/atlas-snapshots:ro/);
});
})();

// ==== atlas-snapshots.test.cjs ====
(() => {
// System Atlas snapshots (platform baseline 6.4, plan PR 1): one repository at one commit, scanned from a clean copy
// made with git archive, kept per repository and commit, with "changed" meaning changed since the previous snapshot.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'quick_arch.py');
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);
const GIT = spawnSync('git', ['--version']).status === 0;
const skip = !PY || !GIT;

function sh(cwd, cmd, args) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

// A small repository with two commits; returns its folder and both commits.
function fixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-repo-'));
  const git = (...a) => sh(dir, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a]);
  git('init', '-q');
  const w = (p, s) => { fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true }); fs.writeFileSync(path.join(dir, p), s); };
  w('hub/app.py', 'from hub import db\n');
  w('hub/db.py', 'X = 1\n');
  w('hub/static/js/main.js', "import './util.js';\n");
  w('hub/static/js/util.js', 'export const u = 1;\n');
  w('tests/test_db.py', 'from hub import db\n');
  git('add', '-A'); git('commit', '-q', '-m', 'one');
  const first = git('rev-parse', 'HEAD');
  w('hub/lab.py', 'from hub import db\n');
  w('hub/db.py', 'X = 2\n');
  git('add', '-A'); git('commit', '-q', '-m', 'two');
  const second = git('rev-parse', 'HEAD');
  return { dir, gitDir: path.join(dir, '.git'), first, second };
}

function snapshot(store, repo, gitDir, commit, extraEnv = {}) {
  return spawnSync(PY, ['-I', SCRIPT, '--repo', repo, '--git-dir', gitDir, '--commit', commit],
    { encoding: 'utf8', timeout: 120000, env: { ...process.env, ATLAS_SNAPSHOTS: store, ...extraEnv } });
}

const index = (store) => JSON.parse(fs.readFileSync(path.join(store, 'index.json'), 'utf8')).snapshots;
const graph = (store, repo, commit) => JSON.parse(fs.readFileSync(path.join(store, repo, commit, 'graph.json'), 'utf8'));

test('a snapshot maps one commit from a clean copy and leaves the working tree alone', { skip }, () => {
  const { dir, gitDir, first } = fixtureRepo();
  fs.writeFileSync(path.join(dir, 'hub', 'uncommitted.py'), 'Y = 1\n');  // must not appear: it is not in the commit
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-store-'));
  const r = snapshot(store, 'pi-hub', gitDir, first);
  assert.equal(r.status, 0, r.stderr);
  const g = graph(store, 'pi-hub', first);
  const ids = g.nodes.map((n) => n.id).sort();
  assert.deepEqual(ids, ['hub/app.py', 'hub/db.py', 'hub/static/js/main.js', 'hub/static/js/util.js', 'tests/test_db.py']);
  assert.equal(g.root, `pi-hub@${first}`);
  assert.equal(g.snapshot.commit, first);
  assert.equal(g.snapshot.changedSince, null);
  assert.equal(g.stats.changed, 0);
  assert.equal(sh(dir, 'git', ['status', '--porcelain']), '?? hub/uncommitted.py');  // nothing else touched
  const row = index(store)[0];
  assert.equal(row.repo, 'pi-hub');
  assert.match(row.committedAt, /^\d{4}-\d\d-\d\dT/);
});

test('other repositories get their own domains; Local AI keeps its rules', { skip }, () => {
  const { gitDir, first } = fixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-store-'));
  assert.equal(snapshot(store, 'pi-hub', gitDir, first).status, 0);
  const domains = Object.fromEntries(graph(store, 'pi-hub', first).nodes.map((n) => [n.id, n.domain]));
  assert.equal(domains['hub/static/js/main.js'], 'UI');
  assert.equal(domains['hub/app.py'], 'Platform');
  assert.equal(domains['hub/db.py'], 'Data');
  assert.equal(domains['tests/test_db.py'], 'Tests');
  // The same tree as "localai" goes through Local AI's rules, which know nothing of hub/.
  assert.equal(snapshot(store, 'localai', gitDir, first).status, 0);
  const local = Object.fromEntries(graph(store, 'localai', first).nodes.map((n) => [n.id, n.domain]));
  assert.notEqual(local['hub/static/js/main.js'], 'UI');
});

test('"changed" means changed since the previous snapshot of the same repository', { skip }, () => {
  const { gitDir, first, second } = fixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-store-'));
  assert.equal(snapshot(store, 'pi-hub', gitDir, first).status, 0);
  assert.equal(snapshot(store, 'pi-hub', gitDir, second).status, 0);
  const g = graph(store, 'pi-hub', second);
  assert.equal(g.snapshot.changedSince, first);
  assert.equal(g.stats.changed, 2);  // hub/db.py edited, hub/lab.py added
  assert.deepEqual(g.nodes.filter((n) => n.changed).map((n) => n.id).sort(), ['hub/db.py', 'hub/lab.py']);
});

test('a ref resolves to its commit, and the newest five per repository are kept', { skip }, () => {
  const { dir, gitDir } = fixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-store-'));
  const made = [];
  for (let i = 0; i < 6; i += 1) {
    sh(dir, 'git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', `c${i}`]);
    assert.equal(snapshot(store, 'pi-hub', gitDir, 'HEAD').status, 0);
    made.push(sh(dir, 'git', ['rev-parse', 'HEAD']));
  }
  const kept = index(store).filter((r) => r.repo === 'pi-hub').map((r) => r.commit);
  assert.deepEqual(kept.sort(), made.slice(1).sort());
  assert.equal(fs.existsSync(path.join(store, 'pi-hub', made[0])), false);  // its folder went too
  // Re-running a commit replaces its row instead of adding a second one.
  assert.equal(snapshot(store, 'pi-hub', gitDir, made[5]).status, 0);
  assert.equal(index(store).filter((r) => r.commit === made[5]).length, 1);
});

test('bad input is refused before anything is written', { skip }, () => {
  const { gitDir, first } = fixtureRepo();
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-store-'));
  for (const name of ['../escape', 'Pi Hub', '', '-x']) {
    const r = snapshot(store, name, gitDir, first);
    assert.notEqual(r.status, 0, `accepted ${JSON.stringify(name)}`);
  }
  assert.notEqual(snapshot(store, 'pi-hub', gitDir, 'no-such-ref').status, 0);
  const partial = spawnSync(PY, ['-I', SCRIPT, '--repo', 'pi-hub'], { encoding: 'utf8', env: { ...process.env, ATLAS_SNAPSHOTS: store } });
  assert.notEqual(partial.status, 0);
  assert.match(partial.stderr, /go together/);
  assert.equal(fs.existsSync(path.join(store, 'index.json')), false);
});
})();
