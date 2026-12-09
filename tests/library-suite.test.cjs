'use strict';
const { describe: _describe } = require('node:test');

// ==== library-keep-stalled.test.cjs ====
_describe("library-keep-stalled.test.cjs", () => {
// ☆ Keep files a conversation's answers (app/server/library.js setRunKept). A turn that stalled keeps what arrived on its
// run (output {text, stalled: true}, app/server/chat.js) so the run view can show it as cut off; that text is not an
// answer, so Keep never files it as a turn, the item's summary or its response. Nor does it file a turn that failed or
// was cancelled.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { RunLedger } = require('../app/run-ledger');
const { spawnAppServer, stopChild, removeTree } = require('./spawn-server.cjs');

const off = 'http://127.0.0.1:9';
const ENV = { OLLAMA_URL: off, SEARXNG_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off };
function workspace(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-keep-stalled-'));
  const children = [];
  t.after(async () => {
    for (const child of children) await stopChild(child);
    removeTree(dataDir);
  });
  return { dataDir, children };
}
async function boot({ dataDir, children }) {
  const { child, ready } = spawnAppServer({ env: { ...ENV, DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir } });
  children.push(child);
  return ready;
}
const keep = async (base, runId) => {
  const r = await fetch(`${base}/api/library/keep`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId, kept: true }) });
  return { status: r.status, body: await r.json() };
};

// A thread: an answered turn, then the turns named in `rest` (each a function that finishes a new run its own way).
function seed(dataDir, rest) {
  const s = new Storage({ dataDir });
  try {
    const ledger = new RunLedger({ storage: s });
    const first = ledger.create({ type: 'chat', title: 'What is a lock' });
    ledger.complete(first.id, { summary: 'A lock guards a resource.', output: { text: 'A lock guards a resource.' } });
    const ids = rest.map(finish => { const r = ledger.create({ type: 'chat', title: 'What is a mutex', threadId: first.threadId }); finish(ledger, r.id); return r.id; });
    return { first: first.id, ids };
  } finally { s.close(); }
}
const stall = (ledger, id) => { ledger.fail(id, 'No reply after 180 s'); ledger.update(id, { output: { text: 'A mutex ', stalled: true } }); };

test('Keep on a thread whose last turn stalled files the answered turns only; the cut-off text is no answer', async t => {
  const fixture = workspace(t), { dataDir } = fixture;
  const { first, ids: [cut] } = seed(dataDir, [stall]);
  const base = await boot(fixture);
  const { status, body } = await keep(base, cut);
  assert.equal(status, 200, JSON.stringify(body));
  const it = body.item;
  assert.deepEqual(Object.keys(it.data.turns), [first], 'only the answered turn is filed');
  assert.equal(it.data.response, 'A lock guards a resource.');
  assert.equal(it.summary, 'A lock guards a resource.');
  assert.ok(!JSON.stringify(it).includes('A mutex '), 'the partial text is nowhere in the item');
});

test('Keep files no failed or cancelled turn, and a thread with no answer at all keeps no answer', async t => {
  const fixture = workspace(t), { dataDir } = fixture;
  const failed = (ledger, id) => { ledger.fail(id, 'Model offline'); ledger.update(id, { output: { text: 'half' } }); };
  const cancelled = (ledger, id) => ledger.cancel(id, 'Client disconnected');
  const { first, ids } = seed(dataDir, [failed, cancelled]);
  const base = await boot(fixture);
  const { body } = await keep(base, ids[1]);
  assert.deepEqual(Object.keys(body.item.data.turns), [first]);
  assert.equal(body.item.data.response, 'A lock guards a resource.');

  // Only a stalled turn: kept, with no answer, not the cut-off text.
  const fixture2 = workspace(t), { dataDir: dir2 } = fixture2;
  const s = new Storage({ dataDir: dir2 });
  let only;
  try { const ledger = new RunLedger({ storage: s }); only = ledger.create({ type: 'chat', title: 'What is a mutex' }).id; stall(ledger, only); } finally { s.close(); }
  const base2 = await boot(fixture2);
  const r2 = await keep(base2, only);
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.deepEqual(r2.body.item.data.turns, {});
  assert.equal(r2.body.item.data.response, '');
  assert.equal(r2.body.item.summary, '');
});
});

