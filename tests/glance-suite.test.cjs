'use strict';
const { describe: _describe } = require('node:test');

// ==== glance-api.test.cjs ====
_describe("glance-api.test.cjs", () => {
// /api/glance and brief chat answers, for Siri Shortcuts on an iPhone or Apple Watch (docs/APPLE-WATCH.md).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

async function startServer(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-glance-'));
  const chats = [];
  const mock = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'test-model' }] }));
      if (req.url === '/api/ps') return res.end(JSON.stringify({ models: [] }));
      if (req.url === '/api/chat') { try { chats.push(JSON.parse(body)); } catch {} }
      res.end(JSON.stringify({ message: { content: 'It is sunny.' } }));
    });
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: `http://127.0.0.1:${mock.address().port}`, MODEL: 'test-model',
      COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    if (child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    mock.closeAllConnections(); await new Promise(r => mock.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  return { base, chats };
}

test('glance speaks what needs the owner and the health of the appliance', { timeout: 30000 }, async t => {
  const { base } = await startServer(t);
  const needs = await (await fetch(`${base}/api/glance`)).json();
  assert.equal(needs.topic, 'needs');
  assert.equal(typeof needs.speech, 'string');
  assert.match(needs.speech, /^(Nothing needs you right now\.|Needs you: )/);
  // With only Intelligence answering in this test, the other core services are down and the summary says so.
  assert.equal(needs.health.ok, false);
  assert.ok(needs.health.down.includes('Image generation'));
  assert.match(needs.speech, /Image generation/);

  const health = await fetch(`${base}/api/glance?topic=health&format=text`);
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-type'), /^text\/plain/);
  const spoken = await health.text();
  assert.match(spoken, /are down\. Everything else is up\.$/);
  assert.doesNotMatch(spoken, /[{}<]/, 'plain sentence, nothing to parse');
});

test('brief chat asks the model for a short spoken answer; normal chat does not', { timeout: 30000 }, async t => {
  const { base, chats } = await startServer(t);
  const ask = body => fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const brief = await (await ask({ messages: [{ role: 'user', content: 'Weather?' }], brief: true })).json();
  assert.equal(brief.message.content, 'It is sunny.');
  await ask({ messages: [{ role: 'user', content: 'Weather?' }] });
  const systems = chats.map(c => c.messages.find(m => m.role === 'system')?.content || '');
  assert.equal(systems.length, 2);
  assert.match(systems[0], /read aloud on a watch/);
  assert.doesNotMatch(systems[1], /read aloud on a watch/);
});

test('ask takes one text field and answers in plain text with the brief instruction', { timeout: 30000 }, async t => {
  const { base, chats } = await startServer(t);
  const ask = body => fetch(`${base}/api/glance/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const r = await ask({ text: '  Tell me a joke?  ' });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/plain/);
  assert.equal(await r.text(), 'It is sunny.');
  const sent = chats.at(-1);
  assert.match(sent.messages.find(m => m.role === 'system').content, /read aloud on a watch/);
  assert.equal(sent.messages.at(-1).content, 'Tell me a joke?');
  // Siri speaks whatever comes back, so nothing-heard is a spoken prompt, not an error page.
  const none = await ask({ text: '' });
  assert.equal(none.status, 200);
  assert.equal(await none.text(), "I didn't catch that.");
  assert.equal((await ask({})).status, 200);
  const runs = await (await fetch(`${base}/api/runs?limit=5`)).json();
  const run = runs.items.find(x => x.type === 'chat');
  assert.ok(run, 'the question is an ordinary chat run');
});
});

// ==== glance-ask.test.cjs ====
_describe("glance-ask.test.cjs", () => {
// "Ask Local AI": the voice router in front of /api/glance/ask (GET ?q= and POST {text}), plain text out.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { Storage } = require('../app/storage');
const { spawnAppServer } = require('./spawn-server.cjs');

// reply: the mock model's answer text, or a number for an HTTP error status.
async function startServer(t, { reply = 'Fine.', seed, env = {}, onChat } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-ask-'));
  if (seed) { const storage = new Storage({ dataDir }); seed(storage); storage.close?.(); }
  const chats = [];
  const mock = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      if (req.url === '/api/tags') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ models: [{ name: 'test-model' }] })); }
      if (req.url === '/api/ps') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ models: [] })); }
      if (req.url === '/api/chat') { try { chats.push(JSON.parse(body)); } catch {} if (onChat && onChat(chats.length, res)) return; }
      if (typeof reply === 'number') { res.writeHead(reply); return res.end('model down'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: { content: reply } }));
    });
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: `http://127.0.0.1:${mock.address().port}`, MODEL: 'test-model',
      SELF_APP_ROOT: path.resolve(__dirname, '../app'),
      COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9', ...env }
  });
  t.after(async () => {
    if (child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    mock.closeAllConnections(); await new Promise(r => mock.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const ask = async (q, extra = '') => { const r = await fetch(`${base}/api/glance/ask?q=${encodeURIComponent(q)}${extra}`); return { status: r.status, type: r.headers.get('content-type'), body: await r.text() }; };
  // The Ask Local AI shortcut: POST {text}, no Origin header.
  const post = async (q, headers = {}) => { const r = await fetch(`${base}/api/glance/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ text: q }) }); return { status: r.status, type: r.headers.get('content-type'), body: await r.text() }; };
  return { base, chats, ask, post };
}

test('time questions are answered from the clock without the model', { timeout: 30000 }, async t => {
  const { ask, chats } = await startServer(t);
  const r = await ask('what time is it');
  assert.equal(r.status, 200);
  assert.match(r.type, /^text\/plain/);
  assert.match(r.body, /^Today is \w+, \w+ \d+, \d{4}\. It is \d{1,2}:\d{2} in the (morning|afternoon|evening|night)\.$/);
  assert.equal(chats.length, 0);
});

test('"anything need me" names the pending approval', { timeout: 30000 }, async t => {
  const stamp = '2026-10-15T00:00:00Z';
  const { ask, chats } = await startServer(t, { seed: s => s.put('approvals', { id: 'appr-1', title: 'Fix the login bug', detail: '', risk: 'high', status: 'pending', createdAt: stamp, updatedAt: stamp, meta: {} }, 0) });
  const r = await ask('anything need me');
  assert.equal(r.status, 200);
  assert.match(r.body, /Fix the login bug/);
  assert.equal(chats.length, 0);
});

test('empty or noise dictation is a spoken prompt with HTTP 200', { timeout: 30000 }, async t => {
  const { ask, chats } = await startServer(t);
  for (const q of ['', 'um']) {
    const r = await ask(q);
    assert.equal(r.status, 200, q);
    assert.equal(r.body, "I didn't catch that.");
  }
  assert.equal(chats.length, 0);
});

test('model markdown, links and emoji never reach the speaker, and the prompt knows the day', { timeout: 30000 }, async t => {
  const { ask, chats } = await startServer(t, { reply: '**Sure** 🙂 see https://example.com/x\n- one\n- two. Third. Fourth.' });
  const r = await ask('explain WAL mode');
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.body, /\*|http|\p{Extended_Pictographic}|^- /mu);
  assert.ok((r.body.match(/[.!?](\s|$)/g) || []).length <= 2, r.body);
  const system = chats.at(-1).messages.find(m => m.role === 'system').content;
  const weekday = new Date().toLocaleDateString('en-US', { weekday: 'long' });
  assert.ok(system.includes(weekday), `system prompt has ${weekday}`);
  assert.match(system, /read aloud/);
});

test('POST {text} still works and answers in plain text', { timeout: 30000 }, async t => {
  const { base } = await startServer(t, { reply: 'It is sunny.' });
  const r = await fetch(`${base}/api/glance/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'explain WAL mode' }) });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'It is sunny.');
  const empty = await fetch(`${base}/api/glance/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: '' }) });
  assert.equal(empty.status, 200);
  assert.equal(await empty.text(), "I didn't catch that.");
});

test('a down model is a plain-text 503 sentence, never JSON', { timeout: 30000 }, async t => {
  const { ask } = await startServer(t, { reply: 500 });
  const r = await ask('explain WAL mode');
  assert.equal(r.status, 503);
  assert.match(r.type, /^text\/plain/);
  assert.equal(r.body, "Local AI can't answer right now. Try again in a minute.");
});

test('a malformed POST body is "didn\'t catch that", not a server failure', { timeout: 30000 }, async t => {
  const { base, chats } = await startServer(t);
  const r = await fetch(`${base}/api/glance/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' });
  assert.equal(r.status, 200);
  assert.equal(await r.text(), "I didn't catch that.");
  assert.equal(chats.length, 0);
});

test('an oversized POST body is a plain-text 413', { timeout: 30000 }, async t => {
  const { base, chats } = await startServer(t);
  const r = await fetch(`${base}/api/glance/ask`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'a'.repeat(1100000) }) });
  assert.equal(r.status, 413);
  assert.match(r.headers.get('content-type'), /^text\/plain/);
  assert.equal(await r.text(), 'That was too long for me.');
  assert.equal(chats.length, 0);
});

