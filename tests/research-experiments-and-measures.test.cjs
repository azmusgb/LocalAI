'use strict';

// ==== research-budget.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Storage } = require('../app/storage');
const { createResearchStore } = require('../app/research/store');
const { createTopicManager } = require('../app/research/topics');
const { createBudget } = require('../app/research/budget');

let T;
function setup(start = '2026-11-19T15:00:00Z') {
  T = Date.parse(start);
  const storage = new Storage({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'budget-')) });
  const tz = 'America/New_York';
  const store = createResearchStore({ db: storage.db, now: () => T, timeZone: tz });
  const topics = createTopicManager({ db: storage.db, now: () => T });
  const budget = createBudget({ db: storage.db, store, topics, now: () => T, timeZone: tz });
  const topic = (over = {}) => topics.addTopic({ name: 'T' + Math.random(), ...over });
  return { storage, store, topics, budget, topic };
}

test('a topic stops at its daily call budget and the refusal says which cap and when it resets', () => {
  const { budget, topic } = setup();
  const t = topic({ budgetCalls: 2 });
  assert.equal(budget.reserve({ topicId: t.id, chars: 10 }).ok, true);
  assert.equal(budget.reserve({ topicId: t.id, chars: 10 }).ok, true);
  const r = budget.reserve({ topicId: t.id, chars: 10 });
  assert.equal(r.ok, false); assert.equal(r.code, 'budget_exhausted'); assert.equal(r.cap, 'topic.day.calls');
  assert.equal(r.limit, 2); assert.equal(r.used, 2);
  assert.equal(r.resetsAt, '2026-11-20T05:00:00.000Z', 'next local midnight in New York (UTC-5)');
});

test('the character budget is checked with the planned size before the call', () => {
  const { budget, topic } = setup();
  const t = topic({ budgetChars: 100 });
  assert.equal(budget.reserve({ topicId: t.id, chars: 60 }).ok, true);
  const r = budget.reserve({ topicId: t.id, chars: 60 });
  assert.equal(r.code, 'budget_exhausted'); assert.equal(r.cap, 'topic.day.chars');
  assert.equal(budget.reserve({ topicId: t.id, chars: 40 }).ok, true, 'exactly the limit is allowed');
});

test('a new local day resets the day caps, the week cap still counts', () => {
  const { budget, topic, store } = setup();
  store.setMeta('budget.week.calls', '3');
  const t = topic({ budgetCalls: 5 });
  for (let i = 0; i < 3; i++) assert.equal(budget.reserve({ topicId: t.id }).ok, true);
  assert.equal(budget.reserve({ topicId: t.id }).cap, 'week.calls');
  T += 24 * 3600000;
  assert.equal(budget.reserve({ topicId: t.id }).cap, 'week.calls', 'yesterday still counts this week');
  T += 7 * 24 * 3600000;
  assert.equal(budget.reserve({ topicId: t.id }).ok, true, 'a week later it has dropped out');
});

test('the per-repository and the global day caps apply across topics', () => {
  const { budget, topic, store } = setup();
  store.setMeta('budget.repo.day.calls', '2');
  const a = topic({ targetProject: 'LocalAI' }), b = topic({ targetProject: 'LocalAI' }), c = topic({ targetProject: 'pi-hub' });
  assert.equal(budget.reserve({ topicId: a.id }).ok, true);
  assert.equal(budget.reserve({ topicId: b.id }).ok, true);
  const r = budget.reserve({ topicId: a.id });
  assert.equal(r.code, 'budget_exhausted'); assert.equal(r.cap, 'repo.LocalAI.day.calls');
  assert.equal(budget.reserve({ topicId: c.id }).ok, true, 'another repository is unaffected');
  store.setMeta('budget.day.calls', '3');
  assert.equal(budget.reserve({ topicId: c.id }).cap, 'day.calls');
});