// ==== library-kept-repair.test.cjs ====
_describe("library-kept-repair.test.cjs", () => {
// Library holds only what you keep (owner decision, 18 Oct). The one-time repair repair:library-kept-v1 takes the
// chats and research that were saved to Library by themselves out of it: kept, pinned and project items stay, images
// stay, runs and threads are untouched (so all of them are still in Work), and a backup makes it reversible.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { RunLedger } = require('../app/run-ledger');
const { splitKept, staysInLibrary } = require('../app/library-threads');
const { spawnAppServer, stopChild, removeTree } = require('./spawn-server.cjs');

const off = 'http://127.0.0.1:9';
const ENV = { OLLAMA_URL: off, SEARXNG_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off };
function workspace(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-kept-'));
  const children = [];
  t.after(async () => {
    for (const child of children) await stopChild(child);
    removeTree(dataDir);
  });
  return { dataDir, children };
}
async function boot({ dataDir, children }) {
  const { child, ready } = spawnAppServer({ env: { ...ENV, DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir } });
  children.push(child);
  return { base: await ready, stop: () => stopChild(child) };
}
function withStorage(dataDir, fn) { const s = new Storage({ dataDir }); try { return fn(s); } finally { s.close(); } }
const get = async (base, p) => (await fetch(base + p)).json();
const item = (id, kind, extra = {}) => ({ id, kind, title: id, summary: '', createdAt: '2026-10-01T00:00:00.000Z', pinned: false, meta: {}, data: {}, ...extra });
const LONG = 'long answer '.repeat(3000);   // ~36 KB: more than the run ledger keeps

function seed(dataDir) {
  return withStorage(dataDir, s => {
    const ledger = new RunLedger({ storage: s });
    const run = (type, title) => ledger.create({ type, title });
    const auto = run('chat', 'Reply exactly: EVOLUTION_OK'), research = run('research', 'Heat pumps'), filed = run('chat', 'Filed one');
    const pinnedRun = run('chat', 'Pinned in Work'), long = run('chat', 'A long one');
    ledger.complete(auto.id, { summary: 'EVOLUTION_OK', output: { text: 'EVOLUTION_OK' } });
    ledger.complete(long.id, { summary: 'long', output: { text: LONG } });
    ledger.file(filed.id, { projectId: 'proj-garden' });
    ledger.file(pinnedRun.id, { pinned: true });
    const items = [
      item('auto', 'conversation', { meta: { runId: auto.id, threadId: auto.threadId }, data: { response: 'EVOLUTION_OK', turns: { [auto.id]: 'EVOLUTION_OK' } } }),
      item('research', 'research', { meta: { runId: research.id } }),
      item('legacy', 'conversation'),   // an old item with no run at all
      item('long', 'conversation', { meta: { runId: long.id }, data: { response: LONG, turns: { [long.id]: LONG } } }),
      item('pinned', 'conversation', { pinned: true }),
      item('project', 'conversation', { meta: { projectId: 'proj-garden' } }),
      item('filed-run', 'conversation', { meta: { runId: filed.id } }),
      item('pinned-run', 'conversation', { meta: { runId: pinnedRun.id } }),
      item('kept', 'research', { kept: true }),
      item('image', 'image', { meta: { imageUrl: '/generated/a.png' } })
    ];
    items.forEach((it, i) => s.put('library', it, i));
    return { auto, research, long };
  });
}

test('staysInLibrary: kept, pinned and project chats stay; auto-saved chats and research leave; other kinds stay', () => {
  assert.equal(staysInLibrary(item('a', 'conversation')), false);
  assert.equal(staysInLibrary(item('a', 'research')), false);
  assert.equal(staysInLibrary(item('a', 'conversation', { kept: true })), true);
  assert.equal(staysInLibrary(item('a', 'conversation', { pinned: true })), true);
  assert.equal(staysInLibrary(item('a', 'conversation', { projectId: 'p' })), true);
  assert.equal(staysInLibrary(item('a', 'conversation'), () => true), true);
  assert.equal(staysInLibrary(item('a', 'image')), true);
  const { keep, moved } = splitKept([item('x', 'image'), item('y', 'conversation')]);
  assert.deepEqual([keep.map(i => i.id), moved.map(i => i.id)], [['x'], ['y']]);
});

test('repair:library-kept-v1 moves auto-saved chats out of Library, keeps the rest, backs them up and runs once', async t => {
  const fixture = workspace(t), { dataDir } = fixture;
  const runs = seed(dataDir);
  let server = await boot(fixture);

  const lib = (await get(server.base, '/api/library')).items.map(i => i.id).sort();
  assert.deepEqual(lib, ['filed-run', 'image', 'kept', 'pinned', 'pinned-run', 'project']);

  // Runs and threads are untouched: every moved chat is still in Work.
  const work = (await get(server.base, '/api/runs?limit=50')).items;
  for (const r of [runs.auto, runs.research, runs.long]) assert.ok(work.some(w => w.id === r.id), `${r.title} is still in Work`);
  assert.equal(work.find(w => w.id === runs.auto.id).kept, false);
  // A long answer that lived only in Library stays readable from its run.
  assert.equal((await get(server.base, '/api/runs/answers?ids=' + runs.long.id)).answers[runs.long.id], LONG);

  // The Audit log says what happened.
  const audit = (await get(server.base, '/api/activity')).items.filter(a => /^Library: /.test(a.title));
  assert.deepEqual(audit.map(a => a.title), ["Library: 4 auto-saved chats moved out; they're still in Work"]);
  await server.stop();

  // The backup holds the removed records whole, and the repair is recorded as done.
  const { done, backup } = withStorage(dataDir, s => {
    s.put('library', item('later-auto', 'conversation'), 0);   // seeded after the repair: a second start must leave it
    return { done: s.readSetting('repair:library-kept-v1', null), backup: s.readSetting('backup:library-kept-v1', null) };
  });
  assert.equal(done.moved, 4);
  assert.deepEqual(backup.ids.sort(), ['auto', 'legacy', 'long', 'research']);
  assert.equal(backup.items.find(i => i.id === 'long').data.turns[runs.long.id], LONG);

  server = await boot(fixture);
  assert.ok((await get(server.base, '/api/library')).items.some(i => i.id === 'later-auto'), 'a second start does nothing');
  assert.equal((await get(server.base, '/api/activity')).items.filter(a => /^Library: /.test(a.title)).length, 1);
  await server.stop();
  assert.deepEqual(withStorage(dataDir, s => s.readSetting('backup:library-kept-v1', null)).ids.sort(), backup.ids.sort());
});

test('repair:library-kept-v1 on a fresh install: nothing to move, no Audit line, no backup', async t => {
  const fixture = workspace(t), { dataDir } = fixture;
  const server = await boot(fixture);
  assert.deepEqual((await get(server.base, '/api/library')).items, []);
  assert.equal((await get(server.base, '/api/activity')).items.filter(a => /^Library: /.test(a.title)).length, 0);
  await server.stop();
  withStorage(dataDir, s => {
    assert.equal(s.readSetting('repair:library-kept-v1', null).moved, 0);
    assert.equal(s.readSetting('backup:library-kept-v1', null), null);
  });
});
});

