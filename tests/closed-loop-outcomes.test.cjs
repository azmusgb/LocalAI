'use strict';

// Closed-loop outcome recording (design section 11.7 & 11.8): changes.js and quality.js automatically record
// deterministic ship/revert outcomes and Tier-0 vs browser-runtime defect outcomes into research_events so
// GET /api/research/state measures stay live without manual double-entry.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Storage } = require('../app/storage');
const { spawnAppServer, stopChild, removeTree } = require('./spawn-server.cjs');

const APP = path.resolve(__dirname, '../app');

async function startServer(t, { seed, brokenPublicJs = false } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-outcomes-'));
  const workspaceDir = path.join(dataDir, 'ws');
  fs.mkdirSync(workspaceDir, { recursive: true });
  if (seed) {
    const s = new Storage({ dataDir });
    seed(s, { dataDir, workspaceDir });
    s.close?.();
  }
  let appDir = APP;
  let tempRoot = null;
  if (brokenPublicJs) {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-app-broken-'));
    appDir = path.join(tempRoot, 'app');
    fs.cpSync(APP, appDir, { recursive: true });
    // Trigger duplicate browser top-level function check (Tier 0 quality-check failure, distinct from service health).
    fs.appendFileSync(path.join(appDir, 'public', 'app.js'), '\nfunction __dupCheck(){}\nfunction __dupCheck(){}\n');
  }
  const { child, ready } = spawnAppServer({
    appDir,
    env: {
      DATA_DIR: dataDir,
      WORKSPACE_ROOT: workspaceDir,
      SELF_APP_ROOT: appDir,
      OLLAMA_URL: 'http://127.0.0.1:9',
      COMFY_URL: 'http://127.0.0.1:9',
      LOCALAI_RESEARCH: 'on',
      LOCALAI_SIGN_IN: 'off'
    }
  });
  t.after(async () => {
    await stopChild(child);
    removeTree(dataDir);
    if (tempRoot) removeTree(tempRoot);
  });
  const base = await ready;
  return { base, dataDir, workspaceDir };
}

const get = (base, p) => fetch(base + p).then(async r => ({ status: r.status, body: await r.json() }));
const post = (base, p, body) => fetch(base + p, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: base },
  body: JSON.stringify(body)
}).then(async r => ({ status: r.status, body: await r.json() }));

const selfChange = (id, status) => ({
  id,
  target: 'self',
  root: 'app',
  request: `Change ${id}`,
  summary: `Summary ${id}`,
  files: [{ path: 'public/x.js' }],
  status,
  createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z'
});

test('self-change apply, duplicate apply idempotency, post-ship rollback, and pre-ship rollback update regressionEscapes cleanly', { timeout: 30000 }, async t => {
  const { base } = await startServer(t, {
    seed: s => {
      s.put('changes', selfChange('chg-ok', 'approved'), 0);
      s.put('changes', selfChange('chg-esc', 'approved'), 1);
      s.put('changes', selfChange('chg-ext', 'approved'), 2);
      s.put('changes', selfChange('chg-pre', 'approved'), 3);
    }
  });

  const before = (await get(base, '/api/research/state')).body.measures.measures.regressionEscapes;
  assert.equal(before.noData, true);

  // Pre-ship rollback (never applied/shipped) must not corrupt measures or throw unreadable.
  assert.equal((await post(base, '/api/changes/deploy-result', { id: 'chg-pre', status: 'rolled_back', detail: 'aborted pre-live' })).status, 200);
  assert.equal((await get(base, '/api/research/state')).body.measures.unreadable, false);
  assert.equal((await get(base, '/api/research/state')).body.measures.measures.regressionEscapes.noData, true);

  // Apply three changes; repeating applied on chg-ok stays idempotent (den=3, num=0).
  assert.equal((await post(base, '/api/changes/deploy-result', { id: 'chg-ok', status: 'applied' })).status, 200);
  assert.equal((await post(base, '/api/changes/deploy-result', { id: 'chg-ok', status: 'applied' })).status, 200);
  assert.equal((await post(base, '/api/changes/deploy-result', { id: 'chg-esc', status: 'applied' })).status, 200);
  assert.equal((await post(base, '/api/changes/deploy-result', { id: 'chg-ext', status: 'applied' })).status, 200);

  // Post-ship rollback with gateShouldHaveCaught=false should not increment escaped count.
  assert.equal((await post(base, '/api/changes/deploy-result', { id: 'chg-ext', status: 'rolled_back', gateShouldHaveCaught: false, detail: 'external config' })).status, 200);
  // Post-ship rollback defaulting gateShouldHaveCaught=true increments escaped count.
  assert.equal((await post(base, '/api/changes/deploy-result', { id: 'chg-esc', status: 'rolled_back', detail: 'regression in prod' })).status, 200);

  const m = (await get(base, '/api/research/state')).body.measures;
  assert.equal(m.unreadable, false);
  assert.deepEqual([m.measures.regressionEscapes.noData, m.measures.regressionEscapes.num, m.measures.regressionEscapes.den], [false, 1, 3]);
});

test('workspace change apply automatically records ship_record shipped outcome', { timeout: 30000 }, async t => {
  const stageRel = 'hello.txt';
  const { base } = await startServer(t, {
    seed: (s, { dataDir }) => {
      const stageDir = path.join(dataDir, 'change-staging', 'chg-ws', 'workspace');
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, stageRel), 'hello world\n', 'utf8');
      s.put('changes', {
        id: 'chg-ws',
        target: 'workspace',
        root: '',
        request: 'Write hello.txt',
        summary: 'Add hello.txt',
        files: [{ path: stageRel }],
        stageRoot: stageDir,
        status: 'approved',
        createdAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-03T00:00:00.000Z'
      }, 0);
    }
  });

  const apply = await post(base, '/api/changes/request-apply', { id: 'chg-ws' });
  assert.equal(apply.status, 200);
  assert.equal(apply.body.item.status, 'applied');

  const esc = (await get(base, '/api/research/state')).body.measures.measures.regressionEscapes;
  assert.deepEqual([esc.noData, esc.num, esc.den, esc.value], [false, 0, 1, 0]);
});

test('quality scan records Tier-0 check defects as flagged, excludes service health outages, and records browser runtime errors as missed without duplicates', { timeout: 60000 }, async t => {
  const { base } = await startServer(t, { brokenPublicJs: true });

  // Client runtime error reaches browser without being caught by static checks.
  const evt = await post(base, '/api/quality/client-event', {
    type: 'error',
    message: 'Uncaught TypeError: cannot read properties of undefined',
    source: 'app.js',
    line: 42
  });
  assert.equal(evt.status, 201);

  const scan1 = await post(base, '/api/issues/scan', {});
  assert.equal(scan1.status, 200);

  // Repeat scan must remain idempotent and not duplicate defect counts.
  const scan2 = await post(base, '/api/issues/scan', {});
  assert.equal(scan2.status, 200);

  const state = (await get(base, '/api/research/state')).body;
  assert.equal(state.measures.unreadable, false);
  const dd = state.measures.measures.defectDetection;
  assert.equal(dd.noData, false);
  // Expect 1 flagged static check (duplicate browser functions) and 1 missed browser runtime error = 1/2 (service health excluded).
  assert.deepEqual([dd.num, dd.den, dd.value], [1, 2, 0.5]);
});