test('tier 2 is refused until the owner sets an allowance', () => {
  const { budget, topic, store } = setup();
  const t = topic();
  const r = budget.reserve({ topicId: t.id, tier: 2, chars: 5 });
  assert.equal(r.code, 'budget_exhausted'); assert.equal(r.cap, 'tier2.day.calls');
  store.setMeta('budget.tier2.day.calls', '1'); store.setMeta('budget.tier2.day.chars', '10');
  assert.equal(budget.reserve({ topicId: t.id, tier: 2, chars: 5 }).ok, true);
  assert.equal(budget.reserve({ topicId: t.id, tier: 2, chars: 5 }).cap, 'tier2.day.calls');
  assert.equal(budget.reserve({ topicId: t.id, tier: 1 }).ok, true, 'tier 2 spend does not eat tier 1');
});

test('paused, retired and unknown topics are refused without recording spend', () => {
  const { budget, topic, topics, storage } = setup();
  const t = topic();
  topics.updateTopic(t.id, { status: 'paused', reason: 'test' });
  assert.equal(budget.reserve({ topicId: t.id }).code, 'topic_inactive');
  assert.equal(budget.reserve({ topicId: 'nope' }).code, 'unknown_topic');
  assert.equal(budget.reserve({ topicId: t.id, chars: -1 }).code, 'bad_request');
  assert.equal(storage.db.prepare("SELECT count(*) n FROM research_events WHERE entity_type='budget'").get().n, 0);
});

test('an unreadable counter or config refuses the call and reads as unreadable, never zero used', () => {
  const { budget, topic, store, storage } = setup();
  const t = topic();
  store.setMeta('budget.day.calls', 'lots');
  assert.equal(budget.reserve({ topicId: t.id }).code, 'budget_unreadable');
  const s = budget.state(); assert.equal(s.unreadable, true); assert.deepEqual(s.caps, []);
  store.setMeta('budget.day.calls', '20');
  assert.equal(budget.reserve({ topicId: t.id }).ok, true);
  storage.db.exec("UPDATE research_events SET reason = 'not json' WHERE entity_type = 'budget'");
  assert.equal(budget.reserve({ topicId: t.id }).code, 'budget_unreadable');
  assert.equal(budget.state().unreadable, true);
  storage.db.exec('DROP TABLE research_events');
  assert.equal(budget.reserve({ topicId: t.id }).code, 'budget_unreadable');
  assert.equal(budget.state().unreadable, true);
});

test('state lists every cap with limit, used and resetsAt', () => {
  const { budget, topic } = setup();
  const t = topic();
  budget.reserve({ topicId: t.id, chars: 30 }); budget.reserve({ topicId: t.id, chars: 20 });
  const s = budget.state();
  assert.equal(s.unreadable, false);
  const by = Object.fromEntries(s.caps.map(c => [c.name, c]));
  assert.equal(by['day.calls'].used, 2); assert.equal(by['day.chars'].used, 50); assert.equal(by['week.calls'].limit, 100);
  assert.equal(by['tier2.day.calls'].limit, 0);
  assert.ok(s.caps.every(c => typeof c.resetsAt === 'string' && !Number.isNaN(Date.parse(c.resetsAt))));
});

test('the reset is exact across a daylight-saving change (a 25-hour day)', () => {
  const { budget, topic } = setup('2026-11-01T04:30:00Z'); // 00:30 EDT on the day clocks go back
  const t = topic(); budget.reserve({ topicId: t.id });
  const r = budget.state().caps.find(c => c.name === 'day.calls');
  assert.equal(r.resetsAt, '2026-11-02T05:00:00.000Z', '25 hours later: midnight EST');
});

test('the check and the spend cannot be split: a refused call records nothing', () => {
  const { budget, topic, storage } = setup();
  const t = topic({ budgetCalls: 1 });
  budget.reserve({ topicId: t.id }); budget.reserve({ topicId: t.id }); budget.reserve({ topicId: t.id });
  assert.equal(storage.db.prepare("SELECT count(*) n FROM research_events WHERE entity_type='budget'").get().n, 1);
});

// The week is rolling (today and the six local days before it), so its oldest day drops out at the next local
// midnight: the week caps reset when the day caps do, never at a time already past.
const capsByName = budget => Object.fromEntries(budget.state().caps.map(c => [c.name, c]));