// ==== library-threads.test.cjs ====
_describe("library-threads.test.cjs", () => {
// One conversation, one name, one Library item (critique §3.1, plan A3; owner decision D10: a conversation keeps its
// first message as its title).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { Storage } = require('../app/storage');
const { RunLedger } = require('../app/run-ledger');
const { continueThread, mergeThreads } = require('../app/library-threads');
const { spawnAppServer, stopChild, removeTree } = require('./spawn-server.cjs');

// A stand-in Ollama: /api/chat answers "answer N" for the Nth request.
async function fakeOllama(t, reply = n => `answer ${n}`) {
  let n = 0;
  const s = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/api/chat')) { n++; return res.end(JSON.stringify({ message: { role: 'assistant', content: reply(n) }, done: true })); }
      if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [] }));
      res.end('{}');
    });
  });
  s.listen(0, '127.0.0.1'); await once(s, 'listening');
  t.after(() => s.close());
  return `http://127.0.0.1:${s.address().port}`;
}
async function startServer(t, { seed, ollama } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-threads-'));
  if (seed) { const storage = new Storage({ dataDir }); seed(storage); storage.close?.(); }
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: ollama || off, SEARXNG_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off }
  });
  t.after(async () => {
    await stopChild(child);
    removeTree(dataDir);
  });
  return { base: await ready, dataDir };
}
const get = async (base, p) => (await fetch(base + p)).json();
const chat = (base, body) => fetch(base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
const THREAD = 't-' + 'c3'.repeat(16);

const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json() }));

