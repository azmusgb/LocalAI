'use strict';
const { describe: _describe } = require('node:test');

// ==== journal-api.test.cjs ====
_describe("journal-api.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

test('finished chats are searchable through /api/journal and can be deleted', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-journal-api-'));
  const mock = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'test-model' }] }));
      if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
      res.end(JSON.stringify({ message: { content: 'Use PETG for the bracket.' } }));
    });
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: `http://127.0.0.1:${mock.address().port}`, MODEL: 'test-model',
      COMFY_URL: off, N8N_URL: off, PROXY_URL: off, SEARXNG_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off, LOCALAI_PI_HUB_URL: 'off' }
  });
  t.after(async () => {
    if (child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    mock.closeAllConnections(); await new Promise(r => mock.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const get = async q => { const r = await fetch(`${base}/api/journal${q}`); assert.equal(r.status, 200); return r.json(); };
  const del = id => fetch(`${base}/api/journal/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });

  const chat = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'Which filament for a shelf bracket?' }] }) });
  assert.equal(chat.status, 200);

  const found = await get('?q=bracket');
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].source, 'run');
  assert.match(found.items[0].body, /PETG/);
  assert.match(found.items[0].link, /^#run\/run-/);
  assert.equal((await get('?q=bracket&source=print')).items.length, 0);
  assert.equal((await get('?q=bracket&linked=1')).items.length, 1, 'a run entry opens in the app');
  assert.equal((await get('?limit=999&from=not-a-date')).items.length >= 1, true);

  const r = await del(found.items[0].id);
  assert.equal(r.status, 200);
  assert.equal((await get('?q=bracket')).items.length, 0);
  assert.equal((await del(found.items[0].id)).status, 404);
  assert.equal((await del('')).status, 404);
});

// Past work (POST /api/journal/ask): the question is checked before any run exists; a run answers from the journal
// with citations, on this PC; a model that fails leaves a failed run with the entries it read.
test('POST /api/journal/ask: 400 for no question, one run that answers with citations, a failed run keeps its entries', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-journal-ask-api-'));
  let mode = 'chat';
  const asked = [];
  const mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'test-model' }] }));
      if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
      const sent = body ? JSON.parse(body) : {};
      const system = sent.messages?.[0]?.content || '';
      if (/Answer only from the numbered entries/.test(system)) {
        asked.push(sent);
        if (mode === 'fail') { res.statusCode = 500; return res.end('model crashed'); }
        return res.end(JSON.stringify({ message: { content: 'You asked which filament suits a bracket: PETG [1] [9].' } }));
      }
      res.end(JSON.stringify({ message: { content: 'Use PETG for the bracket.' } }));
    });
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: `http://127.0.0.1:${mock.address().port}`, MODEL: 'test-model',
      COMFY_URL: off, N8N_URL: off, PROXY_URL: off, SEARXNG_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off, LOCALAI_PI_HUB_URL: 'off' }
  });
  t.after(async () => {
    if (child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    mock.closeAllConnections(); await new Promise(r => mock.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const ask = body => fetch(`${base}/api/journal/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const finished = async id => {
    for (let i = 0; i < 100; i++) {
      const { item } = await (await fetch(`${base}/api/runs?id=${encodeURIComponent(id)}`)).json();
      if (['completed', 'failed'].includes(item?.status)) return item;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error('the run did not finish');
  };
  const runsNow = async () => (await (await fetch(`${base}/api/runs?limit=500`)).json()).items.length;

  for (const body of [{}, { question: '' }, { question: '   ' }, { question: 42 }, { question: 'x'.repeat(501) }]) {
    const r = await ask(body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 40));
    assert.ok((await r.json()).error);
  }
  assert.equal(await runsNow(), 0, 'a refused question starts nothing');

  assert.equal((await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'Which filament for a shelf bracket?' }] }) })).status, 200);
  const r = await ask({ question: 'what did I ask about the bracket', bigger: true });
  assert.equal(r.status, 202);
  const { runId } = await r.json();
  assert.match(runId, /^run-/);
  const run = await finished(runId);
  assert.equal(run.type, 'prompt'); assert.equal(run.meta.mode, 'history');
  assert.equal(run.status, 'completed');
  assert.equal(run.meta.route.provider, 'ollama');
  assert.equal(run.output.text, 'You asked which filament suits a bracket: PETG [1] [9].');
  assert.equal(run.output.entries.length, 1);
  assert.deepEqual(run.output.citations.map(c => c.n), [1], '[9] names no entry and is ignored');
  assert.match(run.output.citations[0].link, /^#run\/run-/);
  assert.equal(asked.length, 1); assert.equal(asked[0].tools, undefined);
  assert.equal(await runsNow(), 2, 'the chat, and one Past work run');
  assert.equal((await (await fetch(`${base}/api/journal?q=bracket`)).json()).items.length, 1, 'the answer is not in the journal');

  mode = 'fail';
  const failed = await finished((await (await ask({ question: 'what did I ask about the bracket' })).json()).runId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.error, 'The local model reported an error instead of an answer. Try again.', 'plain words, not the model server\'s text');
  assert.equal(failed.output.entries.length, 1, 'the entries it read are still shown');
  assert.equal(failed.retryable, true);

  // Retry asks the same question again: a new Past work run under the same rules.
  mode = 'chat';
  const again = await fetch(`${base}/api/runs/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: failed.id }) });
  assert.equal(again.status, 200);
  const retried = await finished((await again.json()).runId);
  assert.equal(retried.type, 'prompt'); assert.equal(retried.meta.mode, 'history'); assert.equal(retried.retryOf, failed.id);
  assert.equal(retried.status, 'completed'); assert.equal(retried.meta.route.provider, 'ollama');
  assert.equal(asked.at(-1).tools, undefined);

  // ?ids= says which entries still exist, so a stored answer can show what was deleted since.
  const id = run.output.entries[0].id;
  assert.deepEqual((await (await fetch(`${base}/api/journal?ids=${id},j-nope`)).json()).items.map(x => x.id), [id]);
  assert.equal((await fetch(`${base}/api/journal/delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })).status, 200);
  assert.deepEqual((await (await fetch(`${base}/api/journal?ids=${id}`)).json()).items, []);
});
});

// ==== journal-recorders-wiring.test.cjs ====
_describe("journal-recorders-wiring.test.cjs", () => {
// The voice, approval and display-approval handlers write their journal entries (app/journal-recorders.js), and a
// journal that fails never breaks them: the answer is still spoken, the decision still saved, and nothing is recorded.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { createJournal } = require('../app/journal');
const voice = require('../app/voice');
const { createVoice } = require('../app/server/voice');
const { createNotifications } = require('../app/server/notifications');
const { createPowerShell } = require('../app/server/powershell');

const fresh = t => {
  const storage = new Storage({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'journal-wire-')) });
  t.after(() => storage.close());
  return { storage, journal: createJournal({ db: storage.db }) };
};
const broken = () => { const calls = []; return { calls, record(e) { calls.push(e); throw new Error('disk I/O error'); } }; };
const reply = () => { const out = {}; return { out, res: {}, json: (res, status, body) => Object.assign(out, { status, body }), text: (res, status, value) => Object.assign(out, { status, body: value }) }; };

// Only what these handlers touch; anything else they reach for fails the test loudly.
function voiceCtx({ journal, approvals = [], chatOnce, startPastWork }) {
  const r = reply();
  const store = { items: approvals };
  const ctx = {
    APPROVALS_STORE: 'approvals', voice, journalWriter: journal, clockNow: () => Date.parse('2026-11-19T15:04:00.000Z'), text: r.text, json: r.json,
    readBody: async req => req.body, voiceFacts: () => 'Today is Thursday, November 19, 2026. It is 3:04 in the afternoon.',
    chatOnce: chatOnce || (async () => { throw new Error('no model in this test'); }), startPastWork,
    storage: { readSetting: () => null }, approvalStore: () => store.items, saveStore: (name, items) => { store.items = items; },
    recordActivity: () => {}, nowIso: () => '2026-11-19T15:04:00.000Z', storageError: (res, e) => { throw e; }
  };
  return { ...r, store, api: createVoice(ctx) };
}
const ask = async (v, q) => { await v.api.apiGlanceAsk({ method: 'GET' }, v.res, new URL(`http://localhost/api/glance/ask?q=${encodeURIComponent(q)}`)); return v.out; };

test('a spoken answer with no run is journaled once as a voice entry', async t => {
  const { journal } = fresh(t);
  const v = voiceCtx({ journal });
  const out = await ask(v, 'what time is it');
  assert.equal(out.status, 200);
  assert.match(out.body, /3:04 in the afternoon/);
  const items = journal.search({ sources: ['voice'] }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'time');
  assert.equal(items[0].title, 'what time is it');
  assert.equal(items[0].body, out.body, 'the answer as spoken');
});

test('a voice answer a run gave is left to the run recorder, not written twice', async t => {
  const { journal } = fresh(t);
  const v = voiceCtx({ journal, chatOnce: async () => ({ runId: 'run-7', message: { content: 'It is a journal mode.' } }) });
  assert.equal(voice.classify('explain WAL mode').intent, 'chat');
  const out = await ask(v, 'explain WAL mode');
  assert.equal(out.body, 'It is a journal mode.');
  assert.equal(journal.search({}).items.length, 0);
});

test('a Past work voice answer records nothing (A28 D5)', async t => {
  const { journal } = fresh(t);
  const startPastWork = () => ({ run: { id: 'run-h' }, done: Promise.resolve({ status: 'completed', output: { text: 'You asked about PETG [1].' } }) });
  const v = voiceCtx({ journal, startPastWork });
  assert.equal(voice.classify('what did I ask about yesterday').intent, 'history');
  const out = await ask(v, 'what did I ask about yesterday');
  assert.equal(out.status, 200);
  assert.equal(out.body, 'You asked about PETG.');
  assert.equal(journal.search({}).items.length, 0);
});

test('voice still answers when the journal fails, and nothing reads as recorded', async t => {
  const j = broken();
  const v = voiceCtx({ journal: j });
  const out = await ask(v, 'what time is it');
  assert.equal(out.status, 200);
  assert.match(out.body, /3:04 in the afternoon/);
  assert.equal(j.calls.length, 1, 'it was tried');
});

const pending = (over = {}) => ({ id: 'appr-1', title: 'Agent action approval', detail: 'Tidy the downloads folder', risk: 'low', status: 'pending', createdAt: '2026-11-19T14:00:00.000Z', updatedAt: '2026-11-19T14:00:00.000Z', meta: {}, ...over });

function approvalsCtx({ journal, approvals }) {
  const r = reply();
  const store = { items: approvals };
  const api = createNotifications({
    APPROVALS_STORE: 'approvals', NOTIFICATIONS_STORE: 'notifications', journalWriter: journal, json: r.json, readBody: async req => req.body,
    requireFeature: () => true, objectStore: () => store.items, saveStore: (name, items) => { store.items = items; },
    recordActivity: () => {}, nowIso: () => '2026-11-19T15:04:00.000Z', storageError: (res, e) => { throw e; },
    changeStore: () => [], decideChange: () => { throw new Error('no change in this test'); }
  });
  return { ...r, store, api };
}
const decide = async (a, body) => { await a.api.apiApprovalDecide({ body }, a.res); return a.out; };

test('an approval decided in the app is journaled once, however often it is decided', async t => {
  const { journal } = fresh(t);
  const a = approvalsCtx({ journal, approvals: [pending()] });
  assert.equal((await decide(a, { id: 'appr-1', decision: 'approved' })).status, 200);
  assert.equal((await decide(a, { id: 'appr-1', decision: 'approved' })).status, 200);
  const items = journal.search({ sources: ['approval'] }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'approved');
  assert.equal(items[0].title, 'Agent action approval');
  assert.match(items[0].body, /^Approved in Local AI\.\nTidy the downloads folder$/);
});

test('an approval is still decided when the journal fails', async t => {
  const j = broken();
  const a = approvalsCtx({ journal: j, approvals: [pending()] });
  const out = await decide(a, { id: 'appr-1', decision: 'rejected' });
  assert.equal(out.status, 200);
  assert.equal(out.body.item.status, 'rejected');
  assert.equal(a.store.items[0].status, 'rejected', 'saved');
  assert.equal(j.calls.length, 1);
});

test('an approval decided on the Workshop display is journaled as the display\'s', async t => {
  const { journal } = fresh(t);
  const v = voiceCtx({ journal, approvals: [pending()] });
  await v.api.apiDisplayApprovalDecide({ body: { id: 'appr-1', decision: 'approved' } }, v.res);
  assert.equal(v.out.status, 200);
  const items = journal.search({ sources: ['approval'] }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].body, 'Approved on the Workshop display.\nTidy the downloads folder');
});

test('the display still decides when the journal fails', async t => {
  const j = broken();
  const v = voiceCtx({ journal: j, approvals: [pending()] });
  await v.api.apiDisplayApprovalDecide({ body: { id: 'appr-1', decision: 'approved' } }, v.res);
  assert.equal(v.out.status, 200);
  assert.equal(v.store.items[0].status, 'approved');
  assert.equal(j.calls.length, 1);
});

// PowerShell Workbench (host-only port; LOCAL_UI_PORT unset here, so the Host and token checks are what it asks).
const psJob = (over = {}) => ({ id: 'ps-1795536000000-abc1234', script: 'Remove-Item C:\\Projects\\old -Recurse', cwd: 'C:\\Projects', timeoutSec: 120, risk: 'high', status: 'pending_approval', createdAt: '2026-11-19T14:00:00.000Z', updatedAt: '2026-11-19T14:00:00.000Z', stdout: '', stderr: '', exitCode: null, ...over });
function powerShellCtx({ journal, jobs }) {
  const r = reply();
  const store = { items: jobs };
  const api = createPowerShell({
    LOCAL_UI_PORT: 0, POWERSHELL_BRIDGE_TOKEN: '', POWERSHELL_UI_TOKEN: 'ui-token', journalWriter: journal, json: r.json, listenPort: () => 3090,
    makeId: p => `${p}-1`, nowIso: () => '2026-11-19T15:04:00.000Z', objectStore: () => store.items, readBody: async req => req.body,
    recordActivity: () => {}, requireFeature: () => true, saveStore: (name, items) => { store.items = items; }, storageError: (res, e) => { throw e; }
  });
  const call = async (fn, body) => { await api[fn]({ body, headers: { host: 'localhost:3090', 'x-localai-powershell-token': 'ui-token' }, socket: {} }, r.res); return { ...r.out }; };
  return { store, call };
}

test('a PowerShell job approved twice is journaled once, without its script', async t => {
  const { journal } = fresh(t);
  const ps = powerShellCtx({ journal, jobs: [psJob()] });
  assert.equal((await ps.call('apiPowerShellApprove', { id: psJob().id, decision: 'approved' })).status, 200);
  assert.equal((await ps.call('apiPowerShellApprove', { id: psJob().id, decision: 'approved' })).status, 409, 'already decided');
  const items = journal.search({ sources: ['approval'] }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'PowerShell job (high risk)');
  assert.equal(items[0].body, 'Approved in the PowerShell Workbench.');
  assert.doesNotMatch(JSON.stringify(items), /Remove-Item|Projects/);
});

test('declining a PowerShell job, or cancelling it before approval, is one declined entry', async t => {
  const { journal } = fresh(t);
  const ps = powerShellCtx({ journal, jobs: [psJob(), psJob({ id: 'ps-2', risk: 'low' }), psJob({ id: 'ps-3', status: 'approved' })] });
  assert.equal((await ps.call('apiPowerShellApprove', { id: psJob().id, decision: 'rejected' })).status, 200);
  assert.equal((await ps.call('apiPowerShellCancel', { id: 'ps-2' })).status, 200);
  assert.equal((await ps.call('apiPowerShellCancel', { id: 'ps-3' })).status, 200, 'cancelling an approved job is not a decision');
  const items = journal.search({ sources: ['approval'] }).items;
  assert.deepEqual(items.map(i => [i.kind, i.title]).sort(), [['rejected', 'PowerShell job (high risk)'], ['rejected', 'PowerShell job (low risk)']]);
  assert.ok(items.every(i => i.body === 'Declined in the PowerShell Workbench.'));
});

test('a PowerShell job is still approved and cancelled when the journal fails', async t => {
  const j = broken();
  const ps = powerShellCtx({ journal: j, jobs: [psJob(), psJob({ id: 'ps-2' })] });
  const out = await ps.call('apiPowerShellApprove', { id: psJob().id, decision: 'approved' });
  assert.equal(out.status, 200);
  assert.equal(out.body.item.status, 'approved');
  assert.equal((await ps.call('apiPowerShellCancel', { id: 'ps-2' })).status, 200);
  assert.deepEqual(ps.store.items.map(x => x.status), ['approved', 'cancelled'], 'saved');
  assert.equal(j.calls.length, 2, 'both were tried');
});
});

// ==== journal.test.cjs ====
_describe("journal.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { createJournal, redact, ftsQuery } = require('../app/journal');

const NOW = Date.parse('2026-10-23T15:00:00Z'); // a Friday, 11:00 in New York
function open(now = () => NOW) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-'));
  const storage = new Storage({ dataDir: dir });
  const journal = createJournal({ db: storage.db, now, timeZone: 'America/New_York' });
  return { dir, storage, journal };
}
const entry = (over = {}) => ({ at: '2026-10-22T18:00:00.000Z', source: 'run', kind: 'chat', title: 'A question', body: '', ref: 'run:x:completed', ...over });

test('record stores once per ref', () => {
  const { journal, storage } = open();
  const first = journal.record(entry({ body: 'PETG bracket' }));
  assert.match(first.id, /^j-/);
  assert.equal(journal.record(entry({ body: 'again' })), null);
  assert.equal(storage.db.prepare('SELECT count(*) AS n FROM journal').get().n, 1);
  assert.equal(journal.get(first.id).day, '2026-10-22');
  storage.close();
});

test('search matches words and their forms, newest first on equal matches', () => {
  const { journal, storage } = open();
  journal.record(entry({ ref: 'a', at: '2026-10-01T12:00:00.000Z', body: 'Printed a PETG bracket' }));
  journal.record(entry({ ref: 'b', at: '2026-10-20T12:00:00.000Z', body: 'Printed a PETG bracket' }));
  journal.record(entry({ ref: 'c', body: 'Nothing to see' }));
  const { items } = journal.search({ q: 'brackets' });
  assert.deepEqual(items.map(x => x.at.slice(0, 10)), ['2026-10-20', '2026-10-01']);
  storage.close();
});

test('linked: only entries that open in the app, so 5 link-less matches cannot hide the openable ones', () => {
  // Live, ⌘K asked for the top 5 "fix" matches and dropped the link-less ones (imported activity such as "Automation
  // complete"), so it showed nothing while openable matches existed further down.
  const { journal, storage } = open();
  for (let i = 0; i < 6; i++) journal.record(entry({ ref: `act:${i}`, source: 'activity', kind: 'automation', title: 'Automation complete', body: `fix ${i}`, at: `2026-10-2${i}T12:00:00.000Z` }));
  journal.record(entry({ ref: 'run:old:completed', title: 'Fix the login bug', link: '#run/old', at: '2026-10-01T12:00:00.000Z' }));
  journal.record(entry({ ref: 'odd', title: 'fix elsewhere', link: 'https://example.com/fix', at: '2026-10-02T12:00:00.000Z' }));
  assert.equal(journal.search({ q: 'fix', limit: 5 }).items.filter(x => x.link === '#run/old').length, 0, 'the openable one is past the first 5');
  assert.deepEqual(journal.search({ q: 'fix', limit: 5, linked: true }).items.map(x => x.link), ['#run/old']);
  assert.deepEqual(journal.search({ limit: 5, linked: true }).items.map(x => x.link), ['#run/old'], 'the same without a query');
  storage.close();
});

test('search treats FTS syntax as plain words', () => {
  const { journal, storage } = open();
  journal.record(entry({ body: 'near the star' }));
  for (const q of ['"NEAR( * -x: (', 'star"', 'AND OR NOT', '***', '']) {
    assert.doesNotThrow(() => journal.search({ q }), q);
  }
  assert.equal(journal.search({ q: 'NEAR(star' }).items.length, 1);
  storage.close();
});

test('without a query, search lists by time with a cursor', () => {
  const { journal, storage } = open();
  for (let i = 0; i < 5; i++) journal.record(entry({ ref: `r${i}`, at: `2026-10-2${i}T12:00:00.000Z` }));
  const page = journal.search({ limit: 2 });
  assert.deepEqual(page.items.map(x => x.day), ['2026-10-24', '2026-10-23']);
  const next = journal.search({ limit: 2, before: page.next });
  assert.deepEqual(next.items.map(x => x.day), ['2026-10-22', '2026-10-21']);
  assert.deepEqual(journal.search({ sources: ['print'] }).items, []);
  storage.close();
});

test('remove deletes and keeps a tombstone', () => {
  const { journal, storage } = open();
  const { id } = journal.record(entry({ body: 'secret plans' }));
  assert.equal(journal.remove(id), true);
  assert.equal(journal.remove(id), false);
  assert.equal(journal.search({ q: 'plans' }).items.length, 0);
  assert.equal(journal.record(entry({ body: 'secret plans' })), null);
  storage.close();
});

test('redact hides secrets, and record redacts and cuts to size', () => {
  const hex = 'a'.repeat(40);
  const out = redact(`token=abc123 and ${hex} Bearer xyz.987 -----BEGIN OPENSSH PRIVATE KEY-----\nzzz\n-----END OPENSSH PRIVATE KEY-----`);
  assert.doesNotMatch(out, /abc123|aaaaaaaaaa|xyz\.987|zzz/);
  assert.ok(out.split('[redacted]').length - 1 >= 4);
  const { journal, storage } = open();
  const { id } = journal.record(entry({ title: 'x'.repeat(300), body: `password: hunter2 ${'y'.repeat(5000)}` }));
  const item = journal.get(id);
  assert.equal(item.title.length, 200);
  assert.equal(item.body.length, 4000);
  assert.doesNotMatch(item.body, /hunter2/);
  storage.close();
});

test('redact covers JSON, prefixed names and well-known token shapes', () => {
  const cases = [
    '{"apiKey": "s3cr3tvalue"}', "{'client_secret':'s3cr3tvalue'}", 'OPENAI_API_KEY=s3cr3tvalue', 'X-Auth-Token: s3cr3tvalue',
    'ghp_s3cr3tvalue0123456789', 'sk-s3cr3tvalue0123456789', 'xoxb-1234-s3cr3tvalue', 'AKIAS3CR3TVALUE12345',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.s3cr3tvalue_sig'
  ];
  for (const c of cases) assert.doesNotMatch(redact(c), /s3cr3tvalue|S3CR3TVALUE/, c);
  assert.equal(redact('the key to a good print is a clean bed'), 'the key to a good print is a clean bed');
});

test('redact stays fast on long input', () => {
  const t = Date.now();
  redact('x'.repeat(200000));
  redact('a-'.repeat(100000));
  assert.ok(Date.now() - t < 300, `took ${Date.now() - t} ms`);
});

test('ftsQuery quotes words and prefixes the last', () => {
  assert.equal(ftsQuery('What did I print, brack'), '"print" "brack"*');
  assert.equal(ftsQuery('the a of'), '');
});

test('date words become a window in the local time zone', () => {
  const { journal, storage } = open();
  const w = journal.window('what did I print yesterday');
  assert.equal(w.from, '2026-10-22T04:00:00.000Z');
  assert.equal(w.to, '2026-10-23T04:00:00.000Z');
  assert.equal(w.rest, 'what did I print');
  assert.equal(journal.window('anything today').from, '2026-10-23T04:00:00.000Z');
  const week = journal.window('films last week');
  assert.equal(week.from, '2026-10-12T04:00:00.000Z'); // Monday 12 Oct
  assert.equal(week.to, '2026-10-19T04:00:00.000Z');
  const sat = journal.window('what did I watch on Saturday');
  assert.equal(sat.from, '2026-10-17T04:00:00.000Z');
  assert.equal(sat.rest, 'what did I watch');
  assert.equal(journal.window('prints in October').from, '2026-10-01T04:00:00.000Z');
  assert.equal(journal.window('prints in October').to, '2026-11-01T04:00:00.000Z');
  assert.equal(journal.window('this month').from, '2026-10-01T04:00:00.000Z');
  assert.deepEqual(journal.window('plain words'), { from: null, to: null, rest: 'plain words' });
  storage.close();
});

test('an unchanged Storage still opens a database that has journal tables (rollback)', () => {
  const { dir, journal, storage } = open();
  journal.record(entry());
  storage.close();
  const again = new Storage({ dataDir: dir });
  assert.equal(again.check(), true);
  assert.equal(again.status().schemaVersion, 1);
  again.close();
});

test('paging keeps entries that share a time', () => {
  const { journal, storage } = open();
  for (let i = 0; i < 5; i++) journal.record(entry({ ref: `same${i}`, title: `T${i}` }));
  const seen = [];
  let page = journal.search({ limit: 2 });
  for (let guard = 0; guard < 5; guard++) { seen.push(...page.items.map(x => x.title)); if (!page.next) break; page = journal.search({ limit: 2, before: page.next }); }
  assert.deepEqual(seen, ['T4', 'T3', 'T2', 'T1', 'T0']);
  storage.close();
});

test('redact covers quoted values, URL credentials and Basic auth, and leaves ordinary words', () => {
  for (const c of ['password = "my s3cr3t pass"', 'https://bob:s3cr3t@host/x', 'Authorization: Basic czNjcjN0OnBhc3M=', "secret: 's3cr3t value here'"]) {
    assert.doesNotMatch(redact(c), /s3cr3t|czNjcjN0|pass"|value here/, c);
  }
  assert.equal(redact('PASSWORD=s3cr3t'), 'PASSWORD=[redacted]');
  for (const c of ['githubtoken=s3cr3t', 'dbpassword: s3cr3t', '_token=s3cr3t', '2fa_secret=s3cr3t', `${'x'.repeat(70)}_API_KEY=s3cr3t`, `${'y-'.repeat(200)}token=s3cr3t`]) assert.doesNotMatch(redact(c), /s3cr3t/, c);
  assert.equal(redact('monkey: banana'), 'monkey: banana');
  assert.equal(redact('turkey=roast'), 'turkey=roast');
});

test('a database that cannot hold the journal gives a journal that does nothing', () => {
  const logged = [];
  const journal = createJournal({ db: { exec() { throw new Error('no such module: fts5'); }, prepare() { throw new Error('x'); } }, log: (...a) => logged.push(a) });
  assert.equal(journal.disabled, true);
  assert.equal(journal.record(entry()), null);
  assert.deepEqual(journal.search({ q: 'x' }), { items: [], next: null });
  assert.equal(journal.remove('j-1'), false);
  assert.equal(logged.length, 1);
});
});
