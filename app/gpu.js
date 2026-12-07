'use strict';

// The one 6 GB GPU that Ollama (text) and ComfyUI (images) share with clients Local AI does not control
// (docs/superpowers/specs/2026-12-06-gpu-resources-design.md). Three things live here:
//   createExternalGpuCheck  the image admission's look at ComfyUI and Ollama (the decision; app/server/images.js asks it);
//   imageAdmission          the same decision as a pure function of observations, for GET /api/gpu;
//   createGpuStatus         GET /api/gpu: what holds the GPU now. It reads (GET only), decides nothing, changes nothing.
// Rules that hold in all three: a resident model is not an idle model; a read that failed or made no sense is "unknown",
// never empty, idle or free; nothing here unloads a model, interrupts ComfyUI or touches its queue.

const { parseResidentModels } = require('./text-context');
const { loadedList } = require('./model-runtime');
const { cached } = require('./world');

// The client id Local AI submits every ComfyUI prompt under (app/server/images.js). ComfyUI's /queue gives it back in
// each item's extra_data, so Local AI's own work can be told from other clients' even after a restart.
const COMFY_CLIENT_ID = 'local-ai-appliance';
const READ_MS = 2000; // each upstream read
const CACHE_MS = 2000; // one set of reads serves every caller for this long
const STALE_MS = 5000; // an observation older than this is served as stale, not as current

// Why an image is refused, in admission's own words. One list, so GET /api/gpu cannot word a refusal differently.
const REASONS = {
  activeInference: models => `GPU is busy with active local inference (${models.join(', ')}). Wait for it to finish or cancel it before generating images.`,
  imageReserved: 'GPU is reserved by another image job. Retry after it finishes.',
  // The reservation is kept by a job Local AI stopped waiting for (a timeout) that ComfyUI's queue still lists.
  ownImageHeld: 'GPU is still held by Local AI\'s earlier image job: ComfyUI is still working on it after Local AI stopped waiting. Retry after it finishes.',
  // A model list (object_info) that failed or timed out, so what was asked for can't be confirmed; never read as empty.
  imageModelsUnread: (what, nodes) => `ComfyUI's model lists could not be read (${nodes.join(', ')}), so ${what} could not be confirmed. ComfyUI may be loading a model: retry in a moment.`,
  comfyMalformed: 'ComfyUI queue response is malformed.',
  comfyUnavailable: 'ComfyUI queue is unavailable.',
  comfyExternal: 'ComfyUI is busy with an external image job.',
  // A prompt id this process recorded: Local AI's own job, for certain.
  comfyOwn: 'ComfyUI is still working on Local AI\'s earlier image job (Local AI stopped waiting for it). Retry after it finishes.',
  // Only the client id matches. That is correlation, not proof: another instance or client can submit under the same id.
  comfyOwnClientId: 'ComfyUI is working on an image job submitted under Local AI\'s client id that this process is not tracking (after a restart or a timed-out request, or another instance). Retry after it finishes.',
  ollamaHttp: status => `Could not verify resident Ollama models before image generation (HTTP ${status}).`,
  ollamaResident: names => `Ollama has resident model(s) (${names.join(', ')}) whose external ownership is uncertain; deferring unload to avoid interrupting external inference.`,
  ollamaUnconfirmed: detail => `Could not confirm Ollama GPU ownership (${detail}); deferring unload.`
};

const errorCodes = e => [e?.code, e?.cause?.code, ...(Array.isArray(e?.cause?.errors) ? e.cause.errors.map(x => x?.code) : [])].filter(Boolean);
const failureDetail = e => String(e?.message || errorCodes(e)[0] || 'error');
// For a source's `error`: the message, with the network code when the message is only "fetch failed".
const errorText = e => { const detail = failureDetail(e).slice(0, 200), code = errorCodes(e)[0]; return code && !detail.includes(code) ? `${detail} (${code})` : detail; };

