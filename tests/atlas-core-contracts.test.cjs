'use strict';

// ==== atlas-ask-packet.test.cjs ====
(() => {
// Atlas redesign spec, PR 6: Ask sends a small packet about the selected module. The question comes first, then the
// module (what it uses, what uses it, its tests, its risk parts), then its neighbours ranked by distance and risk
// (graph-neighbour retrieval, LightRAG's local mode), then only the findings that name them. Repo-wide findings go in
// only when nothing is selected. The packet is compact JSON capped at 3,000 tokens (4,000 with nothing selected);
// the lowest-ranked items go first and the answer says what was left out. num_ctx is always sent, and a model whose
// configured context can't hold the prompt and a 1,000-token answer is refused with a model that can.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);

// A graph shaped like Local AI's: app/storage.js used by 40 modules, using 4, imported by 24 tests; each user has
// users of its own (the second hop); findings on the store, on a user, on a second-hop module and on an unrelated one.
const SETUP = `
import importlib.util, json, math
spec = importlib.util.spec_from_file_location('ai', ${JSON.stringify(path.join(ROOT, 'atlas_intelligence.py'))})
ai = importlib.util.module_from_spec(spec); spec.loader.exec_module(ai)
def node(i, domain='Core', risk=10, **more):
    return {'id': i, 'label': i.split('/')[-1], 'domain': domain, 'risk': risk, 'riskLevel': 'low', 'inbound': 0,
            'outbound': 0, 'degree': 0, 'testRefs': 0, 'changed': False, **more}
S = 'app/storage.js'
nodes = [node(S, 'Data', 34, riskParts={'reach': 30, 'out': 4, 'in': 18, 'tested': -18}, testRefs=24)]
edges = []
for k in range(4):
    nodes.append(node(f'app/lib/store-helper-number-{k}.js', risk=5)); edges.append({'source': S, 'target': f'app/lib/store-helper-number-{k}.js', 'kind': 'import'})
for k in range(40):
    u = f'app/server/feature-module-with-a-long-name-{k:02d}.js'
    nodes.append(node(u, 'API', risk=k)); edges.append({'source': u, 'target': S, 'kind': 'import'})
    for j in range(3):
        w = f'app/public/browser-script-calling-feature-{k:02d}-{j}.js'
        nodes.append(node(w, 'UI', risk=1)); edges.append({'source': w, 'target': u, 'kind': 'http'})
for k in range(24):
    t = f'tests/storage-{k}.test.cjs'; nodes.append(node(t, 'Tests')); edges.append({'source': t, 'target': S, 'kind': 'test'})
nodes.append(node('app/unrelated.js', risk=90))
graph = {'schemaVersion': 2, 'nodes': nodes, 'edges': edges, 'stats': {'files': len(nodes)},
         'highestRisk': [n for n in nodes if n['risk'] > 30], 'changedNodes': []}
def f(n, sev, rule='r'):
    return {'id': f'{rule}:{n}', 'rule': rule, 'severity': sev, 'node': n, 'title': f'{rule} on {n}', 'summary': 'x' * 80,
            'confidence': 0.9, 'evidence': ['e']}
findings = [f('app/unrelated.js', 'critical'), f(S, 'medium'), f('app/server/feature-module-with-a-long-name-39.js', 'high'),
            f('app/public/browser-script-calling-feature-39-0.js', 'low'), f('app/never-near.js', 'high', 'far')]
`;

function py(body) {
  const r = spawnSync(PY, ['-I', '-c', SETUP + body], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

test('with a module selected: it comes first, the packet is compact JSON and at most 3,000 tokens', { skip: !PY }, () => {
  const out = py(`
p = ai.build_ask_packet(graph, findings, 'Why is storage risky?', selected_node=S, root=None)
text = ai.packet_json(p['packet'])
print(json.dumps({'keys': list(p['packet']), 'first': p['packet']['selected']['id'], 'tokens': ai.estimate_tokens(text),
  'reported': p['tokens'], 'indented': '\\n' in text or ': ' in text, 'parts': p['packet']['selected'].get('riskParts'),
  'uses': len(p['packet']['selected']['uses']), 'usedBy': len(p['packet']['selected']['usedBy']),
  'tests': len(p['packet']['selected']['tests'])}))`);
  assert.equal(out.keys[0], 'selected');
  assert.equal(out.first, 'app/storage.js');
  assert.ok(out.tokens <= 3000, `${out.tokens} tokens`);
  assert.equal(out.reported, out.tokens);
  assert.equal(out.indented, false, 'compact JSON, no indentation');
  assert.deepEqual(out.parts, { reach: 30, out: 4, in: 18, tested: -18 });
  assert.equal(out.tests, 24, 'tests are listed apart from what uses it');
  assert.ok(out.usedBy >= 1 && out.uses === 4);
});

test('neighbours: direct ones before the second hop, riskiest first, and the lowest-ranked are left out first', { skip: !PY }, () => {
  const out = py(`
p = ai.build_ask_packet(graph, findings, 'Why is storage risky?', selected_node=S, root=None)
nb = p['packet'].get('neighbours', [])
print(json.dumps({'ids': [n['id'] for n in nb], 'hops': [n['hop'] for n in nb], 'risks': [n['risk'] for n in nb if n['hop'] == 1],
  'leftOut': p['leftOut']}))`);
  assert.ok(out.ids.length > 0);
  const firstTwo = out.hops.indexOf(2);
  assert.ok(firstTwo === -1 || out.hops.slice(firstTwo).every((h) => h === 2), 'no direct neighbour after a second-hop one');
  assert.deepEqual(out.risks, [...out.risks].sort((a, b) => b - a), 'direct neighbours riskiest first');
  assert.equal(out.ids[0], 'app/server/feature-module-with-a-long-name-39.js');
  assert.ok(out.leftOut.length > 0 && out.leftOut.every((s) => /^\d+ /.test(s)), `left out: ${out.leftOut}`);
});

test('findings: only those naming the module or a neighbour, the module\'s own first; no repo-wide lists', { skip: !PY }, () => {
  const out = py(`
p = ai.build_ask_packet(graph, findings, 'Why is storage risky?', selected_node=S, root=None)
print(json.dumps({'findings': [x['node'] for x in p['packet'].get('findings', [])], 'keys': list(p['packet'])}))`);
  assert.equal(out.findings[0], 'app/storage.js');
  assert.ok(out.findings.includes('app/server/feature-module-with-a-long-name-39.js'));
  assert.ok(!out.findings.includes('app/unrelated.js') && !out.findings.includes('app/never-near.js'));
  for (const k of ['topFindings', 'findingGroups', 'highestRisk', 'changedNodes']) assert.ok(!out.keys.includes(k), k);
});

test('with nothing selected: repo-wide findings, at most 4,000 tokens, what matches the question first', { skip: !PY }, () => {
  const out = py(`
p = ai.build_ask_packet(graph, findings, 'what about feature-module-with-a-long-name-07', root=None)
text = ai.packet_json(p['packet'])
print(json.dumps({'keys': list(p['packet']), 'tokens': ai.estimate_tokens(text),
  'match': [n['id'] for n in p['packet'].get('matchingNodes', [])][:1], 'top': [x['node'] for x in p['packet'].get('topFindings', [])][:1]}))`);
  assert.ok(out.tokens <= 4000, `${out.tokens} tokens`);
  assert.ok(!out.keys.includes('selected'));
  assert.equal(out.keys[0], 'matchingNodes');
  assert.deepEqual(out.match, ['app/server/feature-module-with-a-long-name-07.js']);
  assert.deepEqual(out.top, ['app/unrelated.js'], 'repo-wide findings, most severe first');
});

// Ollama stand-in: /api/tags lists the models, /api/show gives each one's configured num_ctx, /api/chat records the request.
const OLLAMA = `
sent = []
CTX = {'qwen3:4b-instruct-32k': 32768, 'qwen3:4b-instruct-8k': 8192, 'tiny-2k': 2048, 'qwen3:4b-instruct': None}
def fake(url, *, method='GET', payload=None, timeout=8.0):
    if url.endswith('/api/tags'): return {'models': [{'name': m} for m in CTX]}
    if url.endswith('/api/show'):
        c = CTX[payload['model']]
        return {'parameters': f'num_ctx                        {c}' if c else 'temperature 0.7', 'model_info': {'qwen3.context_length': 262144}}
    if url.endswith('/api/chat'): sent.append(payload); return {'message': {'content': 'ok'}}
    raise AssertionError(url)
ai.request_json = fake
def ask(model, node=S):
    try:
        r = ai.ask_ollama(graph=graph, findings=findings, question='Why is storage risky?', selected_node=node, requested_model=model, root=None)
        return {'ok': True, 'leftOut': r['leftOut'], 'ctx': sent[-1]['options'].get('num_ctx'), 'user': sent[-1]['messages'][1]['content']}
    except ai.AtlasError as e:
        return {'ok': False, 'code': e.code, 'message': str(e)}
`;

test('num_ctx is always sent: the model\'s own setting, else 8,192', { skip: !PY }, () => {
  const out = py(`${OLLAMA}
print(json.dumps([ask('qwen3:4b-instruct-32k'), ask('qwen3:4b-instruct-8k'), ask('qwen3:4b-instruct')]))`);
  assert.deepEqual(out.map((r) => r.ctx), [32768, 8192, 8192]);
  assert.ok(out[0].user.startsWith('QUESTION:\nWhy is storage risky?'), 'the question comes first');
  assert.match(out[0].user, /LEFT OUT TO FIT: \d+ /);
});

test('a model whose context cannot hold the prompt and an answer is refused, naming one that can', { skip: !PY }, () => {
  const out = py(`${OLLAMA}
print(json.dumps(ask('tiny-2k')))`);
  assert.equal(out.ok, false);
  assert.equal(out.code, 'ollama_context_too_small');
  assert.match(out.message, /tiny-2k/);
  assert.match(out.message, /qwen3:4b-instruct-8k/, 'suggests the smallest model that fits');
});

test("the page shows what was left out under the answer", () => {
  const src = require('node:fs').readFileSync(path.join(ROOT, 'app/public/architecture.js'), 'utf8');
  assert.match(src, /Left out to fit: /);
});
})();

// ==== atlas-contracts.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('app/atlas/contracts.json adheres to schema and semantic invariants', () => {
  const filePath = path.join(__dirname, '..', 'app', 'atlas', 'contracts.json');
  assert.ok(fs.existsSync(filePath), 'app/atlas/contracts.json must exist');

  const raw = fs.readFileSync(filePath, 'utf8');
  const contracts = JSON.parse(raw);
  assert.ok(Array.isArray(contracts), 'contracts.json must be an array');
  assert.ok(contracts.length >= 10, 'must define at least the 10 known contracts');

  const seenIds = new Set();
  const allowedMethods = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);
  const allowedProviderRepos = new Set(['pi-hub', 'localai', 'print-lab']);
  const allowedConsumerRepos = new Set(['pi-hub', 'localai', 'print-lab', 'home-mcp', 'appliance-ui', 'netmon', 'bambuhelper-smart-display']);
  const providerRoutes = new Set();

  for (const c of contracts) {
    assert.ok(typeof c.id === 'string' && c.id.length > 0, `Contract must have an id: ${JSON.stringify(c)}`);
    assert.ok(!seenIds.has(c.id), `Duplicate contract id: ${c.id}`);
    seenIds.add(c.id);

    assert.ok(c.contract === null || typeof c.contract === 'string', `Contract type must be string or null for ${c.id}`);
    if (c.contract === null) {
      assert.ok(typeof c.label === 'string' && c.label.length > 0, `Uncontracted edge must have a label: ${c.id}`);
    }

    assert.ok(c.provider && typeof c.provider === 'object', `Provider missing on ${c.id}`);
    assert.ok(allowedProviderRepos.has(c.provider.repo), `Provider repo invalid: ${c.provider.repo}`);
    assert.ok(typeof c.provider.module === 'string' && c.provider.module.length > 0, `Provider module invalid: ${c.id}`);
    assert.ok(allowedMethods.has(c.provider.method), `Provider method invalid: ${c.provider.method}`);
    assert.ok(c.provider.path.startsWith('/'), `Provider path must start with /: ${c.provider.path}`);
    const route = `${c.provider.repo} ${c.provider.method} ${c.provider.path}`;
    assert.ok(!providerRoutes.has(route), `Duplicate provider route: ${route}`);
    providerRoutes.add(route);

    assert.ok(Array.isArray(c.consumers) && c.consumers.length > 0, `Consumers must be a non-empty array: ${c.id}`);
    for (const cons of c.consumers) {
      assert.ok(allowedConsumerRepos.has(cons.repo), `Consumer repo invalid: ${cons.repo} in ${c.id}`);
      assert.ok(typeof cons.module === 'string' && cons.module.length > 0, `Consumer module missing in ${c.id}`);
    }

    assert.ok(typeof c.source === 'string' && c.source.length > 0, `Contract source description required: ${c.id}`);
  }
});