test('the week caps reset at the next local midnight, after now', () => {
  const { budget } = setup();
  const by = capsByName(budget);
  for (const name of ['week.calls', 'week.chars']) {
    assert.ok(Date.parse(by[name].resetsAt) > T, `${name} resets in the future, got ${by[name].resetsAt}`);
    assert.equal(by[name].resetsAt, '2026-11-20T05:00:00.000Z', `${name}: next local midnight in New York (UTC-5)`);
  }
});

test('the week reset is exact on daylight-saving days of 23 and 25 hours', () => {
  let by = capsByName(setup('2026-03-08T05:30:00Z').budget); // 00:30 EST on the day clocks go forward
  assert.equal(by['week.calls'].resetsAt, '2026-03-09T04:00:00.000Z', '23 hours later: midnight EDT');
  assert.equal(by['week.chars'].resetsAt, '2026-03-09T04:00:00.000Z');
  by = capsByName(setup('2026-11-01T04:30:00Z').budget); // 00:30 EDT on the day clocks go back
  assert.equal(by['week.calls'].resetsAt, '2026-11-02T05:00:00.000Z', '25 hours later: midnight EST');
  assert.equal(by['week.chars'].resetsAt, '2026-11-02T05:00:00.000Z');
});

test('a week refusal reports the same reset time as the state', () => {
  const { budget, topic, store } = setup();
  store.setMeta('budget.week.calls', '1');
  const t = topic();
  assert.equal(budget.reserve({ topicId: t.id, chars: 10 }).ok, true);
  const r = budget.reserve({ topicId: t.id, chars: 10 });
  assert.equal(r.code, 'budget_exhausted'); assert.equal(r.cap, 'week.calls'); assert.equal(r.limit, 1); assert.equal(r.used, 1);
  assert.equal(r.resetsAt, '2026-11-20T05:00:00.000Z');
  assert.equal(r.resetsAt, capsByName(budget)['week.calls'].resetsAt);
  store.setMeta('budget.week.calls', '100'); store.setMeta('budget.week.chars', '15');
  const c = budget.reserve({ topicId: t.id, chars: 10 });
  assert.equal(c.cap, 'week.chars'); assert.equal(c.resetsAt, '2026-11-20T05:00:00.000Z');
  T += 3 * 24 * 3600000; // spend from three days ago still counts; the reset named is still the coming midnight
  assert.equal(budget.reserve({ topicId: t.id, chars: 10 }).resetsAt, '2026-11-23T05:00:00.000Z');
});

test('the day caps still reset at the next local midnight', () => {
  const { budget } = setup();
  const by = capsByName(budget);
  for (const name of ['day.calls', 'day.chars', 'repo.day.calls', 'tier2.day.calls', 'tier2.day.chars']) {
    assert.equal(by[name].resetsAt, '2026-11-20T05:00:00.000Z', name);
  }
  const spring = capsByName(setup('2026-03-08T05:30:00Z').budget);
  assert.equal(spring['day.calls'].resetsAt, '2026-03-09T04:00:00.000Z', 'a 23-hour day');
});
})();

// ==== research-experiment-integrity.test.cjs ====
(() => {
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
})();

// ==== research-experiments-step3.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createExperimentRunner } = require('../app/research/experiments');