// Follow-up threads: an ask within five minutes continues the same conversation.
const runsFor = async base => (await (await fetch(`${base}/api/runs?limit=50`)).json()).items;

test('a follow-up within the window shares the thread and sends the earlier turn to the model', { timeout: 30000 }, async t => {
  const { ask, chats, base } = await startServer(t, { reply: 'Sunny and warm.' });
  await ask('explain WAL mode');
  await ask('and why is that useful');
  assert.equal(chats.length, 2);
  const second = chats[1].messages.filter(m => m.role !== 'system').map(m => `${m.role}:${m.content}`);
  assert.deepEqual(second, ['user:explain WAL mode', 'assistant:Sunny and warm.', 'user:and why is that useful']);
  const chatRuns = (await runsFor(base)).filter(r => r.type === 'chat');
  assert.equal(chatRuns.length, 2);
  assert.equal(chatRuns[0].threadId, chatRuns[1].threadId);
  assert.match(chatRuns[0].threadId, /^t-[0-9a-f]{32}$/);
});

test('a time answer is a turn in the thread, so a follow-up has context', { timeout: 30000 }, async t => {
  const { ask, chats } = await startServer(t, { reply: 'Cooler.' });
  const time = await ask('what time is it');
  await ask('and what about tomorrow');
  const msgs = chats[0].messages.filter(m => m.role !== 'system');
  assert.equal(msgs[0].content, 'what time is it');
  assert.equal(msgs[1].content, time.body);
  assert.equal(msgs[2].content, 'and what about tomorrow');
});

test('"start over" begins a new thread without the old history', { timeout: 30000 }, async t => {
  const { ask, chats, base } = await startServer(t, { reply: 'Okay then.' });
  await ask('explain WAL mode');
  await ask('start over, explain journaling');
  const msgs = chats[1].messages.filter(m => m.role !== 'system');
  assert.deepEqual(msgs.map(m => m.content), ['explain journaling']);
  const ids = new Set((await runsFor(base)).filter(r => r.type === 'chat').map(r => r.threadId));
  assert.equal(ids.size, 2);
});

