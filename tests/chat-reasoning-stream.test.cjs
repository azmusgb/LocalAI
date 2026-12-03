'use strict';

// Reasoning-model streaming & inference diagnostics tests (Phase 2 Sections 5 & 8).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { Storage } = require('../app/storage');
const { RunLedger } = require('../app/run-ledger');
const modelRouter = require('../app/model-router');
const { createCoordinator } = require('../app/model-coordinator');
const { fitMessages } = require('../app/text-context');
const { createChat } = require('../app/server/chat');
const { createRuns } = require('../app/server/runs');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function ndjsonStream(chunks, { signal } = {}) {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({
    async start(controller) {
      const onAbort = () => { try { controller.error(signal.reason || new Error('aborted')); } catch {} };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        for (const c of chunks) {
          if (signal?.aborted) return;
          if (c.delayMs) await sleep(c.delayMs);
          if (signal?.aborted) return;
          const line = typeof c.raw === 'string' ? c.raw : JSON.stringify(c) + '\n';
          controller.enqueue(enc.encode(line));
        }
        if (!signal?.aborted) controller.close();
      } catch (e) {
        try { controller.error(e); } catch {}
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    }
  }), { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
}

function parseSse(text) {
  const events = [];
  for (const block of text.split('\n\n')) {
    const ev = /^event:\s*(.+)$/m.exec(block)?.[1];
    const dm = /^data:\s*(.+)$/m.exec(block)?.[1];
    if (!ev || !dm) continue;
    events.push({ event: ev.trim(), data: JSON.parse(dm) });
  }
  return events;
}

async function setup(t, { localHandler, idleMs = 250, totalMs = 2000, heartbeatMs = 60, thinkingSettings = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-reason-'));
  const storage = new Storage({ dataDir: dir });
  const runLedger = new RunLedger({ storage });
  const requests = [];
  const tracked = [];
  const coordinator = createCoordinator({
    modelRouter,
    routingSetting: () => ({ cloud: false }),
    localModel: 'qwen3.5:4b-q4_K_M',
    env: {},
    cloudModels: { keys: () => ({}), parked: () => ({}), chat: async () => null }
  });
  const modelFetch = async (url, opts = {}) => {
    const parsed = opts.body ? JSON.parse(opts.body) : {};
    requests.push(parsed);
    return localHandler(parsed, opts.signal);
  };
  const sanitizeMessages = list => (Array.isArray(list) ? list : [])
    .filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string')
    .map(m => ({ role: m.role, content: m.content }));
  const { createChatExecution } = createRuns({
    MODEL: 'qwen3.5:4b-q4_K_M',
    cleanRunId: v => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(v) ? v : null),
    projectStore: () => [],
    runLedger,
    sanitizeMessages,
    titleFromText: (s, d) => String(s || d).slice(0, 60)
  });
  const json = (res, code, body) => { if (res.destroyed || res.headersSent) return; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const readBody = req => new Promise((resolve, reject) => { let raw = ''; req.on('data', c => raw += c); req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch (e) { reject(e); } }); });
  const activeRunControllers = new Map();
  const chat = createChat({
    ANSWER_RESERVE: 1024,
    CHAT_MODEL_TIMEOUT_MS: idleMs,
    CHAT_TOTAL_TIMEOUT_MS: totalMs,
    REASONING_HEARTBEAT_MS: heartbeatMs,
    THINKING_SETTINGS: thinkingSettings,
    MODEL: 'qwen3.5:4b-q4_K_M',
    OLLAMA_URL: 'http://ollama.test',
    coordinator,
    TEXT_KEEP_ALIVE: '30m',
    TEXT_NUM_CTX: 8192,
    aboutApplianceBlock: () => '',
    accessAddresses: () => [],
    activeRunControllers,
    capabilityPrompt: () => '',
    createChatExecution,
    fitMessages,
    getCapabilitiesSnapshot: async () => ({}),
    isAboutLocalAi: () => false,
    json,
    keepLongAnswer: () => {},
    modelFetch,
    modelFetchWithTimeout: (url, opts) => modelFetch(url, opts),
    projectNotes: () => [],
    projectStore: () => [],
    readBody,
    recordActivity: () => {},
    recordTurnArtifact: () => null,
    runLedger,
    sanitizeMessages,
    searxSearch: async () => [],
    selfChange: { isSelfChange: () => false },
    storageError: (res, e, code) => json(res, code, { error: e.message }),
    trackModelUsage: m => { tracked.push(['acquire', m]); return () => tracked.push(['release', m]); },
    voiceFacts: () => '',
    voiceTimeZone: () => 'UTC',
    factSuggestions: { afterChat: () => {} }
  });
  const server = http.createServer((req, res) => (req.url === '/api/chat' ? chat.apiChat(req, res, 'host') : chat.apiChatStream(req, res, 'host')));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { base, requests, runLedger, activeRunControllers, tracked };
}

