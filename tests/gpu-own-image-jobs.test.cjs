'use strict';

// Local AI's own ComfyUI job after Local AI stops waiting for it (a timeout), after the client goes away, and after a
// restart (docs/superpowers/specs/2026-12-06-gpu-resources-design.md, "Phase 1, continued"). ComfyUI goes on rendering,
// so the job is not over, is not someone else's, and on a shared GPU is never interrupted or cleared from here.
// The clock is the test's: a 3 s job limit and 1 s checks run in milliseconds.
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
  h = makeImagesHarness(t, { tracker, exclusiveGpu, externalBusy, fetch: b.fetch, timing: { now: clock.now, sleep: clock.sleep, imageTimeoutMs: limitMs, historyPollMs: 1000, queuePollMs: 1000 } });
  const gpu = createGpuStatus({ ollamaUrl: 'http://ollama.test', comfyUrl: 'http://comfy.test', fetchWithTimeout: b.fetch, tracker, exclusiveGpu, keepAlive: '2m', images: () => h.images, json() {}, now: clock.now, cacheMs: 0 });
  const jobs = () => h.images.ownImageJobs.snapshot().unresolved;
  // An image request that ComfyUI accepts and then does not finish inside the limit.
  async function timeOut() {
    const pending = h.generate();
    await clock.settle(); // admitted, submitted, and now waiting for ComfyUI
    await clock.advance(LIMIT_MS);
    return pending;
  }
  return { b, clock, tracker, h, gpu, jobs, timeOut, generate: h.generate };
}
// On a shared GPU the only thing ever sent that is not a GET is the prompt itself: no interrupt, no queue change, no unload.
const onlyPromptsPosted = b => assert.deepEqual([...new Set(b.posts())].filter(p => p !== '/prompt'), []);

test('timeout on a shared GPU: the prompt id is kept as an unresolved own job and the reservation is not released', async t => {
  const s = setup(t);
  const res = await s.timeOut();
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.code, 'COMFY_TIMEOUT');
  assert.match(res.body.error, /timed out after 3 seconds/);
  assert.equal(s.h.runLedger.get(res.body.runId).status, 'failed');

  assert.equal(s.tracker.isGpuReserved(), true, 'ComfyUI is still rendering: text must not start on that GPU');
  assert.equal(s.h.images.isImageActive(), true);
  assert.deepEqual(s.jobs(), [{ promptId: 'p-1', runId: res.body.runId, since: '2026-12-06T18:00:03.000Z', holdsReservation: true, holdUntil: '2026-12-06T18:00:06.000Z', checkedAt: null, checkError: null }]);
  assert.deepEqual(s.b.running.map(item => item[1]), ['p-1'], 'the prompt was left running in ComfyUI');
  onlyPromptsPosted(s.b);

  // A second image is refused, and told it is Local AI's own earlier job.
  const second = await s.generate();
  assert.deepEqual([second.statusCode, second.body.code, second.body.error], [503, 'GPU_BUSY', REASONS.ownImageHeld]);
  assert.match(second.body.error, /Local AI's earlier image job/);
  assert.equal(s.b.submitted.length, 1);

  const seen = await s.gpu.summary();
  assert.equal(seen.state, 'image_unresolved');
  assert.deepEqual(seen.image.unresolved, [{ promptId: 'p-1', runId: res.body.runId, since: '2026-12-06T18:00:03.000Z', holdsReservation: true, holdUntil: '2026-12-06T18:00:06.000Z', inQueue: 'running', recognisedBy: 'prompt_id' }]);
  assert.deepEqual([seen.image.reserved, seen.image.active, seen.image.comfy.running.localAI, seen.image.comfy.running.other], [true, false, 1, 0], 'reserved, but no request is waiting for it');
  assert.deepEqual([seen.wouldRefuseImage.code, seen.wouldRefuseImage.reason], ['GPU_BUSY', REASONS.ownImageHeld]);
});