test('overlapping asks both answer and the thread records both turns in order', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-ask-'));
  const chats = [];
  const mock = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      if (req.url === '/api/tags') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ models: [{ name: 'test-model' }] })); }
      if (req.url === '/api/ps') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ models: [] })); }
      if (req.url !== '/api/chat') { res.writeHead(404); return res.end(); }
      const parsed = JSON.parse(body), last = parsed.messages.at(-1).content; chats.push(parsed);
      setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ message: { content: `Answer to ${last}.` } })); }, last === 'first question' ? 500 : 0);
    });
  });
  mock.listen(0, '127.0.0.1'); await once(mock, 'listening');
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: `http://127.0.0.1:${mock.address().port}`, MODEL: 'test-model', SELF_APP_ROOT: path.resolve(__dirname, '../app'), COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' } });
  t.after(async () => { if (child.exitCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; } mock.closeAllConnections(); await new Promise(r => mock.close(r)); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const base = await ready;
  const get = q => fetch(`${base}/api/glance/ask?q=${encodeURIComponent(q)}`).then(async r => ({ status: r.status, body: await r.text() }));
  const p1 = get('first question');
  await new Promise(r => setTimeout(r, 100));
  const p2 = get('second question');
  const [a, b] = await Promise.all([p1, p2]);
  assert.deepEqual([a.status, a.body], [200, 'Answer to first question.']);
  assert.deepEqual([b.status, b.body], [200, 'Answer to second question.']);
  const msgs = chats[1].messages.filter(m => m.role !== 'system').map(m => m.content);
  assert.deepEqual(msgs, ['first question', 'Answer to first question.', 'second question']);
  const runs = (await runsFor(base)).filter(r => r.type === 'chat');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].threadId, runs[1].threadId);
});

test('"start over" on its own resets the thread for the next ask', { timeout: 30000 }, async t => {
  const { ask, chats, base } = await startServer(t, { reply: 'Okay then.' });
  await ask('explain WAL mode');
  const r = await ask('start over');
  assert.equal(r.body, 'Okay. What is your question?');
  await ask('explain journaling');
  assert.deepEqual(chats[1].messages.filter(m => m.role !== 'system').map(m => m.content), ['explain journaling']);
  const ids = new Set((await runsFor(base)).filter(x => x.type === 'chat').map(x => x.threadId));
  assert.equal(ids.size, 2);
});

test('a stuck answer does not block the next ask past the queue wait', { timeout: 30000 }, async t => {
  const { ask, chats } = await startServer(t, { reply: 'Fine.', env: { LOCALAI_VOICE_QUEUE_WAIT_MS: '200' }, onChat: n => n === 1 });
  ask('first question').catch(() => {});
  // Wait for the first question to reach the model (and get stuck there) rather than a fixed time: on a busy machine
  // the second could otherwise arrive first and be the stuck one.
  for (let i = 0; i < 200 && chats.length < 1; i++) await new Promise(r => setTimeout(r, 25));
  assert.equal(chats.length, 1);
  const started = Date.now();
  const r = await ask('second question');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'Fine.');
  // Past the 200 ms queue wait, well inside the 8 s budget (which would hand off instead of answering).
  assert.ok(Date.now() - started < 7000);
  assert.deepEqual(chats[1].messages.filter(m => m.role !== 'system').map(m => m.content), ['second question']);
});

test('a failed ask leaves the thread intact for the next one', { timeout: 30000 }, async t => {
  const { ask, chats } = await startServer(t, { reply: 'Fine.', onChat: (n, res) => { if (n === 2) { res.writeHead(500); res.end('down'); return true; } } });
  await ask('first question');
  assert.equal((await ask('second question')).status, 503);
  assert.equal((await ask('third question')).status, 200);
  assert.deepEqual(chats[2].messages.filter(m => m.role !== 'system').map(m => m.content), ['first question', 'Fine.', 'third question']);
});

test('the five-minute window runs from the previous ask, not its answer', { timeout: 30000 }, async t => {
  const clock = path.join(os.tmpdir(), `localai-clock-${process.pid}-${Date.now()}`);
  const min = 60000, t0 = Date.now();
  fs.writeFileSync(clock, String(t0));
  t.after(() => fs.rmSync(clock, { force: true }));
  const { ask, chats } = await startServer(t, { reply: 'Fine.', env: { LOCALAI_TEST_NOW_FILE: clock }, onChat: n => { if (n === 1) fs.writeFileSync(clock, String(t0 + 4 * min)); } });
  await ask('first question');
  fs.writeFileSync(clock, String(t0 + 5.5 * min));
  await ask('second question');
  assert.deepEqual(chats[1].messages.filter(m => m.role !== 'system').map(m => m.content), ['second question']);
  fs.writeFileSync(clock, String(t0 + 6 * min));
  await ask('third question');
  assert.equal(chats[2].messages.filter(m => m.role !== 'system').length, 3);
});

const HANDOFF = "Still working on that \u2014 I'll send it to your phone.";
const readLog = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };
const delayed = ms => (n, res) => { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ message: { content: 'The slow answer. Second sentence.' } })); }, ms); return true; };

