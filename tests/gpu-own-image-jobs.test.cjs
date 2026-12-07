'use strict';

// What Local AI knows about its own ComfyUI job after it stops waiting for it (a timeout), after the client goes away,
// and after a restart (docs/superpowers/specs/2026-12-06-gpu-resources-design.md, "Phase 1, continued"). This release
// only records and reports: admission decides exactly what it did before (anything in ComfyUI's queue refuses an image,
// and the reservation is released when the request ends); only the reason names whose job it is. Nothing is held,
// interrupted or cleared. The clock is the test's: a 3 s job limit runs in milliseconds.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createModelUsageTracker } = require('../app/text-context');
const { createExternalGpuCheck, createGpuStatus, REASONS } = require('../app/gpu');
const { BAD_JSON, OWN_CLIENT, createBackends, createClock, makeImagesHarness, netError, queueItem } = require('./gpu-harness.cjs');

const LIMIT_MS = 3000;
const LONG_MS = 60000; // for the one test where the job finishes in time

// The image area, the real admission check and GET /api/gpu's reader over one fixture ComfyUI and Ollama.
function setup(t, { exclusiveGpu = false, init = {}, limitMs = LIMIT_MS } = {}) {
  const b = createBackends(init), clock = createClock(), tracker = createModelUsageTracker();
  let h = null;
  const externalBusy = createExternalGpuCheck({ comfyUrl: 'http://comfy.test', ollamaUrl: 'http://ollama.test', fetchWithTimeout: b.fetch, exclusiveGpu, isImageActive: () => h.images.isImageActive(), ownImageJobs: () => h.images.ownImageJobs });
  h = makeImagesHarness(t, { tracker, exclusiveGpu, externalBusy, fetch: b.fetch, timing: { now: clock.now, sleep: clock.sleep, imageTimeoutMs: limitMs, historyPollMs: 1000 } });
  const gpu = createGpuStatus({ ollamaUrl: 'http://ollama.test', comfyUrl: 'http://comfy.test', fetchWithTimeout: b.fetch, tracker, exclusiveGpu, keepAlive: '2m', images: () => h.images, json() {}, now: clock.now, cacheMs: 0 });
  const jobs = () => h.images.ownImageJobs.snapshot().unresolved;
  // An image request that ComfyUI accepts and then does not finish inside the limit.
  async function timeOut() {
    const pending = h.generate();
    await clock.settle(); // admitted, submitted, and now waiting for ComfyUI
    await clock.advance(LIMIT_MS);
    return pending;
  }
  return { b, clock, tracker, h, gpu, jobs, timeOut, generate: h.generate, check: externalBusy };
}
// On a shared GPU the only thing ever sent that is not a GET is the prompt itself: no interrupt, no queue change, no unload.
const onlyPromptsPosted = b => assert.deepEqual([...new Set(b.posts())].filter(p => p !== '/prompt'), []);

test('timeout on a shared GPU: the prompt id is kept as an unresolved own job; the reservation is released as before', async t => {
  const s = setup(t);
  const res = await s.timeOut();
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, 'COMFY_TIMEOUT');
  assert.match(res.body.error, /timed out after 3 seconds/);
  assert.equal(s.h.runLedger.get(res.body.runId).status, 'failed');

  // Unchanged behaviour: the request is over, so the reservation is released and text is not made to wait.
  assert.equal(s.tracker.isGpuReserved(), false);
  assert.equal(s.h.images.isImageActive(), false);
  (await s.tracker.acquire('qwen3:4b-instruct-32k', { timeoutMs: 1000 }))();

  // New knowledge: the prompt is remembered with its run.
  assert.deepEqual(s.jobs(), [{ promptId: 'p-1', runId: res.body.runId, since: '2026-12-06T18:00:03.000Z' }]);
  assert.deepEqual(s.b.running.map(item => item[1]), ['p-1'], 'the prompt was left running in ComfyUI');
  onlyPromptsPosted(s.b);

  // A second image is refused, as it always was while ComfyUI is busy; the reason now says it is Local AI's own job.
  const second = await s.generate();
  assert.deepEqual([second.statusCode, second.body.code, second.body.error], [503, 'GPU_BUSY', REASONS.comfyOwn]);
  assert.match(second.body.error, /Local AI's earlier image job/);
  assert.doesNotMatch(second.body.error, /external/);
  assert.equal(s.b.submitted.length, 1);
  assert.equal(s.tracker.isGpuReserved(), false, 'a refused request leaves no reservation behind');

  const seen = await s.gpu.summary();
  assert.equal(seen.state, 'image_unresolved');
  assert.deepEqual(seen.image.unresolved, [{ promptId: 'p-1', runId: res.body.runId, since: '2026-12-06T18:00:03.000Z', inQueue: 'running', recognisedBy: 'prompt_id', ownership: 'tracked' }]);
  assert.deepEqual([seen.image.reserved, seen.image.active, seen.image.comfy.running.localAI, seen.image.comfy.running.other], [false, false, 1, 0]);
  assert.deepEqual([seen.wouldRefuseImage.code, seen.wouldRefuseImage.reason], ['GPU_BUSY', REASONS.comfyOwn]);

  // Nothing polls ComfyUI on a timer for it.
  const asked = s.b.count('/queue');
  await s.clock.advance(60000, 5000);
  assert.equal(s.b.count('/queue'), asked);
});