test('app/atlas/contracts.json declares the Pi Hub calls of home-mcp and the smart display (platform capture spec)', () => {
  const contracts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'atlas', 'contracts.json'), 'utf8'));
  const consumersOf = (repo) => contracts.filter((c) => c.consumers.some((cons) => cons.repo === repo)).map((c) => c.provider.path);
  for (const p of ['/api/workshop', '/api/pi', '/api/system/backups', '/api/freshness', '/api/alerts']) {
    assert.ok(consumersOf('home-mcp').includes(p), `home-mcp calls ${p}`);
  }
  assert.ok(consumersOf('bambuhelper-smart-display').includes('/api/display/feed'), 'the smart display reads its feed from Pi Hub');
  // Every edge added for these repos names the file and line it was verified at.
  for (const c of contracts.filter((x) => x.consumers.some((cons) => ['home-mcp', 'bambuhelper-smart-display'].includes(cons.repo)))) {
    assert.match(c.source, /:\d+/, `${c.id} source names a file and line`);
  }
});

test('app/atlas/contracts.json declares the smart display calls to Local AI, its default backend', () => {
  const contracts = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'app', 'atlas', 'contracts.json'), 'utf8'));
  for (const [method, p] of [['GET', '/api/display/feed'], ['GET', '/api/display/ask'], ['POST', '/api/display/pair']]) {
    const edge = contracts.find((c) => c.provider.repo === 'localai' && c.provider.method === method && c.provider.path === p);
    assert.ok(edge, `localai serves ${method} ${p} to the smart display`);
    assert.equal(edge.provider.module, 'app/server.js');
    assert.deepEqual(edge.consumers, [{ repo: 'bambuhelper-smart-display', module: 'firmware/platform/localai/workshop_localai_feed.cpp' }]);
    assert.match(edge.source, /app\/server\.js:\d+/, `${edge.id} source names the provider line`);
    assert.match(edge.source, /workshop_localai_feed\.cpp:\d+/, `${edge.id} source names the consumer line`);
  }
});