test('a slow answer is handed off to the phone and sent as one notification', { timeout: 30000 }, async t => {
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { ask } = await startServer(t, { env: { LOCALAI_VOICE_BUDGET_MS: '200', LOCALAI_NOTIFY_LOG: log }, onChat: delayed(700) });
  const started = Date.now();
  const r = await ask('tell me something interesting');
  assert.equal(r.status, 200);
  assert.equal(r.body, HANDOFF);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
  assert.deepEqual(readLog(log), []);
  const [n] = await waitFor(() => { const l = readLog(log); return l.length ? l : null; });
  await new Promise(r => setTimeout(r, 300));
  const all = readLog(log);
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.equal(n.kind, 'answer');
  assert.equal(n.title, 'Local AI answered');
  assert.equal(n.body, 'The slow answer. Second sentence.');
  assert.match(n.url, /^#run\/.+/);
  assert.equal(n.tag, 'answer:' + n.url.slice(5));
});

test('a slow answer is still recorded in the voice thread', { timeout: 30000 }, async t => {
  const { ask, chats } = await startServer(t, { env: { LOCALAI_VOICE_BUDGET_MS: '200' }, onChat: (n, res) => n === 1 ? delayed(500)(n, res) : false });
  assert.equal((await ask('first question')).body, HANDOFF);
  const r = await ask('and the second');
  assert.equal(r.status, 200);
  await waitFor(() => chats.length > 1);
  assert.deepEqual(chats[1].messages.filter(m => m.role !== 'system').map(m => m.content), ['first question', 'The slow answer. Second sentence.', 'and the second']);
});

test('a slow answer that fails sends a "couldn\'t answer" notification', { timeout: 30000 }, async t => {
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-f`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { ask } = await startServer(t, { env: { LOCALAI_VOICE_BUDGET_MS: '200', LOCALAI_NOTIFY_LOG: log }, onChat: (n, res) => { setTimeout(() => { res.writeHead(500); res.end('down'); }, 500); return true; } });
  assert.equal((await ask('tell me something')).body, HANDOFF);
  const [n] = await waitFor(() => { const l = readLog(log); return l.length ? l : null; });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(readLog(log).length, 1, JSON.stringify(readLog(log)));
  assert.equal(n.title, "Local AI couldn't answer");
  assert.equal(n.body, "Tap to see what went wrong.");
});

test('a fast answer sends no notification', { timeout: 30000 }, async t => {
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-q`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { ask } = await startServer(t, { reply: 'Quick one.', env: { LOCALAI_VOICE_BUDGET_MS: '2000', LOCALAI_NOTIFY_LOG: log } });
  assert.equal((await ask('tell me something')).body, 'Quick one.');
  await new Promise(r => setTimeout(r, 300));
  assert.deepEqual(readLog(log), []);
});

test('the budget includes time spent waiting behind an earlier ask', { timeout: 30000 }, async t => {
  const { ask } = await startServer(t, { env: { LOCALAI_VOICE_BUDGET_MS: '300', LOCALAI_VOICE_QUEUE_WAIT_MS: '5000' }, onChat: (n, res) => n === 1 ? delayed(1500)(n, res) : false });
  ask('first question');
  await new Promise(r => setTimeout(r, 100));
  const started = Date.now();
  const r = await ask('second question');
  assert.equal(r.body, HANDOFF);
  assert.ok(Date.now() - started < 1000);
});

test('two failed handoffs close together each send their own notification', { timeout: 30000 }, async t => {
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-two`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { ask } = await startServer(t, { env: { LOCALAI_VOICE_BUDGET_MS: '200', LOCALAI_NOTIFY_LOG: log }, onChat: (n, res) => { setTimeout(() => { res.writeHead(500); res.end('down'); }, 400); return true; } });
  assert.equal((await ask('first question')).body, HANDOFF);
  assert.equal((await ask('second question')).body, HANDOFF);
  await waitFor(() => { const l = readLog(log); return l.length >= 2 ? l : null; });
  await new Promise(r => setTimeout(r, 300));
  const all = readLog(log);
  assert.equal(all.length, 2, JSON.stringify(all));
  assert.notEqual(all[0].tag, all[1].tag);
});

// ---- weather and current facts (Task 4) ----
const hourly = (() => {
  const time = [];
  for (const day of ['2026-10-15', '2026-10-16']) for (let h = 0; h < 24; h++) time.push(`${day}T${String(h).padStart(2, '0')}:00`);
  return { time, temperature_2m: time.map(() => 15), weather_code: time.map(() => 0), precipitation_probability: time.map(() => 0) };
})();
const FORECAST = {
  current: { time: '2026-10-15T20:00', temperature_2m: 30, weather_code: 0, is_day: 1 },
  daily: { weather_code: [0, 0], temperature_2m_max: [34, 28.9], temperature_2m_min: [20, 16.1], precipitation_probability_max: [0, 0] },
  hourly
};
// One mock for Open-Meteo (forecast + geocoding), Nominatim (reverse) and SearXNG (search).
async function startWorld(t, { forecastStatus = 200, searxDelay = 0, reverseStatus = 200, geoStatus = 200 } = {}) {
  const seen = [];
  const results = [1, 2, 3, 4, 5].map(i => ({ title: `Result ${i}`, url: `https://www.espn.com/story/${i}`, content: `snippet-${i}` }));
  const srv = http.createServer((req, res) => {
    seen.push(req.url);
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url.startsWith('/v1/forecast')) return forecastStatus === 200 ? send(200, FORECAST) : send(forecastStatus, {});
    if (req.url.startsWith('/v1/search')) return geoStatus !== 200 ? send(geoStatus, {}) : send(200, /nowhere/i.test(req.url) ? {} : { results: [{ name: 'Phoenix', latitude: 33.45, longitude: -112.07, timezone: 'America/Phoenix' }] });
    if (req.url.startsWith('/reverse')) return reverseStatus === 200 ? send(200, { address: { city: 'Tempe' } }) : send(reverseStatus, {});
    if (req.url.startsWith('/search')) return setTimeout(() => send(200, { results }), searxDelay);
    send(404, {});
  });
  srv.listen(0, '127.0.0.1'); await once(srv, 'listening');
  t.after(async () => { srv.closeAllConnections(); await new Promise(r => srv.close(r)); });
  const u = `http://127.0.0.1:${srv.address().port}`;
  return { seen, env: { OPEN_METEO_URL: u, OPEN_METEO_GEO_URL: u, REVERSE_GEO_URL: u, SEARXNG_URL: u } };
}

test('weather with lat/lon names the reverse-geocoded place', { timeout: 30000 }, async t => {
  const w = await startWorld(t);
  const { ask, chats } = await startServer(t, { env: w.env });
  const r = await ask("what's the weather tomorrow", '&lat=33.4&lon=-111.9');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'Tomorrow in Tempe: sunny, high of 84, low of 61, no rain expected.');
  assert.equal(chats.length, 0);
});

