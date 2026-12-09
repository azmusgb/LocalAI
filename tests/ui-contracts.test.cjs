'use strict';
const { describe: _describe } = require('node:test');

// ==== crew-summary.test.cjs ====
_describe("crew-summary.test.cjs", () => {
// Agent World's crew count for screen readers (app/public/crew-summary.js): the words it reads out. The page wiring
// (following #awcRoster, the canvas pointing at it) is checked in a browser by tests/agent-world-ui.mjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { summary } = require('../app/public/crew-summary');

test('counts the crew by state, in the order the rows show them', () => {
  assert.equal(summary(['done', 'working', 'waiting', 'waiting']), '4 workers: 1 done, 1 working, 2 waiting.');
  assert.equal(summary(['working']), '1 worker: 1 working.');
  assert.equal(summary(['done', 'needs you', 'needs you']), '3 workers: 1 done, 2 need you.');
});

test('says so when there is no crew yet', () => {
  assert.equal(summary([]), 'No workers yet.');
});
});

// ==== aw-kit.test.cjs ====
_describe("aw-kit.test.cjs", () => {
// app/public/aw/kit.js: text from outside made safe for Agent World's canvas and lists.
const test = require('node:test');
const assert = require('node:assert/strict');
const { clean } = require('../app/public/aw/kit.js');

test('clean strips control and direction characters and keeps one line', () => {
  assert.equal(clean('Fix‮ gnirts\u0000\nnext\tline⁦x⁩'), 'Fix gnirts next line x');
  assert.equal(clean('  a ‏ b  '), 'a b');
  assert.equal(clean(null), '');
  assert.equal(clean(42), '42');
});

test('clean cuts to n characters with an ellipsis, counting code points', () => {
  assert.equal(clean('abcdefghij', 5), 'abcd…');
  assert.equal(clean('abcde', 5), 'abcde');
  assert.equal(clean('🚚🚚🚚🚚', 3), '🚚🚚…');
  assert.equal(clean('x'.repeat(200)).length, 80);
});
});

// ==== dom-reference-contract.test.cjs ====
_describe("dom-reference-contract.test.cjs", () => {
// The same check the quality scan runs on the live app ("DOM reference contract" in app/server.js,
// domReferenceFailures): every $('id') in app.js must be an id in index.html. Here it runs on every PR, so a page
// change that drops an element shows up before it reaches the appliance's issue list.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.resolve(__dirname, '../app/public');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');

test('every $(id) in app.js names an element in index.html', () => {
  const ids = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map(m => m[1]));
  const refs = new Set([...js.matchAll(/\$\(["']([^"']+)["']\)/g)].map(m => m[1]));
  assert.deepEqual([...refs].filter(id => !ids.has(id)), []);
});
});

// ==== hidden-tasks.test.cjs ====
_describe("hidden-tasks.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Scheduled tasks that run in the owner's session must not flash a console window: powershell.exe opens one even
// with -WindowStyle Hidden, so each installer starts PowerShell through conhost --headless.
const INSTALLERS = ['host/powershell-bridge/Enable-LocalAI-PowerShellHost.ps1', 'deploy/Install-LocalAI-DeployAgent.ps1', 'deploy/Install-LocalAI-Backup.ps1'];

for (const file of INSTALLERS) {
  test(`${file} starts its task through conhost --headless`, () => {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    const actions = src.split('\n').filter(l => /New-ScheduledTaskAction/.test(l));
    assert.ok(actions.length > 0, 'no scheduled task action found');
    for (const line of actions) {
      assert.match(line, /-Execute 'conhost\.exe'/, line.trim());
      assert.match(line, /--headless/, line.trim());
    }
  });
}
});

