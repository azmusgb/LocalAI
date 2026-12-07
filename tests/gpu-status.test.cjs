'use strict';

// GET /api/gpu (app/gpu.js): what holds the shared GPU now and whether an image could start. Read-only. Every source says
// whether it was read; a failed read is null and "unknown", never an empty list, 0 or idle. The route's wouldRefuseImage
// comes from a pure function, and one test here runs the same fixtures through it and through the real image admission
// so the two cannot drift.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createModelUsageTracker } = require('../app/text-context');
const { classifyComfyQueue, createExternalGpuCheck, createGpuStatus, imageAdmission, ollamaNotRunning, REASONS } = require('../app/gpu');
const { BAD_JSON, OWN_CLIENT, createBackends, makeImagesHarness, netError, psModel, queueItem } = require('./gpu-harness.cjs');
const { spawnAppServer, stopChild, removeTree } = require('./spawn-server.cjs');

const T0 = Date.parse('2026-12-06T18:00:00.000Z');
const NO_JOBS = { promptIds: () => [], observeQueue() {}, snapshot: () => ({ active: false, waiting: [], unresolved: [] }) };

// The route's reader over fixture backends. `area` stands in for the image area ({ isImageActive, ownImageJobs }).
function status(b, { tracker = createModelUsageTracker(), exclusiveGpu = false, area = { isImageActive: () => false, ownImageJobs: NO_JOBS }, missionQueue = () => ({ active: 0, waiting: 0 }), comfyUrl = 'http://comfy.test', ...rest } = {}) {
  const clock = { t: T0 };
  const gpu = createGpuStatus({
    ollamaUrl: 'http://ollama.test', comfyUrl, fetchWithTimeout: b.fetch, tracker, exclusiveGpu, keepAlive: '2m', missionQueue,
    images: () => area, json: (res, code, body) => { res.statusCode = code; res.body = body; }, now: () => clock.t, ...rest
  });
  return { gpu, tracker, clock };
}
const SOURCE_KEYS = ['checked_at', 'error', 'state'];

test('idle: nothing loaded, nothing queued; every part is its own field and every source says it was read', async () => {
  const b = createBackends();
  const s = await status(b).gpu.summary();
  assert.deepEqual(Object.keys(s).sort(), ['age_ms', 'as_of', 'image', 'missions', 'policy', 'sources', 'stale', 'state', 'text', 'vram', 'wouldRefuseImage']);
  assert.equal(s.state, 'idle');
  assert.equal(s.as_of, '2026-12-06T18:00:00.000Z');
  assert.equal(s.stale, false);
  for (const name of ['ollama', 'comfy', 'vram']) {
    assert.deepEqual(Object.keys(s.sources[name]).sort(), SOURCE_KEYS, name);
    assert.deepEqual([s.sources[name].state, s.sources[name].error, s.sources[name].checked_at], ['ok', null, s.as_of], name);
  }
  assert.deepEqual(s.policy, { exclusive: false, keepAlive: '2m' });
  assert.deepEqual(s.text, { active: [], activeCount: 0, resident: [] });
  assert.deepEqual(s.image, { reserved: false, active: false, waiters: 0, unresolved: [], comfy: { running: { total: 0, localAI: 0, other: 0 }, pending: { total: 0, localAI: 0, other: 0 } } });
  assert.deepEqual(s.missions, { active: 0, waiting: 0 });
  assert.deepEqual(s.vram, { device: 'cuda:0 Fixture GPU', totalBytes: 6 * 1024 ** 3, freeBytes: 5 * 1024 ** 3 });
  assert.deepEqual(s.wouldRefuseImage, { refuse: false, code: null, reason: null, until: null });
});

test('text resident: a loaded model Local AI is not using, with its size, VRAM share and expiry; the refusal carries until', async () => {
  const b = createBackends({ ps: { models: [psModel('qwen3:4b-instruct-32k', { size: 4000, size_vram: 3000, expires_at: '2026-12-06T18:16:00Z' })] } });
  const s = await status(b).gpu.summary();
  assert.equal(s.state, 'text_resident');
  assert.deepEqual(s.text.resident, [{ name: 'qwen3:4b-instruct-32k', sizeBytes: 4000, sizeVramBytes: 3000, gpuOffloadPct: 75, contextLength: 8192, expiresAt: '2026-12-06T18:16:00Z', heldByLocalAI: false }]);
  assert.deepEqual(s.text.active, []);
  assert.deepEqual(s.wouldRefuseImage, { refuse: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: REASONS.ollamaResident(['qwen3:4b-instruct-32k']), until: '2026-12-06T18:16:00.000Z' });
});