test('weather says "here" when the place name cannot be found, and still answers', { timeout: 30000 }, async t => {
  const w = await startWorld(t, { reverseStatus: 500 });
  const { ask } = await startServer(t, { env: w.env });
  const r = await ask("what's the weather tomorrow", '&lat=33.4&lon=-111.9');
  assert.equal(r.body, 'Tomorrow here: sunny, high of 84, low of 61, no rain expected.');
});

test('weather with no location and no home asks to set the home location', { timeout: 30000 }, async t => {
  const w = await startWorld(t);
  const { ask } = await startServer(t, { env: w.env });
  const r = await ask("what's the weather");
  assert.equal(r.status, 200);
  assert.equal(r.body, "Set your home location on Local AI's Health page.");
});

test('the home location is geocoded, stored, and used for weather', { timeout: 30000 }, async t => {
  const w = await startWorld(t);
  const { ask, base } = await startServer(t, { env: w.env });
  assert.deepEqual(await (await fetch(`${base}/api/voice/home`)).json(), {});
  const bad = await fetch(`${base}/api/voice/home`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ place: 'nowhere' }) });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, "Couldn't find that place.");
  const ok = await fetch(`${base}/api/voice/home`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ place: 'Phoenix, AZ' }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { place: 'Phoenix', lat: 33.45, lon: -112.07, timeZone: 'America/Phoenix' });
  assert.deepEqual(await (await fetch(`${base}/api/voice/home`)).json(), { place: 'Phoenix', lat: 33.45, lon: -112.07, timeZone: 'America/Phoenix' });
  const r = await ask("what's the weather like right now");
  assert.equal(r.body, 'Right now in Phoenix: 86 degrees and sunny.');
  assert.ok(w.seen.some(u => /timezone=America%2FPhoenix/.test(u)));
});

test('Open-Meteo failing is a spoken sentence', { timeout: 30000 }, async t => {
  const w = await startWorld(t, { forecastStatus: 500 });
  const { ask } = await startServer(t, { env: w.env });
  const r = await ask("what's the weather tomorrow", '&lat=33.4&lon=-111.9');
  assert.equal(r.status, 200);
  assert.equal(r.body, "I couldn't get the weather right now.");
});

test('current facts pass three snippets to the model and the answer names the source', { timeout: 30000 }, async t => {
  const w = await startWorld(t);
  const { ask, chats } = await startServer(t, { env: w.env, reply: 'The Suns won 112 to 104.' });
  const r = await ask('who won the game last night');
  assert.equal(r.status, 200);
  assert.match(r.body, /^According to espn\.com, /);
  assert.doesNotMatch(r.body, /www\.|https?:/);
  const system = chats.at(-1).messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  for (const i of [1, 2, 3]) assert.ok(system.includes(`snippet-${i}`), `snippet ${i}`);
  assert.ok(!system.includes('snippet-4'));
});

test('a slow SearXNG is cut off at 3 seconds with a spoken sentence', { timeout: 30000 }, async t => {
  const w = await startWorld(t, { searxDelay: 5000 });
  const { ask, chats } = await startServer(t, { env: w.env });
  const started = Date.now();
  const r = await ask('who won the game last night');
  assert.ok(Date.now() - started < 3500, `took ${Date.now() - started}ms`);
  assert.equal(r.status, 200);
  assert.equal(r.body, "I couldn't look that up right now.");
  assert.equal(chats.length, 0);
});

test('"and tomorrow?" after a weather answer reuses that location', { timeout: 30000 }, async t => {
  const w = await startWorld(t);
  const { ask, chats } = await startServer(t, { env: w.env });
  assert.equal((await ask("what's the weather", '&lat=33.4&lon=-111.9')).body, 'Right now in Tempe: 86 degrees and sunny.');
  assert.equal((await ask('and tomorrow?')).body, 'Tomorrow in Tempe: sunny, high of 84, low of 61, no rain expected.');
  assert.equal((await ask('what about tonight?')).body, 'Tonight in Tempe: clear, low of 59, no rain expected.');
  assert.match((await ask('today?')).body, /^Today in Tempe: /);
  assert.equal(chats.length, 0);
  assert.equal(w.seen.filter(u => u.startsWith('/reverse')).length, 1);
});

test('"and tomorrow?" with no earlier weather answer goes to the model', { timeout: 30000 }, async t => {
  const w = await startWorld(t);
  const { ask, chats } = await startServer(t, { env: w.env, reply: 'Hm.' });
  await ask('explain WAL mode');
  assert.equal((await ask('and tomorrow?')).body, 'Hm.');
  assert.equal(chats.length, 2);
});