// The one failed Ollama read that lets an image start: nothing is listening at Ollama's address, so no model of its can
// be resident. True only when an address refused the connection and no address tried failed any other way, apart from
// having no route at all (ENETUNREACH), or when the address is a port fetch never sends to ("bad port": a setting, such
// as the tests' port 9, not an observation). The no-route case is the appliance itself: host.docker.internal resolves
// to an IPv4 address that reaches the host and an IPv6 one with no route, so a stopped Ollama answers ECONNREFUSED plus
// ENETUNREACH. One address refusing while another times out is NOT this: the slow one may be Ollama under load. HTTP
// errors, timeouts, DNS failures, unreachable hosts and replies that make no sense are never this; they refuse the image.
function ollamaNotRunning(e) {
  if (/\bbad port\b/i.test(String(e?.cause?.message || ''))) return true;
  const codes = errorCodes(e);
  return codes.includes('ECONNREFUSED') && codes.every(c => c === 'ECONNREFUSED' || c === 'ENETUNREACH');
}

// One item of ComfyUI's /queue is [number, prompt_id, prompt, extra_data, outputs_to_execute]. It is Local AI's own by a
// prompt id Local AI recorded, else by the client id it submits under (extra_data.client_id, which may be missing). An
// item that cannot be read is someone else's: counted, never dropped.
function comfyItem(item, phase, ownIds, clientId) {
  const promptId = Array.isArray(item) && typeof item[1] === 'string' && item[1] ? item[1] : null;
  const client = Array.isArray(item) && item[3] && typeof item[3] === 'object' ? item[3].client_id : undefined;
  const by = promptId && ownIds.has(promptId) ? 'prompt_id' : client === clientId ? 'client_id' : null;
  return { promptId, phase, own: by !== null, by };
}

// ComfyUI's queue split into Local AI's own prompts and everyone else's; null when the reply is not a queue.
function classifyComfyQueue(queue, { ownPromptIds = [], clientId = COMFY_CLIENT_ID } = {}) {
  if (!Array.isArray(queue?.queue_running) || !Array.isArray(queue?.queue_pending)) return null;
  const ownIds = new Set(ownPromptIds);
  const items = [
    ...queue.queue_running.map(item => comfyItem(item, 'running', ownIds, clientId)),
    ...queue.queue_pending.map(item => comfyItem(item, 'pending', ownIds, clientId))
  ];
  const count = phase => {
    const list = items.filter(i => i.phase === phase);
    const localAI = list.filter(i => i.own).length;
    return { total: list.length, localAI, other: list.length - localAI };
  };
  return { items, running: count('running'), pending: count('pending') };
}

// Why a ComfyUI queue with work in it refuses an image: someone else's job, or Local AI's own (by a recorded prompt id,
// or only by its client id).
function comfyBusyReason(queue) {
  if (queue.running.other + queue.pending.other > 0) return REASONS.comfyExternal;
  return queue.items.some(i => i.by === 'prompt_id') ? REASONS.comfyOwn : REASONS.comfyOwnClientId;
}

// Image admission's look outside Local AI: is ComfyUI working, and does Ollama hold a model nobody can prove idle?
// Answers { busy, code, reason } or { busy: false }; { busy: false, ollamaUnavailable: true } when Ollama is not running
// (the caller then sends it nothing). ownImageJobs() is images.js's record of Local AI's own prompts.
function createExternalGpuCheck({ comfyUrl, ollamaUrl, fetchWithTimeout, exclusiveGpu, isImageActive = () => false, ownImageJobs = () => null }) {
  return async function checkExternalGpuBusy() {
    if (comfyUrl && !isImageActive()) {
      try {
        const qRes = await fetchWithTimeout(`${comfyUrl}/queue`, {}, READ_MS);
        if (qRes.ok) {
          const own = ownImageJobs();
          const q = classifyComfyQueue(await qRes.json(), { ownPromptIds: own?.promptIds?.() || [] });
          if (!q) return { busy: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: REASONS.comfyMalformed };
          // A job Local AI stopped waiting for is over once the queue no longer lists it (bookkeeping; it decides nothing).
          try { own?.observeQueue?.(q); } catch { /* the decision below does not depend on it */ }
          // The decision is the one it has always been: anything in ComfyUI's queue refuses. Only the reason names whose it is.
          if (q.items.length > 0) return { busy: true, code: 'GPU_BUSY', reason: comfyBusyReason(q) };
        } else return { busy: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: REASONS.comfyUnavailable };
      } catch { return { busy: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: REASONS.comfyUnavailable }; }
    }
    try {
      const psRes = await fetchWithTimeout(`${ollamaUrl}/api/ps`, {}, READ_MS);
      if (!psRes.ok) return { busy: true, code: 'GPU_UNLOAD_FAILED', reason: REASONS.ollamaHttp(psRes.status) };
      const resident = parseResidentModels(await psRes.json());
      // Historical local use is not ownership: another client may be using the same model.
      const unknown = exclusiveGpu ? [] : resident;
      if (unknown.length > 0) return { busy: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: REASONS.ollamaResident(unknown) };
    } catch (e) {
      if (!ollamaNotRunning(e)) return { busy: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: REASONS.ollamaUnconfirmed(failureDetail(e)) };
      // No answering endpoint: never send unload requests. This is not proof of exclusive GPU ownership.
      return { busy: false, ollamaUnavailable: true };
    }
    return { busy: false };
  };
}

