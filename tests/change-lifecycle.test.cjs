'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const lifecycle = require('../app/change-lifecycle');
const imp = require('../app/improve');
const { spawnAppServer, stopChild, removeTree } = require('./spawn-server.cjs');

const APP = path.resolve(__dirname, '../app');

async function startServer(t, { seed } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-chg-lc-'));
  if (seed) {
    const storage = new Storage({ dataDir });
    seed(storage);
    storage.close?.();
  }
  const { child, ready } = spawnAppServer({
    appDir: APP,
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    await stopChild(child);
    removeTree(dataDir);
  });
  return ready;
}

const post = (base, p, body) =>
  fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }).then(async r => ({ status: r.status, body: await r.json() }));

test('change-lifecycle single source of truth matches Improve and covers every status', () => {
  assert.deepEqual(imp.LIVE_CHANGE, lifecycle.LIVE_CHANGE_STATES);
  assert.deepEqual([...lifecycle.STAGEABLE_STATES].sort(), ['patch_failed', 'planned', 'validation_failed']);
  for (const [status, meta] of Object.entries(lifecycle.CHANGE_STATES)) {
    assert.ok(meta.label, `${status} label`);
    assert.ok(meta.description, `${status} description`);
    assert.equal(meta.improveBadge.length, 2, `${status} improveBadge`);
    assert.ok(['queued', 'running', 'awaiting_approval', 'completed', 'failed'].includes(meta.executionStatus), `${status} executionStatus`);
  }
});

test('normalizedExecutionStatus maps needs_context and rolled_back to failed, never queued', () => {
  assert.equal(lifecycle.normalizedExecutionStatus('needs_context'), 'failed');
  assert.equal(lifecycle.normalizedExecutionStatus('rolled_back'), 'failed');
  assert.equal(lifecycle.normalizedExecutionStatus('deploy_failed'), 'failed');
  assert.equal(lifecycle.normalizedExecutionStatus('patch_failed'), 'failed');
  assert.equal(lifecycle.normalizedExecutionStatus('validation_failed'), 'failed');
  assert.equal(lifecycle.normalizedExecutionStatus('rejected'), 'failed');
  assert.equal(lifecycle.normalizedExecutionStatus('planned'), 'queued');
  assert.equal(lifecycle.normalizedExecutionStatus('awaiting_approval'), 'awaiting_approval');
  assert.equal(lifecycle.normalizedExecutionStatus('approved'), 'running');
  assert.equal(lifecycle.normalizedExecutionStatus('apply_requested'), 'running');
  assert.equal(lifecycle.normalizedExecutionStatus('applied'), 'completed');
});

test('allowedActionsFor exposes machine-readable next actions including patch_failed restaging', () => {
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c1', status: 'patch_failed' }).map(a => a.action), ['stage']);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c2', status: 'validation_failed' }).map(a => a.action), ['stage']);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c3', status: 'awaiting_approval' }).map(a => a.action), ['approve', 'reject']);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c4', status: 'approved', target: 'workspace' }).map(a => a.action), ['request_apply']);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c5', status: 'approved', target: 'self' }).map(a => a.action), ['request_apply', 'report_deploy_result']);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c6', status: 'approved', target: 'self', shipVia: 'pr' }).map(a => a.action), ['report_deploy_result']);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c7', status: 'applied', target: 'self' }).map(a => a.bodyHint.status), ['rolled_back']);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c8', status: 'needs_context' }), []);
  assert.deepEqual(lifecycle.allowedActionsFor({ id: 'c9', status: 'rejected' }), []);
});

test('validateTransition returns structured 409 INVALID_TRANSITION guidance for illegal transitions', () => {
  const res = lifecycle.validateTransition({ id: 'c1', status: 'planned' }, 'report_deploy_result', 'applied');
  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 409);
  assert.equal(res.code, 'INVALID_TRANSITION');
  assert.equal(res.currentStatus, 'planned');
  assert.deepEqual(res.allowedActions.map(a => a.action), ['stage']);
  assert.ok(res.allowedFromStatuses.includes('approved'));

  const okDeploy = lifecycle.validateTransition({ id: 'c2', status: 'approved' }, 'report_deploy_result', 'applied');
  assert.equal(okDeploy.ok, true);
  const okRollback = lifecycle.validateTransition({ id: 'c2', status: 'applied' }, 'report_deploy_result', 'rolled_back');
  assert.equal(okRollback.ok, true);
});

