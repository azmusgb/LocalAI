'use strict';
const { describe: _describe } = require('node:test');

// ==== mission-cloud-synthesis.test.cjs ====
_describe("mission-cloud-synthesis.test.cjs", () => {
// Step 2 of the model coordinator: a mission's Coordinator summary (synthesis) routes as kind `plan`. Workers stay on
// this PC. Cloud off = no cloud request (a spy proves it); project missions, voice missions, goals about Local AI's
// secrets and anything personal stay here; a failing cloud falls back to the Coordinator on this PC.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createOrchestrator = require('../app/agent-orchestrator');
const modelRouter = require('../app/model-router');
const { createCoordinator } = require('../app/model-coordinator');

function fixture(t, { cloud = true, cloudAnswer = () => ({ content: 'Summary from Groq [app/server.js]' }), worker = () => 'Grounded finding [app/server.js]' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-mission-cloud-'));
  const local = [], sent = [];
  const cloudModels = {
    keys: () => ({ groq: true }), parked: () => ({}),
    chat: async req => { sent.push(req); const a = cloudAnswer(req); if (a instanceof Error) throw a; return a; },
  };
  const coordinator = createCoordinator({ modelRouter, cloudModels, routingSetting: () => ({ cloud }), recordActivity: () => {}, env: {}, localModel: 'test-model' });
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: 'test-model', coordinator,
    knowledgeStore: () => [{ id: 'k1', projectId: 'p1', chunks: ['Kitchen plans'] }], knowledgeScore: () => 1,
    fetchWithTimeout: async () => ({ ok: true, json: async () => ({ models: [{ name: 'test-model' }] }) }),
    runLocalModel: async (prompt, system) => { local.push({ prompt, system }); return /mission coordinator/.test(system) ? 'Summary on this PC [app/server.js]' : worker(prompt, system); },
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { orchestrator, local, sent };
}
const coordinatorCalls = local => local.filter(c => /mission coordinator/.test(c.system));

test('cloud off: no cloud request at all; the Coordinator runs on this PC and the mission says so', async t => {
  const { orchestrator, local, sent } = fixture(t, { cloud: false });
  const m = await orchestrator.mission('Review the models page code', '', ['code_analyst']);
  assert.equal(m.status, 'complete');
  assert.equal(sent.length, 0);
  assert.equal(coordinatorCalls(local).length, 1);
  assert.equal(m.route.provider, 'ollama');
});

test('cloud on: the summary comes from Groq; the workers still ran on this PC', async t => {
  const { orchestrator, local, sent } = fixture(t);
  const m = await orchestrator.mission('Review the models page code', '', ['code_analyst']);
  assert.equal(m.status, 'complete');
  assert.match(m.answer, /Summary from Groq/);
  assert.deepEqual([m.route.provider, m.route.model, m.route.class], ['groq', 'openai/gpt-oss-120b', 'shareable']);
  assert.equal(coordinatorCalls(local).length, 0);
  assert.ok(local.length >= 1, 'the worker ran locally');
  // The cloud got the goal and the findings, no tool list or evidence index.
  const body = JSON.stringify(sent[0].messages);
  assert.match(body, /Grounded finding/);
  assert.ok(!/request_investigation|Available evidence/.test(body), body.slice(0, 300));
});

test('cloud on: project missions, voice missions, secrets and personal findings stay on this PC', async t => {
  const { orchestrator, sent } = fixture(t, { worker: p => /reminder/.test(p) ? 'They take blood pressure medication [app/server.js]' : 'Grounded finding [app/server.js]' });
  const project = await orchestrator.mission('Review the kitchen plans', 'p1', ['code_analyst']);
  assert.equal(project.route.provider, 'ollama'); assert.match(project.route.why, /documents/i);
  const voice = await orchestrator.mission('Review the models page code', '', ['code_analyst'], { voice: true });
  assert.equal(voice.route.provider, 'ollama');
  const secret = await orchestrator.mission('Where is the Groq API key stored', '', ['code_analyst']);
  assert.equal(secret.route.provider, 'ollama');
  const personal = await orchestrator.mission('Check the reminder code', '', ['code_analyst']);
  assert.equal(personal.route.provider, 'ollama');
  assert.equal(sent.length, 0);
});

test('cloud on but failing: the Coordinator on this PC writes the summary', async t => {
  const { orchestrator, local } = fixture(t, { cloudAnswer: () => new Error('Groq: HTTP 503') });
  const m = await orchestrator.mission('Review the models page code', '', ['code_analyst']);
  assert.equal(m.status, 'complete');
  assert.match(m.answer, /Summary on this PC/);
  assert.equal(m.route.provider, 'ollama');
  assert.equal(coordinatorCalls(local).length, 1);
  // The mission says the cloud was tried and why this PC wrote it, not the plan's "Not private" reason.
  assert.equal(m.route.why, "Cloud models didn't answer (Groq: failed), so this PC answered");
  assert.deepEqual(m.route.attempts.map(a => [a.provider, a.outcome]), [['groq', 'error']]);
});

// Security review: the summary may go out only when everything the workers read is known to be public (web results,
// Local AI's own code) and nothing in their findings looks secret or personal. Default local.
function tooled(t, { tool, args, finding = 'Found it', projectRoot } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-mission-tools-'));
  const sent = [];
  const cloudModels = { keys: () => ({ groq: true }), parked: () => ({}), chat: async req => { sent.push(req); return { content: 'Summary from Groq' }; } };
  const coordinator = createCoordinator({ modelRouter, cloudModels, routingSetting: () => ({ cloud: true }), recordActivity: () => {}, env: {}, localModel: 'test-model' });
  const runAgentTurn = async ({ messages }) => {
    if (/mission coordinator/.test(messages[0].content)) return { role: 'assistant', content: 'Summary on this PC' };
    const result = [...messages].reverse().find(m => m.role === 'tool');
    if (!result) return { role: 'assistant', content: '', tool_calls: [{ function: { name: tool, arguments: args } }] };
    const id = (result.content.match(/E-[a-f0-9]{16}/) || [])[0];
    return { role: 'assistant', content: `${finding} [${id}]` };
  };
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: 'test-model', coordinator, runAgentTurn, ...(projectRoot ? { projectRoot } : {}),
    knowledgeStore: () => [{ id: 'k-unfiled', projectId: '', name: 'Kitchen notes', chunks: ['kitchen renovation budget notes'] }],
    searxSearch: async () => [{ url: 'https://example.com/petg', title: 'PETG vs ASA', content: 'ASA resists UV better than PETG.' }],
    fetchWithTimeout: async () => ({ ok: true, json: async () => ({ models: [{ name: 'test-model' }] }) }),
    runLocalModel: async () => 'Summary on this PC',
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { orchestrator, sent };
}

test('a mission without a project whose worker read your documents makes no cloud call', async t => {
  const { orchestrator, sent } = tooled(t, { tool: 'search_project_knowledge', args: { query: 'kitchen' } });
  const m = await orchestrator.mission('Review the kitchen notes', '', ['code_analyst']);
  assert.equal(m.status, 'complete', m.error);
  assert.ok(m.results[0].evidenceRecords.some(r => r.kind === 'knowledge'), 'the worker read a document');
  assert.equal(sent.length, 0);
  assert.equal(m.route.provider, 'ollama');
  assert.match(m.route.why, /documents or files/);
});

test('a worker finding that holds a secret-looking string makes no cloud call', async t => {
  const { orchestrator, sent } = tooled(t, { tool: 'search_web', args: { query: 'PETG ASA' }, finding: 'The header was Authorization: Bearer gsk_abcdefghijklmnop' });
  const m = await orchestrator.mission('Compare PETG and ASA for outdoor parts', '', ['code_analyst'], { allowWeb: true });
  assert.equal(sent.length, 0);
  assert.equal(m.route.provider, 'ollama');
});

test('a mission that read only the web and Local AI\'s own code may be summarised in the cloud', async t => {
  const { orchestrator, sent } = tooled(t, { tool: 'search_web', args: { query: 'PETG ASA' }, finding: 'ASA resists UV better' });
  const m = await orchestrator.mission('Compare PETG and ASA for outdoor parts', '', ['code_analyst'], { allowWeb: true });
  assert.equal(m.status, 'complete', m.error);
  assert.equal(sent.length, 1);
  assert.equal(m.route.provider, 'groq');
});

// Security review: a search is judged by every file it matched, not by its (possibly cut) excerpt, and searches never
// read files whose names say they hold a secret.
function searchRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-search-'));
  fs.mkdirSync(path.join(root, 'public'));
  fs.writeFileSync(path.join(root, 'public', 'zebra.js'), Array.from({ length: 60 }, (_, i) => `const zebraStripe${i} = 'zebra stripe number ${i} for the page';`).join('\n'));
  fs.writeFileSync(path.join(root, 'zz-api-key.txt'), 'zebra gsk_live_abcdefghijklmnop');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('find_in_project skips secret files and records every file it matched', async t => {
  const { createResearchTools } = require('../app/agent-tools');
  const tools = createResearchTools({ projectRoot: searchRoot(t) });
  const find = tools.find(x => x.name === 'find_in_project');
  const out = await find.execute({ query: 'zebra' }, {});
  const rec = out.evidence[0];
  assert.deepEqual(rec.files, ['app/public/zebra.js']);
  assert.ok(!JSON.stringify(out).includes('gsk_live'));
});

test('a search whose excerpt was cut, or that has no file list, keeps the summary on this PC', async t => {
  const { orchestrator, sent } = tooled(t, { tool: 'find_in_project', args: { query: 'zebra' }, finding: 'Zebra stripes found', projectRoot: searchRoot(t) });
  const m = await orchestrator.mission('Review the zebra page', '', ['code_analyst']);
  assert.equal(m.status, 'complete', m.error);
  assert.ok(m.results[0].evidenceRecords.some(r => r.kind === 'search' && r.excerptTruncated), 'the excerpt was cut');
  assert.equal(sent.length, 0);
  assert.equal(m.route.provider, 'ollama');
});
});

// ==== mission-evidence.test.cjs ====
_describe("mission-evidence.test.cjs", () => {
// app/mission-evidence.js: a mission about part of Local AI reads that part's code and docs. Live (17 Oct), "Improve
// look feel and polish of agent world" got excerpts of the orchestrator and server instead, and its answer was that
// "agent world" appears nowhere in the evidence.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createMissionEvidence = require('../app/mission-evidence');
const createOrchestrator = require('../app/agent-orchestrator');
const { createResearchTools } = require('../app/agent-tools');

const repo = path.resolve(__dirname, '..');
const evidence = createMissionEvidence({ appRoot: path.join(repo, 'app') });
const labels = goal => evidence.select(goal).map(s => s.source);
// The packet limits: 7 sources, 40000 chars in all. The first turn then takes the most relevant of them up to the
// evidence budget (fitEvidence, tests/model-wait.test.cjs); the tools can read the rest.
function assertSmall(sources) {
  assert.ok(sources.length <= 7, 'at most 7 sources');
  for (const s of sources) assert.ok(s.text.length <= 5600, s.source + ' is ' + s.text.length + ' chars');
  assert.ok(sources.reduce((n, s) => n + s.text.length + s.source.length + 40, 0) <= 40000, 'fits the opening evidence');
}

test('a goal naming Agent World reads the Agent World code and specs', () => {
  const sources = evidence.select('Improve look feel and polish of agent world');
  const got = sources.map(s => s.source);
  for (const want of ['app/public/agent-world-city.js#agent-world-city.js', 'app/public/ui.js#agent-specialists.js', 'app/public/agent-world-words.js',
    'docs/superpowers/specs/2026-10-17-agent-world-design.md', 'docs/superpowers/specs/2026-10-18-agent-world-visuals.md']) assert.ok(got.includes(want), want + ' missing from ' + got.join(', '));
  assert.ok(!got.includes('app/server.js'), 'no unrelated server code');
  assertSmall(sources);
  const city = sources.find(s => s.source === 'app/public/agent-world-city.js#agent-world-city.js').text;
  assert.match(city, /\/\/ ==== agent-world-city\.js ====/, 'the section header leads');
  assert.match(city, /^Functions: .*applyMission/m, 'an outline of the section’s functions');
  assert.ok(!/ \| .{260}/.test(city), 'long bundle lines are cut');
  const spec = sources.find(s => s.source.endsWith('agent-world-design.md')).text;
  assert.match(spec, /^Headings: Agent World, redesigned/m);
  const css = sources.find(s => s.source === 'app/public/app.css');
  assert.ok(css && /\.awc/.test(css.text) && !/\.sheets-/.test(css.text), 'only Agent World CSS');
});

test('a goal naming Spreadsheets reads spreadsheets.js and the GridCraft docs', () => {
  const got = labels('Spreadsheets shows the wrong total');
  for (const want of ['app/public/spreadsheets.js', 'docs/GRIDCRAFT.md', 'docs/superpowers/specs/2026-10-17-gridcraft-workbook-ux-design.md']) assert.ok(got.includes(want), want + ' missing from ' + got.join(', '));
  assert.ok(!got.some(s => /agent-world/.test(s)));
  assertSmall(evidence.select('Spreadsheets shows the wrong total'));
  // The registry's other names for the page work too.
  assert.ok(labels('The GridCraft workbook will not open').includes('app/public/spreadsheets.js'));
});

test('a goal about something else brings no repo code', () => {
  assert.deepEqual(labels('plan the vegetable garden'), []);
  // An ordinary word that is also a page name needs the goal to be about the app.
  assert.deepEqual(evidence.featuresFor('Plan a home workout'), []);
  assert.deepEqual(evidence.featuresFor('The Home page is slow'), ['home']);
});

test('a goal naming no feature falls back to keyword search over app/, docs/ and host/', () => {
  const got = labels('the morning brief comes out empty');
  assert.ok(got.length > 0 && got.length <= 7);
  // The words that matter lead: files about the morning brief, not every file that says "empty".
  for (const label of got.slice(0, 3)) assert.match(fs.readFileSync(path.join(repo, label.split('#')[0]), 'utf8').toLowerCase(), /morning brief/, label);
  assert.ok(labels('PowerShellHost-Hidden launcher').some(l => l.startsWith('host/powershell-bridge/')), 'host/ is searched');
});

test('every feature source exists, with its ui.js section and index.html section', () => {
  for (const f of createMissionEvidence.FEATURES) for (const src of f.sources) {
    const file = path.join(repo, src.path);
    assert.ok(fs.existsSync(file), src.path + ' (' + f.id + ') is missing');
    const text = fs.readFileSync(file, 'utf8');
    if (src.section) assert.ok(text.includes('// ==== ' + src.section), src.path + ' has no section ' + src.section);
    if (src.anchor) assert.ok(text.includes('<section id="' + src.anchor + '"'), 'index.html has no section #' + src.anchor);
  }
});

test('the deployed app reads docs from its repo-context folder', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'repo-context', 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'repo-context', 'docs', 'GRIDCRAFT.md'), '# GridCraft\n\nDeployed copy.\n');
  const deployed = createMissionEvidence({ appRoot: path.join(repo, 'app'), repoRoots: [path.join(root, 'nowhere'), path.join(root, 'repo-context')] });
  const doc = deployed.select('Spreadsheets shows the wrong total').find(s => s.source === 'docs/GRIDCRAFT.md');
  assert.match(doc.text, /Deployed copy/);
});

