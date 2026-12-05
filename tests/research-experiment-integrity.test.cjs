const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createExperimentRunner } = require('../app/research/experiments');
const { createResearchRoutes } = require('../app/server/research');

// Verdict integrity for the experiment recorder (A32 D1): a verdict is only as good as the threshold and the two
// measurements behind it, so a missing threshold, a blank metric or a measurement that is not a finite number may never
// become 'supported' or 'refuted'.

const PLAN = { name: 'Exp', hypothesis: 'H', factor: 'F', expectMetric: 'recallAtK', expectBetterBy: 0.05, suiteName: 'suite', suiteCommit: '4c1d9e2' };
const CONTRACT = { suiteName: 'suite', suiteCommit: '4c1d9e2', targetMetric: 'recallAtK', minAcceptableVal: 0.75 };

function setup() {
  const db = new DatabaseSync(':memory:');
  return { db, runner: createExperimentRunner({ db }) };
}
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const refused = pattern => error => error instanceof Error && error.status === 400 && pattern.test(error.message);

// A row as main wrote it before this fix: a missing threshold was stored as 0.
function legacyExperiment(db, id, threshold) {
  db.prepare(`INSERT INTO research_experiments (id, name, hypothesis, factor, expect_metric, expect_better_by, suite_name, suite_commit, created_at)
    VALUES (?, 'legacy', '', '', 'recallAtK', ?, 'suite', '4c1d9e2', ?)`).run(id, threshold, new Date().toISOString());
  return id;
}

test('planExperiment refuses a threshold that is not a finite number above zero, and stores nothing', () => {
  const { db, runner } = setup();
  const bad = [undefined, null, 0, -0.05, NaN, Infinity, -Infinity, '0.05', '', true, {}, [0.05]];
  for (const expectBetterBy of bad) {
    assert.throws(() => runner.planExperiment({ ...PLAN, expectBetterBy }), refused(/expectBetterBy/), `expectBetterBy ${String(expectBetterBy)} (${typeof expectBetterBy})`);
  }
  const { expectBetterBy, ...withoutThreshold } = PLAN;
  assert.throws(() => runner.planExperiment(withoutThreshold), refused(/expectBetterBy/), 'expectBetterBy absent');
  assert.equal(count(db, 'research_experiments'), 0);
});

test('planExperiment refuses a blank expected metric, and stores nothing', () => {
  const { db, runner } = setup();
  for (const expectMetric of [undefined, null, '', '   ', 7, {}]) {
    assert.throws(() => runner.planExperiment({ ...PLAN, expectMetric }), refused(/expectMetric/), `expectMetric ${JSON.stringify(expectMetric)}`);
  }
  assert.equal(count(db, 'research_experiments'), 0);
});

test('planExperiment stores the threshold and the metric it was given', () => {
  const { runner } = setup();
  const exp = runner.planExperiment({ ...PLAN, expectMetric: ' recallAtK ', expectBetterBy: 0.05 });
  assert.equal(exp.expect_better_by, 0.05);
  assert.equal(exp.expect_metric, 'recallAtK');
  assert.equal(exp.derived_outcome, 'planned');
});

test('a candidate equal to its control is never supported', () => {
  const { runner } = setup();
  const exp = runner.planExperiment(PLAN);
  const run = runner.recordExperimentRun(exp.id, { controlMetrics: { recallAtK: 0.71 }, candidateMetrics: { recallAtK: 0.71 } });
  assert.equal(run.derived_outcome, 'refuted');
  assert.equal(runner.deriveVerdict('m', 0, { m: 0.71 }, { m: 0.71 }), 'refuted');
});

test('supported needs an improvement that reaches the threshold; less is inconclusive, none is refuted', () => {
  const { runner } = setup();
  const verdict = (control, candidate) => runner.recordExperimentRun(runner.planExperiment({ ...PLAN, expectBetterBy: 0.5 }).id, { controlMetrics: { recallAtK: control }, candidateMetrics: { recallAtK: candidate } }).derived_outcome;
  assert.equal(verdict(1, 2), 'supported');
  assert.equal(verdict(1, 1.5), 'supported');
  assert.equal(verdict(1, 1.25), 'inconclusive');
  assert.equal(verdict(1, 1), 'refuted');
  assert.equal(verdict(1, 0.5), 'refuted');
});