test('thinking enabled: reasoning chunks prevent false stall, do not leak chain-of-thought, emit status, and capture metrics', async t => {
  const env = await setup(t, {
    idleMs: 180,
    totalMs: 2500,
    heartbeatMs: 70,
    localHandler: (req, signal) => ndjsonStream([
      { delayMs: 90, message: { role: 'assistant', thinking: 'INTERNAL_SECRET_STEP_1' } },
      { delayMs: 90, message: { role: 'assistant', thinking: 'INTERNAL_SECRET_STEP_2' } },
      { delayMs: 90, message: { role: 'assistant', thinking: 'INTERNAL_SECRET_STEP_3' } },
      { delayMs: 40, message: { role: 'assistant', content: 'Visible ' } },
      { delayMs: 20, message: { role: 'assistant', content: 'answer.' } },
      { done: true, load_duration: 1500000000, prompt_eval_count: 120, prompt_eval_duration: 400000000, eval_count: 40, eval_duration: 1000000000, total_duration: 2900000000 }
    ], { signal })
  });

  const res = await fetch(`${env.base}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Explain X' }], think: true })
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  const events = parseSse(raw);

  assert.equal(env.requests[0].think, true);
  assert.ok(events.some(e => e.event === 'status' && e.data.phase === 'reasoning'));
  assert.ok(events.some(e => e.event === 'status' && e.data.phase === 'answering'));
  const tokens = events.filter(e => e.event === 'token').map(e => e.data.text).join('');
  assert.equal(tokens, 'Visible answer.');
  assert.doesNotMatch(raw, /INTERNAL_SECRET_STEP/);

  const done = events.find(e => e.event === 'done');
  assert.ok(done?.data?.metrics);
  assert.equal(done.data.metrics.loadMs, 1500);
  assert.equal(done.data.metrics.promptTokens, 120);
  assert.equal(done.data.metrics.outputTokens, 40);
  assert.equal(done.data.metrics.tokensPerSec, 40);

  const run = env.runLedger.list({ all: true })[0];
  assert.equal(run.status, 'completed');
  assert.equal(run.meta.reasoned, true);
  assert.equal(run.meta.metrics.tokensPerSec, 40);
  assert.deepEqual(env.tracked, [['acquire', 'qwen3.5:4b-q4_K_M'], ['release', 'qwen3.5:4b-q4_K_M']]);
});

test('thinking disabled & model-specific settings: forwards think:false and preserves non-thinking stream', async t => {
  const env = await setup(t, {
    thinkingSettings: { 'qwen3.5:4b-q4_K_M': false },
    localHandler: (req, signal) => ndjsonStream([
      { message: { role: 'assistant', content: 'Fast reply' } },
      { done: true, eval_count: 10, eval_duration: 0 } // zero duration -> tokensPerSec null, not Infinity
    ], { signal })
  });

  const res = await fetch(`${env.base}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] })
  });
  const events = parseSse(await res.text());
  assert.equal(env.requests[0].think, false);
  assert.equal(events.filter(e => e.event === 'status').length, 0);
  assert.equal(events.find(e => e.event === 'done').data.metrics.tokensPerSec, null);
});

test('malformed and empty chunks do not crash or mask a genuine stall', async t => {
  const env = await setup(t, {
    idleMs: 180,
    totalMs: 2000,
    localHandler: (req, signal) => ndjsonStream([
      { delayMs: 60, raw: 'not-json\n' },
      { delayMs: 60, raw: '{"message":{}}\n' },
      { delayMs: 60, raw: '\n' },
      { delayMs: 120, message: { role: 'assistant', content: 'Too late' } }
    ], { signal })
  });

  const res = await fetch(`${env.base}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Test noise' }] })
  });
  const events = parseSse(await res.text());
  const err = events.find(e => e.event === 'error');
  assert.ok(err, 'noise-only chunks must not keep idle timer alive');
  assert.equal(err.data.stalled, true);
});

test('bounded overall request timeout stops unbounded reasoning cleanly', async t => {
  const env = await setup(t, {
    idleMs: 250,
    totalMs: 320,
    heartbeatMs: 50,
    localHandler: (req, signal) => ndjsonStream(
      Array.from({ length: 12 }, (_, i) => ({ delayMs: 60, message: { role: 'assistant', thinking: `step ${i}` } })),
      { signal }
    )
  });

  const res = await fetch(`${env.base}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Loop forever' }], think: true })
  });
  const events = parseSse(await res.text());
  const err = events.find(e => e.event === 'error');
  assert.ok(err, 'overall timeout should terminate unbounded reasoning');
  assert.equal(err.data.timedOut, true);
  assert.equal(env.runLedger.list({ all: true })[0].status, 'failed');
});

