'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path');
const { Readable } = require('node:stream');
const { DatabaseSync } = require('node:sqlite');
const { createResearchStore } = require('../app/research/store');
const { createMeasures } = require('../app/research/measures');
const { createTopicManager } = require('../app/research/topics');
const { createResearchRoutes } = require('../app/server/research');
const { json, readBody, storageError } = require('../app/server/http');

// W02: an outcome is evidence only if its numbers are real and its writer is known. A missing or non-finite measurement
// is refused (it was stored as 0), a verdict must be given (it defaulted to validated), and every outcome names the
// access class that wrote it, taken from the server and never from the request body. A verdict is `reported`: nothing
// here verifies it independently.

function setup() {
  const db = new DatabaseSync(':memory:');
  const store = createResearchStore({ db });
  const src = store.addSource({ name: 'Feed', url: 'https://example.com/feed.xml' });
  store.saveEntries(src.id, [{ id: 'e1', title: 'Entry', text: 'A release note with enough text to be a stored document.', url: 'https://example.com/e1' }]);
  const doc = store.listDocuments({ sourceId: src.id })[0];
  const finding = n => {
    const f = store.addFinding({ documentId: doc.id, sourceId: src.id, claim: `claim ${n}`, quote: 'A release note', targetProject: 'LocalAI', relevance: 'Direct Dependency' });
    store.decideFinding(f.id, 'kept');
    return f;
  };
  return { db, store, finding };
}
const good = (findingId, over = {}) => ({ findingId, metricName: 'latency_ms', beforeVal: 12.5, afterVal: 9.8, verdict: 'validated', writer: 'host', ...over });
const rows = db => db.prepare('SELECT count(*) AS n FROM research_outcomes').get().n;
const refused = (store, input, re) => assert.throws(() => store.recordOutcome(input), e => e.status === 400 && re.test(e.message), JSON.stringify(input));

test('a missing, null, non-numeric, NaN or infinite measurement is refused and nothing is stored', () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  for (const bad of [undefined, null, '', '12.5', 'abc', NaN, Infinity, -Infinity, true, {}, []]) {
    refused(store, good(f.id, { beforeVal: bad }), /beforeVal/);
    refused(store, good(f.id, { afterVal: bad }), /afterVal/);
  }
  assert.equal(rows(db), 0);
  assert.equal(store.getFinding(f.id).status, 'kept');
});

test('zero and negative measurements are real values and are stored as given', () => {
  const { store, finding } = setup();
  const f = finding(1);
  store.recordOutcome(good(f.id, { beforeVal: 0, afterVal: -3.25, verdict: 'refuted' }));
  const [o] = store.listOutcomes(f.id);
  assert.equal(o.beforeVal, 0);
  assert.equal(o.afterVal, -3.25);
  assert.equal(o.verdict, 'refuted');
});

test('a verdict must be given: a missing or unknown one is refused, never taken as validated', () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  for (const bad of [undefined, null, '', 'great', 'VALIDATED', 1]) refused(store, good(f.id, { verdict: bad }), /verdict/);
  assert.equal(rows(db), 0);
  assert.equal(store.getFinding(f.id).status, 'kept');
});

test('a metric name must be given: a missing, blank or over-long one is refused', () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  for (const bad of [undefined, null, '', '   ', 42, 'x'.repeat(81)]) refused(store, good(f.id, { metricName: bad }), /metricName/);
  assert.equal(rows(db), 0);
});

test('an outcome names the access class that wrote it; an unknown writer is refused', () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  for (const bad of [undefined, '', 'owner', 'refused', 'open', 'route-key', 'independently_verified']) refused(store, good(f.id, { writer: bad }), /writer/);
  assert.equal(rows(db), 0);
  const out = store.recordOutcome(good(f.id, { writer: 'signed-in' }));
  assert.equal(out.writer, 'signed-in');
  assert.equal(out.trust, 'reported');
  const [o] = store.listOutcomes(f.id);
  assert.equal(o.writer, 'signed-in');
  assert.equal(o.trust, 'reported');
  const ev = db.prepare("SELECT entity_id, to_state, by, reason FROM research_events WHERE entity_type = 'outcome_record'").all();
  assert.equal(ev.length, 1);
  assert.equal(ev[0].entity_id, out.id);
  assert.equal(ev[0].to_state, 'validated');
  assert.equal(ev[0].by, 'signed-in');
  assert.deepEqual(JSON.parse(ev[0].reason), { trust: 'reported', findingId: f.id });
});