// What image admission would answer for these observations, in its order: Local AI's own work (the tracker), ComfyUI's
// queue, then Ollama's resident models. Pure. tests/gpu-status.test.cjs runs the same fixtures through this and through
// the real admission and fails if they differ.
//   comfy   { state: 'ok', queue: classifyComfyQueue(...) } | { state: 'failed', malformed } | { state: 'unknown' } (no address: admission skips it)
//   ollama  { state: 'ok', resident: [{ name, expiresAt }] } | { state: 'failed', detail, httpStatus } | { state: 'unknown' } (not running)
// `until` is given only when resident models are the sole reason and every one reports when it expires: the latest of
// those times. It is Ollama's own figure for the models, not a promise that the GPU is free then.
// heldByOwnJob: the reservation is kept by a timed-out job of Local AI's own, not by a request (the reason says which).
function imageAdmission({ exclusive = false, activeModels = [], activeCount = activeModels.length, reserved = false, heldByOwnJob = false, imageActive = false, comfy, ollama } = {}) {
  const refuse = (code, reason, until = null) => ({ refuse: true, code, reason, until });
  if (reserved) return refuse('GPU_BUSY', heldByOwnJob ? REASONS.ownImageHeld : REASONS.imageReserved);
  if (activeCount > 0) return refuse('GPU_BUSY', REASONS.activeInference(activeModels));
  if (!imageActive && comfy?.state !== 'unknown') {
    if (comfy?.state !== 'ok' || !comfy.queue) return refuse('GPU_OWNERSHIP_UNCERTAIN', comfy?.malformed ? REASONS.comfyMalformed : REASONS.comfyUnavailable);
    if (comfy.queue.items.length > 0) return refuse('GPU_BUSY', comfyBusyReason(comfy.queue));
  }
  if (ollama?.state === 'unknown') return { refuse: false, code: null, reason: null, until: null };
  if (ollama?.state !== 'ok' || !Array.isArray(ollama.resident)) {
    return ollama?.httpStatus ? refuse('GPU_UNLOAD_FAILED', REASONS.ollamaHttp(ollama.httpStatus)) : refuse('GPU_OWNERSHIP_UNCERTAIN', REASONS.ollamaUnconfirmed(ollama?.detail || ollama?.error || 'error'));
  }
  if (!exclusive && ollama.resident.length > 0) {
    const expiries = ollama.resident.map(m => Date.parse(m?.expiresAt || ''));
    const until = expiries.every(Number.isFinite) ? new Date(Math.max(...expiries)).toISOString() : null;
    return refuse('GPU_OWNERSHIP_UNCERTAIN', REASONS.ollamaResident([...new Set(ollama.resident.map(m => m.name))]), until);
  }
  return { refuse: false, code: null, reason: null, until: null };
}

// The one-word state (the design's States table, plus image_unresolved). `unknown` whenever Ollama or ComfyUI could not
// be read: what Local AI knows of its own work is still in the answer's own fields.
function gpuState({ sourcesOk, imageActive, reserved = false, heldByOwnJob = false, unresolved, activeCount, comfyOther, resident }) {
  if (!sourcesOk) return 'unknown';
  // The reservation alone counts: an image request holds it while admission is still looking, before its job starts.
  // One kept by a timed-out job is not a request drawing an image: that job is listed as unresolved, below.
  if (imageActive || (reserved && !heldByOwnJob)) return 'image_active';
  if (unresolved > 0) return 'image_unresolved';
  if (activeCount > 0) return 'text_active';
  if (comfyOther > 0) return 'external_image';
  if (resident > 0) return 'text_resident';
  return 'idle';
}