test('the backend finishes after the timeout: the job resolves and the reservation is released then, not before', async t => {
  const s = setup(t);
  await s.timeOut();
  await s.clock.advance(1000);
  assert.equal(s.tracker.isGpuReserved(), true, 'one check later it is still listed, so still held');
  assert.equal(s.jobs()[0].checkedAt, '2026-12-06T18:00:04.000Z');

  s.b.finish('p-1');
  assert.equal(s.tracker.isGpuReserved(), true, 'not released until Local AI has seen the queue without it');
  await s.clock.advance(1000);
  assert.equal(s.tracker.isGpuReserved(), false);
  assert.deepEqual(s.jobs(), []);
  assert.equal(s.h.images.isImageActive(), false);
  assert.equal((await s.gpu.summary()).state, 'idle');

  const polls = s.b.count('/queue');
  await s.clock.advance(10000);
  assert.equal(s.b.count('/queue'), polls, 'the checking stops once the job is resolved');

  s.b.autoFinish = true;
  const next = await s.generate();
  assert.equal(next.statusCode, 200, JSON.stringify(next.body));
  onlyPromptsPosted(s.b);
});

test('still running at the bound: the reservation is released for text, the job stays unresolved and images stay refused', async t => {
  const s = setup(t);
  await s.timeOut();
  await s.clock.advance(LIMIT_MS - 1000);
  assert.equal(s.tracker.isGpuReserved(), true, 'held up to the job\'s own time limit again');
  await s.clock.advance(1000);
  assert.equal(s.tracker.isGpuReserved(), false, 'past it chat is not blocked for good');
  assert.equal(s.h.images.isImageActive(), false);
  assert.deepEqual(s.jobs().map(j => [j.promptId, j.holdsReservation]), [['p-1', false]], 'but the job is not called finished');

  // Text can run again.
  (await s.tracker.acquire('qwen3:4b-instruct-32k', { timeoutMs: 1000 }))();

  // The poll was bounded: nothing more is asked of ComfyUI on a timer.
  const polls = s.b.count('/queue');
  await s.clock.advance(20000);
  assert.equal(s.b.count('/queue'), polls);

  // An image is still refused while ComfyUI shows the prompt, and the reason names Local AI's own job.
  const refused = await s.generate();
  assert.deepEqual([refused.statusCode, refused.body.code, refused.body.error], [503, 'GPU_BUSY', REASONS.comfyOwn]);
  assert.doesNotMatch(refused.body.error, /external/);
  assert.equal(s.tracker.isGpuReserved(), false, 'a refused request leaves no reservation behind');
  const seen = await s.gpu.summary();
  assert.equal(seen.state, 'image_unresolved');
  assert.deepEqual(seen.image.unresolved.map(j => [j.promptId, j.holdsReservation, j.inQueue, j.recognisedBy]), [['p-1', false, 'running', 'prompt_id']]);
  assert.deepEqual([seen.image.reserved, seen.wouldRefuseImage.code, seen.wouldRefuseImage.reason], [false, 'GPU_BUSY', REASONS.comfyOwn]);

  // The recorded prompt id is enough: the queue item need not carry the client id.
  s.b.running = [queueItem('p-1')];
  assert.equal((await s.generate()).body.error, REASONS.comfyOwn);
  assert.equal((await s.gpu.summary()).image.unresolved[0].recognisedBy, 'prompt_id');

  // When ComfyUI no longer lists it, the next request resolves it and is admitted.
  s.b.finish('p-1');
  s.b.autoFinish = true;
  const admitted = await s.generate();
  assert.equal(admitted.statusCode, 200, JSON.stringify(admitted.body));
  assert.deepEqual(s.jobs(), []);
  onlyPromptsPosted(s.b);
});

