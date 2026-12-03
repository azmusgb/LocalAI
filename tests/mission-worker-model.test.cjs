'use strict';
// A mission may name the workers' model (developer tools): every specialist and follow-up uses it, the coordinator
// keeps normal routing, and an uninstalled name is refused with the installed names.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createOrchestrator = require('../app/agent-orchestrator');

const DEFAULT = 'qwen3:4b-instruct-32k', CODER = 'qwen2.5-coder:7b-16k';
const evidenceId = messages => JSON.stringify(messages).match(/E-[a-f0-9]{16}/)[0];
const isCoordinator = messages => messages[0].content.startsWith('You are the mission coordinator');

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-wmodel-'));
  const turns = [];
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: DEFAULT,
    fetchWithTimeout: async () => ({ ok: true, json: async () => ({ models: [{ name: DEFAULT }, { name: CODER }] }) }),
    runLocalModel: async () => { throw new Error('legacy path must not run'); },
    runAgentTurn: async ({ model, messages }) => {
      const coordinator = isCoordinator(messages), followup = JSON.stringify(messages).includes('FOLLOWUP-Q');
      turns.push({ model, role: coordinator ? 'coordinator' : followup ? 'followup' : 'worker' });
      if (coordinator && messages.at(-1).role === 'tool') return { role: 'assistant', content: `Synthesis [${evidenceId(messages)}]` };
      if (coordinator) return { role: 'assistant', content: '', tool_calls: [{ function: { name: 'request_investigation', arguments: { agent_id: 'code_analyst', question: 'FOLLOWUP-Q' } } }] };
      return { role: 'assistant', content: `Finding [${evidenceId(messages)}]` };
    },
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return { orchestrator, turns };
}

test('a mission workers\' model runs every specialist and follow-up, not the coordinator', async t => {
  const { orchestrator, turns } = fixture(t);
  const mission = await orchestrator.mission('Review the code', '', ['code_analyst', 'test_engineer'], { workerModel: CODER });
  assert.equal(mission.status, 'complete', mission.error);
  assert.equal(mission.routing.workerModel, CODER);
  assert.ok(mission.routing.workers.every(w => w.model === CODER));
  assert.ok(turns.some(x => x.role === 'followup'), 'a follow-up ran');
  for (const x of turns) assert.equal(x.model, x.role === 'coordinator' ? DEFAULT : CODER, x.role);
  assert.equal(mission.coordinatorModel, DEFAULT);
  assert.equal(mission.workers.find(w => w.id === 'code_analyst-followup-1').model, CODER);
});

test('without a workers\' model routing is unchanged', async t => {
  const { orchestrator, turns } = fixture(t);
  const mission = await orchestrator.mission('Review the code', '', ['code_analyst']);
  assert.equal(mission.status, 'complete', mission.error);
  assert.equal(mission.routing.workerModel, undefined);
  assert.ok(turns.every(x => x.model === DEFAULT));
  const plain = await orchestrator.dispatch('Review the code', ['code_analyst']);
  assert.equal(plain.workers[0].model, DEFAULT);
  assert.equal(plain.workerModel, undefined);
});

test('an uninstalled workers\' model is refused with the installed names', async t => {
  const { orchestrator, turns } = fixture(t);
  const err = await orchestrator.checkWorkerModel('qwen2.5-coder:7b').catch(e => e);
  assert.equal(err.statusCode, 400);
  assert.equal(err.code, 'UNKNOWN_MODEL');
  assert.deepEqual(err.installed, [DEFAULT, CODER]);
  assert.match(err.message, /qwen2\.5-coder:7b-16k/);
  await assert.rejects(orchestrator.dispatch('Review the code', ['code_analyst'], { workerModel: 'nope' }), /Unknown model/);
  await assert.rejects(orchestrator.mission('Review the code', '', ['code_analyst'], { workerModel: 'nope' }), /Unknown model/);
  assert.equal(turns.length, 0);
  assert.equal(await orchestrator.checkWorkerModel(CODER), CODER);
});

test('routeModel ignores naive tag-suffix bias and penalizes weights beyond the configured budget', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-routing-fit-'));
  const orchestrator = createOrchestrator({
    dataDir,
    ollamaUrl: 'http://unused.invalid',
    defaultModel: 'qwen3.5:4b-q4_K_M',
    fetchWithTimeout: async () => ({
      ok: true,
      json: async () => ({
        models: [
          { name: 'qwen3-coder:30b', size: 19 * 1024 * 1024 * 1024, details: { parameter_size: '30.5B' } },
          { name: 'qwen3:4b-instruct-32k', size: 2.6 * 1024 * 1024 * 1024, details: { parameter_size: '4.0B' } },
          { name: 'qwen3.5:4b-q4_K_M', size: 2.9 * 1024 * 1024 * 1024, details: { parameter_size: '4.7B' } }
        ]
      })
    }),
    runLocalModel: async () => 'ok'
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const codeRoute = await orchestrator.route('engineering debug code review');
  assert.equal(codeRoute.model, 'qwen3.5:4b-q4_K_M', 'must not pick 30B VRAM-spilling model or -32k tag suffix over default 4B');
  const rankedNames = codeRoute.inventory.map(m => m.name);
  assert.equal(rankedNames.at(-1), 'qwen3-coder:30b');
});

test('routing distinguishes weight budget from observed runtime and does not exempt an oversized default', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-routing-budget-'));
  const GiB = 1024 ** 3;
  const oversized = 'qwen3-coder:30b', small = 'qwen3.5:4b', unknown = 'qwen3:unknown-32k';
  const orchestrator = createOrchestrator({
    dataDir, ollamaUrl: 'http://unused.invalid', defaultModel: oversized, modelWeightBudgetBytes: 4 * GiB,
    fetchWithTimeout: async url => ({ ok: true, json: async () => url.endsWith('/api/ps') ?
      { models: [{ name: small, digest: 'small', size: 5 * GiB, size_vram: 3 * GiB, context_length: 16384 }] } :
      { models: [{ name: oversized, size: 6.1 * GiB }, { name: small, digest: 'small', size: 3 * GiB }, { name: unknown }] } }),
    runLocalModel: async () => 'ok'
  });
  t.after(() => { orchestrator.close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const route = await orchestrator.route('engineering code');
  assert.equal(route.model, small);
  const byName = Object.fromEntries(route.inventory.map(m => [m.name, m]));
  assert.equal(byName[oversized].weightFit, 'over_budget');
  assert.equal(byName[oversized].resourceScore, -50);
  assert.equal(byName[small].weightFit, 'within_budget');
  assert.equal(byName[small].observedContext, 16384);
  assert.equal(byName[small].observedGpuShare, 0.6);
  assert.equal(byName[unknown].weightFit, 'unknown');
  assert.equal(byName[unknown].observedContext, null);
  assert.equal(byName[unknown].observedGpuShare, null);
  assert.equal(await orchestrator.checkWorkerModel(oversized), oversized, 'explicit selection remains allowed');
  const manual = await orchestrator.dispatch('Review the code', ['code_analyst'], { workerModel: oversized });
  assert.equal(manual.workers[0].model, oversized);
});