test('the read tool accepts the evidence labels’ repo paths', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'public'));fs.mkdirSync(path.join(root, 'repo-context', 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public', 'app.css'), '.aw-page{}\n');
  fs.writeFileSync(path.join(root, 'repo-context', 'docs', 'GRIDCRAFT.md'), '# GridCraft\n');
  const read = createResearchTools({ projectRoot: root }).find(x => x.name === 'read_project_file');
  assert.equal((await read.execute({ path: 'app/public/app.css' })).data.content, '.aw-page{}\n');
  assert.equal((await read.execute({ path: 'public/app.css' })).data.path, 'public/app.css');
  assert.equal((await read.execute({ path: 'docs/GRIDCRAFT.md' })).data.path, 'repo-context/docs/GRIDCRAFT.md');
});

test('the specialist prompt carries the goal’s evidence, or none', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-evidence-'));
  const prompts = [];
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: 'test-model',
    fetchWithTimeout: async () => ({ ok: true, json: async () => ({ models: [{ name: 'test-model' }] }) }),
    runLocalModel: async prompt => { prompts.push(prompt); return 'Finding [1]'; },
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const world = await orchestrator.specialist('ux_analyst', 'Improve look feel and polish of agent world');
  assert.ok(world.evidence.includes('app/public/agent-world-city.js#agent-world-city.js'));
  assert.match(prompts[0], /SOURCE: app\/public\/agent-world-city\.js#agent-world-city\.js/);
  const garden = await orchestrator.specialist('ux_analyst', 'plan the vegetable garden');
  assert.deepEqual(garden.evidence, []);
  assert.match(prompts[1], /Authoritative project evidence:\n\(none\)/);
});
});

