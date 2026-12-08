'use strict';

// Images: the engines and checkpoints, generating through ComfyUI (with prompt enhancing and uploads), and serving the pictures.
// Moved from server.js unchanged (the server split: docs/superpowers/specs/2026-10-18-server-split-design.md). ctx holds
// what this code uses from the rest of the server.
const { COMFY_CLIENT_ID, REASONS, classifyComfyQueue } = require('../gpu');

// timing is for tests: the clock, the wait between progress checks and the job's time limit, so a timeout takes milliseconds.
function createImages(ctx, timing = {}) {
  const now = timing.now || (() => Date.now());
  const sleep = timing.sleep || (ms => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); }));
  const HISTORY_POLL_MS = timing.historyPollMs ?? 1000;
  const HOLD_POLL_MS = timing.holdPollMs ?? 5000; // how often a held job's place in ComfyUI's queue is read
  const HOLD_MAX_MS = 15 * 60 * 1000; // the longest a timed-out job keeps text waiting, whatever its own time limit
  const { COMFY_URL, IMAGE_ESTIMATES, IMAGE_PROMPT_MODEL, MODEL, OLLAMA_URL, URL, buildImageModelCatalog, cleanRunId, comfyOptions, fetchWithTimeout, getCheckpointNames, imageEngines, json, modelFetchWithTimeout, readBody, recordActivity, recordArtifact, runLedger, titleFromText, unloadTextModel, unloadResidentModels, warmTextModel, modelUsageTracker, checkExternalGpuBusy, exclusiveGpu } = ctx;
  // Every model list the image engines need, from ComfyUI's object_info. A node type that isn't installed
  // (UnetLoaderGGUF before ComfyUI-GGUF) is answered by ComfyUI as {} and yields an empty list. UNETLoader lists
  // models/diffusion_models and CLIPLoader lists models/text_encoders (plus models/clip), which Z-Image Turbo needs.
  // A list that could not be read (an error, a body that isn't JSON, or no answer in 7 s, which happens while ComfyUI
  // loads a model) is empty too, and its node is named in `unread`: unread is not "nothing installed".
  async function getImageModelLists() {
    const unread = [];
    const read = async (node, input) => {
      try {
        const r = await fetchWithTimeout(`${COMFY_URL}/object_info/${node}`, {}, 7000);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return comfyOptions((await r.json())?.[node]?.input?.required?.[input]);
      } catch { unread.push(node); return []; }
    };
    const [checkpoints, unets, clips, vaes, upscalers, diffusionModels, textEncoders] = await Promise.all([
      getCheckpointNames(), read('UnetLoaderGGUF', 'unet_name'), read('DualCLIPLoader', 'clip_name1'), read('VAELoader', 'vae_name'), read('UpscaleModelLoader', 'model_name'),
      read('UNETLoader', 'unet_name'), read('CLIPLoader', 'clip_name')
    ]);
    return { checkpoints, unets, clips, vaes, upscalers, diffusionModels, textEncoders, unread };
  }
  // What was asked for can't be confirmed while a list is unread: say so (503) rather than make something else.
  function modelsUnread(what, nodes) {
    const err = new Error(REASONS.imageModelsUnread(what, nodes));
    err.status = 503;
    err.code = 'IMAGE_MODELS_UNREAD';
    return err;
  }
  async function apiImageModels(req, res) {
    try {
      const lists = await getImageModelLists();
      const found = imageEngines.discoverEngines(lists);
      const engines = found.engines.map(({ id, label, blurb, family, base, model }) => ({ id, label, blurb, family, base, model, estimateSec: IMAGE_ESTIMATES[`${id}:${family}`] || null,
        ...(imageEngines.previewable({ id }) ? { preview: true, previewEstimateSec: IMAGE_ESTIMATES[`${id}:${family}:preview`] || null } : {}) }));
      const aspects = Object.entries(imageEngines.ASPECTS).map(([id, a]) => ({ id, label: a.label, sizes: { 512: a[512], 1024: a[1024] } }));
      const styles = Object.entries(imageEngines.STYLES).map(([id, st]) => ({ id, label: st.label }));
      json(res, 200, { ...buildImageModelCatalog(lists.checkpoints), engines, custom: found.custom, upscale: !!found.upscaler, aspects, styles, defaultEngine: found.defaultEngine });
    } catch (e) {
      json(res, 502, { error: String(e.message || e), models: [], families: [], defaultCheckpoint: null, defaultFamily: null });
    }
  }
  async function apiCheckpoints(req, res) {
    try {
      const catalog = buildImageModelCatalog(await getCheckpointNames());
      json(res, 200, { checkpoints: catalog.models.map(x => x.checkpoint), models: catalog.models, families: catalog.families, defaultCheckpoint: catalog.defaultCheckpoint, defaultFamily: catalog.defaultFamily });
    } catch (e) {
      json(res, 502, { error: String(e.message || e), checkpoints: [], models: [], families: [], defaultCheckpoint: null, defaultFamily: null });
    }
  }
  function clampInt(v, min, max, fallback) {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }
  async function pollComfyHistory(promptId, timeoutMs = 180000) {
    const end = now() + timeoutMs;
    while (now() < end) {
      // ComfyUI can stop answering for a while when it loads a big model (Z-Image's 12 GB file on the 6 GB GPU took
      // over 7 s), so a slow or failed check means "not done yet", not a failed image; only `end` gives up.
      try {
        const r = await fetchWithTimeout(`${COMFY_URL}/history/${encodeURIComponent(promptId)}`, {}, 7000);
        if (r.ok) {
          const j = await r.json();
          if (j && j[promptId]) return j[promptId];
        }
      } catch {}
      await sleep(HISTORY_POLL_MS);
    }
    const error = new Error(`Image generation timed out after ${Math.round(timeoutMs / 1000)} seconds`);
    error.code = 'COMFY_TIMEOUT';
    error.promptId = promptId;
    throw error;
  }
  // Rewrites a short idea into a detailed image prompt with the local language model, then unloads that model
  // so the image model has the GPU to itself (they share 6 GB of VRAM).
  async function enhanceImagePrompt(prompt, engineId) {
    const style = engineId === 'best' ? 'Write natural sentences.' : 'Write a comma-separated list of descriptive phrases.';
    const r = await modelFetchWithTimeout(`${OLLAMA_URL}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: IMAGE_PROMPT_MODEL, stream: false, keep_alive: 0, options: { num_ctx: 2048, temperature: 0.7 },
        messages: [
          { role: 'system', content: `You turn a short idea into one prompt for an image generator. Keep the subject and every detail the user gave; add composition, lighting, setting, style and quality cues. ${style} Under 70 words. Reply with the prompt only, no quotes or preamble.` },
          { role: 'user', content: prompt.slice(0, 1000) }
        ]
      })
    }, 60000);
    if (!r.ok) throw new Error(`Prompt helper HTTP ${r.status}`);
    const text = String((await r.json())?.message?.content || '').replace(/^["'\s]+|["'\s]+$/g, '').trim();
    return text.length >= 8 ? text.slice(0, 1200) : prompt;
  }
  // An image the browser sent for editing (data URL), uploaded into ComfyUI's input folder for LoadImage.
  async function uploadToComfy(dataUrl, name) {
    const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) throw Object.assign(new Error('The image to edit must be a PNG, JPEG or WebP data URL'), { status: 400 });
    const bytes = Buffer.from(m[2], 'base64');
    if (bytes.length > 12 * 1024 * 1024) throw Object.assign(new Error('The image to edit is larger than 12 MB'), { status: 413 });
    const form = new FormData();
    form.append('image', new Blob([bytes], { type: `image/${m[1]}` }), `${name}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`);
    form.append('type', 'input');
    form.append('overwrite', 'true');
    const r = await fetchWithTimeout(`${COMFY_URL}/upload/image`, { method: 'POST', body: form }, 30000);
    if (!r.ok) throw new Error(`Image service upload HTTP ${r.status}`);
    const j = await r.json();
    return j.subfolder ? `${j.subfolder}/${j.name}` : j.name;
  }
  // Local AI's own ComfyUI prompts, in memory only (nothing is persisted; after a restart ComfyUI's /queue still shows
  // them under Local AI's client id, which is correlation and holds nothing). waitingPrompts are the ones a request is
  // waiting for. unresolvedJobs are ones Local AI stopped waiting for (a timeout on a shared GPU) that ComfyUI may still
  // be running: such a job is not over, is not someone else's, and is never stopped from here (ComfyUI's interrupt and
  // queue clear act on every client's work). While ComfyUI still lists it, it keeps the image reservation (holdJob).
  const waitingPrompts = new Set();
  const unresolvedJobs = new Map(); // promptId -> { promptId, runId, since, at, holdMs, holdUntil, release }
  const UNRESOLVED_MAX = 20, UNRESOLVED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const holdsReservation = () => [...unresolvedJobs.values()].some(job => job.release);
  function releaseHold(job) {
    const release = job.release;
    job.release = null;
    job.holdUntil = null;
    if (release) { try { release(); } catch {} }
  }
  // Off the record (over, or pushed out by the bound below). Its hold on the GPU, if it still has one, goes with it.
  function dropJob(job) {
    if (unresolvedJobs.get(job.promptId) === job) unresolvedJobs.delete(job.promptId);
    releaseHold(job);
  }
  // Entries leave when a queue reading no longer lists them. Without one the map is still bounded: the newest 20, none
  // older than a day.
  function rememberUnresolved(promptId, timeoutMs) {
    const at = now();
    const earlier = unresolvedJobs.get(promptId);
    if (earlier) dropJob(earlier); // never replace a record that may hold the reservation
    unresolvedJobs.set(promptId, { promptId, runId: null, since: new Date(at).toISOString(), at, holdMs: Math.min(Math.max(0, Number(timeoutMs) || 0), HOLD_MAX_MS), holdUntil: null, release: null });
    for (const job of [...unresolvedJobs.values()]) if (at - job.at > UNRESOLVED_MAX_AGE_MS) dropJob(job);
    for (const job of [...unresolvedJobs.values()].slice(0, Math.max(0, unresolvedJobs.size - UNRESOLVED_MAX))) dropJob(job);
  }
  // A queue reading says a prompt is gone only if every item in it could be read: one with no prompt id might be it.
  const missingFrom = (queue, promptId) => !queue.items.some(item => item.promptId === promptId || !item.promptId);
  // true: /queue lists the prompt; false: /queue answered, every item was readable and none is it; null: no usable
  // answer (which is not "finished").
  async function promptListed(promptId, limitMs) {
    try {
      const r = await fetchWithTimeout(`${COMFY_URL}/queue`, { method: 'GET' }, Math.max(1, Math.min(5000, limitMs)));
      if (!r.ok) { await r.body?.cancel?.().catch(() => {}); return null; }
      const queue = classifyComfyQueue(await r.json(), { ownPromptIds: [promptId] });
      if (!queue) return null;
      return queue.items.some(item => item.promptId === promptId) ? true : missingFrom(queue, promptId) ? false : null;
    } catch { return null; }
  }
  // A timed-out job takes over its request's image reservation, so Local AI's text does not start on a GPU that Local
  // AI's own image is still rendering. A bounded poll of /queue (GET only) ends the hold when the queue answers without
  // the prompt (the job is over) or at holdUntil (the job's time limit again, at most 15 minutes), when text is released
  // so chat is not blocked for good; past that the job stays unresolved and image admission still refuses while /queue
  // shows it. An unreadable queue ends nothing early. Nothing here stops, clears or unloads anything.
  async function holdJob(job, release) {
    job.release = release;
    job.holdUntil = now() + job.holdMs;
    try {
      while (unresolvedJobs.get(job.promptId) === job && job.release) {
        if (now() >= job.holdUntil) return releaseHold(job);
        // A read never runs past the bound.
        const listed = await promptListed(job.promptId, job.holdUntil - now());
        if (unresolvedJobs.get(job.promptId) !== job || !job.release) return; // dropped meanwhile, which released it
        if (listed === false) return dropJob(job);
        if (now() >= job.holdUntil) return releaseHold(job);
        await sleep(Math.min(HOLD_POLL_MS, job.holdUntil - now()));
      }
    } catch { releaseHold(job); }
  }
  const ownImageJobs = {
    // Every prompt id Local AI knows to be its own: ComfyUI's queue is matched against these first, the client id second.
    promptIds: () => [...waitingPrompts, ...unresolvedJobs.keys()],
    // A queue reading (gpu.js classifyComfyQueue) from an admission check: an unresolved job it no longer lists is over.
    observeQueue(queue) {
      if (!Array.isArray(queue?.items)) return;
      for (const job of [...unresolvedJobs.values()]) if (missingFrom(queue, job.promptId)) dropJob(job);
    },
    snapshot: () => ({
      active: imageJobsActive > 0,
      waiting: [...waitingPrompts],
      unresolved: [...unresolvedJobs.values()].map(job => ({ promptId: job.promptId, runId: job.runId, since: job.since, holdsReservation: !!job.release, holdUntil: job.release ? new Date(job.holdUntil).toISOString() : null }))
    })
  };
  async function runComfyGraph(workflow, timeoutMs) {
    const queued = await fetchWithTimeout(`${COMFY_URL}/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: workflow, client_id: COMFY_CLIENT_ID })
    }, 10000);
    const qraw = await queued.text();
    if (!queued.ok) throw new Error(`Image queue HTTP ${queued.status}: ${qraw.slice(0, 500)}`);
    const q = JSON.parse(qraw);
    if (!q.prompt_id) throw new Error('Image service did not return a prompt ID');
    let history;
    waitingPrompts.add(q.prompt_id);
    try {
      history = await pollComfyHistory(q.prompt_id, timeoutMs);
    } catch (e) {
      if (e?.code === 'COMFY_TIMEOUT' && exclusiveGpu) {
        // Image graphs are serialized below, so this interrupt is scoped to Local AI's one active graph.
        try { await fetchWithTimeout(`${COMFY_URL}/interrupt`, { method: 'POST' }, 7000); } catch {}
      } else if (e?.code === 'COMFY_TIMEOUT') {
        // A shared GPU: ComfyUI is left alone and goes on rendering. Remember the prompt as Local AI's unresolved job.
        rememberUnresolved(q.prompt_id, timeoutMs);
      }
      throw e;
    } finally { waitingPrompts.delete(q.prompt_id); }
    const failure = history.status?.status_str === 'error' ? (history.status.messages || []).find(m => m[0] === 'execution_error')?.[1] : null;
    if (failure) {
      const error = new Error(`ComfyUI ${failure.node_type ? `${failure.node_type} ` : ''}${failure.node_id !== undefined ? `node ${failure.node_id}: ` : ''}${failure.exception_message || failure.exception_type || 'execution error'}`.slice(0, 1000));
      error.code = 'COMFY_EXECUTION_ERROR';
      error.promptId = q.prompt_id;
      error.comfy = { promptId: q.prompt_id, nodeId: failure.node_id ?? null, nodeType: failure.node_type ?? null, exceptionType: failure.exception_type ?? null, exceptionMessage: failure.exception_message ?? null };
      throw error;
    }
    const outputs = history.outputs || {};
    const images = outputs?.['9']?.images || Object.values(outputs).flatMap(x => Array.isArray(x?.images) ? x.images : []);
    if (!images.length) throw new Error('Image generation completed without an output image');
    return { promptId: q.prompt_id, images };
  }
  // Fire-and-forget: loads the chat model into the GPU. Failures are ignored.
  function warmText() {
    // Shared hosts must not preempt external clients or leave a resident model that blocks safe image handoff.
    if (!exclusiveGpu) return;
    let release = () => {};
    try {
      if (modelUsageTracker?.isGpuReserved?.()) return;
      if (modelUsageTracker?.track) release = modelUsageTracker.track(MODEL);
      Promise.resolve(warmTextModel({ url: OLLAMA_URL, model: MODEL, fetch: (url, options) => modelFetchWithTimeout(url, options, 60000) }))
        .then(response => response?.text?.()).catch(() => {}).finally(release);
    } catch { release(); }
  }
  // ComfyUI has a global interrupt endpoint and this appliance has one 6 GB GPU. Serialize graph execution so a
  // timeout interrupt cannot kill a different Local AI image request and large image models never execute concurrently.
  let comfyGraphTail = Promise.resolve();
  async function withComfyGraphLease(work) {
    const previous = comfyGraphTail;
    let release;
    comfyGraphTail = new Promise(resolve => { release = resolve; });
    await previous.catch(() => {});
    try { return await work(); }
    finally { release(); }
  }
  const runSerializedComfyGraph = (workflow, timeoutMs) => withComfyGraphLease(() => runComfyGraph(workflow, timeoutMs));

  // Images and text take turns on the 6 GB GPU: the chat model unloads while ComfyUI works and reloads after the last image job.
  let imageJobsActive = 0;
  async function apiGenerateImage(req, res) {
    let execution = null;
    let countedImageJob = false;
    let tookGpu = false;
    let releaseGpuReservation = null;
    try {
      const body = await readBody(req, 30 * 1024 * 1024);
      const original = String(body.prompt || '').trim();
      if (!original) return json(res, 400, { error: 'prompt is required' });

      let lists;
      try { lists = await getImageModelLists(); }
      catch (e) { throw modelsUnread('the image models', [`CheckpointLoaderSimple: ${String(e.message || e)}`]); }
      const found = imageEngines.discoverEngines(lists);
      // Engine by id; a checkpoint picked under Advanced (or sent by older clients); else the default engine.
      let engine = found.engines.find(e => e.id === body.engine) || null;
      if (!engine && body.checkpoint && lists.checkpoints.includes(body.checkpoint)) engine = found.engines.find(e => e.files.checkpoint === body.checkpoint) || imageEngines.customEngine(body.checkpoint);
      // The engine asked for isn't among those found, and a list it may need went unread: not the same as not installed.
      // (A checkpoint picked under Advanced is settled by the checkpoint list, which was read.)
      const engineUnread = lists.unread.filter(n => n !== 'UpscaleModelLoader');
      if (!engine && body.engine && body.engine !== 'custom' && engineUnread.length) throw modelsUnread(`the image engine asked for (${String(body.engine).slice(0, 40)})`, engineUnread);
      if (!engine) engine = found.engines.find(e => e.id === found.defaultEngine) || (lists.checkpoints[0] ? imageEngines.customEngine(lists.checkpoints[0]) : null);
      if (!engine) throw new Error('No image models were found in ComfyUI');

      const editing = !!body.source;
      const checkpoint = engine.files.checkpoint || engine.files.unet;
      const count = clampInt(body.count, 1, 4, 1);
      // Best's quick preview: its own run, smaller and in fewer steps, kept out of Library unless the owner keeps it.
      // Only for one new Best image; anything else asked as a preview is made as usual.
      const preview = body.preview === true && imageEngines.previewable(engine) && !editing && count === 1;
      // The full picture of a preview: same seed and the same (improved) prompt, so it is that picture made properly.
      const previewRun = !preview && cleanRunId(body.previewOf) ? runLedger.get(body.previewOf) : null;
      const fromPreview = previewRun?.type === 'image' && previewRun.meta?.preview === true && previewRun.output?.images?.length ? previewRun : null;
      // An edit keeps the source picture's own size (sent by the browser); a new image uses the shape's size.
      let [width, height] = editing ? [clampInt(body.sourceWidth, 64, 2048, 512), clampInt(body.sourceHeight, 64, 2048, 512)]
        : imageEngines.sizeFor(engine, body.aspect, body.aspect ? null : body.width, body.aspect ? null : body.height);
      let steps = clampInt(body.steps, 1, 60, engine.steps);
      if (preview) ({ width, height, steps } = imageEngines.previewSettings(width, height, steps));
      const cfg = Math.max(1, Math.min(20, Number(body.cfg) || engine.cfg));
      const seed = Number.isFinite(Number(body.seed)) ? Math.floor(Number(body.seed))
        : fromPreview ? fromPreview.output.images[0].seed : Math.floor(Math.random() * 2147483647);
      const userNegative = body.negativePrompt === undefined || body.negativePrompt === null ? engine.negative : String(body.negativePrompt);
      const style = imageEngines.STYLES[body.style] ? body.style : 'none';
      const upscaler = body.upscale === true && !preview ? found.upscaler : null;
      if (body.upscale === true && !preview && !upscaler && lists.unread.includes('UpscaleModelLoader')) throw modelsUnread('the upscaler', ['UpscaleModelLoader']);
      const enhance = body.enhance === true && !fromPreview;
      const strength = Math.max(0.1, Math.min(1, Number(body.strength) || 0.6));

      execution = runLedger.create({
        type: 'image',
        threadId: body.threadId,
        title: titleFromText(original, editing ? 'Image edit' : 'Image generation'),
        input: { prompt: original.slice(0, 2000), engine: engine.id, checkpoint, family: engine.family, aspect: body.aspect || undefined, width, height, steps, cfg, seed, style, count, upscale: !!upscaler, enhance, edit: editing ? { masked: !!body.mask, strength } : null },
        // Started by voice: the ask sends its own "ready" or "couldn't" notification, so the generic ones stay quiet.
        // meta.preview marks Best's quick preview; meta.previewOf links a full picture to the preview it was made from.
        meta: { ...(body.voice === true ? { voice: true } : {}), ...(preview ? { preview: true } : {}), ...(fromPreview ? { previewOf: fromPreview.id } : {}) },
        // An edit's source image isn't kept with the run, so Retry repeats it as a new image.
        retryRequest: { path: '/api/images/generate', body: { prompt: original, engine: engine.id, checkpoint: engine.id === 'custom' ? checkpoint : undefined, negativePrompt: body.negativePrompt, aspect: body.aspect, width, height, steps, cfg, style, count, upscale: !!upscaler, enhance, preview: preview || undefined, previewOf: fromPreview?.id, seed: fromPreview ? seed : undefined, threadId: cleanRunId(body.threadId) || undefined } }
      });
      runLedger.start(execution.id, editing ? 'Image edit started' : 'Image generation started');
      // Atomically reserve the GPU before async external/unload checks so no concurrent chat/mission can slip in
      // between the active-usage check and the ComfyUI handoff (closing the check-then-act race).
      if (typeof modelUsageTracker?.tryReserveGpu === 'function') {
        const reservation = modelUsageTracker.tryReserveGpu();
        if (!reservation.ok) {
          const err = new Error(!reservation.gpuReserved ? REASONS.activeInference(reservation.activeModels) : holdsReservation() ? REASONS.ownImageHeld : REASONS.imageReserved);
          err.status = 503;
          err.code = 'GPU_BUSY';
          throw err;
        }
        releaseGpuReservation = reservation.release;
      } else {
        const activeModels = typeof modelUsageTracker?.activeModels === 'function' ? modelUsageTracker.activeModels() : [];
        if (activeModels.length > 0) {
          const err = new Error(REASONS.activeInference(activeModels));
          err.status = 503;
          err.code = 'GPU_BUSY';
          throw err;
        }
      }
      let ollamaUnavailable = false;
      if (typeof checkExternalGpuBusy === 'function') {
        const ext = await checkExternalGpuBusy();
        ollamaUnavailable = ext?.ollamaUnavailable === true;
        if (ext?.busy) {
          const err = new Error(ext.reason || 'GPU is busy with an external workload. Retry after it finishes.');
          err.status = 503;
          err.code = ext.code || 'GPU_BUSY';
          throw err;
        }
      }
      imageJobsActive++; countedImageJob = true;
      if (!ollamaUnavailable && typeof unloadResidentModels === 'function') {
        const handoff = await unloadResidentModels({
          fetch: fetchWithTimeout,
          url: OLLAMA_URL,
          shouldKeep: name => !exclusiveGpu || modelUsageTracker?.isActive?.(name) === true,
          onUnloaded: name => modelUsageTracker?.forgetLocalLoad?.(name)
        });
        if (handoff.skipped?.length > 0) {
          const err = new Error(`Cannot safely release resident models (${handoff.skipped.join(', ')}); wait for them to finish and expire or coordinate exclusive access.`);
          err.status = 503;
          err.code = exclusiveGpu ? 'GPU_BUSY' : 'GPU_OWNERSHIP_UNCERTAIN';
          throw err;
        }
        if (!handoff.ok && handoff.failed?.length > 0) {
          const err = new Error(`Could not release resident GPU model(s) before image generation: ${handoff.failed.map(f => `${f.model} (${f.error})`).join(', ')}`);
          err.status = 503;
          err.code = 'GPU_UNLOAD_FAILED';
          throw err;
        }
        // The second inventory may fail after the initial check. Never interpret missing/malformed telemetry as empty.
        if (!handoff.ok && handoff.psError) {
          const err = new Error(`Could not verify resident Ollama models before image generation (${handoff.psError}).`);
          err.status = 503;
          err.code = 'GPU_UNLOAD_FAILED';
          throw err;
        }
      } else if (!ollamaUnavailable && exclusiveGpu && typeof unloadTextModel === 'function') {
        await unloadTextModel({ url: OLLAMA_URL, model: MODEL });
      }
      // Mark GPU taken only after resident models were released cleanly so a refused handoff never warms text back up.
      tookGpu = true;

      let prompt = fromPreview?.meta?.improvedPrompt || original;
      if (enhance) {
        try {
          if (!exclusiveGpu) throw new Error('Prompt enhancement requires exclusive GPU access');
          prompt = await enhanceImagePrompt(original, engine.id); runLedger.update(execution.id, { progress: 15 }, 'Prompt improved');
        }
        catch (e) { runLedger.update(execution.id, { progress: 15 }, `Prompt helper unavailable; using your prompt (${e.message})`); }
        // The full picture made from a preview reuses this prompt instead of asking for a new one.
        if (preview && prompt !== original) runLedger.update(execution.id, { meta: { improvedPrompt: prompt } });
      }
      const styled = imageEngines.applyStyle(prompt, userNegative, style, engine);

      let source = null;
      if (editing) {
        const tag = `localai-edit-${execution.id}`;
        source = { image: await uploadToComfy(body.source, tag), mask: body.mask ? await uploadToComfy(body.mask, `${tag}-mask`) : null };
        runLedger.update(execution.id, { progress: 25 }, body.mask ? 'Repainting the marked area' : 'Redrawing the image');
      }

      const started = Date.now();
      const timeoutMs = timing.imageTimeoutMs ?? (engine.family === 'flux' || engine.family === 'zimage' ? 900000 : 420000) * count;
      const results = [];
      let n = 0;
      for (const batch of imageEngines.batchesFor(engine, count)) {
        const workflow = imageEngines.buildWorkflow(engine, { prompt: styled.prompt, negativePrompt: styled.negative, width, height, steps, cfg, seed: seed + n, upscaler, batch, source, denoise: strength });
        const run = await runSerializedComfyGraph(workflow, timeoutMs);
        // ComfyUI gives each image in a batch the batch seed plus its index.
        run.images.forEach((img, i) => results.push({ img, seed: seed + n + i, promptId: run.promptId }));
        n += batch;
        runLedger.update(execution.id, { progress: Math.min(95, 30 + Math.round((65 * n) / count)), meta: { promptId: run.promptId, checkpoint } }, `${n} of ${count} image${count === 1 ? '' : 's'} done`);
      }
      const elapsedMs = Date.now() - started;
      const outW = upscaler ? width * 2 : width, outH = upscaler ? height * 2 : height;
      const common = { engine: engine.id, engineLabel: engine.label, profileId: engine.profileId || engine.id, profileVersion: engine.profileVersion || null, workflowVersion: engine.workflowVersion || null, checkpoint, family: engine.family, style, width: outW, height: outH, steps, cfg, upscaled: !!upscaler, edited: editing, elapsedMs, ...(preview ? { preview: true } : {}), ...(fromPreview ? { previewOf: fromPreview.id } : {}) };
      const images = results.map(({ img, seed: s }) => ({ imageUrl: `/api/images/view?${new URLSearchParams({ filename: img.filename, subfolder: img.subfolder || '', type: img.type || 'output' })}`, seed: s }));

      // A preview stays out of Library (it is in Work) unless the owner keeps it; the full picture arrives as usual.
      const artifactIds = [];
      for (const im of preview ? [] : images) {
        const meta = { ...common, imageUrl: im.imageUrl, seed: im.seed };
        const label = `${outW} × ${outH} · ${engine.label}${style !== 'none' ? ` · ${imageEngines.STYLES[style].label}` : ''}${editing ? ' · edited' : ''}${upscaler ? ' · upscaled' : ''}`;
        const artifact = recordArtifact('image', original, label, { ...meta, runId: execution.id }, { prompt: original, usedPrompt: styled.prompt, negativePrompt: styled.negative, imageUrl: im.imageUrl });
        if (artifact?.id) artifactIds.push(artifact.id);
      }
      recordActivity('image', preview ? 'Made a quick preview' : editing ? 'Edited an image' : count > 1 ? `Created ${images.length} images` : 'Created an image', original.slice(0, 180), { ...common, imageUrl: images[0].imageUrl, seed: images[0].seed, runId: execution.id });
      runLedger.complete(execution.id, {
        summary: imageEngines.runSummary({ count: images.length, width: outW, height: outH, engine: engine.label, editing, preview }),
        output: { ...common, images },
        artifactIds,
        meta: { promptId: results[0].promptId, checkpoint, elapsedMs, profileId: engine.profileId || engine.id, profileVersion: engine.profileVersion || null, workflowVersion: engine.workflowVersion || null, textEncoder: engine.files.textEncoder || engine.files.t5 || null, vae: engine.files.vae || null, sampler: engine.sampler, scheduler: engine.scheduler }
      });
      // A preview has its own estimate: its minute must not make the full picture look quick.
      if (!upscaler && !enhance && !editing && count === 1) IMAGE_ESTIMATES[`${engine.id}:${engine.family}${preview ? ':preview' : ''}`] = Math.round(elapsedMs / 1000);

      json(res, 200, { promptId: results[0].promptId, ...common, imageUrl: images[0].imageUrl, seed: images[0].seed, images, familyLabel: engine.label, prompt: original, usedPrompt: styled.prompt, runId: execution.id, threadId: execution.threadId });
    } catch (e) {
      // The prompt Local AI stopped waiting for is listed with the run it belonged to, and takes over this request's
      // reservation for as long as ComfyUI goes on listing it (holdJob).
      const left = e?.code === 'COMFY_TIMEOUT' ? unresolvedJobs.get(e.promptId) : null;
      if (left && execution) left.runId = execution.id;
      if (left && releaseGpuReservation) { holdJob(left, releaseGpuReservation); releaseGpuReservation = null; }
      if (execution) runLedger.fail(execution.id, e);
      const run = execution ? { runId: execution.id } : {};
      if (e.status) return json(res, e.status, { error: e.message, ...(e.code ? { code: e.code } : {}), ...run });
      json(res, e.statusCode || 500, { error: String(e.message || e), ...(e.code ? { code: e.code } : {}), ...run });
    }
    finally {
      try { releaseGpuReservation?.(); } catch {}
      const remaining = countedImageJob ? --imageJobsActive : imageJobsActive;
      if (tookGpu && remaining === 0 && !(modelUsageTracker?.activeCount?.() > 0) && !(modelUsageTracker?.isGpuReserved?.())) warmText();
    }
  }
  async function apiImageView(req, res, urlObj) {
    try {
      const u = new URL(`${COMFY_URL}/view`);
      // preview=jpeg;<quality> asks ComfyUI for a JPEG (the Workshop display decodes JPEG only).
      for (const key of ['filename', 'subfolder', 'type']) {
        const value = urlObj.searchParams.get(key);
        if (value !== null) u.searchParams.set(key, value);
      }
      const preview = urlObj.searchParams.get('preview');
      if (preview && /^(jpeg|webp);\d{1,3}$/.test(preview)) u.searchParams.set('preview', preview);
      const r = await fetchWithTimeout(u.toString(), {}, 15000);
      if (!r.ok) throw new Error(`Image retrieval HTTP ${r.status}`);
      const contentType = r.headers.get('content-type') || 'image/png';
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'private, max-age=300' });
      res.end(buf);
    } catch (e) {
      json(res, 502, { error: String(e.message || e) });
    }
  }
  return { apiCheckpoints, apiGenerateImage, apiImageModels, apiImageView, getImageModelLists, isImageActive: () => imageJobsActive > 0, ownImageJobs, warmText };
}

module.exports = { createImages };
