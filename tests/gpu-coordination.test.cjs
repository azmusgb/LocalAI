'use strict';

// GPU coordination and ComfyUI safe resident-model unloading tests (Phase 2 Sections 6 & 7).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { RunLedger } = require('../app/run-ledger');
const { unloadResidentModels, createModelUsageTracker } = require('../app/text-context');
const { createImages } = require('../app/server/images');
const imageEngines = require('../app/image-engines');

function mockRes() {
  return {
    statusCode: 0,
    body: null,
    json(code, payload) { this.statusCode = code; this.body = payload; }
  };
}

function makeImagesHarness(t, { psModels = [], unloadFailFor = new Set(), psFail = false, tracker, externalBusy = null, exclusiveGpu = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-coord-'));
  const storage = new Storage({ dataDir: dir });
  const runLedger = new RunLedger({ storage });
  t.after(() => { storage.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const ollamaUnloads = [];
  let comfyPromptCalls = 0;
  const fetchWithTimeout = async (url, opts = {}) => {
    if (url.endsWith('/api/ps')) {
      if (psFail) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ models: psModels.map(name => ({ name, model: name })) }) };
    }
    if (url.endsWith('/api/generate')) {
      const body = JSON.parse(opts.body || '{}');
      ollamaUnloads.push(body);
      if (unloadFailFor.has(body.model)) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ done: true }) };
    }
    if (url.includes('/object_info/CheckpointLoaderSimple')) {
      return { ok: true, status: 200, json: async () => ({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sdxl.safetensors']] } } } }) };
    }
    if (url.includes('/object_info/')) {
      return { ok: true, status: 200, json: async () => ({}) };
    }
    if (url.endsWith('/prompt')) {
      comfyPromptCalls++;
      const payload = { prompt_id: 'p-1' };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
    }
    if (url.includes('/history/p-1')) {
      const payload = { 'p-1': { status: { status_str: 'success' }, outputs: { '9': { images: [{ filename: 'out.png', subfolder: '', type: 'output' }] } } } };
      return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const images = createImages({
    COMFY_URL: 'http://comfy.test',
    IMAGE_ESTIMATES: {},
    IMAGE_PROMPT_MODEL: 'qwen3:4b-instruct',
    MODEL: 'qwen3:4b-instruct-32k',
    OLLAMA_URL: 'http://ollama.test',
    URL,
    buildImageModelCatalog: () => ({ models: [], families: [], defaultCheckpoint: 'sdxl.safetensors' }),
    cleanRunId: v => (typeof v === 'string' && v ? v : null),
    comfyOptions: v => (Array.isArray(v) && Array.isArray(v[0]) ? v[0] : []),
    fetchWithTimeout,
    getCheckpointNames: async () => ['sdxl.safetensors'],
    imageEngines,
    json: (res, code, body) => res.json(code, body),
    modelFetchWithTimeout: fetchWithTimeout,
    readBody: async req => req.body,
    recordActivity: () => {},
    recordArtifact: () => ({ id: 'art-1' }),
    runLedger,
    titleFromText: s => s.slice(0, 50),
    unloadTextModel: () => {},
    unloadResidentModels,
    warmTextModel: () => {},
    modelUsageTracker: tracker,
    checkExternalGpuBusy: externalBusy,
    exclusiveGpu
  });

  return { images, ollamaUnloads, getComfyCalls: () => comfyPromptCalls };
}

test('unloadResidentModels unloads non-default and multiple resident models, skipping active keepModels', async () => {
  const seen = [];
  const fakeFetch = async (url, opts = {}) => {
    if (url.endsWith('/api/ps')) {
      return { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen3.5:4b-q4_K_M' }, { name: 'mimo-v2.6:9b-q4_K_M' }, { name: 'granite4.2:3b' }] }) };
    }
    const b = JSON.parse(opts.body);
    seen.push(b);
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const out = await unloadResidentModels({ fetch: fakeFetch, url: 'http://ollama.test', keepModels: ['granite4.2:3b'] });
  assert.equal(out.ok, true);
  assert.deepEqual(out.unloaded, ['qwen3.5:4b-q4_K_M', 'mimo-v2.6:9b-q4_K_M']);
  assert.deepEqual(out.skipped, ['granite4.2:3b']);
  assert.deepEqual(seen.map(x => [x.model, x.keep_alive]), [['qwen3.5:4b-q4_K_M', 0], ['mimo-v2.6:9b-q4_K_M', 0]]);
});

test('ComfyUI handoff unloads non-default resident chat models discovered via /api/ps', async t => {
  const tracker = createModelUsageTracker();
  const h = makeImagesHarness(t, { psModels: ['qwen3.5:4b-q4_K_M', 'gemma3:4b'], tracker });
  const res = mockRes();
  await h.images.apiGenerateImage({ body: { prompt: 'A red barn', checkpoint: 'sdxl.safetensors', enhance: false } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(h.ollamaUnloads.map(x => x.model), ['qwen3.5:4b-q4_K_M', 'gemma3:4b']);
  assert.equal(h.getComfyCalls(), 1);
});

test('ComfyUI rejects with actionable 503 GPU_BUSY when internal inference is active and does not unload model', async t => {
  const tracker = createModelUsageTracker();
  const release = tracker.track('mimo-v2.6:9b-q4_K_M');
  const h = makeImagesHarness(t, { psModels: ['mimo-v2.6:9b-q4_K_M'], tracker });
  const res = mockRes();
  await h.images.apiGenerateImage({ body: { prompt: 'A blue lake', checkpoint: 'sdxl.safetensors', enhance: false } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'GPU_BUSY');
  assert.match(res.body.error, /mimo-v2\.6:9b-q4_K_M/);
  assert.equal(h.ollamaUnloads.length, 0);
  assert.equal(h.getComfyCalls(), 0);

  // Release (idempotent) and verify recovery on next request!
  release();
  release();
  assert.equal(tracker.activeCount(), 0);
  const res2 = mockRes();
  await h.images.apiGenerateImage({ body: { prompt: 'A blue lake', checkpoint: 'sdxl.safetensors', enhance: false } }, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(h.getComfyCalls(), 1);
});

test('ComfyUI fails cleanly with 503 GPU_UNLOAD_FAILED when unload fails, without invoking ComfyUI', async t => {
  const tracker = createModelUsageTracker();
  const h = makeImagesHarness(t, { psModels: ['qwen3.5:4b-q4_K_M'], unloadFailFor: new Set(['qwen3.5:4b-q4_K_M']), tracker });
  const res = mockRes();
  await h.images.apiGenerateImage({ body: { prompt: 'A lighthouse', checkpoint: 'sdxl.safetensors', enhance: false } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'GPU_UNLOAD_FAILED');
  assert.equal(h.getComfyCalls(), 0);
});

test('ComfyUI rejects with 503 GPU_BUSY when external GPU workload is verified busy', async t => {
  const tracker = createModelUsageTracker();
  const h = makeImagesHarness(t, {
    psModels: ['qwen3.5:4b-q4_K_M'],
    tracker,
    externalBusy: async () => ({ busy: true, reason: 'External Mac benchmark active' })
  });
  const res = mockRes();
  await h.images.apiGenerateImage({ body: { prompt: 'A mountain', checkpoint: 'sdxl.safetensors', enhance: false } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'GPU_BUSY');
  assert.match(res.body.error, /External Mac benchmark/);
  assert.equal(h.ollamaUnloads.length, 0);
});

test('ComfyUI GPU reservation closes check-then-act race and defers concurrent inference until handoff completes', async t => {
  const tracker = createModelUsageTracker();
  let releaseExternalCheck;
  const gate = new Promise(resolve => { releaseExternalCheck = resolve; });
  const h = makeImagesHarness(t, {
    psModels: ['qwen3.5:4b-q4_K_M'],
    tracker,
    externalBusy: async () => {
      await gate;
      return { busy: false };
    }
  });

  const imgRes = mockRes();
  const imgPromise = h.images.apiGenerateImage({ body: { prompt: 'A bridge', checkpoint: 'sdxl.safetensors', enhance: false } }, imgRes);
  // Wait a tick so apiGenerateImage has acquired reservation and is awaiting checkExternalGpuBusy
  await new Promise(r => setTimeout(r, 15));
  assert.equal(tracker.isGpuReserved(), true);

  let waiterResolved = false;
  const waiter = tracker.waitIfGpuReserved({ timeoutMs: 2000 }).then(() => { waiterResolved = true; });
  await new Promise(r => setTimeout(r, 15));
  assert.equal(waiterResolved, false, 'concurrent Ollama work must wait while ComfyUI holds GPU reservation');

  releaseExternalCheck();
  await imgPromise;
  await waiter;
  assert.equal(imgRes.statusCode, 200);
  assert.equal(waiterResolved, true);
  assert.equal(tracker.isGpuReserved(), false);
});

test('ComfyUI defers safely when external ownership is uncertain (GPU_OWNERSHIP_UNCERTAIN)', async t => {
  const tracker = createModelUsageTracker();
  const h = makeImagesHarness(t, {
    psModels: ['qwen3.5:4b-cc32k'],
    tracker,
    externalBusy: async () => ({ busy: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'Ollama has resident model(s) (qwen3.5:4b-cc32k) whose external ownership is uncertain' })
  });
  const res = mockRes();
  await h.images.apiGenerateImage({ body: { prompt: 'A forest', checkpoint: 'sdxl.safetensors', enhance: false } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'GPU_OWNERSHIP_UNCERTAIN');
  assert.equal(h.ollamaUnloads.length, 0);
  assert.equal(h.getComfyCalls(), 0);
});

test('unloadResidentModels respects live shouldKeep predicate to prevent unloading a newly active model', async () => {
  const seen = [];
  let becameActive = false;
  const fakeFetch = async (url, opts = {}) => {
    if (url.endsWith('/api/ps')) {
      becameActive = true;
      return { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen3.5:4b-q4_K_M' }] }) };
    }
    seen.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({}) };
  };
  const out = await unloadResidentModels({ fetch: fakeFetch, url: 'http://ollama.test', shouldKeep: () => becameActive });
  assert.deepEqual(out.skipped, ['qwen3.5:4b-q4_K_M']);
  assert.equal(seen.length, 0);
});

test('journal localTurn acquires and releases modelUsageTracker and waits on GPU reservation', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'journal-track-'));
  const storage = new Storage({ dataDir: dir });
  const runLedger = new RunLedger({ storage });
  t.after(() => { storage.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const { createJournalRoutes } = require('../app/server/journal');
  const events = [];
  const tracker = createModelUsageTracker();
  const routes = createJournalRoutes({
    ANSWER_RESERVE: 512,
    CHAT_MODEL_TIMEOUT_MS: 5000,
    MODEL: 'qwen3:4b-instruct-32k',
    OLLAMA_URL: 'http://ollama.test',
    TEXT_KEEP_ALIVE: '5m',
    TEXT_NUM_CTX: 4096,
    coordinator: { route: () => ({ class: 'private', why: 'journal', order: [{ provider: 'ollama', model: 'qwen3:4b-instruct-32k' }] }) },
    fitMessages: msgs => msgs,
    journal: {
      disabled: false,
      window: () => ({ rest: 'note' }),
      search: () => ({ items: [{ id: 'j1', title: 'Note', text: 'Test note', at: '2026-12-01T00:00:00Z' }] }),
      get: () => null
    },
    json: () => {},
    modelFetchWithTimeout: async () => {
      events.push(['fetch', tracker.activeModels()]);
      return { ok: true, status: 200, text: async () => JSON.stringify({ message: { content: 'Answer from note' } }) };
    },
    prints: async () => [],
    readBody: async () => ({}),
    runLedger,
    storageError: () => {},
    trackModelUsage: m => tracker.track(m),
    waitForGpu: opts => tracker.waitIfGpuReserved(opts)
  });

  const { done } = routes.startPastWork({ question: 'What is in my note?' });
  const finished = await done;
  assert.equal(finished.status, 'completed');
  assert.deepEqual(events, [['fetch', ['qwen3:4b-instruct-32k']]]);
  assert.equal(tracker.activeCount(), 0);
});

test('waitIfGpuReserved aborts cleanly without leaking waiter or tracking state', async () => {
  const tracker = createModelUsageTracker();
  const reservation = tracker.tryReserveGpu();
  assert.equal(reservation.ok, true);
  const ac = new AbortController();
  const waitP = tracker.waitIfGpuReserved({ signal: ac.signal, timeoutMs: 5000 });
  ac.abort(new Error('Client disconnected'));
  await assert.rejects(waitP, /Client disconnected/);
  reservation.release();
  await tracker.waitIfGpuReserved({ timeoutMs: 50 });
  assert.equal(tracker.isGpuReserved(), false);
  assert.equal(tracker.activeCount(), 0);
});

test('atomic admission cannot lose a race to an image reservation; pre-aborted callers acquire nothing', async () => {
  const tracker = createModelUsageTracker();
  const admitted = tracker.acquire('text');
  assert.equal(tracker.tryReserveGpu().ok, false, 'acquire counts synchronously before the promise continuation');
  const release = await admitted;
  release();
  const image = tracker.tryReserveGpu();
  assert.equal(image.ok, true);
  assert.equal(tracker.tryReserveGpu().ok, false, 'a second image cannot overlap handoff');
  assert.throws(() => tracker.track('text'), /reserved/);
  const pending = tracker.acquire('text', { timeoutMs: 1000 });
  assert.equal(tracker.activeCount(), 0);
  image.release();
  const rel = await pending;
  assert.equal(tracker.activeCount(), 1);
  rel();
  const ac = new AbortController();
  ac.abort(new Error('cancelled before admission'));
  await assert.rejects(tracker.acquire('text', { signal: ac.signal }), /cancelled before admission/);
  assert.equal(tracker.activeCount(), 0);
});

test('shared host never unloads even a previously locally used resident model found in second inventory', async t => {
  const tracker = createModelUsageTracker();
  tracker.track('same-model')();
  const h = makeImagesHarness(t, { tracker, psModels: ['same-model'], exclusiveGpu: false,
    externalBusy: async () => ({ busy: false }) });
  const res = mockRes();
  await h.images.apiGenerateImage({ body: { prompt: 'A forest', checkpoint: 'sdxl.safetensors', enhance: false } }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'GPU_OWNERSHIP_UNCERTAIN');
  assert.equal(h.ollamaUnloads.length, 0);
  assert.equal(h.getComfyCalls(), 0);
  assert.equal(tracker.isGpuReserved(), false);
});

test('malformed resident inventory fails closed without any unload', async () => {
  let posts = 0;
  const result = await unloadResidentModels({ url: 'http://ollama.test', fetch: async (url, opts) => {
    if (opts.method === 'POST') posts++;
    return { ok: true, json: async () => ({ models: [{ name: '' }] }) };
  } });
  assert.equal(result.ok, false);
  assert.match(result.psError, /Malformed/);
  assert.equal(posts, 0);
});