test('M5: a place-lookup outage is a 503 with its own message, not "couldn\'t find"', { timeout: 30000 }, async t => {
  const w = await startWorld(t, { geoStatus: 500 });
  const { base } = await startServer(t, { env: w.env });
  const r = await fetch(`${base}/api/voice/home`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ place: 'Phoenix' }) });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, "Couldn't reach the place lookup. Try again in a minute.");
  assert.deepEqual(await (await fetch(`${base}/api/voice/home`)).json(), {});
});

test('I1/I2 end to end: a clear night says clear, and tonight is the overnight window', { timeout: 30000 }, async t => {
  const w = await startWorld(t);
  const { ask } = await startServer(t, { env: w.env });
  assert.equal((await ask('weather tonight', '&lat=33.4&lon=-111.9')).body, 'Tonight in Tempe: clear, low of 59, no rain expected.');
});

// Voice actions: start work and reply at once; approvals, applies and deploys stay on the phone.
const REFUSAL = "That needs your phone — I've put it in Needs you.";

// A ComfyUI that lists one checkpoint and records what reaches /prompt: it fails the prompt (so nothing waits on a
// GPU), or with promptStatus 200 queues it and reports one finished image.
async function startComfy(t, { promptStatus = 500 } = {}) {
  const prompts = [];
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c);
    req.on('end', () => {
      const send = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.url === '/object_info/CheckpointLoaderSimple') return send(200, { CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sdxl-test.safetensors']] } } } });
      if (req.url === '/queue') return send(200, { queue_running: [], queue_pending: [] });
      if (req.url === '/prompt') { prompts.push(body); return promptStatus === 200 ? send(200, { prompt_id: `p${prompts.length}` }) : send(promptStatus, { error: 'test comfy' }); }
      // A queued prompt finishes at once with one image.
      const done = req.url.match(/^\/history\/(p\d+)$/);
      if (done) return send(200, { [done[1]]: { status: { status_str: 'success' }, outputs: { 9: { images: [{ filename: `${done[1]}.png`, subfolder: '', type: 'output' }] } } } });
      send(404, {});
    });
  });
  srv.listen(0, '127.0.0.1'); await once(srv, 'listening');
  t.after(async () => { srv.closeAllConnections(); await new Promise(r => srv.close(r)); });
  return { prompts, url: `http://127.0.0.1:${srv.address().port}` };
}

test('"make an image of a red fox" starts the image and replies at once', { timeout: 30000 }, async t => {
  const comfy = await startComfy(t);
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-img`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { post: ask, base } = await startServer(t, { env: { COMFY_URL: comfy.url, LOCALAI_NOTIFY_LOG: log } });
  const started = Date.now();
  const r = await ask('make an image of a red fox');
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
  assert.equal(r.status, 200);
  assert.equal(r.body, "Started an image of a red fox. I'll notify you when it's ready.");
  await waitFor(() => comfy.prompts.some(p => p.includes('a red fox')));
  const runs = await runsFor(base);
  const image = runs.find(x => x.type === 'image');
  assert.ok(image, JSON.stringify(runs.map(x => x.type)));
  assert.equal(image.input.prompt, 'a red fox');
  // The image failed in the mock: one notification from the voice ask, not the generic "Failed" too.
  const [n] = await waitFor(() => { const l = readLog(log); return l.length ? l : null; });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(readLog(log).length, 1, JSON.stringify(readLog(log)));
  assert.equal(n.title, "Couldn't make the image");
  assert.match(n.url, /^#run\/.+/);
});

test('an image with no subject asks what to draw, and starts nothing', { timeout: 30000 }, async t => {
  const comfy = await startComfy(t);
  const { post: ask, base } = await startServer(t, { env: { COMFY_URL: comfy.url } });
  const r = await ask('make an image');
  assert.equal(r.body, 'What should the image show?');
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await runsFor(base)).filter(x => x.type === 'image').length, 0);
});

test('"start a mission to compare NAS drives" starts a mission run with that goal', { timeout: 30000 }, async t => {
  const { post: ask, base } = await startServer(t);
  const started = Date.now();
  const r = await ask('start a mission to compare NAS drives');
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
  assert.equal(r.status, 200);
  assert.equal(r.body, 'Started a mission: compare NAS drives.');
  const runs = await runsFor(base);
  const mission = runs.find(x => x.type === 'agent');
  assert.ok(mission, JSON.stringify(runs.map(x => x.type)));
  assert.equal(mission.input.goal, 'compare NAS drives');
});

test('"research the best NAS for Plex" replies at once and sends the answer as one notification', { timeout: 30000 }, async t => {
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-res`);
  t.after(() => fs.rmSync(log, { force: true }));
  const w = await startWorld(t);
  const { post: ask, chats } = await startServer(t, { env: { ...w.env, LOCALAI_NOTIFY_LOG: log }, onChat: delayed(600) });
  const started = Date.now();
  const r = await ask('research the best NAS for Plex');
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
  assert.equal(r.body, "Researching the best NAS for Plex. I'll send you the answer.");
  assert.deepEqual(readLog(log), []);
  const [n] = await waitFor(() => { const l = readLog(log); return l.length ? l : null; });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(readLog(log).length, 1, JSON.stringify(readLog(log)));
  assert.equal(n.kind, 'answer');
  assert.equal(n.title, 'Research ready');
  assert.equal(n.body, 'The slow answer. Second sentence.');
  assert.match(n.url, /^#run\/.+/);
  const asked = chats.at(-1).messages.filter(m => m.role === 'user').map(m => m.content);
  assert.deepEqual(asked, ['the best NAS for Plex']);
  assert.ok(w.seen.some(u => u.startsWith('/search') && /NAS/.test(decodeURIComponent(u))), JSON.stringify(w.seen));
});

