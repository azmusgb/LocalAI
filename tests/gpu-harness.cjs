'use strict';

// Shared by the GPU tests: the image area (app/server/images.js) wired to a fixture fetch, and fixture Ollama and ComfyUI
// backends whose answers a test can change while a request runs.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { RunLedger } = require('../app/run-ledger');
const { unloadResidentModels } = require('../app/text-context');
const { createImages } = require('../app/server/images');
const imageEngines = require('../app/image-engines');

function mockRes() {
  return {
    statusCode: 0,
    body: null,
    json(code, payload) { this.statusCode = code; this.body = payload; }
  };
}

// The image area with a real run ledger. Without `fetch` it gets a fixed Ollama (psModels, psFail, unloadFailFor) and a
// ComfyUI that finishes prompt p-1 at once; with `fetch` (createBackends().fetch) the test owns every answer.
// externalBusy is the admission check: a stub, or a function given the fetch that returns the real one.
function makeImagesHarness(t, { psModels = [], unloadFailFor = new Set(), psFail = false, tracker, externalBusy = null, exclusiveGpu = true, fetch = null, timing } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-coord-'));
  const storage = new Storage({ dataDir: dir });
  const runLedger = new RunLedger({ storage });
  t.after(() => { storage.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const ollamaUnloads = [];
  let comfyPromptCalls = 0;
  const fetchWithTimeout = fetch || (async (url, opts = {}) => {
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
  });

  const ctx = {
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
  };
  const images = createImages(ctx, timing);
  const generate = async (body = {}, req = {}) => {
    const res = mockRes();
    await images.apiGenerateImage(Object.assign(req, { body: { prompt: 'A red barn', checkpoint: 'sdxl.safetensors', enhance: false, ...body } }), res);
    return res;
  };
  return { images, generate, runLedger, ollamaUnloads, getComfyCalls: () => comfyPromptCalls };
}

const OWN_CLIENT = 'local-ai-appliance';
// One item of ComfyUI's GET /queue: [number, prompt_id, prompt, extra_data, outputs_to_execute].
const queueItem = (promptId, clientId, n = 1) => [n, promptId, {}, clientId === undefined ? {} : { client_id: clientId }, ['9']];
const psModel = (name, extra = {}) => ({ name, model: name, size: 4000, size_vram: 4000, context_length: 8192, expires_at: '2026-12-06T18:16:00.000Z', ...extra });
const netError = (...codes) => Object.assign(new TypeError('fetch failed'), {
  cause: codes.length === 1 ? Object.assign(new Error(`connect ${codes[0]}`), { code: codes[0] })
    : Object.assign(new AggregateError(codes.map(code => Object.assign(new Error(`connect ${code}`), { code }))), { code: codes[0] })
});
const BAD_JSON = Symbol('a body that is not JSON');

// Fixture Ollama and ComfyUI. Set `ps`, `queue` and `stats` to: a payload (200), a number (that HTTP status), an Error
// (thrown: unreachable, timed out) or BAD_JSON. ComfyUI behaves like the real one where the tests depend on it: POST
// /prompt puts the prompt in the queue under the client id it was sent with, and finish(id) takes it out and writes its
// history (autoFinish: at once, so an admitted image returns). `calls` is every request, with its method.
function createBackends(init = {}) {
  const b = {
    ps: { models: [] },
    queue: null, // null: the simulated queue below
    stats: { system: {}, devices: [{ name: 'cuda:0 Fixture GPU', type: 'cuda', vram_total: 6 * 1024 ** 3, vram_free: 5 * 1024 ** 3 }] },
    running: [], pending: [], history: {}, calls: [], submitted: [], autoFinish: false,
    ...init
  };
  const reply = value => {
    if (value instanceof Error) throw value;
    if (typeof value === 'number') return { ok: false, status: value, json: async () => ({}), text: async () => '' };
    const read = async () => { if (value === BAD_JSON) throw new SyntaxError('Unexpected token < in JSON'); return value; };
    return { ok: true, status: 200, json: read, text: async () => JSON.stringify(await read()) };
  };
  b.finish = id => {
    b.running = b.running.filter(item => item[1] !== id);
    b.pending = b.pending.filter(item => item[1] !== id);
    b.history[id] = { status: { status_str: 'success' }, outputs: { 9: { images: [{ filename: `${id}.png`, subfolder: '', type: 'output' }] } } };
  };
  b.posts = () => b.calls.filter(c => c.method !== 'GET').map(c => new URL(c.url).pathname);
  b.count = pathname => b.calls.filter(c => new URL(c.url).pathname === pathname).length;
  b.fetch = async (url, opts = {}) => {
    b.calls.push({ url, method: String(opts.method || 'GET').toUpperCase() });
    const p = new URL(url).pathname;
    if (p === '/api/ps') return reply(b.ps);
    if (p === '/queue') return reply(b.queue ?? { queue_running: b.running, queue_pending: b.pending });
    if (p === '/system_stats') return reply(b.stats);
    if (p === '/object_info/CheckpointLoaderSimple') return reply({ CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sdxl.safetensors']] } } } });
    if (p === '/prompt') {
      const id = `p-${b.submitted.length + 1}`;
      b.submitted.push(id);
      b.running.push(queueItem(id, JSON.parse(opts.body).client_id, b.submitted.length));
      if (b.autoFinish) b.finish(id);
      return reply({ prompt_id: id });
    }
    if (p.startsWith('/history/')) { const id = decodeURIComponent(p.slice('/history/'.length)); return reply(b.history[id] ? { [id]: b.history[id] } : {}); }
    return reply({});
  };
  return b;
}

// A clock the test moves. sleep(ms) resolves only when advance() reaches its time, so a job "times out" in milliseconds.
function createClock(start = Date.parse('2026-12-06T18:00:00.000Z')) {
  const timers = [];
  const clock = {
    t: start,
    now: () => clock.t,
    sleep: ms => new Promise(resolve => { timers.push({ at: clock.t + ms, resolve }); }),
    // Moves time forward in steps, letting the code that was waiting run after each step.
    async advance(ms, step = 1000) {
      for (let left = ms; left > 0; left -= step) {
        clock.t += Math.min(step, left);
        for (const timer of timers.filter(x => x.at <= clock.t)) { timers.splice(timers.indexOf(timer), 1); timer.resolve(); }
        await clock.settle();
      }
    },
    async settle() { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); }
  };
  return clock;
}

module.exports = { BAD_JSON, OWN_CLIENT, createBackends, createClock, makeImagesHarness, mockRes, netError, psModel, queueItem };
