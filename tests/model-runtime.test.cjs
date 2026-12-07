'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRuntimeSnapshot, loadOllamaModelRuntime } = require('../app/model-runtime');

test('buildRuntimeSnapshot merges installed and loaded model state', () => {
  const snapshot = buildRuntimeSnapshot(
    {
      models: [
        {
          name: 'qwen2.5-coder:7b',
          digest: 'abc',
          size: 4700000000,
          modified_at: '2026-10-01T12:00:00Z',
          details: {
            format: 'gguf',
            family: 'qwen2',
            families: ['qwen2'],
            parameter_size: '7.6B',
            quantization_level: 'Q4_K_M'
          }
        },
        { name: 'gemma3:4b', digest: 'def', size: 3300000000 }
      ]
    },
    {
      models: [
        {
          name: 'qwen2.5-coder:7b',
          model: 'qwen2.5-coder:7b',
          digest: 'abc',
          size: 4700000000,
          size_vram: 1200000000,
          context_length: 16384,
          expires_at: '2026-10-08T05:00:00Z'
        }
      ]
    },
    'qwen2.5-coder:7b'
  );

  assert.equal(snapshot.installedCount, 2);
  assert.equal(snapshot.loadedCount, 1);
  assert.equal(snapshot.defaultInstalled, true);
  assert.equal(snapshot.defaultLoaded, true);
  assert.equal(snapshot.runtimeAvailable, true);
  assert.equal(snapshot.installed[0].loaded, true);
  assert.equal(snapshot.installed[0].runtime.contextLength, 16384);
  assert.equal(snapshot.installed[0].runtime.sizeVramBytes, 1200000000);
  assert.equal(snapshot.installed[1].loaded, false);
});

test('loadOllamaModelRuntime treats /api/ps failure as runtime-detail degradation', async () => {
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url.endsWith('/api/tags')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: [{ name: 'qwen2.5-coder:7b' }] })
      };
    }
    return {
      ok: false,
      status: 503,
      json: async () => ({})
    };
  };

  const snapshot = await loadOllamaModelRuntime({
    baseUrl: 'http://ollama:11434/',
    fetchWithTimeout: fakeFetch,
    defaultModel: 'qwen2.5-coder:7b'
  });

  assert.deepEqual(calls, [
    'http://ollama:11434/api/tags',
    'http://ollama:11434/api/ps'
  ]);
  assert.equal(snapshot.available, true);
  assert.equal(snapshot.installedCount, 1);
  // What is loaded is unknown, not "nothing": null, never an empty list, 0 or "not loaded".
  assert.equal(snapshot.loaded, null);
  assert.equal(snapshot.loadedCount, null);
  assert.equal(snapshot.defaultLoaded, null);
  assert.deepEqual(snapshot.installed.map(m => [m.name, m.loaded, m.runtime]), [['qwen2.5-coder:7b', null, null]]);
  assert.equal(snapshot.runtimeAvailable, false);
  assert.match(snapshot.runtimeError, /HTTP 503/);
  assert.equal(snapshot.defaultInstalled, true);
});

test('loadOllamaModelRuntime: an /api/ps reply that is not a model list is a failed read, not "nothing loaded"', async () => {
  for (const ps of [{}, { models: null }, { models: 'none' }, { models: [{ size: 1 }] }, null]) {
    const snapshot = await loadOllamaModelRuntime({
      baseUrl: 'http://ollama:11434',
      defaultModel: 'qwen2.5-coder:7b',
      fetchWithTimeout: async url => ({ ok: true, status: 200, json: async () => (url.endsWith('/api/tags') ? { models: [{ name: 'qwen2.5-coder:7b' }] } : ps) })
    });
    assert.equal(snapshot.available, true, JSON.stringify(ps));
    assert.equal(snapshot.runtimeAvailable, false, JSON.stringify(ps));
    assert.match(snapshot.runtimeError, /Malformed Ollama \/api\/ps/);
    assert.deepEqual([snapshot.loaded, snapshot.loadedCount, snapshot.defaultLoaded, snapshot.installed[0].loaded], [null, null, null, null]);
  }
  // A real empty list is still an answer: nothing is loaded.
  const empty = await loadOllamaModelRuntime({
    baseUrl: 'http://ollama:11434', defaultModel: 'qwen2.5-coder:7b',
    fetchWithTimeout: async url => ({ ok: true, status: 200, json: async () => (url.endsWith('/api/tags') ? { models: [{ name: 'qwen2.5-coder:7b' }] } : { models: [] }) })
  });
  assert.deepEqual([empty.runtimeAvailable, empty.loaded, empty.loadedCount, empty.defaultLoaded, empty.installed[0].loaded], [true, [], 0, false, false]);
});