test('research that cannot search sends a "couldn\'t finish" notification', { timeout: 30000 }, async t => {
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-resf`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { post: ask } = await startServer(t, { env: { LOCALAI_NOTIFY_LOG: log } });
  assert.equal((await ask('research solar panels')).body, "Researching solar panels. I'll send you the answer.");
  const [n] = await waitFor(() => { const l = readLog(log); return l.length ? l : null; });
  await new Promise(r => setTimeout(r, 300));
  assert.equal(readLog(log).length, 1, JSON.stringify(readLog(log)));
  assert.equal(n.title, "Couldn't finish the research");
  assert.equal(n.body, 'Tap to see what went wrong.');
});

const GET_ACTION = 'Use the Ask Local AI shortcut to start that.';

// Any web page can make the owner's browser load a GET, and the cross-site guard only covers POST and the other
// mutating methods, so a GET never starts work.
test('a GET cannot start an image, a mission or research, and says to use the shortcut', { timeout: 30000 }, async t => {
  const comfy = await startComfy(t);
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-get`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { ask, base, chats } = await startServer(t, { env: { COMFY_URL: comfy.url, LOCALAI_NOTIFY_LOG: log } });
  for (const q of ['make an image of a fox', 'start a mission to compare NAS drives', 'research the best NAS for Plex']) {
    const r = await ask(q);
    assert.equal(r.status, 200, q);
    assert.match(r.type, /^text\/plain/, q);
    assert.equal(r.body, GET_ACTION, q);
  }
  await new Promise(r => setTimeout(r, 500));
  assert.deepEqual(comfy.prompts, []);
  assert.equal(chats.length, 0);
  assert.deepEqual((await runsFor(base)).map(x => x.type), []);
  assert.deepEqual(readLog(log), []);
});

test('a cross-site POST to the ask is refused, and the shortcut\'s POST with no Origin starts work', { timeout: 30000 }, async t => {
  const { post, base } = await startServer(t);
  for (const headers of [{ Origin: 'https://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null' }]) {
    const r = await post('start a mission to compare NAS drives', headers);
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.deepEqual((await runsFor(base)).map(x => x.type), []);
  const ok = await post('start a mission to compare NAS drives');
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'Started a mission: compare NAS drives.');
  assert.ok((await runsFor(base)).some(x => x.type === 'agent'));
});

// A web page can still make the owner's browser GET a plain question; that would use the model and could push a
// notification, so a GET the browser marks cross-site is refused too. Shortcuts send no Sec-Fetch-Site.
test('a cross-site GET to the ask is refused before anything runs; a plain GET still answers', { timeout: 30000 }, async t => {
  const { base, chats } = await startServer(t);
  for (const headers of [{ 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'https://evil.example' }]) {
    const r = await fetch(`${base}/api/glance/ask?q=${encodeURIComponent('why is the sky blue?')}`, { headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
  }
  assert.equal(chats.length, 0);
  assert.deepEqual((await runsFor(base)).map(x => x.type), []);
  const ok = await fetch(`${base}/api/glance/ask?q=${encodeURIComponent('what time is it?')}`);
  assert.equal(ok.status, 200);
});

test('a voice image that finishes sends one "Your image is ready" and its run stays a voice run', { timeout: 30000 }, async t => {
  const comfy = await startComfy(t, { promptStatus: 200 });
  const log = path.join(os.tmpdir(), `localai-notify-${process.pid}-${Date.now()}-imgok`);
  t.after(() => fs.rmSync(log, { force: true }));
  const { post, base } = await startServer(t, { env: { COMFY_URL: comfy.url, LOCALAI_NOTIFY_LOG: log } });
  assert.equal((await post('make an image of a fox')).body, "Started an image of a fox. I'll notify you when it's ready.");
  const [n] = await waitFor(() => { const l = readLog(log); return l.length ? l : null; }, 10000);
  await new Promise(r => setTimeout(r, 300));
  const all = readLog(log);
  assert.equal(all.length, 1, JSON.stringify(all));
  assert.equal(n.title, 'Your image is ready');
  assert.equal(n.body, 'a fox');
  const image = (await runsFor(base)).find(x => x.type === 'image');
  assert.equal(image.status, 'completed');
  assert.ok(image.events.some(e => /1 of 1 image done/.test(e.detail)), JSON.stringify(image.events));
  // The generic Done/Failed stay quiet only while meta.voice survives progress and completion (app/notify.js runEvent).
  assert.equal(image.meta.voice, true, JSON.stringify(image.meta));
  assert.equal(image.meta.checkpoint, 'sdxl-test.safetensors');
});

test('Review Focus 5: approvals, applies, deploys and PowerShell are refused and nothing is called', { timeout: 30000 }, async t => {
  const stamp = '2026-10-15T00:00:00Z';
  const { ask, base, chats } = await startServer(t, { seed: s => s.put('approvals', { id: 'appr-1', title: 'Fix the login bug', detail: '', risk: 'high', status: 'pending', createdAt: stamp, updatedAt: stamp, meta: {} }, 0) });
  for (const q of ['approve the login fix', 'deploy it', 'apply the change', 'run powershell get-process', 'please delete the old runs']) {
    const r = await ask(q);
    assert.equal(r.status, 200, q);
    assert.equal(r.body, REFUSAL, q);
  }
  assert.equal(chats.length, 0);
  const approvals = (await (await fetch(`${base}/api/approvals`)).json()).items;
  assert.equal(approvals.find(a => a.id === 'appr-1').status, 'pending');
  assert.deepEqual((await runsFor(base)).map(x => x.type), []);
});

// docs/APPLE-WATCH.md "What you can say": every example classifies to the intent its row names, so the doc and the
// router can't drift apart.
test('every example in the Apple Watch doc classifies to its listed intent', () => {
  const { classify } = require('../app/voice');
  const doc = fs.readFileSync(path.resolve(__dirname, '../docs/APPLE-WATCH.md'), 'utf8');
  const section = doc.split(/^## What you can say\s*$/m)[1];
  assert.ok(section, 'the doc has a "What you can say" section');
  const rows = section.split(/^## /m)[0].split('\n').filter(l => /^\|\s*`/.test(l));
  const intents = new Set();
  let examples = 0;
  for (const row of rows) {
    const [intentCell, exampleCell] = row.split('|').slice(1).map(c => c.trim());
    const [intent, action] = intentCell.match(/`([a-z]+)`/g).map(s => s.slice(1, -1));
    intents.add(intent);
    const said = [...exampleCell.matchAll(/"([^"]+)"/g)].map(m => m[1]);
    assert.ok(said.length, `row ${intent} has examples`);
    for (const s of said) {
      const r = classify(s);
      assert.equal(r.intent, intent, s);
      if (action) assert.equal(r.action, action, s);
      examples++;
    }
  }
  for (const i of ['needs', 'health', 'time', 'weather', 'current', 'action', 'refuse', 'chat']) assert.ok(intents.has(i), `the table covers ${i}`);
  assert.ok(examples >= 16, `${examples} examples`);
});

// Past work by voice: "what did I…" is a history run on this PC, spoken in two sentences without the [n] marks; nothing
// in the journal is the fixed answer, with no model call.
test('"what did I ask about…" is answered from the journal, spoken without citation marks', { timeout: 30000 }, async t => {
  const { post, chats, base } = await startServer(t, { reply: 'You asked which filament suits a bracket [1]. PETG was the answer [1]. A third sentence.', env: { LOCALAI_PI_HUB_URL: 'off' } });
  assert.equal((await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'Which filament for a shelf bracket?' }] }) })).status, 200);
  const before = chats.length;
  const r = await post('what did I ask about the bracket');
  assert.equal(r.status, 200);
  assert.equal(r.body, 'You asked which filament suits a bracket. PETG was the answer.');
  assert.equal(chats.length, before + 1);
  assert.match(chats.at(-1).messages[0].content, /Answer only from the numbered entries/);
  assert.equal(chats.at(-1).tools, undefined);
  const none = await post('when did I buy a zeppelin');
  assert.equal(none.body, "I don't have anything about that.");
  assert.equal(chats.length, before + 1, 'nothing found: no model call');
  const { items } = await (await fetch(`${base}/api/runs?limit=50`)).json();
  const history = items.filter(i => i.meta?.mode === 'history');
  assert.equal(history.length, 2);
  assert.ok(history.every(i => i.type === 'prompt' && i.meta.voice === true));
});
});

