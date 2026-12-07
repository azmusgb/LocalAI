'use strict';

const { parseResidentModels } = require('./text-context');

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function modelName(value) {
  return String(value?.name || value?.model || '').trim();
}

function modelDetails(value) {
  const details = value?.details && typeof value.details === 'object' ? value.details : {};
  return {
    format: details.format || null,
    family: details.family || null,
    families: Array.isArray(details.families) ? details.families.filter(Boolean) : [],
    parameterSize: details.parameter_size || null,
    quantizationLevel: details.quantization_level || null
  };
}

function installedModel(value) {
  const name = modelName(value);
  return {
    name,
    digest: value?.digest || null,
    sizeBytes: finiteNumber(value?.size),
    modifiedAt: value?.modified_at || null,
    details: modelDetails(value)
  };
}

const UNKNOWN_CAPABILITIES = Object.freeze({
  tools: null,
  vision: null,
  thinking: null,
  completion: null,
  raw: null
});

function parseModelShow(showPayload) {
  if (!showPayload || typeof showPayload !== 'object') {
    return { capabilities: { ...UNKNOWN_CAPABILITIES }, contextCapacity: null, configuredContext: null, architecture: null, details: null };
  }
  const caps = Array.isArray(showPayload.capabilities)
    ? showPayload.capabilities.map(c => String(c || '').trim().toLowerCase()).filter(Boolean)
    : null;
  const capabilities = caps
    ? {
        tools: caps.includes('tools'),
        vision: caps.includes('vision'),
        thinking: caps.includes('thinking') || caps.includes('reasoning'),
        completion: caps.includes('completion'),
        raw: caps
      }
    : { ...UNKNOWN_CAPABILITIES };

  let contextCapacity = null;
  let architecture = null;
  if (showPayload.model_info && typeof showPayload.model_info === 'object') {
    if (typeof showPayload.model_info['general.architecture'] === 'string' && showPayload.model_info['general.architecture'].trim()) {
      architecture = showPayload.model_info['general.architecture'].trim();
    }
    for (const [k, v] of Object.entries(showPayload.model_info)) {
      if (k.endsWith('.context_length') || k === 'context_length') {
        const n = finiteNumber(v);
        if (n !== null && n > 0) { contextCapacity = Math.round(n); break; }
      }
    }
  }
  let configuredContext = null;
  if (typeof showPayload.parameters === 'string') {
    const m = /\bnum_ctx\s+(\d+)\b/i.exec(showPayload.parameters);
    if (m) configuredContext = Number(m[1]);
  }
  const details = showPayload.details && typeof showPayload.details === 'object' ? modelDetails(showPayload) : null;
  return { capabilities, contextCapacity, configuredContext, architecture, details };
}

function loadedModel(value) {
  const name = modelName(value);
  const sizeBytes = finiteNumber(value?.size);
  const sizeVramBytes = finiteNumber(value?.size_vram);
  const gpuOffloadPct = (sizeBytes !== null && sizeBytes > 0 && sizeVramBytes !== null)
    ? Math.min(100, Math.round((sizeVramBytes / sizeBytes) * 1000) / 10)
    : null;
  const cpuOffloadPct = gpuOffloadPct !== null ? Math.round((100 - gpuOffloadPct) * 10) / 10 : null;
  return {
    name,
    model: String(value?.model || name).trim() || name,
    digest: value?.digest || null,
    sizeBytes,
    sizeVramBytes,
    gpuOffloadPct,
    cpuOffloadPct,
    contextLength: finiteNumber(value?.context_length),
    expiresAt: value?.expires_at || null,
    details: modelDetails(value)
  };
}

// The named models of an Ollama /api/tags or /api/ps reply; a reply with no list is an empty one.
const namedModels = (payload, shape) => (Array.isArray(payload?.models) ? payload.models : []).map(shape).filter(item => item.name);
const installedList = tagsPayload => namedModels(tagsPayload, installedModel);
const loadedList = psPayload => namedModels(psPayload, loadedModel);
// The loaded models of an /api/ps reply that is one. A reply without a list of named models throws: read as an empty
// list it would say "nothing is loaded" when the truth is "could not tell".
const residentList = psPayload => { parseResidentModels(psPayload); return loadedList(psPayload); };