test('the recorded prompt id is enough: the queue item need not carry the client id', async t => {
  const s = setup(t);
  await s.timeOut();
  s.b.running = [queueItem('p-1')];
  assert.equal((await s.generate()).body.error, REASONS.comfyOwn);
  assert.deepEqual((await s.gpu.summary()).image.unresolved.map(j => [j.promptId, j.recognisedBy, j.ownership]), [['p-1', 'prompt_id', 'tracked']]);
});

test('the backend finishes after the timeout: the job resolves at the next admission check and the image is admitted', async t => {
  const s = setup(t);
  await s.timeOut();
  s.b.finish('p-1');
  // GET /api/gpu does not list a job the queue no longer shows, and changes nothing by reading.
  const seen = await s.gpu.summary();
  assert.deepEqual([seen.state, seen.image.unresolved], ['idle', []]);
  assert.equal(s.jobs().length, 1, 'the route reads; it does not tidy the record');

  s.b.autoFinish = true;
  const next = await s.generate();
  assert.equal(next.statusCode, 200, JSON.stringify(next.body));
  assert.deepEqual(s.jobs(), [], 'the admission check saw the queue without it');
  onlyPromptsPosted(s.b);
});

test('ComfyUI unreadable: no answer is not "finished"; the job stays listed and an image is refused as before', async t => {
  for (const unreadable of [500, netError('ECONNREFUSED'), new Error('Request timed out'), BAD_JSON, { queue_running: 'none' }]) {
    const s = setup(t);
    await s.timeOut();
    s.b.queue = unreadable;
    const seen = await s.gpu.summary();
    assert.deepEqual([seen.state, seen.sources.comfy.state, seen.image.comfy], ['unknown', 'failed', null]);
    assert.deepEqual(seen.image.unresolved.map(j => [j.promptId, j.inQueue, j.ownership]), [['p-1', null, 'tracked']], 'still listed, its place in the queue unknown');
    const refused = await s.generate();
    assert.deepEqual([refused.statusCode, refused.body.code], [503, 'GPU_OWNERSHIP_UNCERTAIN']);
    assert.equal(s.jobs().length, 1, 'an unreadable queue resolves nothing');
    s.b.queue = null;
    assert.equal((await s.generate()).body.error, REASONS.comfyOwn);
    onlyPromptsPosted(s.b);
  }
});

test('after a restart: a prompt under Local AI\'s client id is reported as probably its own; an empty tracker is not an idle GPU', async t => {
  // A new process: nothing recorded, nothing tracked. ComfyUI still runs the prompt submitted before the restart.
  const s = setup(t, { init: { running: [queueItem('before-restart', OWN_CLIENT)] } });
  assert.deepEqual([s.tracker.activeCount(), s.tracker.isGpuReserved(), s.jobs().length], [0, false, 0]);

  const seen = await s.gpu.summary();
  assert.equal(seen.state, 'image_unresolved');
  assert.deepEqual(seen.image.unresolved, [{ promptId: 'before-restart', runId: null, since: null, inQueue: 'running', recognisedBy: 'client_id', ownership: 'client_id_only' }]);
  assert.deepEqual(seen.image.comfy.running, { total: 1, localAI: 1, other: 0 });

  // The client id alone is correlation, not proof: the reason says what is known and no more.
  const refused = await s.generate();
  assert.deepEqual([refused.statusCode, refused.body.code, refused.body.error], [503, 'GPU_BUSY', REASONS.comfyOwnClientId]);
  assert.match(refused.body.error, /submitted under Local AI's client id that this process is not tracking/);
  assert.match(refused.body.error, /another instance/);
  assert.doesNotMatch(refused.body.error, /external/);
  assert.equal(s.b.submitted.length, 0);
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
      if (tracked) await s.timeOut(); // p-1 is then a prompt id this process recorded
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
    s.b.running = []; // an empty queue, so the next image is admitted and times out in its turn
    await s.timeOut();
  }
  assert.equal(s.b.submitted.length, 25);
  assert.deepEqual(s.jobs().map(j => j.promptId), Array.from({ length: 20 }, (_, i) => `p-${i + 6}`));

  s.clock.t += 24 * 60 * 60 * 1000 + 1;
  s.b.running = [];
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
});

test('a job that finishes in time leaves nothing behind', async t => {
  const s = setup(t, { init: { autoFinish: true } });
  const res = await s.generate();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual([s.jobs().length, s.tracker.isGpuReserved(), s.h.images.isImageActive(), s.h.images.ownImageJobs.promptIds().length], [0, false, false, 0]);
  assert.equal((await s.gpu.summary()).state, 'idle');
});
