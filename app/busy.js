'use strict';

// GET /api/busy: the work a restart would lose right now. The host's auto-deploy asks before it restarts the
// appliance and holds the update (up to a limit) while anything is listed. Read-only, and it says only what is
// running: a kind, a short title and when it started. No inputs, outputs, ids or paths.
//
// Sources:
//   runs          run-ledger runs (chats, images, missions, ...) queued, running or streaming;
//   missions      orchestrator missions still running that have no active ledger run of their own;
//   specialists   single specialist runs in the orchestrator;
//   inFlight      requests tracked in memory by the server (GridCraft, automations).
// A record that hasn't changed for STALE_MS is treated as stuck, not running: one forgotten record must not hold
// every update for the full limit.

const { parseResidentModels } = require('./text-context');

const ACTIVE = new Set(['queued', 'running', 'streaming']);
const STALE_MS = 60 * 60 * 1000;
const TITLE_MAX = 80;

function title(value, fallback) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  return text.length > TITLE_MAX ? text.slice(0, TITLE_MAX - 1).trimEnd() + '…' : text;
}

function time(value) {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function fresh(record, now) {
  const at = Date.parse(record.updatedAt || record.startedAt || record.createdAt || '');
  return !Number.isFinite(at) || now - at < STALE_MS;
}

// Summarizes observable external GPU/inference surfaces without claiming request-level certainty where APIs do not provide it:
// - Ollama /api/ps reports resident models only (cannot distinguish loaded-idle from active external inference).
// - ComfyUI /queue explicitly reports running and pending jobs.
function summarizeExternal({
  ollamaPs = null,
  ollamaError = null,
  comfyQueue = null,
  comfyError = null,
  internalActiveModels = [],
  internalImageActive = null
} = {}) {
  const internalActiveSet = new Set((Array.isArray(internalActiveModels) ? internalActiveModels : []).map(m => String(m || '').trim()).filter(Boolean));
  let parsedResident = null;
  try { parsedResident = parseResidentModels(ollamaPs); } catch { /* malformed telemetry is unavailable */ }

  let ollama;
  if (ollamaError || !parsedResident) {
    // Not read: which models are resident is unknown (null), never an empty list.
    ollama = {
      state: 'unavailable',
      residentModels: null,
      internalActiveModels: [...internalActiveSet],
      unknownOwnershipModels: null,
      verifiedActive: false,
      note: 'Ollama /api/ps unavailable'
    };
  } else {
    const residentModels = parsedResident;
    const activeOnResident = residentModels.filter(m => internalActiveSet.has(m));
    // Even a model currently used internally can also be used by a direct external client.
    const unknownOwnershipModels = residentModels;
    let state = 'unloaded';
    let note = 'No resident Ollama models';
    if (residentModels.length > 0) {
      if (activeOnResident.length > 0) {
        state = 'internal_active';
        note = `Confirmed internal Ollama inference on ${activeOnResident.join(', ')}`;
      } else {
        state = 'loaded_unknown_activity';
        note = 'Ollama /api/ps shows resident models; active external inference cannot be inferred from /api/ps alone';
      }
    }
    ollama = {
      state,
      residentModels,
      internalActiveModels: [...internalActiveSet],
      unknownOwnershipModels,
      verifiedActive: activeOnResident.length > 0,
      note
    };
  }

  let comfy;
  if (comfyError || !Array.isArray(comfyQueue?.queue_running) || !Array.isArray(comfyQueue?.queue_pending)) {
    comfy = { state: 'unavailable', runningCount: null, pendingCount: null, verifiedActive: false };
  } else {
    const runningCount = Array.isArray(comfyQueue.queue_running) ? comfyQueue.queue_running.length : 0;
    const pendingCount = Array.isArray(comfyQueue.queue_pending) ? comfyQueue.queue_pending.length : 0;
    const active = (runningCount + pendingCount) > 0;
    const state = !active
      ? 'idle'
      : internalImageActive === true
        ? 'internal_running'
        : internalImageActive === false
          ? 'external_running'
          : 'running';
    comfy = {
      state,
      runningCount,
      pendingCount,
      verifiedActive: runningCount > 0
    };
  }

  let overallState;
  if (internalActiveSet.size > 0 || internalImageActive === true) overallState = 'confirmed_internal_activity';
  else if (comfy.state === 'external_running' || (internalImageActive === null && comfy.verifiedActive)) overallState = 'confirmed_external_activity';
  else if (ollama.state === 'unavailable' && comfy.state === 'unavailable') overallState = 'telemetry_unavailable';
  else if (ollama.residentModels?.length > 0) overallState = 'resident_activity_unknown';
  else if (ollama.state === 'unloaded' && comfy.state === 'idle') overallState = 'observed_idle';
  else overallState = 'telemetry_unavailable';

  return { overallState, ollama, comfy };
}

function activeWork({ runs = [], missions = [], specialists = [], inFlight = [], external = null, now = Date.now() } = {}) {
  const active = [];
  const missionIds = new Set();
  for (const r of runs) {
    if (!r || !ACTIVE.has(r.status) || !fresh(r, now)) continue;
    if (r.meta && r.meta.missionId) missionIds.add(String(r.meta.missionId));
    active.push({ kind: String(r.type || 'run').slice(0, 40), title: title(r.title, 'Run'), startedAt: time(r.startedAt || r.createdAt) });
  }
  for (const m of missions) {
    if (!m || m.status !== 'running' || missionIds.has(String(m.id)) || !fresh(m, now)) continue;
    active.push({ kind: 'mission', title: title(m.goal, 'Mission'), startedAt: time(m.createdAt) });
  }
  for (const s of specialists) {
    if (!s || s.status !== 'running' || !fresh(s, now)) continue;
    active.push({ kind: 'specialist', title: title(s.agentName || s.goal, 'Specialist'), startedAt: time(s.createdAt) });
  }
  for (const w of inFlight) {
    if (!w) continue;
    active.push({ kind: String(w.kind || 'work').slice(0, 40), title: title(w.title, 'Work'), startedAt: time(w.startedAt) });
  }
  const starts = active.map(a => a.startedAt).filter(Boolean).sort();
  const base = { busy: active.length > 0, active, since: starts[0] || null };
  return external ? { ...base, external } : base;
}

// In-memory register for work that has no record while it runs. track() returns the function that ends it.
function createInFlight() {
  const items = new Map();
  let seq = 0;
  return {
    track(kind, workTitle) {
      const key = ++seq;
      items.set(key, { kind, title: workTitle, startedAt: new Date().toISOString() });
      return () => { items.delete(key); };
    },
    list() { return [...items.values()]; }
  };
}

module.exports = { activeWork, createInFlight, summarizeExternal, STALE_MS };