// ==== glance.test.cjs ====
_describe("glance.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { healthSummary, needsYouSummary } = require('../app/glance');

const svc = (label, state, required = true) => ({ label, state, required });
const all = ['Intelligence', 'Image generation', 'Automation engine', 'Conversation compatibility', 'Web research'];

test('health: all up names the version and count, and ignores optional companions', () => {
  const h = healthSummary({ version: '2.0.258', services: [...all.map(l => svc(l, 'HEALTHY')), svc('Companion home', 'DOWN', false)] });
  assert.equal(h.ok, true);
  assert.equal(h.speech, 'Local AI 2.0.258 is running and all 5 core services are up.');
});

test('health: names what is down', () => {
  const one = healthSummary({ services: all.map(l => svc(l, l === 'Image generation' ? 'DOWN' : 'HEALTHY')) });
  assert.equal(one.speech, 'Image generation is down. Everything else is up.');
  const two = healthSummary({ services: all.map(l => svc(l, /Image|Web/.test(l) ? 'DOWN' : 'HEALTHY')) });
  assert.equal(two.speech, 'Image generation and Web research are down. Everything else is up.');
  const none = healthSummary({ services: all.map(l => svc(l, 'DOWN')) });
  assert.equal(none.speech, 'Local AI is running, but none of its core services are answering.');
  assert.equal(healthSummary({}).speech, 'Local AI is running, but its services could not be checked.');
});

test('needs you: lists what waits on the owner, then failures, progress and health', () => {
  const health = healthSummary({ services: all.map(l => svc(l, l === 'Image generation' ? 'DOWN' : 'HEALTHY')) });
  const n = needsYouSummary({ approvals: 1, changes: 11, findings: 2, failedToday: 1, running: 2 }, health);
  assert.equal(n.count, 14);
  assert.equal(n.speech, 'Needs you: 1 approval, 11 unfinished change requests and 2 Claude findings to decide. 1 run failed today. 2 runs are in progress. Image generation is down. Everything else is up.');
});

test('needs you: failures that need you are counted like Home counts them', () => {
  const n = needsYouSummary({ approvals: 1, failed: 2 });
  assert.equal(n.count, 3);
  assert.deepEqual(n.items.map(i => i.kind), ['approvals', 'failed']);
  assert.equal(n.speech, 'Needs you: 1 approval and 2 failed runs.');
});

test('needs you: nothing pending says so, and a healthy appliance adds nothing', () => {
  const n = needsYouSummary({}, healthSummary({ services: all.map(l => svc(l, 'HEALTHY')) }));
  assert.equal(n.count, 0);
  assert.equal(n.speech, 'Nothing needs you right now.');
});
});