test('two turns in one thread: one title, "2 turns"; nothing in Library until ☆ Keep, then one item with every turn', async t => {
  const { base } = await startServer(t, { ollama: await fakeOllama(t) });
  await chat(base, { threadId: THREAD, messages: [{ role: 'user', content: 'How do heat pumps work' }] });
  await new Promise(r => setTimeout(r, 20));
  await chat(base, { threadId: THREAD, messages: [{ role: 'user', content: 'How do heat pumps work' }, { role: 'assistant', content: 'answer 1' }, { role: 'user', content: 'And in winter?' }] });

  const rows = (await get(base, '/api/runs?threads=1&limit=20')).items.filter(r => r.threadId === THREAD);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'How do heat pumps work');
  assert.equal(rows[0].card.title, 'How do heat pumps work');
  assert.equal(rows[0].turns, 2);
  assert.equal(rows[0].kept, false, 'a finished chat is not kept by itself');
  // The run header (the latest turn, opened by id) carries the same name.
  const opened = (await get(base, '/api/runs?id=' + encodeURIComponent(rows[0].id))).item;
  assert.equal(opened.threadTitle, 'How do heat pumps work');
  assert.equal(opened.kept, false);

  // Library holds only what you keep (owner decision, 18 Oct): a finished chat stays in Work only.
  assert.deepEqual((await get(base, '/api/library')).items, []);

  // ☆ Keep on the latest turn keeps the whole conversation as one item.
  const kept = await post(base, '/api/library/keep', { runId: rows[0].id, kept: true });
  assert.equal(kept.status, 200); assert.equal(kept.body.kept, true);
  let lib = (await get(base, '/api/library')).items;
  assert.equal(lib.length, 1);
  assert.equal(lib[0].kind, 'conversation');
  assert.equal(lib[0].kept, true);
  assert.equal(lib[0].title, 'How do heat pumps work');
  assert.equal(lib[0].summary, 'answer 2');
  assert.equal(lib[0].meta.threadId, THREAD);
  assert.deepEqual(Object.values(lib[0].data.turns), ['answer 1', 'answer 2'], 'every turn\'s full answer stays readable');
  // Keep again: still one item.
  await post(base, '/api/library/keep', { runId: rows[0].id, kept: true });
  assert.equal((await get(base, '/api/library')).items.length, 1);
  // Every turn of the thread reads as kept.
  assert.ok((await get(base, '/api/runs?threadId=' + THREAD)).items.every(r => r.kept === true));

  // A later turn of a kept conversation updates its item in place and points at it.
  await chat(base, { threadId: THREAD, messages: [{ role: 'user', content: 'How do heat pumps work' }, { role: 'assistant', content: 'answer 2' }, { role: 'user', content: 'And cost?' }] });
  lib = (await get(base, '/api/library')).items;
  assert.equal(lib.length, 1); assert.equal(lib[0].summary, 'answer 3'); assert.equal(Object.keys(lib[0].data.turns).length, 3);
  const latest = (await get(base, '/api/runs?threadId=' + THREAD)).items.find(r => r.summary === 'answer 3');
  assert.deepEqual(latest.artifactIds, [lib[0].id]);

  // Un-keep takes it out of Library, not out of Work.
  const off = await post(base, '/api/library/keep', { runId: rows[0].id, kept: false });
  assert.equal(off.status, 200); assert.equal(off.body.kept, false);
  assert.deepEqual((await get(base, '/api/library')).items, []);
  const runs = (await get(base, '/api/runs?threadId=' + THREAD)).items;
  assert.equal(runs.length, 3); assert.ok(runs.every(r => r.kept === false));
});

test('a chat in a new thread stays out of Library; Keep rejects bad input and non-chat runs', async t => {
  let image;
  const { base } = await startServer(t, { ollama: await fakeOllama(t), seed: s => { image = new RunLedger({ storage: s }).create({ type: 'image', title: 'A lighthouse' }); } });
  const r = await chat(base, { messages: [{ role: 'user', content: 'Reply exactly: EVOLUTION_OK' }] });
  assert.ok(r.runId);
  assert.deepEqual((await get(base, '/api/library')).items, []);
  assert.equal((await post(base, '/api/library/keep', { runId: r.runId })).status, 400, 'kept must be given');
  assert.equal((await post(base, '/api/library/keep', { runId: 'run-none', kept: true })).status, 404);
  assert.equal((await post(base, '/api/library/keep', { runId: image.id, kept: true })).status, 409);
  assert.equal((await post(base, '/api/library/keep', { runId: r.runId, kept: true })).body.item.title, 'Reply exactly: EVOLUTION_OK');
});