// ==== mission-honest-absence.test.cjs ====
_describe("mission-honest-absence.test.cjs", () => {
// Live (18 Oct): "Improve look feel and polish of agent world" finished, but its answer said there was "no evidence"
// of construction stages (scaffolding, cranes), flags, warning signs or fireworks, and that the rendering was static.
// All of them are in app/public/ui.js. The UX Analyst (a 4B model, 12k context) had read three small parts of the
// 3,900-line file and the Coordinator repeated "not in what I read" as "doesn't exist". Now each source opens with a
// map of names and line numbers, find_in_project finds a name anywhere, the prompts say "not seen in the parts I read",
// and an absence claim nobody searched for gets a visible caveat. The model is a fake Ollama over HTTP.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const createMissionEvidence = require('../app/mission-evidence');
const { fitEvidence, checkAbsenceClaims } = require('../app/mission-evidence');
const { createOllamaTurn, FINAL_TURN_PROMPT, ABSENCE_RULE } = require('../app/agent-runtime');
const { createResearchTools } = require('../app/agent-tools');
const createOrchestrator = require('../app/agent-orchestrator');

const repo = path.resolve(__dirname, '..');

function tmp(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

// A bundle like ui.js: a header, then sections; the Agent World section has functions at known lines.
function bundle() {
  const lines = ['// bundle header', '// ==== ui-kit.js ====', 'function kit(){ return 1; }'];
  for (let i = 0; i < 30; i++) lines.push(`function kitPart${i}(){ return ${i}; }`);
  lines.push('// ==== agent-world-city.js ====', "(()=>{'use strict';");
  const want = {};
  for (const name of ['drawSkeleton', 'drawCrane', 'buildState', 'districtFlags', 'drawDamage', 'drawFireworks']) {
    lines.push('// ' + name + ' paints one part of the city.');
    want[name] = lines.length + 1;
    lines.push(`function ${name}(d,x,y){`);
    for (let i = 0; i < 12; i++) lines.push(`  ctx.fillRect(x+${i},y,4,4); // ${name} step ${i}`);
    lines.push('}');
  }
  lines.push('})();', '// ==== notifications.js ====', 'function notify(){ return 0; }');
  return { text: lines.join('\n'), want };
}
const mapEntries = text => {
  const line = text.split('\n').find(l => l.startsWith('Functions: '));
  return line.replace(/^Functions: /, '').replace(/ … .*$/, '').split(', ').map(e => { const m = /^(.*) (\d+)$/.exec(e); return { name: m[1], line: Number(m[2]) }; });
};

test('each source opens with a map of its names and their real line numbers', t => {
  const app = path.join(tmp(t, 'localai-map-'), 'app');
  const { text, want } = bundle();
  write(app, 'public/ui.js', text);
  write(app, 'public/agent-world-city.js', text); // the real city is its own file; the section header still leads it
  const evidence = createMissionEvidence({ appRoot: app });
  const city = evidence.select('Improve look feel and polish of agent world').find(s => s.source === 'app/public/agent-world-city.js#agent-world-city.js');
  assert.ok(city, 'the Agent World section is a source');
  const lines = text.split('\n');
  assert.match(city.text, /^MAP app\/public\/agent-world-city\.js lines 34–\d+ \(name line; read_project_file start_line = that line\):\nFunctions: /, 'the map comes first and is scoped to the section');
  const entries = mapEntries(city.text);
  for (const [name, line] of Object.entries(want)) assert.deepEqual(entries.find(e => e.name === name), { name, line }, name);
  for (const e of entries) assert.match(lines[e.line - 1], new RegExp('\\b' + e.name + '\\b'), `${e.name} is on line ${e.line}`);
  assert.ok(!entries.some(e => /^kit|^notify/.test(e.name)), 'only the section the goal maps to');

  // A whole file lists its sections too.
  write(app, 'zebra.js', text.replace(/agent-world/g, 'zebra-crossing'));
  const whole = createMissionEvidence({ appRoot: app }).select('zebra crossing kitPart').find(s => s.source === 'app/zebra.js');
  assert.match(whole.text, /\nSections: ui-kit\.js 2, zebra-crossing-city\.js 34, notifications\.js \d+\n/);

  // The map survives the first turn's budget cut (fitEvidence keeps the start of a block).
  const fitted = fitEvidence(['[E-0000000000000000] SOURCE: ' + city.source + '\n' + city.text], 900);
  assert.match(fitted.blocks[0], /MAP app\/public\/agent-world-city\.js[\s\S]*drawSkeleton \d+/);
});

test('the real Agent World map points at drawCrane, drawSkeleton and the rest, at their lines', () => {
  const ui = fs.readFileSync(path.join(repo, 'app/public/agent-world-city.js'), 'utf8').split('\n');
  const evidence = createMissionEvidence({ appRoot: path.join(repo, 'app') });
  const city = evidence.select('Improve look feel and polish of agent world', { agentId: 'ux_analyst' }).find(s => s.source === 'app/public/agent-world-city.js#agent-world-city.js');
  const entries = mapEntries(city.text);
  for (const name of ['drawSkeleton', 'drawCrane', 'buildState', 'districtFlags', 'drawDamage', 'drawCommandCelebration']) {
    const e = entries.find(x => x.name === name);
    assert.ok(e, name + ' is on the map');
    assert.match(ui[e.line - 1], new RegExp('function ' + name + '\\b'), name);
  }
  for (const e of entries) assert.match(ui[e.line - 1], new RegExp('(?:^|[^\\w$])' + e.name.replace(/\$/g, '\\$') + '(?:[^\\w$]|$)'), e.name);
  assert.ok(city.text.length <= 5600);
});

test('find_in_project returns lines with numbers, inside the allowed roots only', async t => {
  const root = tmp(t, 'localai-find-');
  const outside = tmp(t, 'localai-find-outside-');
  const { text, want } = bundle();
  write(root, 'public/ui.js', text);
  write(root, 'repo-context/docs/CITY.md', '# City\n\nThe crane lifts beams.\n');
  for (const hidden of ['data/state.json', '.git/crane.js', 'node_modules/x/crane.js', 'secrets/crane.md', 'public/crane.bin']) write(root, hidden, 'drawCrane crane');
  write(outside, 'crane.js', 'function drawCrane(){} // outside');
  fs.symlinkSync(
    outside,
    path.join(root, 'public', 'linked'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const find = createResearchTools({ projectRoot: root }).find(x => x.name === 'find_in_project');
  assert.ok(find, 'the tool is offered');
  assert.deepEqual(find.definition.function.parameters.required, ['query']);

  const got = await find.execute({ query: 'drawCrane' });
  assert.equal(got.data.matches[0].path, 'app/public/ui.js');
  assert.equal(got.data.matches[0].line, want.drawCrane - 1, 'the comment that names it comes first, in file order');
  assert.ok(got.data.matches.some(m => m.line === want.drawCrane && /^function drawCrane\(/.test(m.text)));
  assert.ok(got.data.matches.every(m => m.path === 'app/public/ui.js'), 'nothing hidden, generated, dependency, binary or linked: ' + JSON.stringify(got.data.files));
  assert.equal(got.evidence[0].kind, 'search');
  assert.equal(got.evidence[0].id, got.data.evidenceId);

  // Several words find any of them, lines with more of them first; docs come back by their repo path.
  const crane = await find.execute({ query: 'crane beams' });
  assert.deepEqual(crane.data.matches[0], { path: 'docs/CITY.md', line: 3, text: 'The crane lifts beams.' });
  assert.ok((await find.execute({ query: 'crane', path: 'docs/CITY.md' })).data.matches.length === 1, 'path takes the evidence labels’ spelling');
  assert.equal((await find.execute({ query: 'crane', path: 'app/public' })).data.files[0].path, 'app/public/ui.js');

  for (const bad of ['..', '../x', '/etc', 'data', '.git', 'public/linked', 'public/../..']) {
    await assert.rejects(find.execute({ query: 'crane', path: bad }), /Only permitted|No file or folder/, bad);
  }
  await assert.rejects(find.execute({ query: 'crane', extra: 1 }), /Unexpected argument/);

  // Nothing found is evidence of its own, to cite for an absence claim.
  const none = await find.execute({ query: 'hovercraft' });
  assert.equal(none.data.totalMatches, 0);
  assert.match(none.data.note, new RegExp('^Nothing found: no line in the project contains hovercraft\\. .*\\[' + none.data.evidenceId + '\\]'));
  assert.equal(none.evidence[0].matches, 0);

  // Small enough for the room left: fewer lines come back, with a note, rather than a refusal.
  const many = await find.execute({ query: 'step' }, { maxChars: 1500 });
  assert.ok(JSON.stringify({ ok: true, ...many }).length <= 1500);
  assert.ok(many.data.matches.length > 0 && many.data.matches.length < 20);
  assert.match(many.data.note, /^Showing \d+ of \d+ matching lines/);
  await assert.rejects(find.execute({ query: 'step' }, { maxChars: 300 }), /Not enough room/);
});

// A fake /api/chat: `reply(body)` gets the parsed request and returns the assistant message.
async function fakeOllama(t, reply) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const body = JSON.parse(raw);
      requests.push(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: { role: 'assistant', content: '', ...reply(body) } }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}
async function missionFixture(t, reply) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-absence-mission-'));
  const root = tmp(t, 'localai-absence-project-');
  write(root, 'public/ui.js', bundle().text);
  const fake = await fakeOllama(t, reply);
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: fake.url, defaultModel: 'test-model', projectRoot: root,
    fetchWithTimeout: async () => ({ ok: true, json: async () => ({ models: [{ name: 'test-model' }] }) }),
    runLocalModel: async () => { throw new Error('unused'); },
    runAgentTurn: createOllamaTurn({ ollamaUrl: fake.url }), agentLimits: { maxTurns: 3 },
  });
  t.after(() => {
    orchestrator.close();
    fs.rmSync(dataDir, {
      recursive: true,
      force: true,
      maxRetries: process.platform === 'win32' ? 5 : 0,
      retryDelay: process.platform === 'win32' ? 50 : 0,
    });
  });
  return { orchestrator, fake };
}
const isCoordinator = body => body.messages[0].content.startsWith('You are the mission coordinator');
const firstId = text => text.match(/E-[a-f0-9]{16}/)[0];

test('the worker and Coordinator prompts carry the absence rule, and workers get find_in_project', async t => {
  const { orchestrator, fake } = await missionFixture(t, body => isCoordinator(body)
    ? { content: 'Summary [' + firstId(body.messages[1].content) + ']' }
    : { content: 'Findings [' + firstId(body.messages[1].content) + ']' });
  const mission = await orchestrator.mission('Improve look feel and polish of agent world', '', ['ux_analyst']);
  assert.equal(mission.status, 'complete', mission.error);
  const worker = fake.requests.find(b => !isCoordinator(b)), coordinator = fake.requests.find(isCoordinator);
  const rule = /write "not seen in the parts I read \(lines X–Y of file\)", never "does not exist" or "no evidence it exists"\. Say something is absent only after find_in_project for it returned no matches, and cite that search's evidence ID\./;
  assert.match(worker.messages[1].content, rule, 'the grounding rules');
  assert.match(worker.messages[1].content, /OBSERVED ABSENCE IN SUPPLIED EXCERPTS/, 'the contract rule stays');
  assert.match(worker.messages[1].content, /Each source opens with a MAP of its functions or headings and their line numbers/);
  assert.match(worker.messages[1].content, /MAP app\/public\/ui\.js lines \d+–\d+/);
  assert.ok(worker.messages[0].content.includes(ABSENCE_RULE), 'the runtime system prompt');
  assert.match(ABSENCE_RULE, /never "does not exist" or "no evidence it exists"/);
  assert.match(FINAL_TURN_PROMPT, /something you did not see is "not seen in the parts I read \(lines X–Y of file\)", never "does not exist"/);
  assert.ok(worker.tools.some(x => x.function.name === 'find_in_project'));
  assert.match(coordinator.messages[0].content, /not seen in the parts it read means it was not checked, never that a feature is missing\. Report something as missing only when a specialist's find_in_project search for it returned no matches/);
  assert.ok(coordinator.messages[0].content.includes(require('../app/mission-answer').ANSWER_FORMAT), 'the Coordinator is told how to write the answer');
  assert.equal(mission.answer, 'Summary [' + firstId(coordinator.messages[1].content) + ']', 'nothing to caveat');
  assert.equal(mission.rawAnswer, undefined, 'nothing to tidy');
  assert.equal(mission.absenceCheck, undefined);
});

test('a Coordinator answer that calls something missing nobody searched for is marked "not checked", with a caveat line', async t => {
  let said = '';
  const { orchestrator } = await missionFixture(t, body => {
    if (!isCoordinator(body)) return { content: 'Read the city section [' + firstId(body.messages[1].content) + ']; fireworks were not seen in the parts I read.' };
    said = 'The city draws buildings [' + firstId(body.messages[1].content) + '].\n\n**No evidence** for construction stages such as cranes in the rendering logic. Fireworks do not exist in the city.';
    return { content: said };
  });
  const mission = await orchestrator.mission('Improve look feel and polish of agent world', '', ['ux_analyst']);
  assert.equal(mission.status, 'complete', mission.error);
  // The answer leads; each claim is marked where it stands (the bold went with the Markdown, mission-answer.js plainText).
  assert.equal(mission.answer, said.replace('**No evidence**', 'No evidence').replace('rendering logic.', 'rendering logic (not checked).').replace('in the city.', 'in the city (not checked).')
    + '\n\nCaveat: 2 statements marked “not checked” say something is missing, but no worker searched the code for those things, so they may well exist.');
  assert.equal(mission.rawAnswer, said, 'the Coordinator\'s own words are kept');
  assert.deepEqual(mission.absenceCheck.flagged, ['No evidence for construction stages such as cranes in the rendering logic.', 'Fireworks do not exist in the city.']);
  assert.deepEqual(mission.absenceCheck.backed, []);
});

test('an absence claim backed by a cited empty search is kept as written', async t => {
  let said = '';
  const { orchestrator } = await missionFixture(t, body => {
    if (isCoordinator(body)) {
      // The worker's write-up, among the specialist outputs, cites its empty search.
      const searchId = body.messages[1].content.match(/for hovercraft found nothing \[(E-[a-f0-9]{16})\]/)[1];
      assert.match(body.messages[1].content, new RegExp('"id":"' + searchId + '","source":"find:hovercraft"'), 'the search is in the evidence index');
      said = 'Hovercraft does not exist in the app: find_in_project found no line naming it [' + searchId + '].';
      return { content: said };
    }
    const result = body.messages.find(m => m.role === 'tool');
    if (!result) return { tool_calls: [{ function: { name: 'find_in_project', arguments: { query: 'hovercraft' } } }] };
    const data = JSON.parse(result.content).data;
    assert.equal(data.totalMatches, 0);
    return { content: 'No hovercraft: find_in_project for hovercraft found nothing [' + data.evidenceId + '].' };
  });
  const mission = await orchestrator.mission('Improve look feel and polish of agent world', '', ['ux_analyst']);
  assert.equal(mission.status, 'complete', mission.error);
  assert.equal(mission.answer, said, 'no caveat');
  assert.equal(mission.absenceCheck.flagged.length, 0);
  assert.equal(mission.absenceCheck.backed.length, 1);
  assert.match(mission.absenceCheck.backed[0].search, /^E-[a-f0-9]{16}$/);
});

test('the check: a search that found the thing, or stopped early, backs no absence claim', () => {
  const found = { kind: 'search', id: 'E-1111111111111111', query: 'drawCrane', matches: 3 };
  const early = { kind: 'search', id: 'E-2222222222222222', query: 'fireworks', matches: 0, complete: false };
  const empty = { kind: 'search', id: 'E-3333333333333333', query: 'hovercraft', matches: 0 };
  const answer = 'drawCrane is missing [E-1111111111111111]. Fireworks are not implemented. Hovercraft lacks implementation. Workers walk.';
  const checked = checkAbsenceClaims(answer, [found, early, empty]);
  assert.deepEqual(checked.flagged, ['drawCrane is missing [E-1111111111111111].', 'Fireworks are not implemented.']);
  assert.deepEqual(checked.backed, [{ sentence: 'Hovercraft lacks implementation.', search: empty.id }]);
  assert.equal(checked.answer, 'drawCrane is missing [E-1111111111111111] (not checked). Fireworks are not implemented (not checked). Hovercraft lacks implementation. Workers walk.'
    + '\n\nCaveat: 2 statements marked “not checked” say something is missing, but no worker searched the code for those things, so they may well exist.');
  assert.match(checkAbsenceClaims('Fireworks do not exist.', []).answer, /^Fireworks do not exist \(not checked\)\.\n\nCaveat: the statement marked “not checked” says something is missing, but no worker searched the code for it, so it may well exist\.$/);
  assert.deepEqual(checkAbsenceClaims('All good.', []), { answer: 'All good.', flagged: [], backed: [] });
});
});

// ==== mission-stream.test.cjs ====
_describe("mission-stream.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnAppServer, stopChild, removeTree } = require('./spawn-server.cjs');

test('the mission event stream sends keep-alive comments while quiet', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-sse-'));
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, SSE_KEEPALIVE_MS: '200', OLLAMA_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    await stopChild(child);
    removeTree(dataDir);
  });
  const base = await ready;

  const ctrl = new AbortController();
  const res = await fetch(base + '/api/agents/missions/events', { signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader(), dec = new TextDecoder();
  let text = '';
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && (text.match(/: keepalive/g) || []).length < 2) {
    const { value, done } = await reader.read(); if (done) break; text += dec.decode(value);
  }
  ctrl.abort();
  assert.match(text, /^: connected/);
  assert.ok((text.match(/: keepalive/g) || []).length >= 2, `expected keep-alive comments, got ${JSON.stringify(text)}`);
});
});