test('ComfyUI unreadable while reconciling: no answer is not "finished"', async t => {
  for (const unreadable of [500, netError('ECONNREFUSED'), new Error('Request timed out'), BAD_JSON, { queue_running: 'none' }]) {
    const s = setup(t);
    await s.timeOut();
    s.b.queue = unreadable;
    await s.clock.advance(2000);
    assert.equal(s.tracker.isGpuReserved(), true, 'unreadable is not released');
    assert.equal(s.jobs().length, 1);
    assert.ok(s.jobs()[0].checkError, 'the failed check is recorded');

    const seen = await s.gpu.summary();
    assert.deepEqual([seen.state, seen.sources.comfy.state, seen.image.comfy], ['unknown', 'failed', null]);
    assert.deepEqual(seen.image.unresolved.map(j => [j.promptId, j.holdsReservation, j.inQueue]), [['p-1', true, null]], 'still listed, its place in the queue unknown');
    assert.equal(seen.wouldRefuseImage.refuse, true);

    // At the bound text is let through; the job is still unresolved and an image is still refused.
    await s.clock.advance(1000);
    assert.equal(s.tracker.isGpuReserved(), false);
    assert.deepEqual(s.jobs().map(j => j.holdsReservation), [false]);
    const refused = await s.generate();
    assert.deepEqual([refused.statusCode, refused.body.code], [503, 'GPU_OWNERSHIP_UNCERTAIN']);
    assert.equal(s.jobs().length, 1, 'an unreadable queue resolves nothing');

    // Readable again and the prompt still there: Local AI's own job, by name.
    s.b.queue = null;
    assert.equal((await s.generate()).body.error, REASONS.comfyOwn);
    onlyPromptsPosted(s.b);
  }
});

test('a text request arriving while an unresolved job holds the reservation waits, as behind any image job', async t => {
  const s = setup(t);
  await s.timeOut();
  let admitted = false;
  const text = s.tracker.acquire('qwen3:4b-instruct-32k', { timeoutMs: 5000 }).then(release => { admitted = true; return release; });
  await s.clock.advance(1000);
  assert.equal(admitted, false);
  assert.equal(s.tracker.activeCount(), 0);
  const seen = await s.gpu.summary();
  assert.deepEqual([seen.image.reserved, seen.image.waiters, seen.text.activeCount], [true, 1, 0]);

  s.b.finish('p-1');
  await s.clock.advance(1000);
  const release = await text;
  assert.equal(admitted, true);
  assert.equal(s.tracker.activeCount(), 1);
  release();
});

test('after a restart: an own prompt in ComfyUI\'s queue is Local AI\'s unresolved job; an empty tracker is not an idle GPU', async t => {
  // A new process: nothing recorded, nothing tracked. ComfyUI still runs the prompt submitted before the restart.
  const s = setup(t, { init: { running: [queueItem('before-restart', OWN_CLIENT)] } });
  assert.deepEqual([s.tracker.activeCount(), s.tracker.isGpuReserved(), s.jobs().length], [0, false, 0]);

  const seen = await s.gpu.summary();
  assert.equal(seen.state, 'image_unresolved');
  assert.deepEqual(seen.image.unresolved, [{ promptId: 'before-restart', runId: null, since: null, holdsReservation: false, holdUntil: null, inQueue: 'running', recognisedBy: 'client_id' }]);
  assert.deepEqual(seen.image.comfy.running, { total: 1, localAI: 1, other: 0 });

  const refused = await s.generate();
  assert.deepEqual([refused.statusCode, refused.body.code, refused.body.error], [503, 'GPU_BUSY', REASONS.comfyOwn]);
  assert.match(refused.body.error, /Local AI's earlier image job/);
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
  const polls = s.b.count('/queue');
  await s.clock.advance(10000);
  assert.equal(s.b.count('/queue'), polls, 'and nothing polls for it');
});

test('a job that finishes in time leaves nothing behind', async t => {
  const s = setup(t, { init: { autoFinish: true } });
  const res = await s.generate();
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual([s.jobs().length, s.tracker.isGpuReserved(), s.h.images.isImageActive(), s.h.images.ownImageJobs.promptIds().length], [0, false, false, 0]);
  assert.equal((await s.gpu.summary()).state, 'idle');
});