test('experiments lifecycle: plan, run, and derive outcome', () => {
  const db = new DatabaseSync(':memory:');
  const runner = createExperimentRunner({ db });

  // 1. Plan experiment
  const exp = runner.planExperiment({
    name: 'BM25 + recency ranking for Past Work',
    hypothesis: 'Adding recency score improves recall@5 by at least 0.05',
    factor: 'recency_weight',
    expectMetric: 'recallAtK',
    expectBetterBy: 0.05,
    suiteName: 'past-work-retrieval',
    suiteCommit: '4c1d9e2'
  });

  assert.ok(exp.id.startsWith('exp-'));
  assert.equal(exp.status, 'planned');
  assert.equal(exp.derived_outcome, 'planned');

  // 2. Derive supported outcome
  const supported = runner.recordExperimentRun(exp.id, {
    controlMetrics: { recallAtK: 0.71, mrr: 0.65 },
    candidateMetrics: { recallAtK: 0.79, mrr: 0.72 }
  });
  assert.equal(supported.status, 'completed');
  assert.equal(supported.derived_outcome, 'supported');
  assert.equal(supported.candidate_metrics.recallAtK, 0.79);

  // 3. Plan second experiment that ends refuted
  const exp2 = runner.planExperiment({
    name: 'Aggressive stemming on journal FTS5',
    hypothesis: 'Aggressive porter stemming improves recall@5 by 0.10',
    factor: 'stemmer_mode',
    expectMetric: 'recallAtK',
    expectBetterBy: 0.10,
    suiteName: 'past-work-retrieval',
    suiteCommit: '4c1d9e2'
  });

  const refuted = runner.recordExperimentRun(exp2.id, {
    controlMetrics: { recallAtK: 0.75 },
    candidateMetrics: { recallAtK: 0.70 } // Worse -> refuted
  });
  assert.equal(refuted.derived_outcome, 'refuted');

  // 4. Verify listed experiments keep refuted visible
  const list = runner.listExperiments({ limit: 10 });
  assert.equal(list.length, 2);
  assert.ok(list.some(e => e.derived_outcome === 'refuted'));
});

test('contracts lifecycle: immutable creation, hash calculation, and superseding', () => {
  const db = new DatabaseSync(':memory:');
  const runner = createExperimentRunner({ db });

  const c1 = runner.createContract({
    suiteName: 'past-work-retrieval',
    suiteCommit: '4c1d9e2',
    targetMetric: 'recallAtK',
    minAcceptableVal: 0.75
  });

  assert.ok(c1.id.startsWith('ctr-'));
  assert.ok(c1.hash.length >= 8);
  assert.equal(c1.superseded_by, null);

  // Create contract v2 that supersedes v1
  const c2 = runner.createContract({
    suiteName: 'past-work-retrieval',
    suiteCommit: '8f2a1b3',
    targetMetric: 'recallAtK',
    minAcceptableVal: 0.80
  });

  const updatedC1 = runner.supersedeContractRecord(c1.id, c2.id);
  assert.equal(updatedC1.superseded_by, c2.id);

  const fetchC2 = runner.getContractRecord(c2.id);
  assert.equal(fetchC2.superseded_by, null);
});

test('HTTP routes: /api/research/experiments and /api/research/contracts', async () => {
  const { createResearchRoutes } = require('../app/server/research');
  const db = new DatabaseSync(':memory:');
  const runner = createExperimentRunner({ db });

  const fakeJson = (res, status, data) => {
    res.statusCode = status;
    res.body = data;
    return res;
  };

  const routes = createResearchRoutes({
    experiments: runner,
    intake: { state: () => ({ enabled: true, paused: false }) },
    store: {},
    json: fakeJson,
    readBody: async req => req.body || {},
    storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; }
  });

  // 1. POST /api/research/experiments
  const resExpPost = {};
  await routes.apiResearchExperiments({ method: 'POST', body: { name: 'Exp 1', hypothesis: 'H1', factor: 'F1', expectMetric: 'm1', expectBetterBy: 0.1, suiteName: 's1', suiteCommit: 'c1' } }, resExpPost);
  assert.equal(resExpPost.statusCode, 200);
  assert.ok(resExpPost.body.experiment.id.startsWith('exp-'));

  // 2. GET /api/research/experiments
  const resExpGet = {};
  await routes.apiResearchExperiments({ method: 'GET' }, resExpGet, new URL('http://localhost/api/research/experiments'));
  assert.equal(resExpGet.statusCode, 200);
  assert.equal(resExpGet.body.experiments.length, 1);

  // 3. POST /api/research/contracts
  const resCtrPost = {};
  await routes.apiResearchContracts({ method: 'POST', body: { suiteName: 's1', suiteCommit: 'c1', targetMetric: 'm1', minAcceptableVal: 0.5 } }, resCtrPost);
  assert.equal(resCtrPost.statusCode, 200);
  assert.ok(resCtrPost.body.contract.id.startsWith('ctr-'));

  // 4. GET /api/research/contracts
  const resCtrGet = {};
  await routes.apiResearchContracts({ method: 'GET' }, resCtrGet, new URL(`http://localhost/api/research/contracts?id=${resCtrPost.body.contract.id}`));
  assert.equal(resCtrGet.statusCode, 200);
  assert.equal(resCtrGet.body.contract.id, resCtrPost.body.contract.id);
});
})();