test('loadOllamaModelRuntime fails when installed-model discovery fails', async () => {
  const fakeFetch = async () => ({
    ok: false,
    status: 502,
    json: async () => ({})
  });

  await assert.rejects(
    loadOllamaModelRuntime({
      baseUrl: 'http://ollama:11434',
      fetchWithTimeout: fakeFetch,
      defaultModel: 'qwen2.5-coder:7b'
    }),
    /HTTP 502/
  );
});

test('loadOllamaModelRuntime enriches cached /api/show capabilities, context, and offload percentages, with null for unknown', async () => {
  const showCalls = [];
  const cache = new Map();
  const fakeFetch = async (url, opts = {}) => {
    if (url.endsWith('/api/tags')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [
            { name: 'qwen3.5:4b-q4_K_M', digest: 'd1', size: 3324000000, details: { family: 'qwen35', parameter_size: '4.2B', quantization_level: 'Q4_K_M' } },
            { name: 'mystery:latest', digest: 'd2', size: 1000000000 }
          ]
        })
      };
    }
    if (url.endsWith('/api/ps')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [{ name: 'qwen3.5:4b-q4_K_M', size: 4000, size_vram: 3000, context_length: 8192 }]
        })
      };
    }
    if (url.endsWith('/api/show')) {
      const b = JSON.parse(opts.body);
      showCalls.push(b.model);
      if (b.model === 'mystery:latest') return { ok: false, status: 404, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          capabilities: ['completion', 'vision', 'tools', 'thinking'],
          model_info: { 'qwen35.context_length': 262144 },
          parameters: 'temperature 1\nnum_ctx 16384\n'
        })
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const snap1 = await loadOllamaModelRuntime({
    baseUrl: 'http://ollama:11434',
    fetchWithTimeout: fakeFetch,
    defaultModel: 'qwen3.5:4b-q4_K_M',
    includeCapabilities: true,
    showCache: cache
  });
  assert.deepEqual(snap1.installed[0].capabilities, { tools: true, vision: true, thinking: true, completion: true, raw: ['completion', 'vision', 'tools', 'thinking'] });
  assert.equal(snap1.installed[0].contextCapacity, 262144);
  assert.equal(snap1.installed[0].configuredContext, 16384);
  assert.equal(snap1.installed[0].runtime.gpuOffloadPct, 75);
  assert.equal(snap1.installed[0].runtime.cpuOffloadPct, 25);
  // Failed /api/show reports explicit null (unknown), never false
  assert.deepEqual(snap1.installed[1].capabilities, { tools: null, vision: null, thinking: null, completion: null, raw: null });
  assert.equal(showCalls.length, 2);

  // Second call hits digest-keyed cache for qwen3.5:4b-q4_K_M
  await loadOllamaModelRuntime({
    baseUrl: 'http://ollama:11434',
    fetchWithTimeout: fakeFetch,
    defaultModel: 'qwen3.5:4b-q4_K_M',
    includeCapabilities: true,
    showCache: cache
  });
  assert.equal(showCalls.filter(m => m === 'qwen3.5:4b-q4_K_M').length, 1);

  // Explicit cache invalidation forces fresh /api/show lookup (e.g. after model pull/delete)
  const { clearShowCache } = require('../app/model-runtime');
  clearShowCache(cache);
  await loadOllamaModelRuntime({
    baseUrl: 'http://ollama:11434',
    fetchWithTimeout: fakeFetch,
    defaultModel: 'qwen3.5:4b-q4_K_M',
    includeCapabilities: true,
    showCache: cache
  });
  assert.equal(showCalls.filter(m => m === 'qwen3.5:4b-q4_K_M').length, 2);
});