test('text active: the tracker holds a model; it is marked heldByLocalAI and an image is refused as GPU_BUSY', async () => {
  const b = createBackends({ ps: { models: [psModel('qwen3:4b-instruct-32k'), psModel('gemma3:4b')] } });
  const h = status(b);
  const release = h.tracker.track('qwen3:4b-instruct-32k');
  const s = await h.gpu.summary();
  assert.equal(s.state, 'text_active');
  assert.deepEqual(s.text.active, ['qwen3:4b-instruct-32k']);
  assert.equal(s.text.activeCount, 1);
  assert.deepEqual(s.text.resident.map(m => [m.name, m.heldByLocalAI]), [['qwen3:4b-instruct-32k', true], ['gemma3:4b', false]]);
  assert.deepEqual(s.wouldRefuseImage, { refuse: true, code: 'GPU_BUSY', reason: REASONS.activeInference(['qwen3:4b-instruct-32k']), until: null });
  release();
});

test('image active: the route answers while an image job holds the reservation, with text waiting behind it', async () => {
  const b = createBackends({ running: [queueItem('p-1', OWN_CLIENT)] });
  const jobs = { ...NO_JOBS, promptIds: () => ['p-1'], snapshot: () => ({ active: true, waiting: ['p-1'], unresolved: [] }) };
  const h = status(b, { area: { isImageActive: () => true, ownImageJobs: jobs }, missionQueue: () => ({ active: 1, waiting: 2 }) });
  const reservation = h.tracker.tryReserveGpu();
  const waiting = h.tracker.acquire('qwen3:4b-instruct-32k', { timeoutMs: 5000 });
  const s = await h.gpu.summary();
  assert.equal(s.state, 'image_active');
  assert.deepEqual(s.image, { reserved: true, active: true, waiters: 1, unresolved: [], comfy: { running: { total: 1, localAI: 1, other: 0 }, pending: { total: 0, localAI: 0, other: 0 } } });
  assert.deepEqual(s.missions, { active: 1, waiting: 2 });
  assert.deepEqual(s.wouldRefuseImage, { refuse: true, code: 'GPU_BUSY', reason: REASONS.imageReserved, until: null });
  reservation.release();
  (await waiting)();
});

test('external image: another client\'s ComfyUI work is counted apart from Local AI\'s; an item that cannot be read is theirs', async () => {
  const b = createBackends({ queue: { queue_running: [queueItem('x-1', 'someone-else')], queue_pending: [queueItem('x-2'), 'junk', [3]] } });
  const s = await status(b).gpu.summary();
  assert.equal(s.state, 'external_image');
  assert.deepEqual(s.image.comfy, { running: { total: 1, localAI: 0, other: 1 }, pending: { total: 3, localAI: 0, other: 3 } });
  assert.deepEqual(s.image.unresolved, []);
  assert.deepEqual(s.wouldRefuseImage, { refuse: true, code: 'GPU_BUSY', reason: 'ComfyUI is busy with an external image job.', until: null });
});