// ==== research-measures.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { Storage } = require('../app/storage');
const { createResearchStore } = require('../app/research/store');
const { createTopicManager } = require('../app/research/topics');
const { createBudget } = require('../app/research/budget');
const { createMeasures } = require('../app/research/measures');

function setup() {
  let T = Date.parse('2026-11-19T15:00:00Z');
  const storage = new Storage({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'measures-')) });
  const store = createResearchStore({ db: storage.db, now: () => ++T, timeZone: 'UTC' });
  const topics = createTopicManager({ db: storage.db, now: () => T });
  const budget = createBudget({ db: storage.db, store, topics, now: () => T, timeZone: 'UTC' });
  const measures = createMeasures({ db: storage.db });
  const source = store.addSource({ name: 'S', url: 'https://example.com/s.atom', topics: ['t'] });
  const topic = topics.addTopic({ name: 't', budgetCalls: 50 });
  const doc = n => { store.saveEntries(source.id, [{ id: 'e' + n, title: 'T' + n, url: 'https://example.com/' + n, text: 'text ' + n, published: '2026-11-18T10:00:00Z' }]); return store.nextDocumentAfter(n - 1); };
  const finding = n => { const d = doc(n); return store.addFinding({ documentId: d.id, sourceId: source.id, claim: 'c' + n, quote: 'text ' + n }); };
  return { storage, store, topics, budget, measures, topic, finding, doc };
}

test('an empty system has no data for every measure, never 0%', () => {
  const r = setup().measures.compute();
  assert.equal(r.unreadable, false);
  for (const m of Object.values(r.measures)) { assert.equal(m.noData, true); assert.equal(m.value, null); }
});

test('cost per validated improvement divides all spend by findings whose newest outcome is validated', () => {
  const s = setup();
  const f1 = s.finding(1), f2 = s.finding(2);
  for (let i = 0; i < 4; i++) s.budget.reserve({ topicId: s.topic.id, chars: 100 });
  s.store.decideFinding(f1.id, 'promoted'); s.store.decideFinding(f2.id, 'kept');
  s.store.recordOutcome({ writer: 'host', findingId: f1.id, metricName: 'm', beforeVal: 1, afterVal: 2, verdict: 'validated' });
  const m = s.measures.compute().measures;
  assert.equal(m.costPerValidatedImprovement.value, 4); assert.equal(m.costPerValidatedImprovement.den, 1);
  assert.equal(m.costPerValidatedImprovement.chars, 400);
  assert.equal(m.investigationEfficiency.value, 2, '4 calls over 2 decided findings');
  assert.deepEqual(m.investigationEfficiency.byTier.tier1, { calls: 4, chars: 400 });
});

test('precision uses each finding’s newest outcome: a later refuted overrides an earlier validated', () => {
  const s = setup();
  const a = s.finding(1), b = s.finding(2), c = s.finding(3);
  for (const f of [a, b, c]) s.store.decideFinding(f.id, 'promoted');
  s.store.recordOutcome({ writer: 'host', findingId: a.id, metricName: 'm', beforeVal: 0, afterVal: 1, verdict: 'validated' });
  s.store.recordOutcome({ writer: 'host', findingId: b.id, metricName: 'm', beforeVal: 0, afterVal: 1, verdict: 'validated' });
  s.store.recordOutcome({ writer: 'host', findingId: b.id, metricName: 'm', beforeVal: 1, afterVal: 0, verdict: 'refuted' });
  s.store.recordOutcome({ writer: 'host', findingId: c.id, metricName: 'm', beforeVal: 0, afterVal: 1, verdict: 'inconclusive' });
  const p = s.measures.compute().measures.recommendationPrecision;
  assert.deepEqual([p.num, p.den, p.value], [1, 2, 0.5], 'inconclusive is not judged');
});