test('zero and negative measurements are real measurements', () => {
  const { runner } = setup();
  const verdict = (control, candidate) => runner.recordExperimentRun(runner.planExperiment({ ...PLAN, expectBetterBy: 0.5 }).id, { controlMetrics: { recallAtK: control }, candidateMetrics: { recallAtK: candidate } }).derived_outcome;
  assert.equal(verdict(0, 1), 'supported');
  assert.equal(verdict(-2, 0), 'supported');
  assert.equal(verdict(-2, -1), 'supported');
  assert.equal(verdict(0, 0), 'refuted');
  assert.equal(verdict(0, -1), 'refuted');
  assert.equal(verdict(-1, -1.5), 'refuted');
});

test('a measurement that is missing or not a finite number is inconclusive, never supported or refuted', () => {
  const { runner } = setup();
  const bad = [undefined, null, NaN, Infinity, -Infinity, '0.9', true, {}, [1]];
  for (const value of bad) {
    const label = `${String(value)} (${typeof value})`;
    // As the candidate against a real control, and as the control against a real candidate, in both directions.
    assert.equal(runner.deriveVerdict('m', 0.05, { m: 0.1 }, { m: value }), 'inconclusive', `candidate ${label}`);
    assert.equal(runner.deriveVerdict('m', 0.05, { m: value }, { m: 0.9 }), 'inconclusive', `control ${label}`);
    assert.equal(runner.deriveVerdict('m', 0.05, { m: value }, { m: -0.9 }), 'inconclusive', `control ${label}, lower candidate`);
    assert.equal(runner.deriveVerdict('m', 0.05, { m: 0.9 }, { m: value }), 'inconclusive', `candidate ${label}, higher control`);
  }
  const exp = runner.planExperiment(PLAN);
  const run = runner.recordExperimentRun(exp.id, { controlMetrics: { recallAtK: 0.1 }, candidateMetrics: { recallAtK: Infinity } });
  assert.equal(run.derived_outcome, 'inconclusive');
  assert.equal(run.status, 'completed');
  const absent = runner.recordExperimentRun(runner.planExperiment(PLAN).id, { controlMetrics: { other: 1 }, candidateMetrics: { other: 2 } });
  assert.equal(absent.derived_outcome, 'inconclusive');
  const none = runner.recordExperimentRun(runner.planExperiment(PLAN).id, {});
  assert.equal(none.derived_outcome, 'inconclusive');
});

test('recordExperimentRun refuses metrics that are not plain objects, and leaves the experiment planned', () => {
  const { runner } = setup();
  const exp = runner.planExperiment(PLAN);
  const good = { recallAtK: 0.9 };
  for (const metrics of [null, 'recallAtK=0.9', 7, [0.9], new Map([['recallAtK', 0.9]])]) {
    assert.throws(() => runner.recordExperimentRun(exp.id, { controlMetrics: good, candidateMetrics: metrics }), refused(/candidateMetrics/), `candidateMetrics ${JSON.stringify(metrics)}`);
    assert.throws(() => runner.recordExperimentRun(exp.id, { controlMetrics: metrics, candidateMetrics: good }), refused(/controlMetrics/), `controlMetrics ${JSON.stringify(metrics)}`);
  }
  const after = runner.getExperiment(exp.id);
  assert.equal(after.status, 'planned');
  assert.equal(after.derived_outcome, 'planned');
  assert.deepEqual(after.candidate_metrics, {});
});