test('API exposes lifecycle schema, additive allowedActions, structured 409 errors, and truthful /api/runs status', { timeout: 60000 }, async t => {
  const at = '2026-10-15T20:00:00.000Z';
  const chg = (id, status, extra = {}) => ({
    id, target: 'self', root: 'app', request: `Change ${id}`, summary: `Change ${id}`,
    files: status === 'needs_context' ? [] : [{ path: 'public/app.js', operations: [] }],
    status, createdAt: at, updatedAt: at, ...extra
  });
  const eng = (id, status, finalChangeId) => ({
    id, request: `Eng ${id}`, target: 'self', root: 'app', maxAttempts: 1,
    status, createdAt: at, updatedAt: at, attempt: 1, steps: [], changeIds: [finalChangeId], finalChangeId, error: null
  });

  const base = await startServer(t, {
    seed: s => {
      s.put('changes', chg('chg-plan', 'planned'), 0);
      s.put('changes', chg('chg-pf', 'patch_failed'), 1);
      s.put('changes', chg('chg-rej', 'rejected'), 2);
      s.put('changes', chg('chg-app', 'approved'), 3);
      s.put('changes', chg('chg-ctx', 'needs_context'), 4);
      s.put('changes', chg('chg-rb', 'rolled_back'), 5);
      s.put('engineeringRuns', eng('eng-ctx', 'needs_attention', 'chg-ctx'), 0);
      s.put('engineeringRuns', eng('eng-rb', 'awaiting_approval', 'chg-rb'), 1);
    }
  });

  const capRes = await (await fetch(base + '/api/changes/capabilities')).json();
  assert.equal(capRes.lifecycle?.initialState, 'planned');
  assert.ok(capRes.lifecycle?.transitions?.report_deploy_result);

  const listRes = await (await fetch(base + '/api/changes')).json();
  const byId = new Map(listRes.items.map(c => [c.id, c]));
  assert.equal(listRes.pending, 3);
  assert.deepEqual(byId.get('chg-pf').allowedActions.map(a => a.action), ['stage']);
  assert.equal(byId.get('chg-pf').lifecycleStage, 'attention');
  assert.deepEqual(byId.get('chg-rej').allowedActions, []);

  // Structured 409 INVALID_TRANSITION on illegal stage / approve / deploy-result.
  const badStage = await post(base, '/api/changes/stage', { id: 'chg-rej' });
  assert.equal(badStage.status, 409);
  assert.equal(badStage.body.code, 'INVALID_TRANSITION');
  assert.equal(badStage.body.currentStatus, 'rejected');

  const badApprove = await post(base, '/api/changes/approve', { id: 'chg-plan', decision: 'approved' });
  assert.equal(badApprove.status, 409);
  assert.equal(badApprove.body.code, 'INVALID_TRANSITION');
  assert.deepEqual(badApprove.body.allowedActions.map(a => a.action), ['stage']);

  for (const id of ['chg-plan', 'chg-pf', 'chg-rej', 'chg-ctx']) {
    const badDeploy = await post(base, '/api/changes/deploy-result', { id, status: 'applied' });
    assert.equal(badDeploy.status, 409, `${id} should refuse deploy-result`);
    assert.equal(badDeploy.body.code, 'INVALID_TRANSITION');
  }

  // Valid deployment and rollback transitions succeed.
  const okApplied = await post(base, '/api/changes/deploy-result', { id: 'chg-app', status: 'applied' });
  assert.equal(okApplied.status, 200);
  assert.equal(okApplied.body.item.status, 'applied');
  assert.deepEqual(okApplied.body.item.allowedActions.map(a => a.bodyHint.status), ['rolled_back']);

  const okRollback = await post(base, '/api/changes/deploy-result', { id: 'chg-app', status: 'rolled_back', detail: 'Health check failed' });
  assert.equal(okRollback.status, 200);
  assert.equal(okRollback.body.item.status, 'rolled_back');
  assert.deepEqual(okRollback.body.item.allowedActions, []);

  // Cannot apply directly after rollback without a new change cycle.
  const reApplyAfterRb = await post(base, '/api/changes/deploy-result', { id: 'chg-app', status: 'applied' });
  assert.equal(reApplyAfterRb.status, 409);
  assert.equal(reApplyAfterRb.body.code, 'INVALID_TRANSITION');

  // /api/runs maps needs_context and rolled_back engineering runs to failed (not queued).
  const runsRes = await (await fetch(base + '/api/runs')).json();
  const runsById = new Map(runsRes.items.map(r => [r.id, r]));
  assert.equal(runsById.get('legacy-engineering:eng-ctx')?.status, 'failed');
  assert.equal(runsById.get('legacy-engineering:eng-rb')?.status, 'failed');
});