// ==== mission-worker-model.test.cjs ====
_describe("mission-worker-model.test.cjs", () => {
// A mission may name the workers' model (developer tools): every specialist and follow-up uses it, the coordinator
// keeps normal routing, and an uninstalled name is refused with the installed names.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createOrchestrator = require('../app/agent-orchestrator');

const DEFAULT = 'qwen3:4b-instruct-32k', CODER = 'qwen2.5-coder:7b-16k';
const evidenceId = messages => JSON.stringify(messages).match(/E-[a-f0-9]{16}/)[0];
const isCoordinator = messages => messages[0].content.startsWith('You are the mission coordinator');

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-wmodel-'));
  const turns = [];
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: DEFAULT,
    fetchWithTimeout: async () => ({ ok: true, json: async () => ({ models: [{ name: DEFAULT }, { name: CODER }] }) }),
    runLocalModel: async () => { throw new Error('legacy path must not run'); },
    runAgentTurn: async ({ model, messages }) => {
      const coordinator = isCoordinator(messages), followup = JSON.stringify(messages).includes('FOLLOWUP-Q');
      turns.push({ model, role: coordinator ? 'coordinator' : followup ? 'followup' : 'worker' });
      if (coordinator && messages.at(-1).role === 'tool') return { role: 'assistant', content: `Synthesis [${evidenceId(messages)}]` };
      if (coordinator) return { role: 'assistant', content: '', tool_calls: [{ function: { name: 'request_investigation', arguments: { agent_id: 'code_analyst', question: 'FOLLOWUP-Q' } } }] };
      return { role: 'assistant', content: `Finding [${evidenceId(messages)}]` };
    },
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { orchestrator, turns };
}

test('a mission workers\' model runs every specialist and follow-up, not the coordinator', async t => {
  const { orchestrator, turns } = fixture(t);
  const mission = await orchestrator.mission('Review the code', '', ['code_analyst', 'test_engineer'], { workerModel: CODER });
  assert.equal(mission.status, 'complete', mission.error);
  assert.equal(mission.routing.workerModel, CODER);
  assert.ok(mission.routing.workers.every(w => w.model === CODER));
  assert.ok(turns.some(x => x.role === 'followup'), 'a follow-up ran');
  for (const x of turns) assert.equal(x.model, x.role === 'coordinator' ? DEFAULT : CODER, x.role);
  assert.equal(mission.coordinatorModel, DEFAULT);
  assert.equal(mission.workers.find(w => w.id === 'code_analyst-followup-1').model, CODER);
});

test('without a workers\' model routing is unchanged', async t => {
  const { orchestrator, turns } = fixture(t);
  const mission = await orchestrator.mission('Review the code', '', ['code_analyst']);
  assert.equal(mission.status, 'complete', mission.error);
  assert.equal(mission.routing.workerModel, undefined);
  assert.ok(turns.every(x => x.model === DEFAULT));
  const plain = await orchestrator.dispatch('Review the code', ['code_analyst']);
  assert.equal(plain.workers[0].model, DEFAULT);
  assert.equal(plain.workerModel, undefined);
});

test('an uninstalled workers\' model is refused with the installed names', async t => {
  const { orchestrator, turns } = fixture(t);
  const err = await orchestrator.checkWorkerModel('qwen2.5-coder:7b').catch(e => e);
  assert.equal(err.statusCode, 400);
  assert.equal(err.code, 'UNKNOWN_MODEL');
  assert.deepEqual(err.installed, [DEFAULT, CODER]);
  assert.match(err.message, /qwen2\.5-coder:7b-16k/);
  await assert.rejects(orchestrator.dispatch('Review the code', ['code_analyst'], { workerModel: 'nope' }), /Unknown model/);
  await assert.rejects(orchestrator.mission('Review the code', '', ['code_analyst'], { workerModel: 'nope' }), /Unknown model/);
  assert.equal(turns.length, 0);
  assert.equal(await orchestrator.checkWorkerModel(CODER), CODER);
});

test('routeModel ignores naive tag-suffix bias and penalizes weights beyond the configured budget', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-routing-fit-'));
  const orchestrator = createOrchestrator({
    dataDir,
    ollamaUrl: 'http://unused.invalid',
    defaultModel: 'qwen3.5:4b-q4_K_M',
    fetchWithTimeout: async () => ({
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3-coder:30b', size: 19 * 1024 * 1024 * 1024, details: { parameter_size: '30.5B' } },
          { name: 'qwen3:4b-instruct-32k', size: 2.6 * 1024 * 1024 * 1024, details: { parameter_size: '4.0B' } },
          { name: 'qwen3.5:4b-q4_K_M', size: 2.9 * 1024 * 1024 * 1024, details: { parameter_size: '4.7B' } }
        ]
      })
    }),
    runLocalModel: async () => 'ok'
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const codeRoute = await orchestrator.route('engineering debug code review');
  assert.equal(codeRoute.model, 'qwen3.5:4b-q4_K_M', 'must not pick 30B VRAM-spilling model or -32k tag suffix over default 4B');
  const rankedNames = codeRoute.inventory.map(m => m.name);
  assert.equal(rankedNames.at(-1), 'qwen3-coder:30b');
});

