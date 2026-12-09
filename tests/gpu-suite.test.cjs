'use strict';
const { describe: _describe } = require('node:test');

// ==== gpu-coordination.test.cjs ====
_describe("gpu-coordination.test.cjs", () => {
// GPU coordination and ComfyUI safe resident-model unloading tests (Phase 2 Sections 6 & 7).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { RunLedger } = require('../app/run-ledger');
const { unloadResidentModels, createModelUsageTracker } = require('../app/text-context');

// The image area wired to a fixture fetch (shared with the other GPU tests).
const { makeImagesHarness, mockRes } = require('./gpu-harness.cjs');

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
});

// ==== gpu-own-image-jobs.test.cjs ====
_describe("gpu-own-image-jobs.test.cjs", () => {
// What Local AI knows about its own ComfyUI job after it stops waiting for it (a timeout), after the client goes away,
// and after a restart (docs/superpowers/specs/2026-12-06-gpu-resources-design.md, "Phase 1, continued"). On a shared
// GPU a timed-out job keeps the image reservation while ComfyUI's queue still lists its prompt id (so Local AI's own
// text does not start on a GPU its own image is still rendering), up to a bound; a queue that cannot be read is not
// "finished". After a restart nothing is held: a client id is correlation, not proof. Nothing is ever interrupted,
// cleared or unloaded. The clock is the test's: a 3 s job limit runs in milliseconds.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createModelUsageTracker } = require('../app/text-context');
const { createExternalGpuCheck, createGpuStatus, REASONS } = require('../app/gpu');
const { BAD_JSON, OWN_CLIENT, createBackends, createClock, makeImagesHarness, netError, queueItem } = require('./gpu-harness.cjs');

const LIMIT_MS = 3000;
const LONG_MS = 60000; // for the one test where the job finishes in time
const POLL_MS = 1000; // how often a held job's place in ComfyUI's queue is read
const MODEL = 'qwen3:4b-instruct-32k';

// The image area, the real admission check and GET /api/gpu's reader over one fixture ComfyUI and Ollama.
function setup(t, { exclusiveGpu = false, init = {}, limitMs = LIMIT_MS } = {}) {
  const b = createBackends(init), clock = createClock(), tracker = createModelUsageTracker();
  let h = null;
  const externalBusy = createExternalGpuCheck({ comfyUrl: 'http://comfy.test', ollamaUrl: 'http://ollama.test', fetchWithTimeout: b.fetch, exclusiveGpu, isImageActive: () => h.images.isImageActive(), ownImageJobs: () => h.images.ownImageJobs });
  h = makeImagesHarness(t, { tracker, exclusiveGpu, externalBusy, fetch: b.fetch, timing: { now: clock.now, sleep: clock.sleep, imageTimeoutMs: limitMs, historyPollMs: 1000, holdPollMs: POLL_MS } });
  const gpu = createGpuStatus({ ollamaUrl: 'http://ollama.test', comfyUrl: 'http://comfy.test', fetchWithTimeout: b.fetch, tracker, exclusiveGpu, keepAlive: '2m', images: () => h.images, json() {}, now: clock.now, cacheMs: 0 });
  const jobs = () => h.images.ownImageJobs.snapshot().unresolved;
  // An image request that ComfyUI accepts and then does not finish inside the limit.
  async function timeOut() {
    const pending = h.generate();
    await clock.settle(); // admitted, submitted, and now waiting for ComfyUI
    await clock.advance(limitMs);
    return pending;
  }
  // Text is made to wait: a request for the model does not get the GPU (50 ms of real time is the test's patience).
  // The tracker's own wait timer is unref'd, so the test keeps the event loop open while it waits.
  const textWaits = async () => {
    const keep = setTimeout(() => {}, 5000);
    try { await assert.rejects(tracker.acquire(MODEL, { timeoutMs: 50 }), { code: 'MODEL_TIMEOUT' }); } finally { clearTimeout(keep); }
  };
  const textStarts = async () => (await tracker.acquire(MODEL, { timeoutMs: 1000 }))();
  return { b, clock, tracker, h, gpu, jobs, timeOut, textWaits, textStarts, generate: h.generate, check: externalBusy };
}
// On a shared GPU the only thing ever sent that is not a GET is the prompt itself: no interrupt, no queue change, no unload.
const onlyPromptsPosted = b => assert.deepEqual([...new Set(b.posts())].filter(p => p !== '/prompt'), []);

const SINCE = '2026-12-06T18:00:03.000Z', HOLD_UNTIL = '2026-12-06T18:00:06.000Z'; // the timeout, and the job's limit again

test('timeout on a shared GPU: while ComfyUI still lists the prompt, the reservation is kept, text waits and a new image is refused', async t => {
  const s = setup(t);
  const res = await s.timeOut();
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, 'COMFY_TIMEOUT');
  assert.match(res.body.error, /timed out after 3 seconds/);
  assert.equal(s.h.runLedger.get(res.body.runId).status, 'failed');
  assert.deepEqual(s.b.running.map(item => item[1]), ['p-1'], 'the prompt was left running in ComfyUI');

  // The request is over, but the GPU is not free: Local AI's own image is still rendering on it.
  assert.equal(s.h.images.isImageActive(), false, 'no request is waiting for an image');
  assert.equal(s.tracker.isGpuReserved(), true, 'the job keeps the image reservation');
  await s.textWaits();
  assert.deepEqual(s.jobs(), [{ promptId: 'p-1', runId: res.body.runId, since: SINCE, holdsReservation: true, holdUntil: HOLD_UNTIL }]);

  const second = await s.generate();
  assert.deepEqual([second.statusCode, second.body.code, second.body.error], [503, 'GPU_BUSY', REASONS.ownImageHeld]);
  assert.match(second.body.error, /Local AI's earlier image job/);
  assert.doesNotMatch(second.body.error, /external|another image job/);
  assert.equal(s.b.submitted.length, 1);
  assert.equal(s.tracker.isGpuReserved(), true, 'a refused request does not release the earlier job\'s hold');

  const seen = await s.gpu.summary();
  assert.equal(seen.state, 'image_unresolved', 'held by a job nobody is waiting for: not "drawing an image"');
  assert.deepEqual(seen.image.unresolved, [{ promptId: 'p-1', runId: res.body.runId, since: SINCE, holdsReservation: true, holdUntil: HOLD_UNTIL, inQueue: 'running', recognisedBy: 'prompt_id', ownership: 'tracked' }]);
  assert.deepEqual([seen.image.reserved, seen.image.active, seen.image.comfy.running.localAI, seen.image.comfy.running.other], [true, false, 1, 0]);
  assert.deepEqual(seen.wouldRefuseImage, { refuse: true, code: 'GPU_BUSY', reason: REASONS.ownImageHeld, until: null });
  onlyPromptsPosted(s.b);
});

test('the recorded prompt id is enough: the queue item need not carry the client id', async t => {
  const s = setup(t);
  await s.timeOut();
  s.b.running = [queueItem('p-1')];
  await s.clock.advance(POLL_MS);
  assert.equal(s.tracker.isGpuReserved(), true, 'still listed, so still held');
  assert.deepEqual((await s.gpu.summary()).image.unresolved.map(j => [j.promptId, j.recognisedBy, j.ownership]), [['p-1', 'prompt_id', 'tracked']]);
});

test('the backend finishes after the timeout: the hold ends at the next queue reading, waiting text starts and an image is admitted', async t => {
  const s = setup(t);
  await s.timeOut();
  const waiting = s.tracker.acquire(MODEL, { timeoutMs: 5000 }); // a chat that arrived during the hold
  await s.clock.settle();
  assert.equal(s.tracker.gpuWaiterCount(), 1);

  s.b.finish('p-1');
  await s.clock.advance(POLL_MS);
  assert.equal(s.tracker.isGpuReserved(), false, 'ComfyUI no longer lists the prompt');
  assert.deepEqual(s.jobs(), []);
  (await waiting)();
  assert.equal((await s.gpu.summary()).state, 'idle');

  // The queue is not read again for a job that is over.
  const asked = s.b.count('/queue');
  await s.clock.advance(60000, 5000);
  assert.equal(s.b.count('/queue'), asked);

  s.b.autoFinish = true;
  const next = await s.generate();
  assert.equal(next.statusCode, 200, JSON.stringify(next.body));
  onlyPromptsPosted(s.b);
});

test('ComfyUI unreadable during the hold: no answer is not "finished"; the hold stays, and ends once the queue answers without the prompt', async t => {
  for (const unreadable of [500, netError('ECONNREFUSED'), new Error('Request timed out'), BAD_JSON, { queue_running: 'none' }]) {
    const s = setup(t, { limitMs: LONG_MS });
    await s.timeOut();
    s.b.running = []; // the job is in fact over, but nobody can see that yet
    s.b.queue = unreadable;
    await s.clock.advance(3 * POLL_MS);
    assert.equal(s.tracker.isGpuReserved(), true, `held through ${String(unreadable)}`);
    await s.textWaits();
    const seen = await s.gpu.summary();
    assert.deepEqual([seen.state, seen.sources.comfy.state, seen.image.comfy], ['unknown', 'failed', null]);
    assert.deepEqual(seen.image.unresolved.map(j => [j.promptId, j.inQueue, j.ownership, j.holdsReservation]), [['p-1', null, 'tracked', true]], 'still listed, its place in the queue unknown');
    assert.equal((await s.generate()).body.error, REASONS.ownImageHeld);

    s.b.queue = null;
    await s.clock.advance(POLL_MS);
    assert.equal(s.tracker.isGpuReserved(), false);
    assert.deepEqual(s.jobs(), []);
    onlyPromptsPosted(s.b);
  }
});

test('a queue item that cannot be read is not proof the job is gone: the hold and the record stay', async t => {
  for (const item of [{ prompt_id: 'p-1', number: 1 }, 'junk', null, [1, 2]]) {
    const s = setup(t, { limitMs: LONG_MS });
    await s.timeOut();
    s.b.running = [item]; // ComfyUI still has something; its shape is not the one Local AI knows
    await s.clock.advance(3 * POLL_MS);
    assert.equal(s.tracker.isGpuReserved(), true, `held beside ${JSON.stringify(item)}`);
    assert.deepEqual(s.jobs().map(j => [j.promptId, j.holdsReservation]), [['p-1', true]]);
    assert.deepEqual((await s.gpu.summary()).image.unresolved.map(j => [j.promptId, j.inQueue]), [['p-1', null]]);

    // The same after the bound: an admission check that sees only the unreadable item keeps the record.
    await s.clock.advance(LONG_MS);
    assert.equal(s.tracker.isGpuReserved(), false);
    assert.equal((await s.generate()).body.code, 'GPU_BUSY');
    assert.deepEqual(s.jobs().map(j => j.promptId), ['p-1']);
    assert.deepEqual((await s.gpu.summary()).image.unresolved.map(j => j.promptId), ['p-1']);
    onlyPromptsPosted(s.b);
  }
});

test('a held job taken off the record releases its hold, and a hold cannot outlive its bound', async t => {
  const s = setup(t, { limitMs: LONG_MS });
  await s.timeOut();
  assert.equal(s.tracker.isGpuReserved(), true);
  s.h.images.ownImageJobs.observeQueue({ items: [] });
  assert.deepEqual([s.tracker.isGpuReserved(), s.jobs().length], [false, 0]);
  const asked = s.b.count('/queue');
  await s.clock.advance(60000, 5000);
  assert.equal(s.b.count('/queue'), asked, 'and its polling stops');
  s.h.images.ownImageJobs.observeQueue(null); // no reading resolves nothing and does not throw

  // A day-old held job is pushed out when the next one is recorded (reachable only if a hold outlived its bound).
  const old = setup(t, { limitMs: LONG_MS });
  await old.timeOut();
  old.b.queue = netError('ECONNREFUSED');
  old.clock.t += 24 * 60 * 60 * 1000 + 1;
  await old.clock.advance(POLL_MS);
  assert.deepEqual([old.tracker.isGpuReserved(), old.jobs().map(j => j.holdsReservation)], [false, [false]]);
});

test('reading GET /api/gpu does not tidy the record or end a hold', async t => {
  const s = setup(t);
  await s.timeOut();
  await s.gpu.summary();
  assert.deepEqual([s.tracker.isGpuReserved(), s.jobs().length], [true, 1]);
  await s.clock.advance(LIMIT_MS); // hold over, ComfyUI still listing it
  s.b.finish('p-1');
  assert.deepEqual((await s.gpu.summary()).image.unresolved, []);
  assert.equal(s.jobs().length, 1, 'the route reads; the next admission check tidies');
});

test('the hold is bounded: past the job\'s time limit again text is released; the job stays unresolved and images stay refused', async t => {
  const s = setup(t);
  const res = await s.timeOut(); // 18:00:03; ComfyUI never finishes p-1
  await s.clock.advance(LIMIT_MS - POLL_MS);
  assert.equal(s.tracker.isGpuReserved(), true, 'one second before the bound');
  await s.clock.advance(POLL_MS);
  assert.equal(s.tracker.isGpuReserved(), false, 'chat is not blocked for good');
  await s.textStarts();

  assert.deepEqual(s.jobs(), [{ promptId: 'p-1', runId: res.body.runId, since: SINCE, holdsReservation: false, holdUntil: null }], 'not over: only no longer holding');
  const seen = await s.gpu.summary();
  assert.deepEqual([seen.state, seen.image.reserved, seen.image.unresolved[0].holdsReservation, seen.image.unresolved[0].inQueue], ['image_unresolved', false, false, 'running']);
  const refused = await s.generate();
  assert.deepEqual([refused.statusCode, refused.body.code, refused.body.error], [503, 'GPU_BUSY', REASONS.comfyOwn]);
  assert.equal(s.tracker.isGpuReserved(), false, 'a refused request leaves no reservation behind');

  // Nothing reads ComfyUI on a timer once the hold is over.
  const asked = s.b.count('/queue');
  await s.clock.advance(60000, 5000);
  assert.equal(s.b.count('/queue'), asked);

  // The job ends later: the next admission check sees the queue without it.
  s.b.finish('p-1');
  s.b.autoFinish = true;
  assert.equal((await s.generate()).statusCode, 200);
  assert.deepEqual(s.jobs(), []);
  onlyPromptsPosted(s.b);
});

test('the bound holds when ComfyUI cannot be read at all, and is never longer than 15 minutes', async t => {
  const s = setup(t, { limitMs: 60 * 60 * 1000 }); // four Best images: a 60 minute limit
  const pending = s.generate();
  await s.clock.settle();
  await s.clock.advance(60 * 60 * 1000, 60000);
  assert.equal((await pending).body.code, 'COMFY_TIMEOUT');
  assert.equal(s.jobs()[0].holdUntil, '2026-12-06T19:15:00.000Z');
  s.b.queue = netError('ECONNREFUSED');
  await s.clock.advance(15 * 60 * 1000 - POLL_MS);
  assert.equal(s.tracker.isGpuReserved(), true);
  await s.clock.advance(POLL_MS);
  assert.equal(s.tracker.isGpuReserved(), false, 'an unreadable ComfyUI cannot block chat past the bound');
  assert.equal(s.jobs().length, 1, 'and it resolves nothing');
  const refused = await s.generate();
  assert.deepEqual([refused.statusCode, refused.body.code], [503, 'GPU_OWNERSHIP_UNCERTAIN']);
  onlyPromptsPosted(s.b);
});

test('after a restart: a prompt under Local AI\'s client id is reported as probably its own; an empty tracker is not an idle GPU', async t => {
  // A new process: nothing recorded, nothing tracked. ComfyUI still runs the prompt submitted before the restart.
  const s = setup(t, { init: { running: [queueItem('before-restart', OWN_CLIENT)] } });
  assert.deepEqual([s.tracker.activeCount(), s.tracker.isGpuReserved(), s.jobs().length], [0, false, 0]);

  const seen = await s.gpu.summary();
  assert.equal(seen.state, 'image_unresolved');
  assert.deepEqual(seen.image.unresolved, [{ promptId: 'before-restart', runId: null, since: null, holdsReservation: false, holdUntil: null, inQueue: 'running', recognisedBy: 'client_id', ownership: 'client_id_only' }]);
  assert.deepEqual(seen.image.comfy.running, { total: 1, localAI: 1, other: 0 });

  // The client id alone is correlation, not proof: the reason says what is known and no more.
  const refused = await s.generate();
  assert.deepEqual([refused.statusCode, refused.body.code, refused.body.error], [503, 'GPU_BUSY', REASONS.comfyOwnClientId]);
  assert.match(refused.body.error, /submitted under Local AI's client id that this process is not tracking/);
  assert.match(refused.body.error, /another instance/);
  assert.doesNotMatch(refused.body.error, /external/);
  assert.equal(s.b.submitted.length, 0);
  // Nothing is held for it: a match by client id proves nothing, so Local AI's text is treated as it is beside any
  // other client's ComfyUI job (it may start). Only a prompt id this process recorded holds the reservation.
  assert.equal(s.tracker.isGpuReserved(), false);
  await s.textStarts();
  await s.clock.advance(60000, 5000);
  assert.equal(s.tracker.isGpuReserved(), false);
  assert.deepEqual(s.b.posts(), [], 'nothing is sent to stop it');

  s.b.finish('before-restart');
  s.b.autoFinish = true;
  assert.equal((await s.generate()).statusCode, 200);
});

test('another client\'s prompt in the queue keeps today\'s message, alone or beside Local AI\'s own', async t => {
  for (const running of [[queueItem('theirs', 'comfyui-web')], [queueItem('theirs')], ['junk'], [queueItem('theirs', 'comfyui-web'), queueItem('ours', OWN_CLIENT)]]) {
    const s = setup(t, { init: { running } });
    const refused = await s.generate();
    assert.deepEqual([refused.statusCode, refused.body.code, refused.body.error], [503, 'GPU_BUSY', 'ComfyUI is busy with an external image job.']);
    assert.deepEqual(s.b.posts(), []);
    assert.equal(s.tracker.isGpuReserved(), false, 'and nothing is held for it, after a restart or at any time');
    await s.textStarts();
    assert.equal(s.b.running.length, running.length, 'their prompt is untouched');
  }
});

// What main's check decided about ComfyUI, restated: an unreadable or malformed queue is uncertain, any item at all is
// busy, an empty queue passes. Knowing whose an item is must not change that for any input.
test('admission decides about ComfyUI exactly as before, whoever the queued items belong to', async t => {
  const before = queue => {
    if (queue === BAD_JSON || typeof queue === 'number' || queue instanceof Error) return 'GPU_OWNERSHIP_UNCERTAIN';
    if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending)) return 'GPU_OWNERSHIP_UNCERTAIN';
    return queue.queue_running.length + queue.queue_pending.length > 0 ? 'GPU_BUSY' : null;
  };
  const q = (queue_running, queue_pending = []) => ({ queue_running, queue_pending });
  const QUEUES = [
    q([]), q([queueItem('p-1')]), q([queueItem('p-1', OWN_CLIENT)]), q([], [queueItem('mine', OWN_CLIENT)]), q([queueItem('x', 'someone')]), q([], [queueItem('x')]),
    q([queueItem('p-1')], [queueItem('x', 'someone'), queueItem('mine', OWN_CLIENT)]), q(['junk']), q([null]), q([[]]), q([[1, 2, 3, 4]]), q([{}], [7]),
    {}, { queue_running: [] }, { queue_pending: [] }, { queue_running: {}, queue_pending: [] }, [], 'text', 500, 404, BAD_JSON, netError('ECONNREFUSED'), new Error('Request timed out')
  ];
  for (const tracked of [false, true]) {
    for (const queue of QUEUES) {
      const s = setup(t);
      if (tracked) { await s.timeOut(); await s.clock.advance(LIMIT_MS); } // p-1 is then a prompt id this process recorded, its hold over
      s.b.queue = queue;
      const answer = await s.check();
      assert.equal(answer.busy ? answer.code : null, before(queue), `${tracked ? 'tracked p-1' : 'nothing tracked'}: ${JSON.stringify(queue)}`);
    }
  }
});

test('the record of unresolved jobs is bounded without any admission check: the newest 20, none older than a day', async t => {
  const s = setup(t);
  s.h.images.ownImageJobs.observeQueue = () => {}; // the admission check's tidying is switched off: only the bound is left
  for (let i = 0; i < 25; i++) {
    await s.timeOut();
    await s.clock.advance(LIMIT_MS); // its hold runs out with ComfyUI still listing it, so it stays on record
    s.b.running = []; // then an empty queue, so the next image is admitted and times out in its turn
  }
  assert.equal(s.b.submitted.length, 25);
  assert.deepEqual(s.jobs().map(j => j.promptId), Array.from({ length: 20 }, (_, i) => `p-${i + 6}`));

  s.clock.t += 24 * 60 * 60 * 1000 + 1;
  await s.timeOut();
  assert.deepEqual(s.jobs().map(j => j.promptId), ['p-26'], 'day-old entries go when the next one is recorded');
});

test('a client that disconnects does not release the reservation before the job ends, and nothing is cancelled', async t => {
  const s = setup(t, { limitMs: LONG_MS });
  const req = new EventEmitter();
  const pending = s.generate({}, req);
  await s.clock.settle();
  await s.clock.advance(1000);
  req.destroyed = true;
  req.emit('aborted');
  req.emit('close');
  await s.clock.advance(1000);
  assert.equal(s.tracker.isGpuReserved(), true, 'the job is still running in ComfyUI');
  assert.equal(s.b.count('/history/p-1') >= 3, true, 'and Local AI is still waiting for it');
  assert.equal(s.h.images.isImageActive(), true);
  assert.deepEqual(s.b.running.map(item => item[1]), ['p-1']);
  onlyPromptsPosted(s.b);

  s.b.finish('p-1');
  await s.clock.advance(1000);
  const res = await pending;
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(s.tracker.isGpuReserved(), false, 'released when the job ended');
  assert.deepEqual(s.jobs(), []);
});

test('exclusive GPU: a timeout still interrupts Local AI\'s one graph and releases at once, as before', async t => {
  const s = setup(t, { exclusiveGpu: true });
  const res = await s.timeOut();
  assert.deepEqual([res.statusCode, res.body.code], [500, 'COMFY_TIMEOUT']);
  assert.deepEqual(s.b.posts(), ['/prompt', '/interrupt']);
  assert.equal(s.tracker.isGpuReserved(), false);
  assert.equal(s.h.images.isImageActive(), false);
  assert.deepEqual(s.jobs(), [], 'an interrupted job is not left unresolved');
  await s.textStarts();
  const asked = s.b.count('/queue');
  await s.clock.advance(60000, 5000);
  assert.equal(s.b.count('/queue'), asked, 'and nothing watches the queue for it');
});

test('a job that finishes in time leaves nothing behind', async t => {
  const s = setup(t, { init: { autoFinish: true } });
  const res = await s.generate();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual([s.jobs().length, s.tracker.isGpuReserved(), s.h.images.isImageActive(), s.h.images.ownImageJobs.promptIds().length], [0, false, false, 0]);
  assert.equal((await s.gpu.summary()).state, 'idle');
});
});