test('after a restart: a prompt under Local AI\'s client id is listed as its unresolved job (client id only), not external work and not idle', async () => {
  const b = createBackends({ queue: { queue_running: [queueItem('old-1', OWN_CLIENT)], queue_pending: [] } });
  const h = status(b); // an empty tracker and no recorded prompt ids, as after a restart
  const s = await h.gpu.summary();
  assert.equal(h.tracker.activeCount(), 0);
  assert.equal(s.state, 'image_unresolved');
  assert.deepEqual(s.image.unresolved, [{ promptId: 'old-1', runId: null, since: null, holdsReservation: false, holdUntil: null, inQueue: 'running', recognisedBy: 'client_id', ownership: 'client_id_only' }]);
  assert.deepEqual(s.image.comfy.running, { total: 1, localAI: 1, other: 0 });
  assert.deepEqual([s.image.reserved, s.image.active], [false, false]);
  assert.equal(s.wouldRefuseImage.code, 'GPU_BUSY');
  // The client id is correlation, not proof, and the reason says so.
  assert.equal(s.wouldRefuseImage.reason, REASONS.comfyOwnClientId);
  assert.match(s.wouldRefuseImage.reason, /submitted under Local AI's client id that this process is not tracking \(after a restart or a timed-out request, or another instance\)/);
  assert.doesNotMatch(s.wouldRefuseImage.reason, /external/);
});

// Each failure of the Ollama read: what the route says, and the code admission gives for it.
const OLLAMA_FAILURES = [
  ['HTTP error', 503, 'HTTP 503', 'GPU_UNLOAD_FAILED'],
  ['timeout', new Error('Request timed out'), 'Request timed out', 'GPU_OWNERSHIP_UNCERTAIN'],
  ['name that does not resolve', netError('ENOTFOUND'), 'fetch failed (ENOTFOUND)', 'GPU_OWNERSHIP_UNCERTAIN'],
  ['body that is not JSON', BAD_JSON, 'Unexpected token < in JSON', 'GPU_OWNERSHIP_UNCERTAIN'],
  ['reply with no model list', {}, 'Malformed Ollama /api/ps: models array required', 'GPU_OWNERSHIP_UNCERTAIN'],
  ['model with no name', { models: [{ name: '' }] }, 'Malformed Ollama /api/ps: model name required', 'GPU_OWNERSHIP_UNCERTAIN']
];
for (const [what, ps, error, code] of OLLAMA_FAILURES) {
  test(`Ollama unreadable (${what}): resident is null, never an empty list; the state is unknown and an image is refused`, async () => {
    const s = await status(createBackends({ ps })).gpu.summary();
    assert.deepEqual([s.sources.ollama.state, s.sources.ollama.error], ['failed', error]);
    assert.equal(s.sources.comfy.state, 'ok');
    assert.equal(s.text.resident, null);
    assert.equal(s.state, 'unknown');
    assert.deepEqual([s.wouldRefuseImage.refuse, s.wouldRefuseImage.code, s.wouldRefuseImage.until], [true, code, null]);
    assert.ok(s.image.comfy, 'the ComfyUI side is still reported');
  });
}

const COMFY_FAILURES = [
  ['HTTP error', 500, 'HTTP 500', REASONS.comfyUnavailable],
  ['unreachable', netError('ECONNREFUSED'), 'fetch failed (ECONNREFUSED)', REASONS.comfyUnavailable],
  ['body that is not JSON', BAD_JSON, 'Unexpected token < in JSON', REASONS.comfyUnavailable],
  ['reply that is not a queue', { queue_running: [] }, 'ComfyUI queue response is malformed', REASONS.comfyMalformed]
];
for (const [what, queue, error, reason] of COMFY_FAILURES) {
  test(`ComfyUI queue unreadable (${what}): image.comfy is null, never 0 jobs; the state is unknown and an image is refused`, async () => {
    const s = await status(createBackends({ queue, ps: { models: [psModel('qwen3:4b')] } })).gpu.summary();
    assert.deepEqual([s.sources.comfy.state, s.sources.comfy.error], ['failed', error]);
    assert.equal(s.sources.ollama.state, 'ok');
    assert.equal(s.image.comfy, null);
    assert.equal(s.state, 'unknown');
    assert.equal(s.text.resident.length, 1, 'the Ollama side is still reported');
    assert.deepEqual(s.wouldRefuseImage, { refuse: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason, until: null });
  });
}

test('both sources unreadable: unknown, both null, refused; what Local AI knows of its own work is still there', async () => {
  const h = status(createBackends({ ps: new Error('Request timed out'), queue: new Error('Request timed out'), stats: new Error('Request timed out') }));
  const release = h.tracker.track('qwen3:4b');
  const s = await h.gpu.summary();
  assert.equal(s.state, 'unknown');
  assert.deepEqual([s.sources.ollama.state, s.sources.comfy.state, s.sources.vram.state], ['failed', 'failed', 'failed']);
  assert.deepEqual([s.text.resident, s.image.comfy, s.vram], [null, null, null]);
  assert.deepEqual(s.text.active, ['qwen3:4b']);
  assert.equal(s.wouldRefuseImage.refuse, true);
  release();
});

test('VRAM is an optional third source: when ComfyUI gives no figure it is null and nothing else changes', async () => {
  for (const [stats, error] of [[500, 'HTTP 500'], [{ devices: [] }, 'ComfyUI reported no device VRAM'], [{ devices: [{ name: 'cpu', vram_total: 'lots' }] }, 'ComfyUI reported no device VRAM'], [BAD_JSON, 'Unexpected token < in JSON']]) {
    const s = await status(createBackends({ stats })).gpu.summary();
    assert.deepEqual([s.sources.vram.state, s.sources.vram.error, s.vram], ['failed', error, null]);
    assert.equal(s.state, 'idle');
    assert.equal(s.wouldRefuseImage.refuse, false);
  }
});

test('until is given only when resident models are the sole reason and each reports its expiry: the latest of them', async () => {
  const two = { models: [psModel('a', { expires_at: '2026-12-06T18:16:00Z' }), psModel('b', { expires_at: '2026-12-06T18:40:00Z' })] };
  assert.equal((await status(createBackends({ ps: two })).gpu.summary()).wouldRefuseImage.until, '2026-12-06T18:40:00.000Z');
  // One model without an expiry: no time can be given.
  const oneBlank = { models: [psModel('a'), psModel('b', { expires_at: undefined })] };
  assert.equal((await status(createBackends({ ps: oneBlank })).gpu.summary()).wouldRefuseImage.until, null);
  // Another reason comes first (someone else's image job): no time, though models are resident.
  const busy = await status(createBackends({ ps: two, queue: { queue_running: [queueItem('x', 'other')], queue_pending: [] } })).gpu.summary();
  assert.deepEqual([busy.wouldRefuseImage.code, busy.wouldRefuseImage.until], ['GPU_BUSY', null]);
  // Local AI's own text request: no time.
  const h = status(createBackends({ ps: two }));
  const release = h.tracker.track('a');
  assert.equal((await h.gpu.summary()).wouldRefuseImage.until, null);
  release();
  // An exclusive host is not refused for a resident model at all.
  const exclusive = await status(createBackends({ ps: two }), { exclusiveGpu: true }).gpu.summary();
  assert.deepEqual(exclusive.policy, { exclusive: true, keepAlive: '2m' });
  assert.deepEqual(exclusive.wouldRefuseImage, { refuse: false, code: null, reason: null, until: null });
});

test('only GET requests leave the route, to /api/ps, /queue and /system_stats and nowhere else', async () => {
  for (const init of [{}, { ps: { models: [psModel('qwen3:4b')] } }, { ps: 503, queue: 500 }, { queue: { queue_running: [queueItem('old-1', OWN_CLIENT)], queue_pending: [] } }]) {
    const b = createBackends(init);
    const h = status(b);
    await h.gpu.summary();
    const res = {};
    await h.gpu.api({}, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(b.calls.map(c => c.method), ['GET', 'GET', 'GET']);
    assert.deepEqual(b.calls.map(c => new URL(c.url).pathname).sort(), ['/api/ps', '/queue', '/system_stats']);
  }
});

test('polling cannot multiply upstream requests: one read at a time, reused for 2 s; an old observation is served as stale', async () => {
  const b = createBackends();
  let hold;
  const gate = new Promise(resolve => { hold = resolve; });
  const fetchWithTimeout = async (...args) => { await gate; return b.fetch(...args); };
  const h = status(b, { fetchWithTimeout });
  const many = Array.from({ length: 12 }, () => h.gpu.summary());
  hold();
  const answers = await Promise.all(many);
  assert.equal(b.calls.length, 3, 'twelve callers at once shared one set of reads');
  assert.ok(answers.every(a => a.as_of === answers[0].as_of));
  h.clock.t += 1900;
  const cached = await h.gpu.summary();
  assert.equal(b.calls.length, 3, 'inside 2 s nothing is read again');
  assert.deepEqual([cached.age_ms, cached.stale, cached.as_of], [1900, false, answers[0].as_of]);
  h.clock.t += 200;
  const fresh = await h.gpu.summary();
  assert.equal(b.calls.length, 6, 'after 2 s it reads once more');
  assert.deepEqual([fresh.age_ms, fresh.stale], [0, false]);

  // If an observation is ever served older than the limit, it says so instead of passing as current.
  const slow = status(createBackends(), { cacheMs: 60000, staleMs: 5000 });
  await slow.gpu.summary();
  slow.clock.t += 5001;
  const old = await slow.gpu.summary();
  assert.deepEqual([old.age_ms, old.stale], [5001, true]);
  assert.equal(old.as_of, '2026-12-06T18:00:00.000Z');
});

test('Ollama not running (every address refused the connection) is "unknown", not "failed" and not an empty list', async () => {
  const s = await status(createBackends({ ps: netError('ECONNREFUSED', 'ECONNREFUSED') })).gpu.summary();
  assert.deepEqual([s.sources.ollama.state, s.sources.ollama.error], ['unknown', 'Ollama is not running at its address (connection refused)']);
  assert.equal(s.text.resident, null);
  assert.equal(s.state, 'unknown');
  assert.equal(s.wouldRefuseImage.refuse, false, 'as admission: a server that is not running holds no model');
});

test('ollamaNotRunning: only a refusal from every address tried, or a port fetch never sends to', () => {
  assert.equal(ollamaNotRunning(netError('ECONNREFUSED')), true);
  assert.equal(ollamaNotRunning(netError('ECONNREFUSED', 'ECONNREFUSED')), true);
  assert.equal(ollamaNotRunning(Object.assign(new TypeError('fetch failed'), { cause: new Error('bad port') })), true);
  // One address refused, the other did not answer in time: the slow one may be Ollama under load.
  assert.equal(ollamaNotRunning(netError('ECONNREFUSED', 'ETIMEDOUT')), false);
  assert.equal(ollamaNotRunning(netError('ETIMEDOUT', 'ECONNREFUSED')), false);
  assert.equal(ollamaNotRunning(netError('ECONNREFUSED', 'EHOSTUNREACH')), false);
  // The appliance: host.docker.internal is an IPv4 address that reaches the host and an IPv6 one with no route.
  assert.equal(ollamaNotRunning(netError('ECONNREFUSED', 'ENETUNREACH')), true);
  assert.equal(ollamaNotRunning(netError('ENETUNREACH', 'ECONNREFUSED')), true);
  assert.equal(ollamaNotRunning(netError('ENETUNREACH')), false, 'no route alone is not a refusal');
  assert.equal(ollamaNotRunning(netError('ENETUNREACH', 'ETIMEDOUT')), false);
  assert.equal(ollamaNotRunning(netError('ECONNREFUSED', 'ENETUNREACH', 'ETIMEDOUT')), false);
  for (const code of ['ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EHOSTUNREACH', 'EAI_AGAIN']) assert.equal(ollamaNotRunning(netError(code)), false, code);
  assert.equal(ollamaNotRunning(new Error('Request timed out')), false);
  assert.equal(ollamaNotRunning(new SyntaxError('Unexpected token')), false);
  assert.equal(ollamaNotRunning(null), false);
});

test('classifyComfyQueue: own by recorded prompt id first, by client id second; anything else is other; not a queue is null', () => {
  const q = classifyComfyQueue({
    queue_running: [queueItem('mine-by-id', 'renamed-client')],
    queue_pending: [queueItem('mine-by-client', OWN_CLIENT), queueItem('theirs', 'someone'), queueItem('no-client'), [7, 'short'], null, 'junk', [8, 99, {}, { client_id: OWN_CLIENT }]]
  }, { ownPromptIds: ['mine-by-id'] });
  assert.deepEqual(q.items.map(i => [i.promptId, i.phase, i.own, i.by]), [
    ['mine-by-id', 'running', true, 'prompt_id'], ['mine-by-client', 'pending', true, 'client_id'], ['theirs', 'pending', false, null],
    ['no-client', 'pending', false, null], ['short', 'pending', false, null], [null, 'pending', false, null], [null, 'pending', false, null],
    [null, 'pending', true, 'client_id'] // no readable prompt id, but it says it is Local AI's
  ]);
  assert.deepEqual(q.running, { total: 1, localAI: 1, other: 0 });
  assert.deepEqual(q.pending, { total: 7, localAI: 2, other: 5 });
  for (const bad of [null, undefined, {}, [], { queue_running: [] }, { queue_running: {}, queue_pending: [] }, 'queue']) assert.equal(classifyComfyQueue(bad), null);
});

test('a prompt id this process recorded is its own for certain: every id is kept, each with how it was recognised', async () => {
  const b = createBackends({ queue: { queue_running: [queueItem('p-1')], queue_pending: [queueItem('p-2', OWN_CLIENT), queueItem('old-9', OWN_CLIENT)] } });
  const jobs = { ...NO_JOBS, promptIds: () => ['p-1', 'p-2', 'p-gone'], snapshot: () => ({ active: false, waiting: [], unresolved: [
    { promptId: 'p-1', runId: 'run-a', since: '2026-12-06T17:50:00.000Z' }, { promptId: 'p-2', runId: 'run-b', since: '2026-12-06T17:55:00.000Z' }, { promptId: 'p-gone', runId: 'run-c', since: '2026-12-06T17:40:00.000Z' }] }) };
  const s = await status(b, { area: { isImageActive: () => false, ownImageJobs: jobs } }).gpu.summary();
  assert.equal(s.state, 'image_unresolved');
  assert.deepEqual(s.image.unresolved, [
    { promptId: 'p-1', runId: 'run-a', since: '2026-12-06T17:50:00.000Z', holdsReservation: false, holdUntil: null, inQueue: 'running', recognisedBy: 'prompt_id', ownership: 'tracked' },
    { promptId: 'p-2', runId: 'run-b', since: '2026-12-06T17:55:00.000Z', holdsReservation: false, holdUntil: null, inQueue: 'pending', recognisedBy: 'prompt_id', ownership: 'tracked' },
    { promptId: 'old-9', runId: null, since: null, holdsReservation: false, holdUntil: null, inQueue: 'pending', recognisedBy: 'client_id', ownership: 'client_id_only' }
  ], 'p-gone is no longer in the queue, so it is over and not listed');
  assert.equal(s.wouldRefuseImage.reason, REASONS.comfyOwn, 'a tracked prompt gives the firmer wording');
  assert.match(REASONS.comfyOwn, /Local AI's earlier image job/);
});

// ---- The pure function and the real admission, on the same fixtures -------------------------------------------------

// What the real image admission answers: POST /api/images/generate's handler with the real external check and the real
// unload step, over the same fixture backends. { refuse, code, reason }.
async function realAdmission(t, init, { exclusiveGpu = false, prepare = () => {} } = {}) {
  const b = createBackends({ ...init, autoFinish: true });
  const tracker = createModelUsageTracker();
  let h = null;
  const externalBusy = createExternalGpuCheck({ comfyUrl: 'http://comfy.test', ollamaUrl: 'http://ollama.test', fetchWithTimeout: b.fetch, exclusiveGpu, isImageActive: () => h.images.isImageActive(), ownImageJobs: () => h.images.ownImageJobs });
  h = makeImagesHarness(t, { tracker, exclusiveGpu, externalBusy, fetch: b.fetch });
  const cleanup = prepare(tracker) || (() => {});
  const res = await h.generate();
  cleanup();
  return { answer: res.statusCode === 200 ? { refuse: false, code: null, reason: null } : { refuse: true, code: res.body.code, reason: res.body.error }, b, status: res.statusCode };
}
async function routeAnswer(init, { exclusiveGpu = false, prepare = () => {} } = {}) {
  const h = status(createBackends(init), { exclusiveGpu });
  const cleanup = prepare(h.tracker) || (() => {});
  const { refuse, code, reason } = (await h.gpu.summary()).wouldRefuseImage;
  cleanup();
  return { refuse, code, reason };
}
const reserve = tracker => tracker.tryReserveGpu().release;
const SCENARIOS = [
  ['nothing loaded, nothing queued', {}, {}, [false, null]],
  ['a resident model on a shared GPU', { ps: { models: [psModel('qwen3:4b')] } }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['two resident models on a shared GPU', { ps: { models: [psModel('a'), psModel('b')] } }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['a resident model on an exclusive GPU', { ps: { models: [psModel('qwen3:4b')] } }, { exclusiveGpu: true }, [false, null]],
  ['Local AI running text', { ps: { models: [psModel('qwen3:4b')] } }, { prepare: tracker => tracker.track('qwen3:4b') }, [true, 'GPU_BUSY']],
  ['Local AI running text on an exclusive GPU', { ps: { models: [psModel('qwen3:4b')] } }, { exclusiveGpu: true, prepare: tracker => tracker.track('qwen3:4b') }, [true, 'GPU_BUSY']],
  ['another image holds the reservation', {}, { prepare: reserve }, [true, 'GPU_BUSY']],
  ['another client\'s job running in ComfyUI', { queue: { queue_running: [queueItem('x', 'someone')], queue_pending: [] } }, {}, [true, 'GPU_BUSY']],
  ['another client\'s job pending, exclusive GPU', { queue: { queue_running: [], queue_pending: [queueItem('x')] } }, { exclusiveGpu: true }, [true, 'GPU_BUSY']],
  ['Local AI\'s own earlier job in ComfyUI (after a restart)', { queue: { queue_running: [queueItem('old', OWN_CLIENT)], queue_pending: [] } }, {}, [true, 'GPU_BUSY']],
  ['own and another client\'s jobs together', { queue: { queue_running: [queueItem('old', OWN_CLIENT)], queue_pending: [queueItem('x', 'someone')] } }, {}, [true, 'GPU_BUSY']],
  ['ComfyUI queue HTTP error', { queue: 500 }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['ComfyUI queue unreachable', { queue: netError('ECONNREFUSED') }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['ComfyUI queue not JSON', { queue: BAD_JSON }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['ComfyUI queue malformed', { queue: { queue_pending: [] } }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama HTTP error', { ps: 503 }, {}, [true, 'GPU_UNLOAD_FAILED']],
  ['Ollama HTTP error, exclusive GPU', { ps: 500 }, { exclusiveGpu: true }, [true, 'GPU_UNLOAD_FAILED']],
  ['Ollama timed out', { ps: new Error('Request timed out') }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama name does not resolve', { ps: netError('ENOTFOUND') }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama reply not JSON', { ps: BAD_JSON }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama reply with no model list', { ps: {} }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama reply with no model list, exclusive GPU', { ps: { models: 'none' } }, { exclusiveGpu: true }, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama model with no name', { ps: { models: [{ size: 1 }] } }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama refused on one address and timed out on the other', { ps: netError('ECONNREFUSED', 'ETIMEDOUT') }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['Ollama not running (refused on every address)', { ps: netError('ECONNREFUSED', 'ECONNREFUSED') }, {}, [false, null]],
  ['Ollama not running, as the appliance sees it (IPv4 refused, IPv6 has no route)', { ps: netError('ECONNREFUSED', 'ENETUNREACH') }, {}, [false, null]],
  ['Ollama timed out on IPv4 while IPv6 has no route', { ps: netError('ETIMEDOUT', 'ENETUNREACH') }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']],
  ['both unreadable', { ps: 503, queue: 500 }, {}, [true, 'GPU_OWNERSHIP_UNCERTAIN']]
];
for (const [name, init, opts, [refuse, code]] of SCENARIOS) {
  test(`admission and /api/gpu agree: ${name} -> ${refuse ? code : 'admitted'}`, async t => {
    const real = await realAdmission(t, init, opts);
    const route = await routeAnswer(init, opts);
    assert.deepEqual([real.answer.refuse, real.answer.code], [refuse, code], `real admission: ${JSON.stringify(real.answer)}`);
    assert.deepEqual(route, real.answer, 'GET /api/gpu says what admission says, in the same words');
    if (refuse) {
      assert.equal(real.status, 503);
      assert.equal(real.b.submitted.length, 0, 'a refused image never reaches ComfyUI');
      assert.deepEqual(real.b.posts(), [], 'and nothing is unloaded, interrupted or cleared on the way to the refusal');
    }
  });
}

test('the pure function alone: a failed source never admits, whatever else is true', () => {
  const okQueue = { state: 'ok', queue: classifyComfyQueue({ queue_running: [], queue_pending: [] }) };
  const okOllama = { state: 'ok', resident: [] };
  assert.equal(imageAdmission({ comfy: okQueue, ollama: okOllama }).refuse, false);
  for (const exclusive of [false, true]) {
    for (const ollama of [{ state: 'failed', error: 'x' }, { state: 'failed', httpStatus: 500 }, { state: 'ok', resident: null }, { state: 'ok' }, {}, null, undefined]) {
      assert.equal(imageAdmission({ exclusive, comfy: okQueue, ollama }).refuse, true, JSON.stringify(ollama));
    }
    for (const comfy of [{ state: 'failed' }, { state: 'failed', malformed: true }, { state: 'ok', queue: null }, {}, null, undefined]) {
      assert.equal(imageAdmission({ exclusive, comfy, ollama: okOllama }).refuse, true, JSON.stringify(comfy));
    }
  }
});

test('Ollama not running: the image is admitted and nothing at all is sent to Ollama; a refusal mixed with a timeout is refused', async t => {
  const down = await realAdmission(t, { ps: netError('ECONNREFUSED', 'ECONNREFUSED') });
  assert.equal(down.status, 200);
  assert.deepEqual(down.b.posts(), ['/prompt'], 'no unload was sent to a server that is not there');
  assert.equal(down.b.count('/api/ps'), 1, 'and its inventory was not asked for a second time');
  const badPort = await realAdmission(t, { ps: Object.assign(new TypeError('fetch failed'), { cause: new Error('bad port') }) });
  assert.equal(badPort.status, 200);

  // Before this fix one refused address was enough, so a slow Ollama behind a two-address name let the image start.
  const mixed = await realAdmission(t, { ps: netError('ECONNREFUSED', 'ETIMEDOUT') });
  assert.deepEqual([mixed.status, mixed.answer.code], [503, 'GPU_OWNERSHIP_UNCERTAIN']);
  assert.match(mixed.answer.reason, /Could not confirm Ollama GPU ownership/);
  assert.equal(mixed.b.submitted.length, 0);
});

test('no ComfyUI address: that source is "unknown" (nothing to read), as admission skips it; an unreadable mission queue is null', async () => {
  const b = createBackends({ ps: { models: [psModel('qwen3:4b')] } });
  const s = await status(b, { comfyUrl: '', missionQueue: () => { throw new Error('not ready'); } }).gpu.summary();
  assert.deepEqual([s.sources.comfy.state, s.sources.comfy.error, s.sources.vram.state], ['unknown', 'No ComfyUI address is set', 'unknown']);
  assert.deepEqual([s.state, s.image.comfy, s.vram, s.missions], ['unknown', null, null, null]);
  assert.deepEqual(b.calls.map(c => new URL(c.url).pathname), ['/api/ps']);
  const check = createExternalGpuCheck({ comfyUrl: '', ollamaUrl: 'http://ollama.test', fetchWithTimeout: b.fetch, exclusiveGpu: false });
  const real = await check();
  assert.deepEqual([s.wouldRefuseImage.refuse, s.wouldRefuseImage.code, s.wouldRefuseImage.reason], [real.busy, real.code, real.reason]);
  assert.equal(real.code, 'GPU_OWNERSHIP_UNCERTAIN');
});

// ---- Through the appliance -----------------------------------------------------------------------------------------

test('GET /api/gpu through the appliance: answers like /api/busy does under sign-in, and says unknown when nothing can be read', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-gpu-api-')), lockedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-gpu-api-'));
  const env = { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9', COMFY_URL: 'http://127.0.0.1:9', LOCALAI_KEEP_ALIVE: '2m' };
  const open = spawnAppServer({ env });
  const required = spawnAppServer({ env: { ...env, DATA_DIR: lockedDir, WORKSPACE_ROOT: lockedDir, LOCALAI_SIGN_IN: 'required' } });
  t.after(async () => { await stopChild(open.child); await stopChild(required.child); removeTree(dataDir); removeTree(lockedDir); });
  const [base, locked] = await Promise.all([open.ready, required.ready]);
  const remote = { 'X-Forwarded-For': '10.0.0.77' }; // as a device on the LAN, through the proxy, not signed in

  const r = await fetch(`${base}/api/gpu`);
  assert.equal(r.status, 200);
  const s = await r.json();
  assert.equal(s.state, 'unknown');
  assert.deepEqual(s.policy, { exclusive: false, keepAlive: '2m' });
  assert.equal(s.sources.ollama.state, 'unknown', 'port 9 is one fetch never sends to: nothing is set up to read');
  assert.equal(s.sources.comfy.state, 'failed');
  assert.deepEqual([s.text.resident, s.image.comfy, s.vram], [null, null, null]);
  assert.deepEqual(s.text.active, []);
  assert.deepEqual(s.missions, { active: 0, waiting: 0 });
  assert.equal(s.wouldRefuseImage.refuse, true);
  assert.doesNotMatch(JSON.stringify(s), /127\.0\.0\.1|localai-gpu-api/, 'no address or path in the answer');

  // The older reads say the same of the failed sources: unknown (null), not an empty list or 0.
  const external = (await (await fetch(`${base}/api/busy?external=1`)).json()).external;
  assert.deepEqual([external.ollama.state, external.ollama.residentModels, external.comfy.state, external.comfy.runningCount], ['unavailable', null, 'unavailable', null]);
  assert.equal(external.overallState, 'telemetry_unavailable');
  const models = await fetch(`${base}/api/models`);
  const listed = await models.json();
  assert.equal(models.status, 502);
  assert.deepEqual([listed.available, listed.runtimeAvailable, listed.loaded, listed.loadedCount, listed.defaultLoaded], [false, false, null, null, null]);

  // /api/capabilities has its own fallback for a model read that failed: the same unknowns, not [] / 0 / false.
  const caps = (await (await fetch(`${base}/api/capabilities`)).json()).models;
  assert.deepEqual([caps.available, caps.runtimeAvailable, caps.loaded, caps.loadedCount, caps.defaultLoaded], [false, false, null, null, null]);

  // The same access rule as /api/busy, whatever that rule is: report mode lets a LAN device read, required refuses it.
  for (const [origin, want] of [[base, 200], [locked, 401]]) {
    const [busy, gpu] = await Promise.all([fetch(`${origin}/api/busy`, { headers: remote }), fetch(`${origin}/api/gpu`, { headers: remote })]);
    assert.deepEqual([busy.status, gpu.status], [want, want]);
  }
  assert.equal((await fetch(`${locked}/api/gpu`)).status, 200, 'the host itself still reads it');
  // Read-only: no other method is served.
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const [busy, gpu] = await Promise.all([fetch(`${base}/api/busy`, { method }), fetch(`${base}/api/gpu`, { method })]);
    assert.equal(gpu.status, busy.status, method);
    assert.notEqual(gpu.status, 200, method);
  }
});

test('the one-word state is image_active while an image request holds the reservation, before its job has started', () => {
  const { gpuState } = require('../app/gpu');
  const quiet = { sourcesOk: true, imageActive: false, unresolved: 0, activeCount: 0, comfyOther: 0, resident: 0 };
  assert.equal(gpuState(quiet), 'idle');
  assert.equal(gpuState({ ...quiet, reserved: true }), 'image_active', 'admission is still reading ComfyUI and Ollama: not idle');
  assert.equal(gpuState({ ...quiet, reserved: true, resident: 1 }), 'image_active');
  assert.equal(gpuState({ ...quiet, reserved: true, sourcesOk: false }), 'unknown', 'a failed source still wins');
  // A reservation kept by a timed-out job is not a request drawing an image.
  assert.equal(gpuState({ ...quiet, reserved: true, heldByOwnJob: true, unresolved: 1 }), 'image_unresolved');
  assert.equal(gpuState({ ...quiet, reserved: true, heldByOwnJob: true, imageActive: true, unresolved: 1 }), 'image_active');
  assert.equal(imageAdmission({ reserved: true, heldByOwnJob: true }).reason, REASONS.ownImageHeld);
  assert.equal(imageAdmission({ reserved: true }).reason, REASONS.imageReserved);
});