test('routing distinguishes weight budget from observed runtime and does not exempt an oversized default', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-routing-budget-'));
  const GiB = 1024 ** 3;
  const oversized = 'qwen3-coder:30b', small = 'qwen3.5:4b', unknown = 'qwen3:unknown-32k';
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: oversized, modelWeightBudgetBytes: 4 * GiB,
    fetchWithTimeout: async url => ({ ok: true, json: async () => url.endsWith('/api/ps') ?
      { models: [{ name: small, digest: 'small', size: 5 * GiB, size_vram: 3 * GiB, context_length: 16384 }] } :
      { models: [{ name: oversized, size: 6.1 * GiB }, { name: small, digest: 'small', size: 3 * GiB }, { name: unknown }] } }),
    runLocalModel: async () => 'ok'
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const route = await orchestrator.route('engineering code');
  assert.equal(route.model, small);
  const byName = Object.fromEntries(route.inventory.map(m => [m.name, m]));
  assert.equal(byName[oversized].weightFit, 'over_budget');
  assert.equal(byName[oversized].resourceScore, -50);
  assert.equal(byName[small].weightFit, 'within_budget');
  assert.equal(byName[small].observedContext, 16384);
  assert.equal(byName[small].observedGpuShare, 0.6);
  assert.equal(byName[unknown].weightFit, 'unknown');
  assert.equal(byName[unknown].observedContext, null);
  assert.equal(byName[unknown].observedGpuShare, null);
  assert.equal(await orchestrator.checkWorkerModel(oversized), oversized, 'explicit selection remains allowed');
  const manual = await orchestrator.dispatch('Review the code', ['code_analyst'], { workerModel: oversized });
  assert.equal(manual.workers[0].model, oversized);
});