test('cancellation during reasoning aborts upstream immediately and records cancelled', async t => {
  let aborted = false;
  const env = await setup(t, {
    idleMs: 500,
    totalMs: 3000,
    heartbeatMs: 40,
    localHandler: (req, signal) => {
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      return ndjsonStream(
        Array.from({ length: 20 }, (_, i) => ({ delayMs: 50, message: { role: 'assistant', thinking: `think ${i}` } })),
        { signal }
      );
    }
  });

  const ac = new AbortController();
  const reqP = fetch(`${env.base}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Cancel me' }], think: true }),
    signal: ac.signal
  }).then(async r => {
    const reader = r.body.getReader();
    await reader.read(); // meta
    await reader.read(); // status: reasoning
    ac.abort();
  }).catch(() => {});

  await reqP;
  await sleep(80);
  assert.equal(aborted, true);
  assert.equal(env.runLedger.list({ all: true })[0].status, 'cancelled');
  assert.equal(env.tracked.at(-1)[0], 'release');
});

test('GPU wait longer than idleMs does not trigger premature stall and still enforces total timeout', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-gpu-wait-'));
  const storage = new Storage({ dataDir: dir });
  const runLedger = new RunLedger({ storage });
  const coordinator = createCoordinator({
    modelRouter,
    routingSetting: () => ({ cloud: false }),
    localModel: 'qwen3.5:4b-q4_K_M',
    env: {},
    cloudModels: { keys: () => ({}), parked: () => ({}), chat: async () => null }
  });
  const modelFetch = async (_u, opts) => ndjsonStream([
    { message: { role: 'assistant', content: 'After GPU' } },
    { done: true, eval_count: 2, eval_duration: 1000000 }
  ], { signal: opts.signal });
  const sanitizeMessages = list => (Array.isArray(list) ? list : []).map(m => ({ role: m.role, content: m.content }));
  const { createChatExecution } = createRuns({ MODEL: 'qwen3.5:4b-q4_K_M', cleanRunId: () => null, projectStore: () => [], runLedger, sanitizeMessages, titleFromText: s => s });
  const json = (res, code, body) => { if (!res.destroyed && !res.headersSent) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); } };
  const readBody = req => new Promise((resolve, reject) => { let raw = ''; req.on('data', c => raw += c); req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch (e) { reject(e); } }); });
  let tracked = 0;
  const chat = createChat({
    ANSWER_RESERVE: 512,
    CHAT_MODEL_TIMEOUT_MS: 80,
    CHAT_TOTAL_TIMEOUT_MS: 450,
    REASONING_HEARTBEAT_MS: 50,
    THINKING_SETTINGS: null,
    MODEL: 'qwen3.5:4b-q4_K_M',
    OLLAMA_URL: 'http://ollama.test',
    coordinator,
    TEXT_KEEP_ALIVE: '30m',
    TEXT_NUM_CTX: 8192,
    aboutApplianceBlock: () => '',
    accessAddresses: () => [],
    activeRunControllers: new Map(),
    capabilityPrompt: () => '',
    createChatExecution,
    fitMessages,
    getCapabilitiesSnapshot: async () => ({}),
    isAboutLocalAi: () => false,
    json,
    keepLongAnswer: () => {},
    modelFetch,
    modelFetchWithTimeout: (u, o) => modelFetch(u, o),
    projectNotes: () => [],
    projectStore: () => [],
    readBody,
    recordActivity: () => {},
    recordTurnArtifact: () => null,
    runLedger,
    sanitizeMessages,
    searxSearch: async () => [],
    selfChange: { isSelfChange: () => false },
    storageError: (res, e, code) => json(res, code, { error: e.message }),
    trackModelUsage: () => { tracked++; return () => { tracked--; }; },
    waitForGpu: async ({ signal }) => {
      await sleep(160);
      signal?.throwIfAborted?.();
    },
    voiceFacts: () => '',
    voiceTimeZone: () => 'UTC',
    factSuggestions: { afterChat: () => {} }
  });
  const server = http.createServer((req, res) => chat.apiChatStream(req, res, 'host'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise(r => server.close(r)); storage.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const res = await fetch(`${base}/api/chat/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Wait for ComfyUI' }] })
  });
  assert.equal(res.status, 200);
  const events = parseSse(await res.text());
  assert.equal(events.filter(e => e.event === 'token').map(e => e.data.text).join(''), 'After GPU');
  assert.equal(tracked, 0);
});