test('model calls avoided counts documents that cost no call, and never goes negative', () => {
  const s = setup();
  s.doc(1); s.doc(2); s.doc(3); s.budget.reserve({ topicId: s.topic.id, chars: 1 });
  const a = s.measures.compute().measures.modelCallsAvoided;
  assert.deepEqual([a.num, a.den], [2, 3]);
  for (let i = 0; i < 5; i++) s.budget.reserve({ topicId: s.topic.id, chars: 1 });
  assert.equal(s.measures.compute().measures.modelCallsAvoided.num, 0);
});

test('with nothing recorded, defect detection and regression escapes are noData, never 0%', () => {
  const m = setup().measures.compute().measures;
  for (const k of ['defectDetection', 'regressionEscapes']) { assert.equal(m[k].noData, true); assert.equal(m[k].value, null); assert.equal(m[k].den, 0); }
});

test('a bad budget row, a missing table or a throw makes the result unreadable, with no measures shown', () => {
  const s = setup(); s.budget.reserve({ topicId: s.topic.id });
  s.storage.db.exec("UPDATE research_events SET reason = 'junk' WHERE entity_type = 'budget'");
  let r = s.measures.compute(); assert.equal(r.unreadable, true); assert.deepEqual(r.measures, {});
  s.storage.db.exec('DROP TABLE research_outcomes');
  r = s.measures.compute(); assert.equal(r.unreadable, true);
});

const { createOutcomes } = require('../app/research/outcomes');

test('defect detection: flagged over recorded defects, newest record per defect wins, zero denominator is noData', () => {
  const s = setup(); const o = createOutcomes({ db: s.storage.db });
  assert.equal(s.measures.compute().measures.defectDetection.noData, true);
  o.recordDefect({ defectId: 'd1', source: 'seeded', flaggedByCheck: true, check: 'contracts' });
  o.recordDefect({ defectId: 'd2', source: 'confirmed', flaggedByCheck: false });
  o.recordDefect({ defectId: 'd3', source: 'confirmed', flaggedByCheck: false });
  o.recordDefect({ defectId: 'd3', source: 'confirmed', flaggedByCheck: true, note: 'correction' });
  const d = s.measures.compute().measures.defectDetection;
  assert.deepEqual([d.noData, d.num, d.den, d.value], [false, 2, 3, 2 / 3]);
  assert.deepEqual(Object.keys(d).sort(), ['den', 'noData', 'note', 'num', 'unit', 'value']);
});

test('regression escapes: only reverts or fixes a gate should have caught, over shipped changes, each change once', () => {
  const s = setup(); const o = createOutcomes({ db: s.storage.db });
  assert.equal(s.measures.compute().measures.regressionEscapes.noData, true);
  for (const id of ['c1', 'c2', 'c3', 'c4']) o.recordShipOutcome({ changeId: id, outcome: 'shipped' });
  o.recordShipOutcome({ changeId: 'c1', outcome: 'reverted', gateShouldHaveCaught: true });
  o.recordShipOutcome({ changeId: 'c1', outcome: 'fixed_after_ship', gateShouldHaveCaught: true });
  o.recordShipOutcome({ changeId: 'c2', outcome: 'fixed_after_ship', gateShouldHaveCaught: false });
  o.recordShipOutcome({ changeId: 'c3', outcome: 'reverted', gateShouldHaveCaught: true });
  const r = s.measures.compute().measures.regressionEscapes;
  assert.deepEqual([r.noData, r.num, r.den, r.value], [false, 2, 4, 0.5]);
});