// ==== sheet-dialogs.test.cjs ====
_describe("sheet-dialogs.test.cjs", () => {
// A <dialog> sheet is opened with LocalAIUI.showSheet (components.js), never with its own showModal() and 'close' listener.
// The close event is queued, so a sheet closed and opened again in the same task gets the old opening's close event while the
// new one shows; a hand-written listener then released the new sheet's Back entry (home, Improve and run details sheets did).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.join(__dirname, '..', 'app', 'public');
// components.js owns showSheet, and its ask() and approvalSheet() build a new <dialog> for every opening (removed on close).
const OWNER = 'components.js';
const files = fs.readdirSync(pub).filter(f => f.endsWith('.js') && f !== OWNER);

const lines = f => fs.readFileSync(path.join(pub, f), 'utf8').split('\n');
const where = (re) => files.flatMap(f => lines(f).flatMap((l, i) => re.test(l) ? [`${f}:${i + 1}`] : []));

test('only components.js listens for a dialog close event', () => {
  assert.deepEqual(where(/addEventListener\(\s*['"]close['"]/), [], 'open the sheet with LocalAIUI.showSheet(d, onClosed) and do the clean-up in onClosed');
});

test('a <dialog> with a Back entry is opened with showSheet, not showModal() + sheetHistory()', () => {
  // The command palette (app.js) uses showModal() with no Back entry and no close listener, so it is not a sheet.
  const both = files.filter(f => lines(f).some(l => /\.showModal\s*\(/.test(l)) && lines(f).some(l => /sheetHistory\s*(\?\.)?\(/.test(l)));
  assert.deepEqual(both, [], 'use LocalAIUI.showSheet(d, onClosed)');
});
});

// ==== watch-work-status.test.cjs ====
_describe("watch-work-status.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { workStatus } = require('../app/public/agent-world-watch');
const empty = () => ({ running: [], waiting: 0, needsYou: [], failedUnseen: [], recent: [] });
const world = (entry = {}, crews = []) => ({ street: { images: { ...empty(), ...entry }, chat: empty() }, crews });

test('watch mode sees work outside missions and never calls it idle', () => {
  assert.deepEqual(workStatus(world({ running: [{ title: 'Render wall panel' }] })), { mode: 'running', text: 'Working on: Render wall panel' });
  assert.equal(workStatus(world({ waiting: 2 })).mode, 'queued');
  assert.equal(workStatus(world({ needsYou: [{ title: 'Approve next experiment' }] })).mode, 'attention');
  assert.equal(workStatus(world({ failedUnseen: [{ title: 'Image failed' }] })).mode, 'attention');
});

test('unknown sources block idle replay; a confirmed empty street permits it', () => {
  for (const input of [null, {}, { street: [] }, { street: {} }, { street: { x: {} } }]) assert.equal(workStatus(input).mode, 'unavailable');
  assert.equal(workStatus(world({}, null)).mode, 'unavailable');
  assert.equal(workStatus(world()).mode, 'idle');
});

test('Claude work and decisions block idle replay too', () => {
  assert.equal(workStatus(world({}, [{ title: 'Fix printer adapter', state: 'working' }])).mode, 'running');
  assert.deepEqual(workStatus(world({}, [{ title: 'Review the patch', state: 'waiting' }])), {
    mode: 'attention', text: 'Review the patch · waiting for you'
  });
});

test('concurrent work still signals a decision waiting', () => {
  assert.match(workStatus(world({ running: [{ title: 'Research' }], needsYou: [{ title: 'Approve' }] })).text, /1 needs you/);
});
});

// ==== truth-layer-ui.test.cjs ====
_describe("truth-layer-ui.test.cjs", () => {
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../app/public/ui.js');
const source = fs.readFileSync(sourcePath, 'utf8');

test('truth layer browser bundle parses as JavaScript', () => {
  assert.doesNotThrow(() => new vm.Script(source, { filename: sourcePath }));
});

test('truth layer consumes the authoritative capability registry', () => {
  assert.match(source, /fetch\('\/api\/capabilities'/);
  assert.match(source, /cache:\s*'no-store'/);
  assert.match(source, /service\(snapshot, name\)/);
});

test('truth layer gates user-visible modes from live capabilities', () => {
  for (const mode of ['ask', 'research', 'create', 'automate', 'engineering']) {
    assert.match(source, new RegExp(`gateMode\\('${mode}'`));
  }
  assert.match(source, /dataset\.truthDisabled/);
  assert.match(source, /aria-disabled/);
});

test('truth layer exposes actionable attention state', () => {
  assert.match(source, /truthAttention/);
  assert.match(source, /attentionItems\(snapshot\)/);
  assert.match(source, /Open Assistant status/);
  assert.match(source, /Open approvals/);
  assert.match(source, /Open Signals/);
});
});

// ==== deployments.test.cjs ====
_describe("deployments.test.cjs", () => {
const test=require('node:test');
const assert=require('node:assert/strict');
const {records,gates,sha,MAX_AGE_MS}=require('../app/public/deployments');
const commit='a'.repeat(40);
const health={status:'ok',appliance:'Local AI',releaseCommit:commit};
test('only a valid appliance report supplies a revision; never borrows it for another workstream',()=>{
 const rows=records(health,1000,2000);
 assert.equal(rows[0].deployedSha,commit);assert.equal(rows[0].evidence,'fresh');
 assert.ok(rows.slice(1).every(r=>r.deployedSha===null&&r.evidence==='unconnected'));
 assert.ok(rows.every(r=>r.sourceSha===null&&r.mergedSha===null&&r.artifact===null&&r.runtime==='Unknown'));
});
test('health success does not prove CI, merge, artifact, runtime or physical acceptance',()=>{
 const local=gates(records(health,1000,2000)[0]);
 assert.equal(local.find(g=>g[0]==='Deployed')[1],'reported');
 assert.ok(local.filter(g=>!['Deployed','Physical Acceptance'].includes(g[0])).every(g=>g[1]==='unknown'));
 assert.equal(gates(records(health,1000,2000)[1]).at(-1)[1],'unknown');
});
test('expired or future observations cannot establish a current deployment',()=>{
 for(const observed of [null,NaN,Infinity,2001,2000-MAX_AGE_MS-1]){
  const record=records(health,observed,2000)[0];assert.equal(record.evidence,'stale');
  assert.equal(gates(record).find(g=>g[0]==='Deployed')[1],'unknown');
 }
 assert.equal(records(health,2000-MAX_AGE_MS,2000)[0].evidence,'fresh');
});
test('malformed health and non-exact SHAs stay unknown',()=>{
 for(const h of [null,{},[],{...health,status:'error'},{...health,appliance:'other'}])assert.equal(records(h,1000,2000)[0].deployedSha,null);
 for(const value of [null,123,'abcdef0','<script>','a'.repeat(41)])assert.equal(sha(value),null);
 assert.equal(sha('A'.repeat(40)),commit);
 assert.equal(gates(records({...health,releaseCommit:'bad'},1000,2000)[0]).find(g=>g[0]==='Deployed')[1],'unknown');
});
// The Filament Inventory web app is retired (docs/WORKSHOP-DISPLAY.md): it is not a workstream awaiting a connection.
test('the retired Filament Inventory app is not listed as a workstream',()=>{
 assert.deepEqual(records(health,1000,2000).map(r=>r.name),['Local AI','Workshop OS','Print Lab / Pi Hub','FormWorks Utilities','Mermaid / Workflow Tools']);
});
});

// ==== attention.test.cjs ====
_describe("attention.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createVoice } = require('../app/server/voice');
const glance = require('../app/glance');
const voice = require('../app/voice');
const needsYou = require('../app/public/needs-you');

function attention({ runs = [], approvals = [], watch = [] } = {}) {
  let result;
  const forbidden = new Proxy({}, { get: (_, key) => { throw new Error(`Unexpected external dependency: ${String(key)}`); } });
  const handlers = createVoice({ voice, glance, needsYou, needsThreads: () => runs, approvalStore: () => approvals,
    watchdog: { list: () => watch }, piHub: forbidden, materialsClient: forbidden, weather: forbidden,
    getCapabilitiesSnapshot: () => { throw new Error('Must not probe services'); },
    json: (_, status, body) => { result = { status, body }; } });
  return handlers.apiAttention({}, {}).then(() => result);
}

test('own attention is independent of the household aggregate, models and remote services', async () => {
  const { status, body } = await attention();
  assert.equal(status, 200);
  assert.equal(body.schema, 1); assert.equal(body.source, 'localai');
  assert.equal(body.cards.length, 1); assert.equal(body.cards[0].count, 0);
  assert.equal(body.needs, undefined);
});

test('own attention uses Home approval deduplication and watchdog warnings', async () => {
  const { status, body } = await attention({
    runs: [{ id: 'r1', status: 'awaiting_approval', meta: { changeId: 'c1' } }],
    approvals: [{ id: 'a1', status: 'pending', meta: { changeId: 'c1' } }, { id: 'a2', status: 'pending', title: 'Continue?' }],
    watch: [{ id: 'disk', title: 'Mac disk is full', severity: 'high' }]
  });
  assert.equal(status, 200);
  assert.equal(body.cards[0].count, 2, 'the approval represented by a run is counted once');
  // Pi Hub lists the finding itself, not the display's "Heads up" (display-feed.js attentionCards)
  assert.equal(body.cards[1].kind, 'watch'); assert.equal(body.cards[1].title, 'Mac disk is full');
  assert.ok(body.cards.every(c => c.kind !== 'home'));
});
});

// ==== semantics.test.cjs ====
_describe("semantics.test.cjs", () => {
// Colour and icon semantics (plan E7): colour says status only, so severity is a neutral badge with its word; each
// icon means one thing; files get a file icon; menus draw icons from the sprite, never letters or loose glyphs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.resolve(__dirname, '../app/public');
const read = f => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
const { VIEWS, DOMAINS } = require(path.join(PUBLIC, 'view-registry.js'));
const { KINDS } = (() => { const src = fs.readFileSync(path.resolve(__dirname, '../app/run-cards.js'), 'utf8'); return { KINDS: eval('(' + /const KINDS = Object\.freeze\((\{[^)]*\})\)/.exec(src)[1] + ')') }; })();

test('severity is a neutral badge with its word, not a status colour', () => {
  const improve = read('improve.js');
  const sev = /const sev=x=>`([^`]*)`/.exec(improve)?.[1];
  assert.ok(sev, 'improve.js has its sev() badge');
  assert.match(sev, /badge--neutral/);
  assert.doesNotMatch(sev, /\$\{TONE/, 'no severity-to-colour map');
  assert.doesNotMatch(improve, /Handed to Claude[^']*'[^']*badge--accent|badge--accent">Handed to Claude/, '"Handed to Claude" is not "Running" blue');
});

test('one icon per meaning: sparkle is Claude, compose is chat, alert is Signals, check is done, files are files', () => {
  const improve = read('improve.js'), app = read('app.js');
  const ICON = eval('(' + /const ICON=(\{[^}]*\})/.exec(improve)[1] + ')');
  assert.equal(ICON.claude, 'sparkle'); assert.equal(ICON.signal, 'alert');
  assert.notEqual(ICON.idea, 'compose', 'an idea is not a chat'); assert.notEqual(ICON.idea, 'sparkle');
  assert.equal(KINDS.chat[0], 'compose');
  for (const [k, [ico]] of Object.entries(KINDS)) if (k !== 'chat') assert.ok(!['compose', 'sparkle', 'alert'].includes(ico), `${k} runs borrow ${ico}`);
  assert.deepEqual(VIEWS.filter(v => v.svg === 'sparkle').map(v => v.id), ['claude']);
  assert.deepEqual(VIEWS.filter(v => v.svg === 'alert').map(v => v.id), ['signals']);
  assert.match(read('index.html'), /<symbol id="i-file"/);
  assert.match(app, /ico\('file'\)/, 'Files draws files with the file icon');
  assert.doesNotMatch(app, /ico\('compose'\)/);
});

test('no letter glyphs in menus: the old aside, the registry and the Audit log use the sprite', () => {
  const html = read('index.html'), ui = read('ui.js'), app = read('app.js');
  assert.doesNotMatch(html + ui, /class=\\?"navicon/);
  for (const v of VIEWS) assert.equal(v.icon, undefined, `${v.id} has a letter icon`);
  for (const d of DOMAINS) assert.equal(d.symbol, undefined, `${d.id} has a symbol glyph`);
  assert.doesNotMatch(app, /const icons\s*=\s*\{[^}]*'[✦⌕◇●↻□]'/);
});
});

// ==== go-links.test.cjs ====
_describe("go-links.test.cjs", () => {
// /go/n8n and /go/comfy build their target from the request. Behind the front gate the request's Host is 10.0.0.81 (the
// gate rewrites it) and the name the owner typed is only in X-Forwarded-Host, so the target must come from that.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWeb } = require('../app/server/web.js');
const { allowedHosts, hostAllowed } = require('../app/server/http.js');

function go(headers, pathname = '/go/n8n', env = {}) {
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  try {
    const { redirectFor } = createWeb({ hostAllowed, ALLOWED_HOSTS: allowedHosts({ LOCALAI_PUBLIC_HOST: 'assistant.rahe-home.duckdns.org', LOCALAI_NAME: 'localai.home.arpa' }) });
    let status = null, location = null;
    const res = { writeHead(s, h) { status = s; location = h && h.Location; }, end() {} };
    const handled = redirectFor({ headers }, res, pathname);
    return { handled, status, location };
  } finally { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
}

const GATED = { host: '10.0.0.81', 'x-forwarded-host': 'assistant.rahe-home.duckdns.org' };

test('reproduction: through the gate the link must not point at the rewritten Host 10.0.0.81', () => {
  assert.notEqual(go(GATED).location, 'http://10.0.0.81:5678/');
});

test('through the gate the target uses the forwarded host', () => {
  assert.equal(go(GATED, '/go/n8n').location, 'http://assistant.rahe-home.duckdns.org:5678/');
  assert.equal(go(GATED, '/go/n8n-assistant').location, 'http://assistant.rahe-home.duckdns.org:5678/settings/assistant');
  assert.equal(go(GATED, '/go/comfy').location, 'http://assistant.rahe-home.duckdns.org:8188/mobile/');
});

test('a direct request keeps using its own Host, port stripped', () => {
  assert.equal(go({ host: '10.0.0.81:3080' }).location, 'http://10.0.0.81:5678/');
  assert.equal(go({ host: 'localhost:3080' }, '/go/comfy').location, 'http://localhost:8188/mobile/');
});

test('a forwarded host must pass the same host check as Host; otherwise Host is used', () => {
  const own = 'http://10.0.0.81:5678/';
  for (const bad of ['evil.com', 'a.example', 'evil.com, assistant.rahe-home.duckdns.org', 'evil.example/x', 'a b', '@x', 'x?y', ''])
    assert.equal(go({ host: '10.0.0.81', 'x-forwarded-host': bad }).location, own, JSON.stringify(bad));
  assert.equal(go({ host: '10.0.0.81', 'x-forwarded-host': 'assistant.rahe-home.duckdns.org, evil.com' }).location, 'http://assistant.rahe-home.duckdns.org:5678/', 'the first value counts');
  assert.equal(go({ host: '10.0.0.81', 'x-forwarded-host': 'pc.home.arpa:443' }).location, 'http://pc.home.arpa:5678/', 'a private name is allowed, port dropped');
});

test('LOCALAI_GO_HOST fixes the host whatever the request says', () => {
  assert.equal(go(GATED, '/go/n8n', { LOCALAI_GO_HOST: 'pc.tail1234.ts.net' }).location, 'http://pc.tail1234.ts.net:5678/');
});

test('other paths are not handled', () => {
  assert.equal(go(GATED, '/go/other').handled, false);
});
});

// ==== ui-page-names.test.cjs ====
_describe("ui-page-names.test.cjs", () => {
// Text a person reads that sends them to "System › <page>" must name a page Local AI has. Spreadsheets said
// "Check System › Health", which is Pi Hub's page, not this one. Comments may name Pi Hub's pages; strings may not.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const V = require('../app/public/view-registry.js');

const PUBLIC = path.join(__dirname, '..', 'app', 'public');
const names = [...new Set(V.VIEWS.filter((v) => v.domain === 'system').flatMap((v) => [v.label, v.tab, v.short]).filter(Boolean))]
  .sort((a, b) => b.length - a.length); // longest first: "Assistant status" before "Status"
const ARROW = /System\s*(?:›|&rsaquo;|&#8250;|>)\s*/g;

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'ui' ? [] : files(p); // ui/ is the vendored kit
    return /\.(js|html)$/.test(e.name) ? [p] : [];
  });
}
// Comments are blanked (newlines kept, so line numbers hold). A "//" inside a string or URL is left alone.
const uncomment = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');

function badRefs(src, where) {
  const code = uncomment(src), bad = [];
  for (const m of code.matchAll(ARROW)) {
    const rest = code.slice(m.index + m[0].length);
    if (!names.some((n) => rest.startsWith(n) && !/[A-Za-z0-9]/.test(rest[n.length] || ''))) {
      bad.push(`${where}:${code.slice(0, m.index).split('\n').length} ${m[0]}${rest.split(/[.'"`<\n]/)[0].slice(0, 30)}`);
    }
  }
  return bad;
}

test('the scan knows real names and catches a wrong one', () => {
  assert.deepEqual(badRefs("x('Open System › Assistant settings to turn it on')", 'a'), []);
  assert.deepEqual(badRefs("x('See System › Browser & computer.')", 'a'), []);
  assert.deepEqual(badRefs("x('See System › n8n workflows')", 'a'), []);
  assert.deepEqual(badRefs('/* Pi Hub\'s System › Health */\n// System › Health', 'a'), []);
  assert.equal(badRefs("x('Check System › Health.')", 'a').length, 1);
  assert.equal(badRefs('<p>See System &rsaquo; Health</p>', 'a').length, 1);
  assert.equal(badRefs("x('See System › Statuses')", 'a').length, 1, 'a prefix of a longer word is not the page');
});

test('every "System › X" a person can read names one of Local AI\'s System pages', () => {
  const bad = files(PUBLIC).flatMap((f) => badRefs(fs.readFileSync(f, 'utf8'), path.relative(PUBLIC, f)));
  assert.deepEqual(bad, [], `known pages: ${names.join(', ')}`);
});
});

// ==== frontend-scripts.test.cjs ====
_describe("frontend-scripts.test.cjs", () => {
// Every front-end module must be loaded by index.html and precached by the service worker. A merge that resolves the
// one-line <script> list or SHELL by keeping one side silently drops a module (it dropped run-bodies.js once, in #151).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.join(__dirname, '..', 'app', 'public');
// Not a page module: the service worker itself.
const NOT_PAGE_SCRIPTS = new Set(['sw.js']);
const modules = fs.readdirSync(pub).filter(f => f.endsWith('.js') && !NOT_PAGE_SCRIPTS.has(f));

// Loaded on first use, not on every page load (still precached by the service worker): each by the shell file named.
const ON_DEMAND = new Map([['agent-world-watch.js', 'ui.js'], ['model-routing.js', 'ui.js'], ['answer-feedback.js', 'components.js'], ['owner-facts.js', 'ui.js'], ['fact-suggestion-line.js', 'answer-feedback.js'], ['research-page.js', 'ui.js'], ['gpu-panel.js', 'ui.js'], ['qr.js', 'ui.js']]);
// Written for the findings inbox (plan 2026-11-20-research-findings-step-2) and not wired yet: an ES module that no page loads.
const NOT_WIRED = new Set(['research-findings.js']);

test('index.html loads every front-end module', () => {
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  const loaded = new Set([...html.matchAll(/<script[^>]*\ssrc="\/([^"]+\.js)"/g)].map(m => m[1]));
  assert.deepEqual(modules.filter(f => !loaded.has(f) && !ON_DEMAND.has(f) && !NOT_WIRED.has(f)), []);
  for (const [f, by] of ON_DEMAND) assert.ok(fs.readFileSync(path.join(pub, by), 'utf8').includes(`'/${f}'`), `${by} loads ${f} on demand`);
  assert.deepEqual([...ON_DEMAND.keys()].filter(f => loaded.has(f)), [], 'an on-demand module is not in index.html');
});

test('the service worker precaches every front-end module', () => {
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  const shell = sw.match(/const SHELL=\[([^\]]*)\]/);
  assert.ok(shell, 'sw.js defines SHELL');
  const cached = new Set([...shell[1].matchAll(/'\/([^']+\.js)'/g)].map(m => m[1]));
  assert.deepEqual(modules.filter(f => !cached.has(f)), []);
});

// The same for stylesheets: /ui/tokens.css joined the page in #531 without joining the precache, so a phone offline
// would have drawn the kit's parts with no values.
test('the service worker precaches every stylesheet the page links', () => {
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), shell = sw.match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.ok(sheets.length >= 4);
  assert.deepEqual(sheets.filter(s => !shell.includes(`'${s}'`)), []);
});

// The Archivo font comes from the kit (/ui/tokens.css declares it, relative to /ui/), so the shell precaches that copy;
// app/public/fonts/ held a second, identical copy until it was removed.
test('the service worker precaches the kit font and nothing from /fonts/', () => {
  const shell = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8').match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.ok(shell.includes(`'/ui/archivo-latin-ui.woff2'`), 'sw.js SHELL precaches /ui/archivo-latin-ui.woff2');
  assert.ok(!shell.includes(`'/fonts/`), 'sw.js SHELL lists nothing under /fonts/');
  assert.ok(!fs.existsSync(path.join(pub, 'fonts')), 'app/public/fonts/ is gone; the kit copy is the only one');
});

// Agent World's on-demand modules (app/public/aw/*.js) are not in index.html: ui.js loads the ones in AW_MODS the first
// time the city is on screen, and the service worker precaches them so the city works offline too.
test('every Agent World on-demand module is in the loader and precached, and none is in index.html', () => {
  const aw = fs.readdirSync(path.join(pub, 'aw')).filter(f => f.endsWith('.js')).map(f => f.slice(0, -3)).sort();
  const ui = fs.readFileSync(path.join(pub, 'agent-world-city.js'), 'utf8'), list = ui.match(/AW_MODS=\[([^\]]*)\]/);
  assert.ok(list, 'agent-world-city.js defines AW_MODS');
  assert.deepEqual([...list[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort(), aw);
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8'), shell = sw.match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.deepEqual(aw.filter(m => !shell.includes(`'/aw/${m}.js'`)), []);
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert.deepEqual(aw.filter(m => html.includes(`/aw/${m}.js`)), []);
});

// Main Street's modules (app/public/street/*.js) are not in index.html either: home.js loads the ones in STREET_MODS when
// Home shows the street, and the service worker precaches them so the street works offline too.
test('every Main Street module is in the loader and precached, and none is in index.html', () => {
  const st = fs.readdirSync(path.join(pub, 'street')).filter(f => f.endsWith('.js')).map(f => f.slice(0, -3)).sort();
  const home = fs.readFileSync(path.join(pub, 'home.js'), 'utf8'), list = home.match(/STREET_MODS=\[([^\]]*)\]/);
  assert.ok(list, 'home.js defines STREET_MODS');
  assert.deepEqual([...list[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort(), st);
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8'), shell = sw.match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.deepEqual(st.filter(m => !shell.includes(`'/street/${m}.js'`)), []);
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert.deepEqual(st.filter(m => html.includes(`/street/${m}.js`)), []);
});

// The Agent World city is its own deferred script, not a section of ui.js (so the kit's literals check can allow-list the
// art). It still has to run after ui.js: it reads LocalAIKit and LocalAIMissionStream, which ui.js's earlier sections set.
test('agent-world-city.js is a deferred script after ui.js in index.html and is precached', () => {
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  const tags = [...html.matchAll(/<script[^>]*\ssrc="\/([^"]+\.js)"[^>]*>/g)];
  const at = f => tags.findIndex(m => m[1] === f);
  assert.ok(at('agent-world-city.js') >= 0, 'index.html has a script tag for agent-world-city.js');
  assert.ok(/\sdefer[\s>]/.test(tags[at('agent-world-city.js')][0]), 'agent-world-city.js is deferred');
  assert.ok(at('ui.js') >= 0 && at('agent-world-city.js') > at('ui.js'), 'it runs after ui.js');
  const shell = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8').match(/const SHELL=\[([^\]]*)\]/);
  assert.ok(shell && shell[1].includes(`'/agent-world-city.js'`), 'sw.js SHELL precaches /agent-world-city.js');
  assert.ok(!fs.readFileSync(path.join(pub, 'ui.js'), 'utf8').includes('// ==== agent-world-city.js ===='), 'the city is not also in ui.js');
});
});