test('an answer too long for the run stays readable by run id without being kept', async t => {
  const LONG = 'a long answer '.repeat(2500);   // ~35 KB: the run ledger keeps only a preview
  const { base } = await startServer(t, { ollama: await fakeOllama(t, () => LONG) });
  const r = await chat(base, { messages: [{ role: 'user', content: 'Tell me everything' }] });
  const run = (await get(base, '/api/runs?id=' + r.runId)).item;
  assert.equal(run.output.truncated, true);
  assert.deepEqual((await get(base, '/api/library')).items, []);
  assert.equal((await get(base, '/api/runs/answers?ids=' + r.runId)).answers[r.runId], LONG);
  // Keep files the full answer in the Library item too.
  const kept = await post(base, '/api/library/keep', { runId: r.runId, kept: true });
  assert.equal(kept.body.item.data.turns[r.runId], LONG);
  assert.equal((await fetch(base + '/api/runs/answers?ids=not%20an%20id')).status, 400);
});

test('repair:library-threads-v1 merges per-turn duplicates by thread, keeping the oldest item\'s id; runs once', async t => {
  let runA, runB, runC;
  const { base } = await startServer(t, { seed: s => {
    s.writeSetting('repair:library-kept-v1', { completedAt: 'earlier', moved: 0 });   // this test is about merging; the kept-only repair has its own tests
    const ledger = new RunLedger({ storage: s });
    runA = ledger.create({ type: 'chat', title: 'Plan a garden', threadId: THREAD });
    runB = ledger.create({ type: 'chat', title: 'What about shade', threadId: THREAD });
    runC = ledger.create({ type: 'chat', title: 'Alone', threadId: 't-' + 'd4'.repeat(16) });
    const item = (id, title, summary, runId, at) => ({ id, kind: 'conversation', title, summary, createdAt: at, pinned: false, meta: { runId }, data: { prompt: title, response: summary } });
    s.put('library', item('lib-c', 'Alone', 'only answer', runC.id, '2026-10-01T00:00:03.000Z'), 0);
    s.put('library', item('lib-b', 'What about shade', 'second answer', runB.id, '2026-10-01T00:00:02.000Z'), 1);
    s.put('library', item('lib-a', 'Plan a garden', 'first answer', runA.id, '2026-10-01T00:00:01.000Z'), 2);
    s.put('library', { id: 'lib-img', kind: 'image', title: 'A lighthouse', summary: '', createdAt: '2026-10-01T00:00:00.000Z', pinned: false, meta: {}, data: {} }, 3);
  } });
  const lib = (await get(base, '/api/library')).items;
  assert.deepEqual(lib.map(i => i.id).sort(), ['lib-a', 'lib-c', 'lib-img']);
  const a = lib.find(i => i.id === 'lib-a');
  assert.equal(a.title, 'Plan a garden');
  assert.equal(a.summary, 'second answer');
  assert.equal(a.meta.threadId, THREAD);
  assert.deepEqual(a.data.turns, { [runA.id]: 'first answer', [runB.id]: 'second answer' });
  assert.equal(lib.find(i => i.id === 'lib-c').summary, 'only answer');
});

test('continueThread updates the thread\'s item; mergeThreads leaves other kinds alone', () => {
  const items = [{ id: 'x', kind: 'conversation', title: 'First', summary: 'a1', meta: { threadId: 't1', runId: 'r1' }, data: { response: 'a1', turns: { r1: 'a1' } } }];
  const next = continueThread(items, { threadId: 't1', runId: 'r2', summary: 'a2', data: { prompt: 'Second', response: 'a2' }, now: 'now' });
  assert.equal(next.id, 'x'); assert.equal(next.title, 'First'); assert.equal(next.summary, 'a2');
  assert.deepEqual(next.data.turns, { r1: 'a1', r2: 'a2' });
  assert.equal(continueThread(items, { threadId: 't2', runId: 'r3' }), null);
  const { items: out, merged } = mergeThreads([{ id: 'i', kind: 'image' }, ...items], () => 't1');
  assert.equal(merged, 0); assert.equal(out.length, 2);
});
});