test('recorder validation: bad input, unshipped revert, duplicate ship, bad writer are refused and store nothing', () => {
  const s = setup(); const o = createOutcomes({ db: s.storage.db });
  const code = f => { try { f(); } catch (e) { return e.status; } return 'none'; };
  assert.equal(code(() => o.recordShipOutcome({ changeId: 'c1', outcome: 'reverted', gateShouldHaveCaught: true })), 409);
  assert.equal(code(() => o.recordShipOutcome({ changeId: 'bad id!', outcome: 'shipped' })), 400);
  assert.equal(code(() => o.recordShipOutcome({ changeId: 'c1', outcome: 'exploded' })), 400);
  assert.equal(code(() => o.recordShipOutcome({ changeId: 'c1', outcome: 'shipped', by: 'model' })), 400);
  o.recordShipOutcome({ changeId: 'c1', outcome: 'shipped' });
  assert.equal(code(() => o.recordShipOutcome({ changeId: 'c1', outcome: 'shipped' })), 409);
  assert.equal(code(() => o.recordShipOutcome({ changeId: 'c1', outcome: 'reverted', gateShouldHaveCaught: 'yes' })), 400);
  assert.equal(code(() => o.recordShipOutcome({ changeId: 'c1', outcome: 'shipped', gateShouldHaveCaught: true })), 400);
  assert.equal(code(() => o.recordDefect({ source: 'guess', flaggedByCheck: true })), 400);
  assert.equal(code(() => o.recordDefect({ source: 'seeded', flaggedByCheck: 'true' })), 400);
  assert.equal(code(() => o.recordDefect({ source: 'seeded', flaggedByCheck: true, by: 'model' })), 400);
  assert.equal(s.storage.db.prepare("SELECT count(*) AS n FROM research_events WHERE entity_type IN ('ship_record','defect_record')").get().n, 1);
});

test('recorded free text is redacted and capped', () => {
  const s = setup(); const o = createOutcomes({ db: s.storage.db });
  o.recordDefect({ defectId: 'd1', source: 'seeded', flaggedByCheck: true, note: 'x'.repeat(1000) });
  const row = s.storage.db.prepare("SELECT reason FROM research_events WHERE entity_type = 'defect_record'").get();
  assert.ok(JSON.parse(row.reason).note.length <= 300);
});

test('a malformed recorded row makes the measures unreadable, never zero', () => {
  for (const [type, to, reason] of [['defect_record', 'flagged', 'not json'], ['defect_record', 'maybe', '{}'], ['ship_record', 'reverted', '{}'], ['ship_record', 'reverted', '{"gateShouldHaveCaught":true}'], ['ship_record', 'exploded', '{}']]) {
    const s = setup();
    s.storage.db.prepare("INSERT INTO research_events (id, entity_type, entity_id, from_state, to_state, by, reason, at) VALUES ('x', ?, 'e', '', ?, 'owner', ?, '2026-11-19T00:00:00Z')").run(type, to, reason);
    const r = s.measures.compute();
    assert.equal(r.unreadable, true, `${type} ${to} ${reason}`); assert.deepEqual(r.measures, {});
  }
});

test('a model-written row is not accepted: a row whose writer is not owner or code is unreadable', () => {
  const s = setup();
  s.storage.db.prepare("INSERT INTO research_events (id, entity_type, entity_id, from_state, to_state, by, reason, at) VALUES ('x', 'defect_record', 'e', '', 'flagged', 'model', '{}', '2026-11-19T00:00:00Z')").run();
  assert.equal(s.measures.compute().unreadable, true);
});

test('a failed read of the recorded rows makes the measures unreadable', () => {
  const s = setup();
  s.storage.db.exec('DROP TABLE research_events');
  assert.equal(s.measures.compute().unreadable, true);
});
})();

// ==== research-topics-step4.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createTopicManager } = require('../app/research/topics');
const { createResearchRoutes } = require('../app/server/research');