// GET /api/gpu. tracker is createModelUsageTracker(); missionQueue() the mission model queue; images() the image area's
// { isImageActive, ownImageJobs } (looked up per read: it is created after this).
function createGpuStatus({ ollamaUrl, comfyUrl, fetchWithTimeout, tracker, exclusiveGpu = false, keepAlive, missionQueue = () => null, images = () => null, json, now = () => Date.now(), cacheMs = CACHE_MS, staleMs = STALE_MS }) {
  const iso = () => new Date(now()).toISOString();
  const get = (url) => fetchWithTimeout(url, { method: 'GET' }, READ_MS);
  const root = url => String(url || '').replace(/\/$/, '');

  async function readOllama() {
    try {
      const r = await get(`${root(ollamaUrl)}/api/ps`);
      if (!r.ok) { await r.body?.cancel?.().catch(() => {}); return { state: 'failed', error: `HTTP ${r.status}`, httpStatus: r.status, resident: null }; }
      const payload = await r.json();
      parseResidentModels(payload); // a reply without a list of named models is a failure, not "nothing loaded"
      return { state: 'ok', error: null, resident: loadedList(payload) };
    } catch (e) {
      if (ollamaNotRunning(e)) return { state: 'unknown', error: 'Ollama is not running at its address (connection refused)', resident: null };
      return { state: 'failed', error: errorText(e), detail: failureDetail(e), resident: null };
    }
  }
  async function readComfy(ownPromptIds) {
    if (!comfyUrl) return { state: 'unknown', error: 'No ComfyUI address is set', queue: null };
    try {
      const r = await get(`${root(comfyUrl)}/queue`);
      if (!r.ok) { await r.body?.cancel?.().catch(() => {}); return { state: 'failed', error: `HTTP ${r.status}`, queue: null }; }
      const queue = classifyComfyQueue(await r.json(), { ownPromptIds });
      return queue ? { state: 'ok', error: null, queue } : { state: 'failed', error: 'ComfyUI queue response is malformed', malformed: true, queue: null };
    } catch (e) { return { state: 'failed', error: errorText(e), queue: null }; }
  }
  // ComfyUI's own figure for the device it renders on. Optional: its failure leaves `vram` null and changes nothing else.
  async function readVram() {
    if (!comfyUrl) return { state: 'unknown', error: 'No ComfyUI address is set', vram: null };
    try {
      const r = await get(`${root(comfyUrl)}/system_stats`);
      if (!r.ok) { await r.body?.cancel?.().catch(() => {}); return { state: 'failed', error: `HTTP ${r.status}`, vram: null }; }
      const stats = await r.json();
      const bytes = v => (Number.isFinite(v) && v >= 0 ? v : null);
      const device = (Array.isArray(stats?.devices) ? stats.devices : []).find(d => bytes(d?.vram_total) !== null && bytes(d?.vram_free) !== null);
      if (!device) return { state: 'failed', error: 'ComfyUI reported no device VRAM', vram: null };
      return { state: 'ok', error: null, vram: { device: String(device.name || device.type || '').slice(0, 120) || null, totalBytes: device.vram_total, freeBytes: device.vram_free } };
    } catch (e) { return { state: 'failed', error: errorText(e), vram: null }; }
  }

  async function observe() {
    const area = images();
    const before = area?.ownImageJobs?.snapshot?.() || { active: false, waiting: [], unresolved: [] };
    const read = fn => fn.then(value => ({ ...value, checked_at: iso() }));
    const [ollama, comfy, vram] = await Promise.all([
      read(readOllama()),
      read(readComfy([...before.waiting, ...before.unresolved.map(j => j.promptId)])),
      read(readVram())
    ]);
    // Local AI's own facts, taken once the reads are back so they are no older than the reads.
    const own = area?.ownImageJobs?.snapshot?.() || before;
    const imageActive = area?.isImageActive?.() === true;
    const activeModels = tracker.activeModels();
    const activeCount = tracker.activeCount();
    const reserved = tracker.isGpuReserved();
    const source = s => ({ state: s.state, checked_at: s.checked_at, error: s.error });

    // Jobs Local AI stopped waiting for. With the queue read, one it no longer lists is over (unless it still holds the
    // reservation: the image area ends that at its own next reading); without it, each stays unresolved (no answer is
    // not "finished"). holdsReservation and holdUntil say whether the job keeps text waiting, and until when at most. `ownership` says how sure this is: 'tracked' is a prompt id this process
    // recorded; 'client_id_only' is a prompt under Local AI's client id that nobody here is tracking (after a restart
    // the tracker is empty, which proves nothing), and the id is correlation, not proof: another instance or client
    // can use it.
    const listed = new Map((comfy.queue?.items || []).filter(i => i.promptId).map(i => [i.promptId, i]));
    const unreadableItem = (comfy.queue?.items || []).some(i => !i.promptId); // it might be any recorded job
    const recorded = own.unresolved
      .filter(j => !comfy.queue || listed.has(j.promptId) || j.holdsReservation || unreadableItem)
      .map(j => ({ promptId: j.promptId, runId: j.runId, since: j.since, holdsReservation: j.holdsReservation === true, holdUntil: j.holdUntil || null, inQueue: listed.get(j.promptId)?.phase || null, recognisedBy: 'prompt_id', ownership: 'tracked' }));
    const known = new Set([...own.waiting, ...own.unresolved.map(j => j.promptId)]);
    const orphans = own.active ? [] : (comfy.queue?.items || [])
      .filter(i => i.own && !(i.promptId && known.has(i.promptId)))
      .map(i => ({ promptId: i.promptId, runId: null, since: null, holdsReservation: false, holdUntil: null, inQueue: i.phase, recognisedBy: 'client_id', ownership: 'client_id_only' }));
    const unresolved = [...recorded, ...orphans];
    const heldByOwnJob = reserved && recorded.some(j => j.holdsReservation);

    let missions = null;
    try { const q = missionQueue(); if (q && Number.isSafeInteger(q.active) && Number.isSafeInteger(q.waiting)) missions = { active: q.active, waiting: q.waiting }; } catch { /* unreadable: null */ }

    const resident = ollama.resident
      ? ollama.resident.map(m => ({ name: m.name, sizeBytes: m.sizeBytes, sizeVramBytes: m.sizeVramBytes, gpuOffloadPct: m.gpuOffloadPct, contextLength: m.contextLength, expiresAt: m.expiresAt, heldByLocalAI: tracker.isActive(m.name) }))
      : null;
    const queue = comfy.queue ? { running: comfy.queue.running, pending: comfy.queue.pending } : null;
    return {
      as_of: iso(),
      state: gpuState({
        sourcesOk: ollama.state === 'ok' && comfy.state === 'ok', imageActive, reserved, heldByOwnJob, unresolved: unresolved.length, activeCount,
        comfyOther: queue ? queue.running.other + queue.pending.other : 0, resident: resident ? resident.length : 0
      }),
      sources: { ollama: source(ollama), comfy: source(comfy), vram: source(vram) },
      policy: { exclusive: exclusiveGpu === true, keepAlive },
      text: { active: activeModels, activeCount, resident },
      image: { reserved, active: own.active, waiters: tracker.gpuWaiterCount(), unresolved, comfy: queue },
      missions,
      vram: vram.vram,
      wouldRefuseImage: imageAdmission({ exclusive: exclusiveGpu === true, activeModels, activeCount, reserved, heldByOwnJob, imageActive, comfy, ollama })
    };
  }

  // One set of reads at a time, reused for cacheMs: a polling screen (or several) cannot multiply the upstream requests.
  const observed = cached(observe, cacheMs, now);
  async function summary() {
    const seen = await observed();
    if (!seen) return null;
    const ageMs = Math.max(0, now() - Date.parse(seen.as_of));
    return { ...seen, age_ms: ageMs, stale: ageMs > staleMs };
  }
  async function api(req, res) {
    const body = await summary();
    if (!body) return json(res, 500, { error: 'GPU status unavailable' });
    json(res, 200, body);
  }
  return { summary, api };
}

module.exports = { COMFY_CLIENT_ID, REASONS, classifyComfyQueue, createExternalGpuCheck, createGpuStatus, gpuState, imageAdmission, ollamaNotRunning };