test('a legacy experiment stored with a zero or negative threshold is never supported, and its row is not rewritten', () => {
  const { db, runner } = setup();
  const run = (threshold, control, candidate) => {
    const id = legacyExperiment(db, `exp-legacy-${Math.random().toString(36).slice(2, 8)}`, threshold);
    const out = runner.recordExperimentRun(id, { controlMetrics: { recallAtK: control }, candidateMetrics: { recallAtK: candidate } });
    assert.equal(out.expect_better_by, threshold);
    return out.derived_outcome;
  };
  assert.equal(run(0, 0.71, 0.71), 'refuted');
  assert.equal(run(0, 0.71, 0.60), 'refuted');
  assert.equal(run(0, 0.71, 0.90), 'inconclusive');
  assert.equal(run(-0.1, 0.71, 0.71), 'refuted');
  assert.equal(run(-0.1, 0.71, 0.65), 'refuted');
  assert.equal(run(-0.1, 0.71, 0.90), 'inconclusive');
});

test('createContract refuses a blank suite, commit or metric and a floor that is not a finite number, and stores nothing', () => {
  const { db, runner } = setup();
  for (const field of ['suiteName', 'suiteCommit', 'targetMetric']) {
    for (const value of [undefined, null, '', '   ', 7]) {
      assert.throws(() => runner.createContract({ ...CONTRACT, [field]: value }), refused(new RegExp(field)), `${field} ${JSON.stringify(value)}`);
    }
  }
  for (const minAcceptableVal of [undefined, null, NaN, Infinity, -Infinity, '0.75', '', true]) {
    assert.throws(() => runner.createContract({ ...CONTRACT, minAcceptableVal }), refused(/minAcceptableVal/), `minAcceptableVal ${String(minAcceptableVal)} (${typeof minAcceptableVal})`);
  }
  assert.equal(count(db, 'research_contracts'), 0);
});

test('createContract accepts a floor of zero or below', () => {
  const { runner } = setup();
  assert.equal(runner.createContract({ ...CONTRACT, minAcceptableVal: 0 }).min_acceptable_val, 0);
  assert.equal(runner.createContract({ ...CONTRACT, minAcceptableVal: -1.5 }).min_acceptable_val, -1.5);
});

test('the routes answer a refused experiment or contract with 400 and the reason, not 500', async () => {
  const { db, runner } = setup();
  const routes = createResearchRoutes({
    experiments: runner,
    intake: { state: () => ({ enabled: true, paused: false }) },
    store: {},
    json: (res, status, data) => { res.statusCode = status; res.body = data; return res; },
    readBody: async req => req.body || {},
    storageError: (res, e, status) => { res.statusCode = e.statusCode || status; res.body = { error: e.message }; }
  });
  const post = async (handler, body) => { const res = {}; await handler({ method: 'POST', body }, res); return res; };

  const noThreshold = await post(routes.apiResearchExperiments, { ...PLAN, expectBetterBy: undefined });
  assert.equal(noThreshold.statusCode, 400);
  assert.match(noThreshold.body.error, /expectBetterBy/);
  const textThreshold = await post(routes.apiResearchExperiments, { ...PLAN, expectBetterBy: '0.05' });
  assert.equal(textThreshold.statusCode, 400);
  const noMetric = await post(routes.apiResearchExperiments, { ...PLAN, expectMetric: '' });
  assert.equal(noMetric.statusCode, 400);
  assert.match(noMetric.body.error, /expectMetric/);
  assert.equal(count(db, 'research_experiments'), 0);

  const noFloor = await post(routes.apiResearchContracts, { suiteName: 'suite', suiteCommit: '4c1d9e2', targetMetric: 'recallAtK' });
  assert.equal(noFloor.statusCode, 400);
  assert.match(noFloor.body.error, /minAcceptableVal/);
  const noSuite = await post(routes.apiResearchContracts, { ...CONTRACT, suiteName: '' });
  assert.equal(noSuite.statusCode, 400);
  assert.match(noSuite.body.error, /suiteName/);
  assert.equal(count(db, 'research_contracts'), 0);

  const ok = await post(routes.apiResearchExperiments, PLAN);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.experiment.expect_better_by, 0.05);
});
