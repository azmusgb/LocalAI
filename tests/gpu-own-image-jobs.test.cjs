'use strict';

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
