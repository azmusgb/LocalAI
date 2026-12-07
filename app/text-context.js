'use strict';

// One context size for the chat model, kept warm, and trimmed to fit. On the 6 GB GPU an 8192 context stays fully
// resident (about 3.9 GB, 74 tok/s); 32768 spills to the CPU (26 tok/s) and a different num_ctx forces a reload.

// Settings from the environment are validated: a bad value warns once and the default is used, so a typo can't break chat.
function parseNumCtx(raw, fallback, name, warn = console.warn) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 2048 && n <= 131072) return n;
  warn(`${name}=${JSON.stringify(raw)} is not an integer from 2048 to 131072; using ${fallback}`);
  return fallback;
}
function parseKeepAlive(raw, warn = console.warn) {
  if (raw === undefined || raw === '') return '30m';
  if (/^(-1|0|\d+(\.\d+)?(s|m|h))$/.test(raw)) return raw === '-1' || raw === '0' ? Number(raw) : raw;
  warn(`LOCALAI_KEEP_ALIVE=${JSON.stringify(raw)} is not a duration like 30m, 1h, 0 or -1; using 30m`);
  return '30m';
}

const TEXT_NUM_CTX = parseNumCtx(process.env.LOCALAI_NUM_CTX, 8192, 'LOCALAI_NUM_CTX');
// The patch planner is rare and code-heavy and needs its whole source context plus room for a JSON answer; the
// reload when its context differs from the chat context is accepted.
const TEXT_NUM_CTX_LARGE = parseNumCtx(process.env.LOCALAI_NUM_CTX_LARGE, 32768, 'LOCALAI_NUM_CTX_LARGE');
const LARGE_ANSWER_RESERVE = 4096;
// Mission workers and the coordinator. At 32768 the 4B model loads at 7.9 GB and runs half on the CPU (prompt reading
// about 113 tokens/s); 12288 is about 4.5 GB, close to fitting the 6 GB GPU beside the desktop, and holds the opening
// evidence (mission-evidence.js evidenceTokenBudget), a few tool results and the answer.
const MISSION_NUM_CTX = parseNumCtx(process.env.LOCALAI_MISSION_NUM_CTX, 12288, 'LOCALAI_MISSION_NUM_CTX');
const MISSION_ANSWER_RESERVE = 2048;
const TEXT_KEEP_ALIVE = parseKeepAlive(process.env.LOCALAI_KEEP_ALIVE);
const ANSWER_RESERVE = 1024;
const CHARS_PER_TOKEN = 3.5;
const UNLOAD_WAIT_MS = 2000;
const MIN_KEPT_CHARS = 200;
const CUT_MARK = '\n…\n';

const estimateTokens = text => Math.ceil(String(text || '').length / CHARS_PER_TOKEN);
const sizeOf = ms => ms.reduce((n, m) => n + String(m.content || '').length, 0);

// Trims messages so the estimated prompt fits numCtx minus the room reserved for the answer. The first system
// message and the newest message are kept; sources (messages marked kind: 'sources') go first, then the oldest
// turns, then project notes (kind: 'memory', whole: app/project-memory.js); a last message that is still too big
// is cut from the front rather than dropped. Pure; returns new objects.
function fitMessages(messages, { numCtx = TEXT_NUM_CTX, reserve = ANSWER_RESERVE } = {}) {
  const budget = Math.max(MIN_KEPT_CHARS, Math.floor((numCtx - reserve) * CHARS_PER_TOKEN));
  let out = (messages || []).map(m => ({ ...m, content: String(m.content ?? '') }));
  const over = () => sizeOf(out) - budget;

  // 1. Sources: shorten, then drop, until the prompt fits.
  for (const m of out) {
    if (m.kind !== 'sources' || over() <= 0) continue;
    const keep = m.content.length - over();
    m.content = keep > MIN_KEPT_CHARS ? m.content.slice(0, keep) : '';
  }
  out = out.filter(m => m.kind !== 'sources' || m.content);

  // 2. Oldest turns, never the leading system message, the project notes or the newest message.
  const first = out.findIndex(m => m.role === 'system' && m.kind !== 'sources' && m.kind !== 'memory') === 0 ? 1 : 0;
  const oldest = () => out.findIndex((m, i) => i >= first && i < out.length - 1 && m.kind !== 'memory');
  for (let i = oldest(); over() > 0 && i >= 0; i = oldest()) out.splice(i, 1);

  // 2b. Project notes, whole, only once the conversation is down to its newest message.
  for (let i = out.findIndex(m => m.kind === 'memory'); over() > 0 && i >= 0; i = out.findIndex(m => m.kind === 'memory')) out.splice(i, 1);

  // 3. One huge newest message: keep its head (60%) and its tail, cut the middle.
  if (over() > 0 && out.length) {
    const last = out[out.length - 1];
    const allowed = Math.max(MIN_KEPT_CHARS, last.content.length - over()) - CUT_MARK.length;
    const head = Math.floor(allowed * 0.6);
    last.content = last.content.slice(0, head) + CUT_MARK + last.content.slice(last.content.length - (allowed - head));
  }
  return out.map(({ kind, ...m }) => m);
}