test('the model list says when Ollama\'s loaded list could not be read: observations are null because nobody could look', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-routing-runtime-'));
  const tags = { models: [{ name: 'qwen3.5:4b', size: 3 * 1024 ** 3 }] };
  const make = ps => createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: 'qwen3.5:4b', runLocalModel: async () => 'ok',
    fetchWithTimeout: async url => (url.endsWith('/api/ps') ? ps() : { ok: true, json: async () => tags })
  });
  const made = [];
  t.after(() => { for (const o of made) o.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const list = async ps => { const o = make(ps); made.push(o); return o.models(); };

  const read = await list(() => ({ ok: true, json: async () => ({ models: [{ name: 'qwen3.5:4b', size: 4000, size_vram: 2000, context_length: 8192 }] }) }));
  assert.deepEqual(read.runtime, { state: 'ok', error: null });
  assert.deepEqual([read[0].observedContext, read[0].observedGpuShare], [8192, 0.5]);
  for (const [ps, error] of [
    [() => ({ ok: false, status: 503, json: async () => ({}) }), /HTTP 503/],
    [() => { throw new Error('Request timed out'); }, /timed out/],
    [() => ({ ok: true, json: async () => ({}) }), /Malformed Ollama \/api\/ps/],
    [() => ({ ok: true, json: async () => ({ models: [{ size: 1 }] }) }), /Malformed Ollama \/api\/ps/]
  ]) {
    const items = await list(ps);
    assert.equal(items.runtime.state, 'failed');
    assert.match(items.runtime.error, error);
    assert.deepEqual(items.map(m => [m.name, m.observedContext, m.observedGpuShare]), [['qwen3.5:4b', null, null]], 'the installed list still answers');
  }
});
});
