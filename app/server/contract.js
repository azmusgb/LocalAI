'use strict';

// The `pi-hub` consumer's two merged reads (amendment A34, P1a): GET /api/contract/status and GET /api/contract/models.
// Each answers 200 with { as_of, sources: { <name>: { state: 'ok' | 'failed' | 'unknown', checked_at, error? } }, ...data }.
// A source that did not answer is `failed` with the reason and its data is null (never an empty list, never a healthy
// default); `unknown` is a source that was not read (nothing set up to read). The reads reuse what the Services and
// Models pages already call (getStatusAndRecordTransition, the bridge probes, loadOllamaModelRuntime's two Ollama reads);
// they add no new probe. Contract: atlas/contracts.json, consumer `pi-hub`.
const { installedList, residentList, readJson } = require('../model-runtime');

// Per-source deadlines, none longer than the page read's own (Ollama 5 s, GridCraft 4 s, ArtCraft 20 s -> 5 s here,
// Workshop display 3 s plus its camera check). The status read waits on probes that each end within 5 s.
const TIMEOUTS = { services: 6000, gridcraft: 4000, artcraft: 5000, workshop: 5000, watch: 3000, installed: 5000, loaded: 5000, pulls: 3000, routing: 3000 };

// The shape of these two replies. Pi Hub compares it with the one it was built for and shows "Assistant out of date" when
// they differ; raise it only for a change that removes or renames a documented field (atlas/contracts.json, consumer pi-hub).
const CONTRACT_VERSION = 1;

const UNKNOWN = Symbol('unknown');
const unknown = reason => ({ [UNKNOWN]: true, reason });

function errorText(e) {
  const msg = String(e?.message || e || 'failed').slice(0, 200);
  const code = e?.cause?.code;
  return code && !msg.includes(code) ? `${msg} (${code})` : msg;
}

function createContract({ now = () => new Date(), getStatus, gridcraftHealthRead, artcraftStatusRead, workshopStatusRead, watchRead, ollamaUrl, fetchWithTimeout, defaultModel, protectedModels, pullsList, routingRead, timeouts = {} }) {
  const limits = { ...TIMEOUTS, ...timeouts };

  // One source: { meta: { state, checked_at, error? }, value }. fn is given the source's deadline and may throw (failed)
  // or return unknown(reason); a read that outlives its deadline is failed, and its late answer is dropped.
  async function readSource(name, fn) {
    const ms = limits[name];
    const meta = (state, error) => ({ state, checked_at: now().toISOString(), ...(error ? { error } : {}) });
    let timer;
    const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${name} did not answer within ${ms / 1000} s`)), ms); });
    try {
      const value = await Promise.race([Promise.resolve(ms).then(fn), deadline]);
      if (value && value[UNKNOWN]) return { meta: meta('unknown', value.reason), value: null };
      return { meta: meta('ok'), value };
    } catch (e) {
      return { meta: meta('failed', errorText(e)), value: null };
    } finally { clearTimeout(timer); }
  }

  // Runs the named reads together and shapes the merge; as_of is taken when the last one has finished.
  async function merge(reads) {
    const names = Object.keys(reads);
    const done = await Promise.all(names.map(n => readSource(n, reads[n])));
    const pick = key => Object.fromEntries(names.map((n, i) => [n, done[i][key]]));
    return { as_of: now().toISOString(), sources: pick('meta'), values: pick('value') };
  }

  async function status() {
    const m = await merge({
      services: () => getStatus(),
      gridcraft: ms => gridcraftHealthRead(ms),
      artcraft: ms => artcraftStatusRead(ms),
      workshop: async () => {
        const w = await workshopStatusRead();
        if (!w.portalUrl) return unknown('No Workshop display address is set');
        if (w.online !== true) throw new Error('The Workshop display did not answer');
        return w;
      },
      watch: () => watchRead()
    });
    const { services, gridcraft, artcraft, workshop, watch } = m.values;
    return {
      as_of: m.as_of,
      contract_version: CONTRACT_VERSION,
      sources: m.sources,
      overall: services ? services.overall : null,
      services: services ? services.services : null,
      serviceSummary: services ? services.serviceSummary : null,
      gridcraft,
      artcraft,
      workshop,
      watch
    };
  }

  async function models() {
    const root = String(ollamaUrl || '').replace(/\/$/, '');
    const m = await merge({
      installed: async ms => installedList(await readJson(fetchWithTimeout, `${root}/api/tags`, ms)),
      loaded: async ms => residentList(await readJson(fetchWithTimeout, `${root}/api/ps`, ms)),
      pulls: () => pullsList(),
      routing: () => routingRead()
    });
    const { installed, loaded, pulls, routing } = m.values;
    return {
      as_of: m.as_of,
      contract_version: CONTRACT_VERSION,
      sources: m.sources,
      default: defaultModel,
      protectedModels: protectedModels(),
      installed,
      loaded,
      defaultInstalled: installed ? installed.some(x => x.name === defaultModel) : null,
      defaultLoaded: loaded ? loaded.some(x => x.name === defaultModel) : null,
      pulls,
      routing
    };
  }

  return { status, models };
}

module.exports = { createContract, CONTRACT_VERSION };