test('loadOllamaModelRuntime enforces bounded /api/show concurrency, deduplicates, and ignores stale in-flight cache writes', async () => {
  const { clearShowCache } = require('../app/model-runtime');
  const cache = new Map();
  let current = 0;
  let maxConcurrent = 0;
  let releaseSlow;
  const slowGate = new Promise(resolve => { releaseSlow = resolve; });
  let slowPhase = 'old';
  const showCalls = [];

  const fakeFetch = async (url, opts = {}) => {
    if (url.endsWith('/api/tags')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: ['m1', 'm2', 'm3', 'm4', 'm5'].map((name, i) => ({ name, digest: `d${i}` }))
        })
      };
    }
    if (url.endsWith('/api/ps')) {
      return { ok: true, status: 200, json: async () => ({ models: [] }) };
    }
    if (url.endsWith('/api/show')) {
      const { model } = JSON.parse(opts.body);
      showCalls.push(model);
      current++;
      if (current > maxConcurrent) maxConcurrent = current;
      try {
        if (model === 'm1' && slowPhase === 'old') {
          await slowGate;
          return { ok: true, status: 200, json: async () => ({ capabilities: ['completion'], model_info: { 'general.architecture': 'old-arch', 'old.context_length': 4096 } }) };
        }
        await new Promise(r => setTimeout(r, 10));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            capabilities: ['completion', 'tools', 'thinking'],
            model_info: { 'general.architecture': 'qwen35', 'qwen35.context_length': 131072 },
            details: { family: 'qwen35', parameter_size: '4.2B', quantization_level: 'Q4_K_M' }
          })
        };
      } finally {
        current--;
      }
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  // Start two concurrent runtime loads while m1 /api/show is in flight; bounded to concurrency=2 and deduplicated
  const p1 = loadOllamaModelRuntime({ baseUrl: 'http://ollama:11434', fetchWithTimeout: fakeFetch, defaultModel: 'm1', includeCapabilities: true, showCache: cache, showConcurrency: 2 });
  const p2 = loadOllamaModelRuntime({ baseUrl: 'http://ollama:11434', fetchWithTimeout: fakeFetch, defaultModel: 'm1', includeCapabilities: true, showCache: cache, showConcurrency: 2 });
  await new Promise(r => setTimeout(r, 25));

  // Invalidate cache mid-flight (simulating model pull/delete/cancel); stale 'old-arch' response must NOT poison cache
  clearShowCache(cache);
  slowPhase = 'fresh';
  releaseSlow();
  const [snap1, snap2] = await Promise.all([p1, p2]);
  assert.ok(maxConcurrent <= 2, `expected <=2 concurrent /api/show calls, got ${maxConcurrent}`);
  assert.equal(showCalls.filter(m => m === 'm1').length, 1, 'concurrent callers must deduplicate in-flight /api/show');
  assert.equal(snap1.installed[0].architecture, 'old-arch');
  assert.equal(snap2.installed[0].architecture, 'old-arch');

  // Subsequent call after invalidation must NOT see poisoned 'old-arch' in cache; it must fetch fresh metadata
  const snap3 = await loadOllamaModelRuntime({ baseUrl: 'http://ollama:11434', fetchWithTimeout: fakeFetch, defaultModel: 'm1', includeCapabilities: true, showCache: cache, showConcurrency: 2 });
  assert.equal(snap3.installed[0].architecture, 'qwen35');
  assert.equal(snap3.installed[0].capabilities.tools, true);
  assert.equal(snap3.installed[0].details.quantizationLevel, 'Q4_K_M');
  assert.equal(showCalls.filter(m => m === 'm1').length, 2);
});