async function post(fetchFn, url, body, ms) {
  try {
    const call = fetchFn(`${url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    call.catch?.(() => {});
    if (!ms) return await call;
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, ms); timer.unref?.(); });
    try { return await Promise.race([call, timeout]); } finally { clearTimeout(timer); }
  } catch { return null; }
}

// Loads the model into the GPU with the shared context and keep-alive. Never throws.
function warmTextModel({ fetch: fetchFn = fetch, url, model, numCtx = TEXT_NUM_CTX, keepAlive = TEXT_KEEP_ALIVE }) {
  return post(fetchFn, url, { model, prompt: '.', stream: false, keep_alive: keepAlive, options: { num_ctx: numCtx, num_predict: 1 } }, 0);
}

// Unloads one specific model so an image job has the GPU to itself. Waits at most 2 s. Never throws.
function unloadTextModel({ fetch: fetchFn = fetch, url, model, waitMs = UNLOAD_WAIT_MS }) {
  return post(fetchFn, url, { model, keep_alive: 0 }, waitMs);
}

// Tracks internally active Ollama requests and local model residency so GPU handoff (e.g., ComfyUI) never unloads
// a model serving an active request and closes the check-then-act race between unload safety check and ComfyUI start.
function createModelUsageTracker() {
  const counts = new Map();
  const localLoaded = new Set();
  let total = 0;
  let gpuReserved = 0;
  const gpuWaiters = [];

  const notifyGpuWaiters = () => {
    if (gpuReserved > 0) return;
    while (gpuWaiters.length) gpuWaiters.shift()();
  };

  const tracker = {
    track(model) {
      if (gpuReserved > 0) throw Object.assign(new Error('GPU is reserved for image generation'), { code: 'GPU_BUSY', statusCode: 503 });
      const name = String(model || '').trim() || 'default';
      counts.set(name, (counts.get(name) || 0) + 1);
      localLoaded.add(name);
      total++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        total = Math.max(0, total - 1);
        const next = (counts.get(name) || 1) - 1;
        if (next <= 0) counts.delete(name);
        else counts.set(name, next);
      };
    },
    // Check and increment without an await between the check and track().
    async acquire(model, { signal, timeoutMs = 0 } = {}) {
      const deadline = timeoutMs > 0 ? performance.now() + timeoutMs : Infinity;
      for (;;) {
        signal?.throwIfAborted?.();
        if (performance.now() >= deadline) throw Object.assign(new Error('Timed out waiting for GPU'), { code: 'MODEL_TIMEOUT' });
        if (gpuReserved === 0) return tracker.track(model);
        const remaining = Number.isFinite(deadline) ? Math.max(1, Math.ceil(deadline - performance.now())) : 0;
        await tracker.waitIfGpuReserved({ signal, timeoutMs: remaining });
      }
    },
    recordLocalLoad(model) {
      const name = String(model || '').trim();
      if (name) localLoaded.add(name);
    },
    forgetLocalLoad(model) {
      const name = String(model || '').trim();
      if (name) localLoaded.delete(name);
    },
    hasLocalLoaded(model) {
      const name = String(model || '').trim();
      return !!name && localLoaded.has(name);
    },
    localLoadedModels() { return [...localLoaded]; },
    activeModels() { return [...counts.keys()]; },
    activeCount() { return total; },
    isActive(model) { return (counts.get(String(model || '').trim()) || 0) > 0; },
    isGpuReserved() { return gpuReserved > 0; },
    // Text requests waiting for the image reservation to be released (GET /api/gpu shows the count).
    gpuWaiterCount() { return gpuWaiters.length; },
    tryReserveGpu() {
      if (total > 0 || gpuReserved > 0) {
        return { ok: false, activeModels: [...counts.keys()], gpuReserved: gpuReserved > 0 };
      }
      gpuReserved++;
      let released = false;
      return {
        ok: true,
        release: () => {
          if (released) return;
          released = true;
          gpuReserved = Math.max(0, gpuReserved - 1);
          notifyGpuWaiters();
        }
      };
    },
    waitIfGpuReserved({ signal, timeoutMs = 0 } = {}) {
      if (signal?.aborted) return Promise.reject(signal.reason || Object.assign(new Error('Aborted waiting for GPU'), { code: 'ABORT_ERR' }));
      if (gpuReserved <= 0) return Promise.resolve();
      return new Promise((resolve, reject) => {
        let timer = null;
        let done = false;
        const finish = (err) => {
          if (done) return;
          done = true;
          if (timer) clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
          const idx = gpuWaiters.indexOf(onRelease);
          if (idx >= 0) gpuWaiters.splice(idx, 1);
          if (err) reject(err);
          else resolve();
        };
        const onRelease = () => { if (gpuReserved <= 0) finish(); else gpuWaiters.push(onRelease); };
        const onAbort = () => finish(signal.reason || Object.assign(new Error('Aborted waiting for GPU'), { code: 'ABORT_ERR' }));
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (timeoutMs > 0) {
          timer = setTimeout(() => finish(Object.assign(new Error('Timed out waiting for GPU image job'), { code: 'MODEL_TIMEOUT' })), timeoutMs);
          timer.unref?.();
        }
        gpuWaiters.push(onRelease);
      });
    }
  };
  return tracker;
}

// A successful HTTP response is not an inventory unless it contains a valid models array.
function parseResidentModels(payload) {
  if (!Array.isArray(payload?.models)) throw new Error('Malformed Ollama /api/ps: models array required');
  const names = payload.models.map(m => {
    const name = m?.name || m?.model;
    if (typeof name !== 'string' || !name.trim()) throw new Error('Malformed Ollama /api/ps: model name required');
    return name.trim();
  });
  return [...new Set(names)];
}

// Queries Ollama /api/ps to discover actual resident models (never assuming only the default model is loaded)
// and unloads only models not listed in keepModels or protected by shouldKeep. Returns structured handoff telemetry.
async function unloadResidentModels({ fetch: fetchFn = fetch, url, keepModels = [], shouldKeep = null, onUnloaded = null, waitMs = UNLOAD_WAIT_MS } = {}) {
  const root = String(url || '').replace(/\/$/, '');
  const keep = new Set((Array.isArray(keepModels) ? keepModels : []).map(m => String(m || '').trim()).filter(Boolean));
  const out = { ok: true, resident: [], unloaded: [], skipped: [], failed: [], psError: null };
  if (!root) { out.ok = false; out.psError = 'Ollama URL is not configured'; return out; }

  let psPayload = null;
  try {
    const res = await fetchFn(`${root}/api/ps`, { method: 'GET' }, waitMs);
    if (!res || !res.ok) throw new Error(`HTTP ${res?.status || 'no response'}`);
    psPayload = parseResidentModels(await res.json());
  } catch (e) {
    out.ok = false;
    out.psError = String(e?.message || e);
    return out;
  }

  out.resident = psPayload;

  for (const name of out.resident) {
    if (keep.has(name) || (typeof shouldKeep === 'function' && shouldKeep(name))) {
      out.skipped.push(name);
      continue;
    }
    try {
      const r = await post(fetchFn, root, { model: name, keep_alive: 0 }, waitMs);
      if (!r || !r.ok) throw new Error(`HTTP ${r?.status || 'timeout'}`);
      out.unloaded.push(name);
      if (typeof onUnloaded === 'function') onUnloaded(name);
    } catch (e) {
      out.ok = false;
      out.failed.push({ model: name, error: String(e?.message || e) });
    }
  }
  return out;
}

module.exports = { parseNumCtx, parseKeepAlive, TEXT_NUM_CTX_LARGE, LARGE_ANSWER_RESERVE, MISSION_NUM_CTX, MISSION_ANSWER_RESERVE, TEXT_NUM_CTX, TEXT_KEEP_ALIVE, ANSWER_RESERVE, CHARS_PER_TOKEN, estimateTokens, fitMessages, warmTextModel, unloadTextModel, unloadResidentModels, createModelUsageTracker, parseResidentModels };