test('the outcome, its writer record and the finding status are one write: if the writer record fails, none is stored', () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  db.exec("CREATE TRIGGER no_outcome_events BEFORE INSERT ON research_events WHEN NEW.entity_type = 'outcome_record' BEGIN SELECT RAISE(ABORT, 'ledger down'); END");
  assert.throws(() => store.recordOutcome(good(f.id)), /ledger down/);
  assert.equal(rows(db), 0);
  assert.equal(store.getFinding(f.id).status, 'kept');
  db.exec('DROP TRIGGER no_outcome_events');
  store.recordOutcome(good(f.id));
  assert.equal(rows(db), 1);
  assert.equal(store.getFinding(f.id).status, 'validated');
});

test('an outcome stored before writers were recorded reads back with an unknown writer, unchanged', () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  db.prepare(`INSERT INTO research_outcomes (id, finding_id, change_id, metric_name, before_val, after_val, verdict, notes, created_at)
    VALUES ('out-legacy', ?, '', 'metric', 0, 0, 'validated', '', '2026-11-21T00:00:00.000Z')`).run(f.id);
  const [o] = store.listOutcomes(f.id);
  assert.deepEqual({ id: o.id, beforeVal: o.beforeVal, afterVal: o.afterVal, verdict: o.verdict, writer: o.writer, trust: o.trust },
    { id: 'out-legacy', beforeVal: 0, afterVal: 0, verdict: 'validated', writer: 'unknown', trust: 'reported' });
});

test('a writer record that cannot be read makes the outcome list fail, never read as unknown', () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  const out = store.recordOutcome(good(f.id));
  db.prepare("UPDATE research_events SET reason = 'not json' WHERE entity_id = ?").run(out.id);
  assert.throws(() => store.listOutcomes(f.id), /unreadable outcome record/);
});

test('the store works with the topic manager on the same database, whichever is made first', () => {
  for (const order of ['store-first', 'topics-first']) {
    const db = new DatabaseSync(':memory:');
    if (order === 'topics-first') createTopicManager({ db });
    const store = createResearchStore({ db });
    if (order === 'store-first') createTopicManager({ db });
    assert.deepEqual(store.listOutcomes('fnd-none'), [], order);
  }
});

// The route, with the server's own json and readBody.
function routesFor(store, db) {
  return createResearchRoutes({ intake: { state: () => ({ enabled: true, paused: false }) }, measures: createMeasures({ db }), json, readBody, store, storageError });
}
function call(routes, body, access) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method: 'POST', headers: {} });
  const res = { statusCode: 0, body: null, setHeader() {}, writeHead(s) { this.statusCode = s; }, end(t) { this.body = JSON.parse(t); } };
  return routes.apiImproveOutcome(req, res, access).then(() => res);
}

test('POST /api/improve/outcome takes the writer from sign-in, not from the body', async () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  const routes = routesFor(store, db);
  const body = { findingId: f.id, metricName: 'latency_ms', beforeVal: 12.5, afterVal: 9.8, verdict: 'validated', writer: 'code', by: 'code', trust: 'independently_verified' };
  const res = await call(routes, body, 'signed-in');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.outcome.writer, 'signed-in');
  assert.equal(res.body.outcome.trust, 'reported');
  assert.equal(store.listOutcomes(f.id)[0].writer, 'signed-in');
});

test('POST /api/improve/outcome answers 400 for a bad measurement or a missing verdict, and 403 when sign-in gave no access class', async () => {
  const { db, store, finding } = setup();
  const f = finding(1);
  const routes = routesFor(store, db);
  const base = { findingId: f.id, metricName: 'latency_ms', beforeVal: 12.5, afterVal: 9.8, verdict: 'validated' };
  const noAfter = { ...base }; delete noAfter.afterVal;
  const noVerdict = { ...base }; delete noVerdict.verdict;
  for (const body of [noAfter, noVerdict, { ...base, beforeVal: '12.5' }, { ...base, afterVal: null }]) {
    const res = await call(routes, body, 'host');
    assert.equal(res.statusCode, 400, JSON.stringify(body));
    assert.ok(res.body.error);
  }
  for (const access of [undefined, 'refused', 'open', 'route-key']) assert.equal((await call(routes, base, access)).statusCode, 403, String(access));
  assert.equal(rows(db), 0);
  assert.equal(store.getFinding(f.id).status, 'kept');
});

test('the server hands the route what sign-in made of the request', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'server.js'), 'utf8');
  assert.match(src, /p === '\/api\/improve\/outcome'\) return await apiImproveOutcome\(req, res, access\)/);
});

test('the measures built on verdicts say the verdicts are reported, not independently verified', () => {
  const { db, store, finding } = setup();
  createTopicManager({ db });
  store.recordOutcome(good(finding(1).id));
  const m = createMeasures({ db }).compute();
  assert.equal(m.unreadable, false);
  for (const k of ['costPerValidatedImprovement', 'recommendationPrecision']) {
    assert.equal(m.measures[k].basis, 'reported', k);
    assert.match(m.measures[k].note, /reported.*not independently verified/, k);
  }
  assert.equal(m.measures.recommendationPrecision.num, 1);
});