test('status capability cache resets on pull cancel and failed delete without stale snapshot repopulation', async () => {
  const { createStatus } = require('../app/server/status');
  let releasePull;
  const pullGate = new Promise(resolve => { releasePull = resolve; });
  let releaseCap;
  const capGate = new Promise(resolve => { releaseCap = resolve; });
  let tagsCount = 0;

  const status = createStatus({
    APP_VERSION: '2.0.0',
    CAPABILITY_CACHE_MS: 60000,
    COMFY_URL: 'http://comfy.test',
    LOCAL_UI_PORT: 3090,
    MAC_AI_HOME_URL: '',
    MAC_DSH_URL: '',
    MODEL: 'qwen3:4b-instruct-32k',
    N8N_URL: 'http://n8n.test',
    OLLAMA_URL: 'http://ollama.test',
    POWERSHELL_BRIDGE_TOKEN: '',
    PROXY_URL: 'http://proxy.test',
    REPORT_PATH: '',
    SEARXNG_URL: 'http://searxng.test',
    STATUS_STORE: 'status',
    URL,
    agentRunStore: () => [],
    buildImageModelCatalog: () => ({ models: [], families: [] }),
    changeStore: () => [],
    createModelPulls: () => ({
      list: () => [],
      start: name => ({ name, state: 'running' }),
      cancel: name => ({ name, state: 'cancelled' }),
      remove: async () => { await pullGate; throw Object.assign(new Error('delete failed midway'), { status: 502 }); }
    }),
    effectiveEngineeringRuns: () => [],
    fetchWithTimeout: async url => {
      if (url.endsWith('/api/tags')) { await capGate; tagsCount++; return { ok: true, status: 200, json: async () => ({ models: [{ name: `m-${tagsCount}` }] }) }; }
      if (url.endsWith('/api/ps')) return { ok: true, status: 200, json: async () => ({ models: [] }) };
      return { ok: true, status: 200, json: async () => ({}) };
    },
    fs: { existsSync: () => false },
    getImageModelLists: async () => ({ checkpoints: [] }),
    imageEngines: { discoverEngines: () => ({ engines: [] }) },
    issueStore: () => [],
    json: (res, code, body) => { res.statusCode = code; res.body = body; },
    listenPort: () => 3080,
    loadOllamaModelRuntime,
    notifier: { notify: () => {} },
    notifyLib: { serviceEvent: () => ({}) },
    projectStore: () => [],
    readBody: async req => req.body,
    readState: () => ({}),
    recordActivity: () => {},
    release: { commit: 'abc' },
    sameOriginJson: () => true,
    storageError: (res, e, code) => { res.statusCode = code; res.body = { error: e.message }; },
    watchdog: { list: () => [] },
    writeState: () => {}
  });

  // Start in-flight getCapabilitiesSnapshot; cancel a pull mid-flight; stale snapshot must NOT populate capabilityCache
  const snapP = status.getCapabilitiesSnapshot();
  await new Promise(r => setTimeout(r, 10));
  const cancelRes = { statusCode: 0, body: null };
  await status.apiModelPullCancel({ body: { name: 'gemma3:4b' } }, cancelRes);
  assert.equal(cancelRes.statusCode, 200);
  releaseCap();
  await snapP;
  assert.equal(status.capabilityCache.value, null, 'invalidated capabilityCache must not be repopulated by stale in-flight snapshot');

  // Re-populate cache, then trigger failed delete; cache must be invalidated in finally to force reconciliation
  await status.getCapabilitiesSnapshot();
  assert.ok(status.capabilityCache.value);
  releasePull();
  const delRes = { statusCode: 0, body: null };
  await status.apiModelDelete({ body: { name: 'gemma3:4b' } }, delRes);
  assert.equal(delRes.statusCode, 502);
  assert.equal(status.capabilityCache.value, null, 'failed delete must still invalidate capabilityCache to reconcile installed models');
});