test('the default contracts path sits inside app/, the only tree the deploy copies to the container', () => {
  const { CONTRACTS_PATH } = require('../app/server/atlas-contracts');
  const appRoot = path.join(__dirname, '..', 'app') + path.sep;
  assert.ok(CONTRACTS_PATH.startsWith(appRoot), `${CONTRACTS_PATH} is outside app/`);
  assert.ok(fs.existsSync(CONTRACTS_PATH), `${CONTRACTS_PATH} must exist`);
});
})();

// ==== atlas-hardening.test.cjs ====
(() => {
// System Atlas hardening (review of 31 Oct 2026): sign-in for the routes that run a model or write files, the
// container reaching the host service without lifting the loopback rule, a graph that survives a rebuild, a scan that
// says when it is partial, and import resolution that doesn't drop or invent edges.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const { guarded } = require('../app/signin');
const { createAtlas, normalizeAtlasBaseUrl } = require('../app/server/atlas');

test('asking a model and writing a Goose brief need a signed-in device; reading the graph does not', () => {
  assert.equal(guarded('/api/atlas/ask', 'POST'), true);
  assert.equal(guarded('/api/atlas/goose', 'POST'), true);
  assert.equal(guarded('/api/atlas/graph', 'GET'), false);
  assert.equal(guarded('/api/atlas/summary', 'GET'), false);
});

test('the container may reach the host service by host.docker.internal without allowing any remote host', () => {
  assert.equal(normalizeAtlasBaseUrl('http://host.docker.internal:8765'), 'http://host.docker.internal:8765');
  assert.throws(() => normalizeAtlasBaseUrl('http://10.0.0.81:8765'), /loopback/);
  const compose = fs.readFileSync(path.join(ROOT, 'deploy/stack/compose.yml'), 'utf8');
  assert.doesNotMatch(compose, /LOCALAI_ATLAS_ALLOW_REMOTE:\s*\$\{LOCALAI_ATLAS_ALLOW_REMOTE:-1\}/);
  // A folder mount: a rebuilt graph replaces the file, which a single-file bind mount would never see.
  assert.match(compose, /\.atlas\/graph:\/atlas-graph:ro/);
});

function atlasWith(graphPath) {
  const sent = [];
  const atlas = createAtlas({
    graphPath,
    json: (res, status, body) => sent.push({ status, body }),
    readBody: async () => ({}),
    fetchWithTimeout: async () => { throw new Error('offline'); },
  });
  return { atlas, sent };
}

test('a graph that is mid-rewrite keeps serving the last good copy, marked stale', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-'));
  const file = path.join(dir, 'system-atlas.html');
  fs.writeFileSync(file, '<script>const DATA = {"nodes":[{"id":"a"}],"edges":[]};</script>');
  const { atlas, sent } = atlasWith(file);
  await atlas.apiAtlas({ method: 'GET', url: '/api/atlas/graph' }, {}, '/api/atlas/graph');
  assert.equal(sent[0].status, 200);
  fs.writeFileSync(file, '<script>const DATA = {"nodes":[{"id":');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  await atlas.apiAtlas({ method: 'GET', url: '/api/atlas/graph' }, {}, '/api/atlas/graph');
  assert.equal(sent[1].status, 200);
  assert.equal(sent[1].body.nodes[0].id, 'a');
  assert.equal(sent[1].body.stale, true);
});

test('a missing graph is a 503 that names the problem, not a crash', async () => {
  const { atlas, sent } = atlasWith(path.join(os.tmpdir(), 'no-such-atlas', 'system-atlas.html'));
  await atlas.apiAtlas({ method: 'GET', url: '/api/atlas/graph' }, {}, '/api/atlas/graph');
  assert.equal(sent[0].status, 503);
});

test('module rows and collapsed domains on the map open with the keyboard, as a click does', () => {
  const js = fs.readFileSync(path.join(ROOT, 'app/public/architecture.js'), 'utf8');
  // One handler, pick(), opens a module or a collapsed domain; the map's Enter and Space call it like a click.
  assert.match(js, /const pick=\(e,opts\)=>\{[\s\S]{0,120}data-atlas-node[\s\S]{0,200}data-atlas-domain/);
  assert.match(js, /addEventListener\('keydown',e=>\{\s*if\(e\.key!=='Enter'&&e\.key!==' '\)return;[\s\S]{0,200}pick\(e,/);
  // The lenses are pressed buttons (Atlas redesign spec), not tabs.
  assert.match(js, /setAttribute\('aria-pressed'/);
});

// --- Python engines --------------------------------------------------------------------------------------------
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);

function py(code) {
  const r = spawnSync(PY, ['-I', '-c', code], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const LOAD = `
import importlib.util, json, os, pathlib, sys, tempfile
spec = importlib.util.spec_from_file_location('qa', ${JSON.stringify(path.join(ROOT, 'quick_arch.py'))})
qa = importlib.util.module_from_spec(spec); spec.loader.exec_module(qa)
tmp = pathlib.Path(tempfile.mkdtemp()).resolve(); qa.ROOT = tmp
def w(p, s=''):
    f = tmp / p; f.parent.mkdir(parents=True, exist_ok=True); f.write_text(s, encoding='utf-8')
`;

test('the scan skips .atlas backups and other tool folders, and says when it stopped early', { skip: !PY }, () => {
  const out = py(`${LOAD}
w('app/a.js'); w('.atlas/integration-backups/1/app/server.js'); w('.claude/x.js'); w('node_modules/m/i.js')
files = [qa.rel(f) for f in qa.collect_files()]
qa.MAX_FILES = 1; w('app/b.js'); qa.collect_files()
print(json.dumps({'files': files, 'truncated': qa.SCAN['truncated']}))`);
  assert.deepEqual(out.files, ['app/a.js']);
  assert.equal(out.truncated, true);
});

test('import resolution: dotted JS names, Python submodules and bare relative imports', { skip: !PY }, () => {
  const out = py(`${LOAD}
w('app/foo.service.js'); w('app/main.js', "import x from './foo.service';")
w('pkg/__init__.py'); w('pkg/sub.py'); w('pkg/app.py'); w('pkg/x.py')
w('use.py', 'from pkg import sub\\n'); w('pkg/rel.py', 'from . import x\\n')
known = set(qa.collect_files())
js = [qa.rel(p) for p in qa.parse_javascript(tmp/'app/main.js', known)]
use = sorted(qa.rel(p) for p in qa.parse_python(tmp/'use.py', known))
rel_ = sorted(qa.rel(p) for p in qa.parse_python(tmp/'pkg/rel.py', known))
print(json.dumps({'js': js, 'use': use, 'rel': rel_}))`);
  assert.deepEqual(out.js, ['app/foo.service.js']);
  assert.deepEqual(out.use, ['pkg/__init__.py', 'pkg/sub.py']);
  assert.deepEqual(out.rel, ['pkg/__init__.py', 'pkg/x.py']);  // never the unrelated pkg.py / app.py sibling
});

test('a git failure is reported, not shown as "nothing changed"', { skip: !PY }, () => {
  const out = py(`${LOAD}
qa.changed_files()
print(json.dumps({'gitError': qa.SCAN['gitError']}))`);
  assert.ok(out.gitError, 'a folder that is not a git repo must report gitError');
});

test('the graph is written atomically and cannot close its own <script>', { skip: !PY }, () => {
  const out = py(`${LOAD}
target = tmp / 'out' / 'system-atlas.html'
qa.write_output(target, qa.build_html({'nodes': [{'id': 'a</script><b>'}], 'edges': []}))
s = target.read_text(encoding='utf-8')
print(json.dumps({'closes': s.count('</script>'), 'leftovers': [p.name for p in target.parent.iterdir() if p != target]}))`);
  assert.deepEqual(out.leftovers, []);
  const html = fs.readFileSync(path.join(ROOT, 'quick_arch.py'), 'utf8');
  assert.ok(out.closes <= (html.match(/<\/script>/g) || []).length);  // only the page's own tags
});

test('a stalled Ollama read is an AtlasError, so the summary degrades instead of failing', { skip: !PY }, () => {
  const out = py(`
import importlib.util, json, socket, urllib.request
spec = importlib.util.spec_from_file_location('ai', ${JSON.stringify(path.join(ROOT, 'atlas_intelligence.py'))})
ai = importlib.util.module_from_spec(spec); spec.loader.exec_module(ai)
def boom(*a, **k): raise socket.timeout('timed out')
ai.urlopen = boom
try:
    ai.request_json('http://127.0.0.1:9/api/tags', timeout=1); kind = 'none'
except ai.AtlasError: kind = 'AtlasError'
except Exception as e: kind = type(e).__name__
print(json.dumps({'kind': kind}))`);
  assert.equal(out.kind, 'AtlasError');
});

test('the Python service refuses rebinding hosts, foreign origins, non-JSON posts and posts without the token', { skip: !PY }, () => {
  const out = py(`
import importlib.util, json, os, threading, urllib.request, urllib.error
os.environ['ATLAS_TOKEN'] = 'secret-for-test'
spec = importlib.util.spec_from_file_location('ai', ${JSON.stringify(path.join(ROOT, 'atlas_intelligence.py'))})
ai = importlib.util.module_from_spec(spec); spec.loader.exec_module(ai)
srv = ai.ThreadingHTTPServer(('127.0.0.1', 0), ai.AtlasHandler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
base = f'http://127.0.0.1:{srv.server_address[1]}'
def call(path, method='GET', headers=None, body=None):
    req = urllib.request.Request(base + path, data=body, method=method, headers=headers or {})
    try:
        with urllib.request.urlopen(req, timeout=5) as r: return r.status
    except urllib.error.HTTPError as e: return e.code
res = {
  'rebind': call('/health', headers={'Host': 'evil.example:8765'}),
  'foreignOrigin': call('/health', headers={'Origin': 'https://evil.example'}),
  'textPlain': call('/api/atlas/goose', 'POST', {'Content-Type': 'text/plain'}, b'{}'),
  'noToken': call('/api/atlas/goose', 'POST', {'Content-Type': 'application/json'}, b'{}'),
}
srv.shutdown()
print(json.dumps(res))`);
  assert.deepEqual(out, { rebind: 403, foreignOrigin: 403, textPlain: 415, noToken: 401 });
});
})();

// ==== atlas-home.test.cjs ====
(() => {
// Atlas runs from its own copy of the release (C:\LocalAI\atlas, #450) but maps the checkout and keeps .atlas/ there:
// the deploy writes repo-root.txt beside the copy, and every Atlas script resolves ROOT from it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const FILES = ['atlas_intelligence.py', 'atlas_snapshot_runner.py', 'quick_arch.py'];
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

function roots(home, env = {}) {
  const code = 'import json, sys; sys.path.insert(0, sys.argv[1]); import atlas_intelligence as a, quick_arch as q, atlas_snapshot_runner as r; '
    + 'print(json.dumps({"ai": str(a.ROOT), "graph": str(a.ATLAS_HTML), "qa": str(q.ROOT), "snapshots": str(q.SNAPSHOTS), "mirrors": str(r.MIRRORS), "script": str(r.SnapshotRunner.__init__.__defaults__)}))';
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ATLAS_')));
  return JSON.parse(execFileSync(python, ['-c', code, home], { env: { ...clean, ...env }, encoding: 'utf8' }));
}

function copy() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-home-')));
  const home = path.join(base, 'atlas');
  const repo = path.join(base, 'repo');
  fs.mkdirSync(home); fs.mkdirSync(repo);
  for (const file of FILES) fs.copyFileSync(path.join(root, file), path.join(home, file));
  return { base, home, repo };
}

test('Atlas run from its own copy maps the checkout named in repo-root.txt', () => {
  const { base, home, repo } = copy();
  fs.writeFileSync(path.join(home, 'repo-root.txt'), `${repo}\n`);
  const r = roots(home);
  assert.equal(r.ai, repo);
  assert.equal(r.qa, repo);
  assert.equal(r.graph, path.join(repo, '.atlas', 'graph', 'system-atlas.html'));
  assert.equal(r.snapshots, path.join(repo, '.atlas', 'snapshots'));
  assert.equal(r.mirrors, path.join(base, 'atlas-repos'));
  assert.ok(r.script.includes(path.join(home, 'quick_arch.py')), `quick_arch runs from the copy: ${r.script}`);
});

test('without repo-root.txt Atlas maps its own folder, and ATLAS_ROOT overrides both', () => {
  const { home, repo } = copy();
  assert.equal(roots(home).ai, home);
  fs.writeFileSync(path.join(home, 'repo-root.txt'), path.join(home, 'elsewhere'));
  assert.equal(roots(home, { ATLAS_ROOT: repo }).ai, repo);
});
})();

// ==== atlas-investigation-installer-payload.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const PAYLOAD = path.join(ROOT, 'scripts', 'atlas-investigations');
const read = name => fs.readFileSync(path.join(PAYLOAD, name), 'utf8');

test('Atlas investigation installer payload is complete and read-only by design', () => {
  for (const name of ['Install-Atlas-Investigations.ps1','patch.py','harden.py','atlas-investigations.js','atlas-investigations.css','atlas-investigations.test.cjs']) {
    assert.ok(fs.existsSync(path.join(PAYLOAD, name)), `${name} is missing`);
  }
  const patch = read('patch.py');
  const harden = read('harden.py');
  assert.match(patch, /ATLAS_GOOSE_OLLAMA_HOST/);
  assert.match(patch, /http:\/\/127\.0\.0\.1:11434/);
  assert.match(patch, /subprocess\.run/);
  assert.match(patch, /\/api\/atlas\/investigations/);
  assert.match(patch, /\/api\/atlas\/investigation/);
  assert.match(patch, /450000/);
  assert.match(harden, /ATLAS_GOOSE_BIN/);
  assert.match(harden, /ATLAS_MODEL_EVIDENCE_MAX_CHARS/);
  assert.match(harden, /ATLAS_OLLAMA_TIMEOUT_SECONDS/);
  assert.match(harden, /_bounded_model_evidence/);
  assert.match(harden, /GOOSE_MODE.*smart_approve/);
  assert.match(harden, /--no-session/);
  assert.match(harden, /--no-profile/);
  assert.match(harden, /--with-builtin/);
  assert.match(harden, /developer/);
  assert.match(harden, /--max-turns/);
  assert.match(harden, /--max-tool-repetitions/);
  assert.match(harden, /--system/);
  assert.match(harden, /Read-only architecture investigation/);
});

test('viewer is accessible, responsive, safe-rendered, and has no MutationObserver', () => {
  const js = read('atlas-investigations.js');
  const css = read('atlas-investigations.css');
  assert.doesNotMatch(js, /MutationObserver/);
  assert.match(js, /document\.createElement\('dialog'\)/);
  assert.match(js, /textContent/);
  assert.match(js, /\/api\/knowledge\/import/);
  assert.match(js, /capture:true/);
  assert.match(js, /aria-pressed/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(css, /max-width:820px/);
  assert.match(css, /max-width:560px/);
  assert.match(css, /max-height:420px/);
  assert.match(css, /min-width:420px/);
});

test('installer is fail-closed before live promotion', () => {
  const ps = read('Install-Atlas-Investigations.ps1');
  const patch = read('patch.py');
  assert.match(ps, /harden\.py/);
  assert.match(ps, /atlas_intelligence\.py --self-test/);
  assert.match(ps, /node --check/);
  assert.match(ps, /node --test/);
  assert.match(ps, /git --no-pager diff --check/);
  assert.match(ps, /if \(\$NoPromote\)/);
  assert.match(ps, /atlas-investigations-before-/);
  assert.match(patch, /Refusing to overwrite unrelated existing file/);
});
})();

// ==== atlas-repo-rules.test.cjs ====
(() => {
// Atlas redesign spec, PR 5: Pi Hub and Print lab get their own rules. Pi Hub's FastAPI routes (app decorators and
// APIRouter prefixes, {param} segments) are found, so its browser scripts link to the module serving each /api/ call and
// a call nothing serves is a finding. Print lab is a command-line package with no HTTP server; its modules sort into the
// same caller-to-data columns as Local AI. The page draws both repositories in those columns, not in generic ones.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const PY = ['python3', 'python'].find((p) => spawnSync(p, ['--version']).status === 0);
const { buildModel, columnsFor } = require('../app/public/architecture.js');

const PIHUB = {
  'hub/app.py': [
    'from fastapi import FastAPI',
    'from . import lab, db',
    'app = FastAPI()',
    'app.include_router(lab.router)',
    '@app.get("/api/now")',
    'def now(): return db.read()',
    '@app.post("/api/lists/{list_id}/items")',
    'async def add(list_id: int): ...',
    '@app.api_route("/api/scan/{path:path}", methods=["GET", "POST"])',
    'def scan(path: str): ...',
    '@app.get("/healthz")',
    'def health(): ...',
    '# @app.get("/api/commented")',
  ].join('\n'),
  'hub/lab.py': [
    'from fastapi import APIRouter',
    'router = APIRouter(prefix="/api/lab")',
    '@router.get("")',
    'def index(): ...',
    '@router.get("/runs/{run_id}")',
    'def run(run_id: str): ...',
  ].join('\n'),
  'hub/db.py': 'def read(): ...\n',
  'hub/printer_control.py': 'def pause(): ...\n',
  'hub/now.py': 'def summary(): ...\n',
  'hub/plex.py': 'def recent(): ...\n',
  'hub/display_routes.py': 'from fastapi import APIRouter\nrouter = APIRouter(prefix="/api/display")\n@router.get("/feed")\ndef feed(): ...\n',
  'hub/display_feed.py': 'def build(): ...\n',
  'hub/static/js/main.js': [
    "fetch('/api/now');",
    "fetch(`/api/lists/${id}/items`, { method: 'POST' });",
    "fetch('/api/scan/folder/a.pdf');",
    "fetch('/api/nothing-here');",
  ].join('\n'),
  'hub/static/js/lab.js': [
    "fetch('/api/lab');",
    "fetch(`/api/lab/runs/${id}`);",
  ].join('\n'),
  'tests/test_now.py': 'from hub import app\n',
};

function scan(repo, files) {
  const code = `
import importlib.util, json, pathlib, tempfile
spec = importlib.util.spec_from_file_location('qa', ${JSON.stringify(path.join(ROOT, 'quick_arch.py'))})
qa = importlib.util.module_from_spec(spec); spec.loader.exec_module(qa)
tmp = pathlib.Path(tempfile.mkdtemp()).resolve(); qa.ROOT = tmp
for name, text in json.loads(${JSON.stringify(JSON.stringify(files))}).items():
    f = tmp / name; f.parent.mkdir(parents=True, exist_ok=True); f.write_text(text, encoding='utf-8')
qa.SNAPSHOT.update(repo=${JSON.stringify(repo)}, gitDir='', commit='0' * 40, committedAt='', changedSince=None)
print(json.dumps(qa.build_graph(qa.collect_files())))`;
  const r = spawnSync(PY, ['-I', '-c', code], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const http = (g, source, target) => g.edges.find((e) => e.source === source && e.target === target && e.kind === 'http');

test("Pi Hub: FastAPI routes are found with their router prefix, and {param} segments match any value", { skip: !PY }, () => {
  const g = scan('pi-hub', PIHUB);
  const routes = g.httpRoutes.map((r) => `${r.match} ${r.path} ${r.module}`).sort();
  assert.deepEqual(routes, [
    'exact /api/lab hub/lab.py',
    'exact /api/now hub/app.py',
    'pattern /api/lab/runs/* hub/lab.py',
    'pattern /api/lists/*/items hub/app.py',
    'exact /api/display/feed hub/display_routes.py',
    'prefix /api/scan/ hub/app.py',
  ].sort(), 'only /api/ routes; /healthz and the commented decorator are not browser calls');
});

test('Pi Hub: each browser script links to the module that serves its calls', { skip: !PY }, () => {
  const g = scan('pi-hub', PIHUB);
  assert.deepEqual(http(g, 'hub/static/js/main.js', 'hub/app.py')?.paths, ['/api/lists/', '/api/now', '/api/scan/folder/a.pdf']);
  assert.deepEqual(http(g, 'hub/static/js/lab.js', 'hub/lab.py')?.paths, ['/api/lab', '/api/lab/runs/']);
  assert.deepEqual(g.danglingHttp.map((d) => d.path), ['/api/nothing-here']);
});

test("Pi Hub: modules sort into the caller-to-data domains", { skip: !PY }, () => {
  const g = scan('pi-hub', PIHUB);
  const domain = Object.fromEntries(g.nodes.map((n) => [n.id, n.domain]));
  assert.equal(domain['hub/static/js/main.js'], 'UI');
  assert.equal(domain['hub/app.py'], 'Platform');
  assert.equal(domain['hub/lab.py'], 'Workshop');
  assert.equal(domain['hub/printer_control.py'], 'Workshop');
  assert.equal(domain['hub/db.py'], 'Data');
  // Only modules that serve routes are the Server column; a feature module that serves none is Shared, not API.
  assert.equal(domain['hub/display_routes.py'], 'API');
  assert.equal(domain['hub/display_feed.py'], 'Workshop');
  assert.equal(domain['hub/now.py'], 'Core');
  assert.equal(domain['hub/plex.py'], 'Media');
});

test('Print lab: no HTTP server, so no routes and no findings; its package sorts by role', { skip: !PY }, () => {
  const g = scan('print-lab', {
    'lab/cli.py': 'from lab.loop import send\nfrom lab.records import store\n',
    'lab/page.py': 'from lab import findings\n',
    'lab/loop/send.py': 'from lab.checks import bed_fit\nfrom lab.printer import mqtt\n',
    'lab/printer/mqtt.py': '',
    'lab/checks/bed_fit.py': 'from lab.geometry import mesh\n',
    'lab/geometry/mesh.py': '',
    'lab/adapters/bambu.py': '',
    'lab/analysis/gcode.py': '',
    'lab/findings.py': '',
    'lab/records/store.py': '',
    'lab/history/lineage.py': '',
    'lab/watch.py': '',
  });
  assert.deepEqual(g.httpRoutes, []);
  assert.deepEqual(g.danglingHttp, []);
  const domain = Object.fromEntries(g.nodes.map((n) => [n.id, n.domain]));
  assert.deepEqual(
    ['lab/page.py', 'lab/cli.py', 'lab/watch.py', 'lab/loop/send.py', 'lab/printer/mqtt.py', 'lab/checks/bed_fit.py',
      'lab/geometry/mesh.py', 'lab/adapters/bambu.py', 'lab/analysis/gcode.py', 'lab/findings.py', 'lab/records/store.py',
      'lab/history/lineage.py'].map((id) => domain[id]),
    ['UI', 'Platform', 'Platform', 'Workshop', 'Workshop', 'Core', 'Core', 'Core', 'Core', 'Core', 'Data', 'Data']);
});

test('the page draws Pi Hub and Print lab in caller-to-data columns, and never drops a domain', () => {
  const node = (id, domain) => ({ id, domain });
  const pihub = buildModel({ nodes: [node('a.js', 'UI'), node('app.py', 'Platform'), node('x_routes.py', 'API'),
    node('lab.py', 'Workshop'), node('plex.py', 'Media'), node('now.py', 'Core'), node('db.py', 'Data'), node('odd', 'Claude')], edges: [] });
  const cols = columnsFor(pihub, 'pi-hub');
  assert.deepEqual(cols.map((c) => c.title), ['Browser', 'Entry', 'Server', 'Capabilities', 'Shared', 'Data']);
  assert.deepEqual(cols.find((c) => c.title === 'Capabilities').domains, ['Workshop', 'Media']);
  assert.ok(cols.find((c) => c.title === 'Shared').domains.includes('Claude'), 'a domain no rule names joins Shared');
  const lab = buildModel({ nodes: [node('page.py', 'UI'), node('cli.py', 'Platform'), node('send.py', 'Workshop'),
    node('mesh.py', 'Core'), node('store.py', 'Data')], edges: [] });
  assert.deepEqual(columnsFor(lab, 'print-lab').map((c) => c.title), ['Browser', 'Entry', 'Capabilities', 'Shared', 'Data'],
    'an empty column (Print lab has no server) is left out');
});
})();