test('topics and events lifecycle: depth, breadth, reasons, and conflicts', () => {
  const db = new DatabaseSync(':memory:');
  const mgr = createTopicManager({ db });

  // 1. Add topic (Criterion: Every depth or breadth change has a stored reason naming driving factors)
  const top = mgr.addTopic({
    name: 'Retrieval & Hybrid Search',
    depth: 'D1',
    breadth: 'B1',
    budgetCalls: 10,
    budgetChars: 30000,
    reason: 'Evaluating Past work recall against BM25 baseline'
  });

  assert.ok(top.id.startsWith('top-'));
  assert.equal(top.depth, 'D1');
  assert.equal(top.breadth, 'B1');

  // Verify initial event recorded
  const initialEvents = mgr.getEvents(top.id);
  assert.equal(initialEvents.length, 1);
  assert.equal(initialEvents[0].reason, 'Evaluating Past work recall against BM25 baseline');

  // 2. Expand topic to D3 (test/corroborate) with driving factor reason
  const updated = mgr.updateTopic(top.id, {
    depth: 'D3',
    reason: 'Corroboration required: contradictory findings on reciprocal rank fusion'
  });
  assert.equal(updated.depth, 'D3');

  // Verify update event recorded with explicit factor reason
  const allEvents = mgr.getEvents(top.id);
  assert.equal(allEvents.length, 2);
  assert.equal(allEvents[1].from_state, 'D1/B1:active');
  assert.equal(allEvents[1].to_state, 'D3/B1:active');
  assert.equal(allEvents[1].reason, 'Corroboration required: contradictory findings on reciprocal rank fusion');

  // Attempting update without a reason must fail
  assert.throws(() => {
    mgr.updateTopic(top.id, { depth: 'D2', reason: '' });
  }, /reason naming driving factors is required/);

  // 3. Conflict handling: Both findings kept, typed conflict recorded
  const cnf = mgr.recordConflict({
    findingAId: 'fnd-101',
    findingBId: 'fnd-102',
    conflictType: 'methodological',
    reason: 'Finding 101 tests on in-memory FTS5 while Finding 102 tests on disk with cold cache'
  });

  assert.ok(cnf.id.startsWith('cnf-'));
  assert.equal(cnf.conflictType, 'methodological');

  // Check conflicts queryable by finding id
  const conflictsA = mgr.getConflictsForFinding('fnd-101');
  assert.equal(conflictsA.length, 1);
  assert.equal(conflictsA[0].id, cnf.id);

  const conflictsB = mgr.getConflictsForFinding('fnd-102');
  assert.equal(conflictsB.length, 1);
  assert.equal(conflictsB[0].id, cnf.id);
});

test('HTTP routes: /api/research/topics, /api/research/topics/update, and /api/research/conflicts', async () => {
  const db = new DatabaseSync(':memory:');
  const mgr = createTopicManager({ db });

  const fakeJson = (res, status, data) => {
    res.statusCode = status;
    res.body = data;
    return res;
  };

  const routes = createResearchRoutes({
    topics: mgr,
    intake: { state: () => ({ enabled: true, paused: false }) },
    store: {},
    json: fakeJson,
    readBody: async req => req.body || {},
    storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; }
  });

  // 1. POST /api/research/topics
  const resTopPost = {};
  await routes.apiResearchTopics({ method: 'POST', body: { name: 'FTS5 Optimization', depth: 'D1', reason: 'Initial seed' } }, resTopPost);
  assert.equal(resTopPost.statusCode, 200);
  assert.ok(resTopPost.body.topic.id.startsWith('top-'));

  // 2. GET /api/research/topics
  const resTopGet = {};
  await routes.apiResearchTopics({ method: 'GET' }, resTopGet, new URL('http://localhost/api/research/topics'));
  assert.equal(resTopGet.statusCode, 200);
  assert.equal(resTopGet.body.topics.length, 1);

  // 3. POST /api/research/topics/update
  const resTopUpd = {};
  await routes.apiResearchTopicUpdate({
    body: {
      id: resTopPost.body.topic.id,
      depth: 'D2',
      reason: 'Promoted to read depth after scanning initial release docs'
    }
  }, resTopUpd);
  assert.equal(resTopUpd.statusCode, 200);
  assert.equal(resTopUpd.body.topic.depth, 'D2');

  // 4. POST /api/research/conflicts
  const resCnfPost = {};
  await routes.apiResearchConflicts({
    method: 'POST',
    body: {
      findingAId: 'fnd-201',
      findingBId: 'fnd-202',
      conflictType: 'factual',
      reason: 'Factual disagreement on SQLite 3.45 vector extensions'
    }
  }, resCnfPost);
  assert.equal(resCnfPost.statusCode, 200);
  assert.ok(resCnfPost.body.conflict.id.startsWith('cnf-'));

  // 5. GET /api/research/conflicts
  const resCnfGet = {};
  await routes.apiResearchConflicts({ method: 'GET' }, resCnfGet, new URL('http://localhost/api/research/conflicts?findingId=fnd-201'));
  assert.equal(resCnfGet.statusCode, 200);
  assert.equal(resCnfGet.body.conflicts.length, 1);
});
})();