// runtimeError set means /api/ps could not be read: what is loaded is then unknown (null), never an empty list or 0.
function buildRuntimeSnapshot(tagsPayload, psPayload, defaultModel, runtimeError = null, showByName = null) {
  const installed = installedList(tagsPayload);
  const loaded = runtimeError ? null : loadedList(psPayload);
  const loadedByName = new Map((loaded || []).map(item => [item.name, item]));
  const models = installed.map(item => {
    const show = showByName && showByName.has(item.name) ? showByName.get(item.name) : null;
    const sd = show?.details;
    const details = sd ? {
      format: item.details.format || sd.format || null,
      family: item.details.family || sd.family || null,
      families: item.details.families?.length ? item.details.families : (sd.families || []),
      parameterSize: item.details.parameterSize || sd.parameterSize || null,
      quantizationLevel: item.details.quantizationLevel || sd.quantizationLevel || null
    } : item.details;
    return {
      ...item,
      details,
      ...(show ? {
        capabilities: show.capabilities,
        contextCapacity: show.contextCapacity,
        configuredContext: show.configuredContext,
        architecture: show.architecture ?? null
      } : {}),
      loaded: loaded ? loadedByName.has(item.name) : null,
      runtime: loadedByName.get(item.name) || null
    };
  });
  const names = models.map(item => item.name);
  const selected = String(defaultModel || '').trim();

  return {
    available: true,
    default: selected,
    models: names,
    installed: models,
    loaded,
    installedCount: models.length,
    loadedCount: loaded ? loaded.length : null,
    runtimeAvailable: !runtimeError,
    runtimeError: runtimeError ? String(runtimeError.message || runtimeError) : null,
    defaultInstalled: !!selected && names.includes(selected),
    defaultLoaded: loaded ? !!selected && loaded.some(item => item.name === selected) : null
  };
}

async function readJson(fetchWithTimeout, url, timeoutMs, options = {}) {
  const response = await fetchWithTimeout(url, options, timeoutMs);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return await response.json();
}

const defaultShowCache = new Map();
const SHOW_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SHOW_CONCURRENCY = 4;
const cacheStates = new WeakMap();

function getCacheState(showCache) {
  if (!showCache || typeof showCache !== 'object') return null;
  let state = cacheStates.get(showCache);
  if (!state) {
    state = { epoch: 0, inFlight: new Map() };
    cacheStates.set(showCache, state);
  }
  return state;
}

// Increments the cache epoch and clears in-flight deduplication so a response that started before invalidation
// cannot repopulate the cache after a model pull, delete, replacement, or cancellation.
function clearShowCache(showCache = defaultShowCache) {
  const state = getCacheState(showCache);
  if (state) {
    state.epoch += 1;
    state.inFlight.clear();
  }
  showCache?.clear?.();
}

async function runBounded(items, concurrency, worker) {
  const limit = Math.max(1, Number.isSafeInteger(concurrency) ? concurrency : DEFAULT_SHOW_CONCURRENCY);
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

async function loadOllamaModelRuntime({
  baseUrl,
  fetchWithTimeout,
  defaultModel,
  timeoutMs = 5000,
  includeCapabilities = false,
  showCache = defaultShowCache,
  showConcurrency = DEFAULT_SHOW_CONCURRENCY,
  now = Date.now
}) {
  if (typeof fetchWithTimeout !== 'function') throw new Error('fetchWithTimeout is required');
  const root = String(baseUrl || '').replace(/\/$/, '');
  if (!root) throw new Error('baseUrl is required');

  const tags = await readJson(fetchWithTimeout, `${root}/api/tags`, timeoutMs);
  let ps = null;
  let runtimeError = null;
  try {
    ps = await readJson(fetchWithTimeout, `${root}/api/ps`, timeoutMs);
    residentList(ps); // a reply that is not a list of named models is a failed read
  } catch (error) {
    runtimeError = error;
  }

  let showByName = null;
  if (includeCapabilities) {
    showByName = new Map();
    const installed = installedList(tags);
    const state = getCacheState(showCache);
    await runBounded(installed, showConcurrency, async item => {
      const key = `${root}|${item.name}|${item.digest || ''}`;
      const cached = showCache?.get?.(key);
      if (cached && cached.expiresAt > now()) {
        showByName.set(item.name, cached.value);
        return;
      }
      if (state?.inFlight.has(key)) {
        showByName.set(item.name, await state.inFlight.get(key));
        return;
      }
      const startEpoch = state ? state.epoch : 0;
      const promise = (async () => {
        try {
          const raw = await readJson(fetchWithTimeout, `${root}/api/show`, timeoutMs, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: item.name })
          });
          const parsed = parseModelShow(raw);
          if (!state || state.epoch === startEpoch) {
            showCache?.set?.(key, { value: parsed, expiresAt: now() + SHOW_CACHE_TTL_MS });
          }
          return parsed;
        } catch {
          // Explicit unknown capabilities rather than claiming false or failing the snapshot.
          return parseModelShow(null);
        } finally {
          if (state && state.epoch === startEpoch) {
            state.inFlight.delete(key);
          }
        }
      })();
      if (state) state.inFlight.set(key, promise);
      showByName.set(item.name, await promise);
    });
  }

  return buildRuntimeSnapshot(tags, ps, defaultModel, runtimeError, showByName);
}

module.exports = {
  buildRuntimeSnapshot,
  clearShowCache,
  installedList,
  installedModel,
  loadedList,
  loadedModel,
  loadOllamaModelRuntime,
  parseModelShow,
  readJson,
  residentList,
  UNKNOWN_CAPABILITIES
};
