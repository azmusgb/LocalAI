'use strict';

// ==== research-e2e-step2.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createResearchStore } = require('../app/research/store');
const { createResearchRoutes } = require('../app/server/research');
const { validateFindingOutput } = require('../app/research/reader');

test('knowledge loop e2e integration flow (Task 5)', async () => {
  // 1. Initialize In-Memory Store
  const db = new DatabaseSync(':memory:');
  const store = createResearchStore({ db });
  const intake = { state: () => ({ enabled: true, paused: false }) };

  const fakeJson = (res, status, data) => {
    res.statusCode = status;
    res.body = data;
    return res;
  };

  const routes = createResearchRoutes({
    intake,
    store,
    json: fakeJson,
    readBody: async (req) => req.body || {},
    storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; },
    changes: {
      addResearchItem: () => ({ id: 'chg-e2e-1' })
    }
  });

  // 2. Intake: Register source and ingest document
  const src = store.addSource({ name: 'FastAPI Release Feed', url: 'https://fastapi.tiangolo.com/feed.xml' });
  store.saveEntries(src.id, [{
    id: 'fastapi-0.165',
    title: 'FastAPI 0.165.0',
    text: 'Support for Python 3.13 and enhanced dependency injection caching.',
    url: 'https://fastapi.tiangolo.com/0.165'
  }]);

  const doc = store.listDocuments({ sourceId: src.id })[0];
  assert.ok(doc, 'Document ingested');

  // 3. Reader: Process document with verbatim validation
  const simulatedModelOutput = {
    relevant: true,
    claim: 'FastAPI 0.165.0 adds dependency injection caching',
    verbatim_quote: 'enhanced dependency injection caching',
    target_project: 'pi-hub',
    relevance: 'Direct Dependency'
  };

  const validatedFinding = validateFindingOutput(doc, simulatedModelOutput);
  assert.ok(validatedFinding, 'Verbatim quote validation succeeded');

  // Store extracted finding
  const storedFinding = store.addFinding({
    documentId: doc.id,
    sourceId: src.id,
    claim: validatedFinding.claim,
    quote: validatedFinding.quote,
    targetProject: validatedFinding.targetProject,
    relevance: validatedFinding.relevance
  });
  assert.equal(storedFinding.status, 'extracted');

  // 4. API Triage: Listing obeys cap and status
  const listRes = {};
  await routes.apiResearchFindings({}, listRes, new URL('http://localhost/api/research/findings?limit=10'));
  assert.equal(listRes.body.findings.length, 1);
  assert.equal(listRes.body.findings[0].id, storedFinding.id);

  // 5. Promotion: Elevate finding to Improve backlog item
  const promoteRes = {};
  await routes.apiResearchFindingPromote({ body: { id: storedFinding.id } }, promoteRes);
  assert.equal(promoteRes.statusCode, 200);
  assert.equal(promoteRes.body.finding.status, 'promoted');
  assert.equal(promoteRes.body.changeId, 'chg-e2e-1');

  // 6. Close the Loop: Record post-release outcome
  const outcomeRes = {};
  await routes.apiImproveOutcome({
    body: {
      findingId: storedFinding.id,
      changeId: promoteRes.body.changeId,
      metricName: 'api_startup_seconds',
      beforeVal: 1.42,
      afterVal: 1.08,
      verdict: 'validated',
      notes: 'pi-hub startup reduced by 340ms.'
    }
  }, outcomeRes, 'host');

  assert.equal(outcomeRes.statusCode, 200);
  assert.equal(outcomeRes.body.outcome.verdict, 'validated');

  // Confirm final state in store
  const outcomes = store.listOutcomes(storedFinding.id);
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].afterVal, 1.08);
});
})();

// ==== research-feed.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFeed, FeedError } = require('../app/research/feed');
const base = { baseUrl: 'https://example.com/releases.atom' };

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Example &amp; Co releases</title>
 <entry><id>tag:example.com,2026:v2</id><title type="html">v2.0 &lt;b&gt;out&lt;/b&gt;</title>
  <link rel="alternate" href="/releases/v2"/><link rel="self" href="/self"/>
  <updated>2026-11-18T10:00:00Z</updated><published>2026-11-17T09:30:00Z</published>
  <content type="html"><![CDATA[<p>Adds <code>fts5</code> option.</p><script>alert(1)</script>]]></content></entry>
 <entry><id>tag:example.com,2026:v1</id><title>v1.9</title><link href="https://example.com/releases/v1.9"/>
  <updated>2026-10-01T00:00:00Z</updated><summary>Fixes.</summary></entry>
</feed>`;
const RSS = `<rss version="2.0"><channel><title>News</title>
 <item><title>Advisory 12</title><link>https://example.com/a/12</link><guid isPermaLink="false">adv-12</guid>
  <pubDate>Wed, 18 Nov 2026 10:00:00 GMT</pubDate><description>&lt;p&gt;Patch &amp;amp; restart.&lt;/p&gt;</description></item>
 <item><title>No id</title><link>https://example.com/a/13</link></item>
 <item><title>Nothing to key on</title></item>
</channel></rss>`;

test('atom', () => {
  const f = parseFeed(ATOM, base);
  assert.equal(f.kind, 'atom'); assert.equal(f.title, 'Example & Co releases'); assert.equal(f.entries.length, 2);
  assert.deepEqual(f.entries[0], { id: 'tag:example.com,2026:v2', url: 'https://example.com/releases/v2', title: 'v2.0 out',
    text: 'Adds fts5 option.', published: '2026-11-17T09:30:00.000Z' });
  assert.equal(f.entries[1].published, '2026-10-01T00:00:00.000Z'); // falls back to updated
  assert.equal(f.entries[1].text, 'Fixes.');
});
test('rss', () => {
  const f = parseFeed(RSS, base);
  assert.equal(f.kind, 'rss'); assert.equal(f.entries.length, 2);
  assert.deepEqual(f.entries[0], { id: 'adv-12', url: 'https://example.com/a/12', title: 'Advisory 12', text: 'Patch & restart.', published: '2026-11-18T10:00:00.000Z' });
  assert.equal(f.entries[1].id, 'https://example.com/a/13'); assert.equal(f.entries[1].published, '');
});
test('script and style content never reaches text', () => {
  assert.doesNotMatch(parseFeed(ATOM, base).entries[0].text, /alert/);
});
test('non-https and javascript links become empty', () => {
  const x = ATOM.replace('href="/releases/v2"', 'href="javascript:alert(1)"').replace('https://example.com/releases/v1.9', 'http://example.com/x');
  const f = parseFeed(x, base);
  assert.equal(f.entries[0].url, ''); assert.equal(f.entries[1].url, '');
});
test('not a feed', () => {
  for (const bad of ['', '<html><body>502 Bad Gateway</body></html>', '{"error":true}', ATOM.slice(0, 60),
    '<!DOCTYPE feed [<!ENTITY a "aaaa">]><feed xmlns="http://www.w3.org/2005/Atom"><title>&a;</title></feed>'])
    assert.throws(() => parseFeed(bad, base), FeedError, bad.slice(0, 20));
});
test('unknown entities are left as text, numeric ones decoded', () => {
  const f = parseFeed(ATOM.replace('v1.9</title>', 'v1.9 &#8212; &unknown; &#x41;</title>'), base);
  assert.equal(f.entries[1].title, 'v1.9 — &unknown; A');
});
test('entry cap', () => {
  const many = '<rss><channel><title>t</title>' + Array.from({ length: 300 }, (_, i) => `<item><guid>g${i}</guid><title>t${i}</title></item>`).join('') + '</channel></rss>';
  assert.equal(parseFeed(many, base).entries.length, 200);
  assert.equal(parseFeed(many, { ...base, maxEntries: 5 }).entries.length, 5);
});
test('a truncated feed that still holds a complete entry is read', () => {
  const f = parseFeed(ATOM.slice(0, ATOM.indexOf('</feed>')), base);
  assert.equal(f.entries.length, 2);
});
test('2 MiB of hostile text parses quickly', () => {
  const MiB2 = 2 * 1024 * 1024;
  const wrap = body => '<rss><channel><title>t</title>' + body + '</channel></rss>';
  const cases = [
    wrap('<item'.repeat(MiB2 / 5)),
    wrap('<item><title>x</title>'.repeat(MiB2 / 22)),
    wrap('<item></item>'.repeat(MiB2 / 13)),
    wrap('<a '.repeat(MiB2 / 3)),
    wrap('<!--'.repeat(MiB2 / 4)),
    wrap('<item><guid>g</guid><description>' + '<a href="'.repeat(MiB2 / 9) + '</description></item>'),
    wrap('<item><guid>g</guid><description>' + '&amp;'.repeat(MiB2 / 5) + '</description></item>'),
    wrap('<item><guid>g</guid><description>' + '<script>'.repeat(MiB2 / 8) + '</description></item>'),
    wrap('<item><guid>g</guid><title>' + ' '.repeat(MiB2) + 'x</title></item>')
  ];
  for (const x of cases) {
    const t0 = Date.now();
    try { parseFeed(x, base); } catch (e) { assert.ok(e instanceof FeedError); }
    assert.ok(Date.now() - t0 < 3000, `slow: ${x.slice(0, 40)}`);
  }
});
test('no tag survives repeated escaping', () => {
  const payloads = [
    ['&amp;amp;lt;script&amp;amp;gt;alert(1)&amp;amp;lt;/script&amp;amp;gt;hi', s => s.endsWith('hi')],
    ['<![CDATA[&amp;lt;img src=x onerror=1&amp;gt;]]>ok', s => s.includes('ok')],
    ['&amp;amp;#60;b&amp;amp;#62;x', s => s === 'x'],
    ['&amp;amp;amp;lt;script&amp;amp;amp;gt;alert(1)&amp;amp;amp;lt;/script&amp;amp;amp;gt;', () => true],
    ['5 &lt; 6 and 7 &gt; 2', s => s === '5 < 6 and 7 > 2']
  ];
  for (const [payload, ok] of payloads) {
    const atom = `<feed><entry><id>a</id><title>${payload}</title><summary>${payload}</summary></entry></feed>`;
    const rss = `<rss><channel><item><guid>a</guid><title>${payload}</title><description>${payload}</description></item></channel></rss>`;
    for (const xml of [atom, rss]) {
      const [e] = parseFeed(xml, base).entries;
      for (const s of [e.title, e.text]) {
        assert.doesNotMatch(s, /<\s*[a-zA-Z/!]/, payload);
        assert.ok(!s.includes('alert(1)'), payload);
        assert.ok(ok(s), `${payload} -> ${s}`);
      }
    }
  }
});
test('no tag opener survives stripping that assembles tags', () => {
  const esc = (x, n) => { for (let i = 0; i < n; i++) x = x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); return x; };
  const nest = (x, n) => { for (let i = 0; i < n; i++) x = x.replace(/</g, '<<b>'); return x; };
  const payloads = [
    ['&lt;&lt;b&gt;script&gt;alert(1)&lt;&lt;/b&gt;/script&gt;x', true],
    ['<![CDATA[<<b>script>alert(1)<</b>/script>]]>x', true],
    ['&lt;scr&lt;script&gt;ipt&gt;alert(1)&lt;/scr&lt;/script&gt;ipt&gt;x', true],
    [esc('<script>alert(1)</script>', 6), false],
    [esc('<script>alert(1)</script>', 8), false],
    ['&amp;lt;img src=x', false],
    ['&lt;?php x ?&gt;y', false],
    [nest('<script>alert(1)</script>', 3), false],
    [nest('<script>alert(1)</script>', 5), false],
    [nest('<img src=x onerror=1>', 6), false]
  ];
  for (const [payload, noAngle] of payloads) {
    const atom = `<feed><entry><id>a</id><title>${payload}</title><summary>${payload}</summary></entry></feed>`;
    const rss = `<rss><channel><item><guid>a</guid><title>${payload}</title><description>${payload}</description></item></channel></rss>`;
    for (const xml of [atom, rss]) {
      const [e] = parseFeed(xml, base).entries;
      for (const s of [e.title, e.text]) {
        assert.doesNotMatch(s, /<[A-Za-z/!?]/, `${payload} -> ${s}`);
        if (noAngle) assert.ok(!s.includes('<'), `${payload} -> ${s}`);
      }
    }
  }
});
test('opener-heavy text is bounded in time', () => {
  for (const unit of ['<', '<<b>', '<a', '<script>']) {
    const xml = `<rss><channel><item><guid>g</guid><title>${unit.repeat(Math.floor(200000 / unit.length) * (unit === '<' ? 1 : 1))}</title><description>${unit.repeat(100000)}</description></item></channel></rss>`;
    const t0 = Date.now();
    parseFeed(xml, base);
    assert.ok(Date.now() - t0 < 3000, unit);
  }
});
test('repeated escaping is bounded in time', () => {
  const xml = `<rss><channel><item><guid>g</guid><title>${'&amp;lt;'.repeat(100000)}</title></item></channel></rss>`;
  const t0 = Date.now();
  parseFeed(xml, base);
  assert.ok(Date.now() - t0 < 3000);
});
test('published needs a four-digit year', () => {
  const f = parseFeed('<feed><entry><id>a</id><updated>1</updated></entry></feed>', base);
  assert.equal(f.entries[0].published, '');
});

test('a self-closing entry or item is skipped and the next one is read', () => {
  const atom = parseFeed('<feed><entry/><entry><id>keep</id><title>t</title></entry></feed>');
  assert.equal(atom.entries.length, 1); assert.equal(atom.entries[0].id, 'keep');
  const rss = parseFeed('<rss><channel><item/><item><guid>keep</guid><title>t</title></item></channel></rss>');
  assert.equal(rss.entries.length, 1); assert.equal(rss.entries[0].id, 'keep');
});
})();

// ==== research-outcome-strict.test.cjs ====
(() => {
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
})();

// ==== research-page-dry-run.test.cjs ====
(() => {
// The A42 D7 dry run's core, with a fake fetcher: no network. What matters most is the exact set of URLs it asks for.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { MIN_TEXT_CHARS } = require('../app/research/reader-job');

const SCRIPT = path.join(__dirname, '../scripts/research-page-dry-run.mjs');
const load = () => import(pathToFileURL(SCRIPT).href);

const FEED = 'https://example.com/feed.xml';
const LONG = 'Plenty of words here. '.repeat(20); // 440 characters
const entry = (id, link, text = 'teaser') => `<entry><id>${id}</id><title>t</title>${link ? `<link href="${link}"/>` : ''}<summary>${text}</summary></entry>`;
const atom = (...entries) => `<feed xmlns="http://www.w3.org/2005/Atom"><title>Example</title>${entries.join('')}</feed>`;
const html = words => `<html><head><script>fetch("https://example.com/from-script")</script></head><body><nav><a href="https://example.com/nav">Nav</a></nav>`
  + `<article><p>${words}</p><a href="https://example.com/inside-page">more</a> <a href="https://elsewhere.test/out">out</a><img src="https://example.com/i.png"></article></body></html>`;
const ok = body => ({ ok: true, status: 200, body, etag: '', lastModified: '', bytes: body.length });
const failed = (code, status) => ({ ok: false, reason: code, code, ...(status ? { status } : {}) });

// routes: url -> result, or a function. An unlisted URL fails the test by answering 'unexpected'.
function fakeFetcher(routes) {
  const calls = [];
  return { calls, urls: () => calls.map(c => c.url), fetchText: async (url, o = {}) => {
    calls.push({ url, kind: o.kind || 'feed', allowHosts: o.allowHosts });
    const r = routes[url];
    if (r === undefined) return failed('unexpected');
    const result = typeof r === 'function' ? r() : r;
    return result.ok ? { finalUrl: url, ...result } : result;
  } };
}
const noSleep = () => { const waits = []; return { waits, sleep: async ms => { waits.push(ms); } }; };

test('the floor is the reader\'s own constant', async () => {
  const { dryRun } = await load();
  assert.equal(MIN_TEXT_CHARS, 200);
  const run = await dryRun([], { fetcher: fakeFetcher({}) });
  assert.equal(run.floor, MIN_TEXT_CHARS);
});

test('thin entries on the feed\'s host are fetched as pages; the exact set of requests is the feed, robots.txt and those links', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({
    [FEED]: ok(atom(
      entry('1', 'https://example.com/posts/1'),
      entry('2', 'https://example.com/posts/2', LONG),        // enough text: never page-fetched
      entry('3', 'https://elsewhere.test/posts/3'),           // another host: counted, never requested
      entry('4', '/posts/4'),                                 // relative: resolves to the feed's host
      entry('5', ''),                                         // no link
      entry('6', 'http://example.com/posts/6'),               // not https: parseFeed drops the link
      entry('7', 'https://example.com:8443/posts/7'),         // another port is another origin
      entry('8', 'https://sub.example.com/posts/8'),          // a subdomain is another host
      entry('9', 'https://example.com/posts/1'))),            // the same page again: fetched once
    'https://example.com/robots.txt': ok('User-agent: *\nDisallow: /private/\n'),
    'https://example.com/posts/1': ok(html(LONG)),
    'https://example.com/posts/4': ok(html('Too short.')),
  });
  const s = noSleep();
  const r = await dryRunSource(FEED, { fetcher: f, sleep: s.sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/posts/1', 'https://example.com/posts/4']);
  assert.deepEqual(f.calls.map(c => c.kind), ['feed', 'robots', 'page', 'page']);
  for (const c of f.calls) assert.deepEqual(c.allowHosts, ['example.com']);
  assert.deepEqual(r.feed, { state: 'ok' });
  assert.equal(r.entries, 9); assert.equal(r.thin, 8);
  assert.equal(r.thinOtherHost, 3); assert.equal(r.thinNoLink, 2); assert.equal(r.thinSameHost, 2);
  assert.deepEqual(r.robots, { state: 'rules' });
  assert.equal(r.allowedByRobots, 2); assert.equal(r.disallowedByRobots, 0);
  assert.equal(r.pagesFetched, 2); assert.deepEqual(r.pagesFailed, { count: 0, codes: {} });
  assert.equal(r.wouldGain, 1);
  assert.equal(r.lengths.max, (LONG.trim() + ' more out').length); assert.equal(r.lengths.min, 'Too short. more out'.length);
  assert.deepEqual(s.waits, [1000]); // no Crawl-delay: the default pause, between the two pages only
});

test('a page robots.txt disallows is never requested', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({
    [FEED]: ok(atom(entry('1', 'https://example.com/private/1'), entry('2', 'https://example.com/open/2'), entry('3', 'https://example.com/private/3?x=1'))),
    'https://example.com/robots.txt': ok('User-agent: *\nAllow: /\n\nUser-agent: LocalAI-feed-reader\nDisallow: /private/\n'),
    'https://example.com/open/2': ok(html(LONG)),
  });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/open/2']);
  assert.equal(r.allowedByRobots, 1); assert.equal(r.disallowedByRobots, 2); assert.equal(r.pagesFetched, 1); assert.equal(r.wouldGain, 1);
});

test('a same-host redirect into a path robots.txt disallows is refused: the target is never requested and no page is counted', async () => {
  const { dryRunSource, formatReport } = await load();
  const { createFetcher } = require('../app/research/fetcher');
  const { EventEmitter } = require('node:events');
  // The real fetcher over a fake transport, so the redirect is followed (or not) by the code that ships.
  const answers = {
    '/feed.xml': { status: 200, type: 'application/atom+xml', body: atom(entry('1', '/posts/1'), entry('2', '/posts/2'), entry('3', '/posts/3')) },
    '/robots.txt': { status: 200, type: 'text/plain', body: 'User-agent: *\nDisallow: /private/\n' },
    '/posts/1': { status: 302, location: '/private/secret' },
    '/posts/2': { status: 302, location: '/moved/2?ref=feed' },
    '/moved/2?ref=feed': { status: 200, type: 'text/html', body: html(LONG) },
    '/posts/3': { status: 302, location: '/hop' }, '/hop': { status: 302, location: 'https://example.com/private/3' },
    '/private/secret': { status: 200, type: 'text/html', body: html(LONG) }, '/private/3': { status: 200, type: 'text/html', body: html(LONG) },
  };
  const requested = [];
  const transport = (options, onResponse) => {
    requested.push(options.path);
    const a = answers[options.path] || { status: 500 };
    const req = new EventEmitter(); req.destroy = () => {}; req.end = () => setImmediate(() => {
      const res = new EventEmitter(); res.statusCode = a.status; res.headers = { ...(a.type ? { 'content-type': a.type } : {}), ...(a.location ? { location: a.location } : {}) };
      onResponse(res); if (a.body) res.emit('data', Buffer.from(a.body)); res.emit('end'); });
    return req;
  };
  const fetcher = createFetcher({ lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport });
  const r = await dryRunSource(FEED, { fetcher, sleep: noSleep().sleep });
  assert.deepEqual(requested, ['/feed.xml', '/robots.txt', '/posts/1', '/posts/2', '/moved/2?ref=feed', '/posts/3', '/hop']);
  assert.equal(r.allowedByRobots, 3);
  assert.equal(r.pagesFetched, 1); assert.equal(r.redirectDisallowed, 2);
  assert.deepEqual(r.pagesFailed, { count: 0, codes: {} });
  assert.equal(r.wouldGain, 1); assert.equal(r.lengths.min, r.lengths.max);
  assert.match(formatReport({ floor: 200, maxPages: 5, userAgentToken: 'x', sources: [r] }), /redirected to a path robots\.txt does not allow\s+2 \(not fetched\)/);
});

test('everything disallowed means no page request, and that is not "would gain 0 of some"', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({ [FEED]: ok(atom(entry('1', 'https://example.com/a'))), 'https://example.com/robots.txt': ok('User-agent: *\nDisallow: /\n') });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt']);
  assert.equal(r.allowedByRobots, 0); assert.equal(r.pagesFetched, 0); assert.equal(r.lengths, null); assert.equal(r.wouldGain, 0);
});

test('an unreadable robots.txt means zero page requests and is reported as unreadable, never as allowed or as zero', async () => {
  const { dryRunSource, formatReport, dryRun } = await load();
  for (const [robots, code] of [[failed('timeout'), 'timeout'], [failed('http_status', 500), 'http_status'], [ok('<html><body>Not found</body></html>'), 'robots_unparsable'], [failed('bad_content_type'), 'bad_content_type']]) {
    const routes = { [FEED]: ok(atom(entry('1', 'https://example.com/a'), entry('2', 'https://example.com/b'))), 'https://example.com/robots.txt': robots };
    const f = fakeFetcher(routes);
    const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
    assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt'], code);
    assert.equal(r.robots.state, 'unreadable'); assert.equal(r.robots.code, code);
    assert.equal(r.allowedByRobots, null); assert.equal(r.disallowedByRobots, null);
    assert.equal(r.pagesFetched, 0); assert.equal(r.lengths, null); assert.equal(r.wouldGain, null);
    assert.equal(r.thin, 2); assert.equal(r.thinSameHost, 2); // what the feed alone showed is still reported
    const text = formatReport(await dryRun([FEED], { fetcher: fakeFetcher(routes), sleep: noSleep().sleep }));
    assert.match(text, /robots\.txt\s+COULD NOT BE READ/); assert.match(text, /allowed by robots\s+not measured/); assert.match(text, /would gain.*not measured/);
  }
});

test('a robots.txt 404 allows everything', async () => {
  const { dryRunSource } = await load();
  const f = fakeFetcher({ [FEED]: ok(atom(entry('1', 'https://example.com/a'))), 'https://example.com/robots.txt': failed('http_status', 404), 'https://example.com/a': ok(html(LONG)) });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a']);
  assert.deepEqual(r.robots, { state: 'none' }); assert.equal(r.allowedByRobots, 1); assert.equal(r.wouldGain, 1);
});

test('a failed feed is reported as failed with its code, never as 0 entries, and nothing else is requested', async () => {
  const { dryRunSource, dryRun, formatReport } = await load();
  const cases = [[failed('timeout'), 'timeout'], [failed('http_status'), 'http_status'], [failed('blocked_address'), 'blocked_address'],
    [ok('<html><body>hello</body></html>'), 'not_a_feed'], [{ ok: true, status: 304, notModified: true }, 'no_body'], [() => { throw new Error('boom'); }, 'internal']];
  for (const [feed, code] of cases) {
    const f = fakeFetcher({ [FEED]: feed });
    const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
    assert.deepEqual(f.urls(), [FEED], code);
    assert.equal(r.feed.state, 'failed'); assert.equal(r.feed.code, code);
    for (const k of ['entries', 'thin', 'thinOtherHost', 'thinNoLink', 'thinSameHost', 'allowedByRobots', 'lengths', 'wouldGain']) assert.equal(r[k], null, `${code} ${k}`);
    assert.deepEqual(r.robots, { state: 'not_read' });
  }
  const text = formatReport(await dryRun([FEED], { fetcher: fakeFetcher({ [FEED]: failed('timeout') }) }));
  assert.match(text, /feed\s+FAILED \(timeout\)/); assert.doesNotMatch(text, /entries\s+0/);
  // A URL that is not https is refused here, before the fetcher is asked.
  for (const bad of ['http://example.com/feed.xml', 'not a url', 'file:///etc/passwd']) {
    const f = fakeFetcher({});
    const r = await dryRunSource(bad, { fetcher: f });
    assert.deepEqual(f.urls(), []); assert.equal(r.feed.state, 'failed'); assert.equal(r.feed.code, 'bad_url'); assert.equal(r.entries, null);
  }
});

test('page failures are counted by code and are not lengths of zero', async () => {
  const { dryRunSource, formatReport } = await load();
  const f = fakeFetcher({
    [FEED]: ok(atom(entry('1', 'https://example.com/a'), entry('2', 'https://example.com/b'), entry('3', 'https://example.com/c'), entry('4', 'https://example.com/d'))),
    'https://example.com/robots.txt': failed('http_status', 404),
    'https://example.com/a': failed('bad_content_type'), 'https://example.com/b': failed('host_not_allowed'), 'https://example.com/c': failed('bad_content_type'),
    'https://example.com/d': ok(html(LONG)),
  });
  const r = await dryRunSource(FEED, { fetcher: f, sleep: noSleep().sleep });
  assert.equal(r.pagesFetched, 1); assert.deepEqual(r.pagesFailed, { count: 3, codes: { bad_content_type: 2, host_not_allowed: 1 } });
  assert.equal(r.lengths.min, r.lengths.max); assert.equal(r.wouldGain, 1);
  assert.match(formatReport({ floor: 200, maxPages: 5, userAgentToken: 'x', sources: [r] }), /pages failed\s+3 \(bad_content_type x2, host_not_allowed x1\)/);
});

test('--max-pages bounds the page requests, and 0 fetches none', async () => {
  const { dryRunSource } = await load();
  const links = Array.from({ length: 8 }, (_, i) => `https://example.com/p/${i}`);
  const routes = { [FEED]: ok(atom(...links.map((l, i) => entry(String(i), l)))), 'https://example.com/robots.txt': ok('User-agent: *\nDisallow:\n') };
  for (const l of links) routes[l] = ok(html(LONG));
  for (const [maxPages, expected] of [[undefined, 5], [2, 2], [0, 0], [-1, 5], [2.5, 5]]) {
    const f = fakeFetcher(routes);
    const r = await dryRunSource(FEED, { fetcher: f, maxPages, sleep: noSleep().sleep });
    assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', ...links.slice(0, expected)], String(maxPages));
    assert.equal(r.allowedByRobots, 8); assert.equal(r.pagesFetched, expected);
  }
});

test('Crawl-delay up to 10 s is waited between pages; a longer one means one page for that host in the whole run, and the report says why', async () => {
  const { dryRunSource, dryRun, formatReport, MAX_WAIT_MS } = await load();
  assert.equal(MAX_WAIT_MS, 10000);
  const routes = delay => ({ [FEED]: ok(atom(entry('1', 'https://example.com/a'), entry('2', 'https://example.com/b'), entry('3', 'https://example.com/c'))),
    'https://example.com/robots.txt': ok(`User-agent: *\nCrawl-delay: ${delay}\nDisallow: /x\n`),
    'https://example.com/a': ok(html(LONG)), 'https://example.com/b': ok(html(LONG)), 'https://example.com/c': ok(html(LONG)) });
  let s = noSleep();
  let r = await dryRunSource(FEED, { fetcher: fakeFetcher(routes(2)), sleep: s.sleep });
  assert.deepEqual(s.waits, [2000, 2000]); assert.equal(r.crawlDelaySeconds, 2); assert.equal(r.onePageOnly, false); assert.equal(r.pagesFetched, 3);
  s = noSleep();
  r = await dryRunSource(FEED, { fetcher: fakeFetcher(routes(10)), sleep: s.sleep });
  assert.deepEqual(s.waits, [10000, 10000]); assert.equal(r.onePageOnly, false); assert.equal(r.pagesFetched, 3);
  s = noSleep();
  let f = fakeFetcher(routes(120));
  r = await dryRunSource(FEED, { fetcher: f, sleep: s.sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a']);
  assert.deepEqual(s.waits, []); assert.equal(r.crawlDelaySeconds, 120); assert.equal(r.onePageOnly, true); assert.equal(r.waitBetweenPagesMs, null);
  assert.equal(r.pagesFetched, 1); assert.equal(r.allowedByRobots, 3); assert.equal(r.notFetchedForCrawlDelay, 2);
  assert.match(formatReport({ floor: 200, maxPages: 5, userAgentToken: 'x', sources: [r] }), /crawl-delay\s+120 s: longer than 10 s, so one page only for this host in this run \(2 allowed pages not fetched\)/);
  // Two feeds on that host: the second fetches no page at all.
  const second = 'https://example.com/other.xml';
  f = fakeFetcher({ ...routes(10.5), [second]: ok(atom(entry('9', 'https://example.com/c'))) });
  s = noSleep();
  const run = await dryRun([FEED, second], { fetcher: f, sleep: s.sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a', second]);
  assert.deepEqual(s.waits, []); assert.equal(run.sources[1].pagesFetched, 0); assert.equal(run.sources[1].onePageOnly, true); assert.equal(run.sources[1].notFetchedForCrawlDelay, 1);
  assert.equal(run.sources[1].wouldGain, null); // nothing was fetched for it, so nothing was measured
});

test('robots.txt is read once per host across feeds, and not at all when no thin entry links to the host', async () => {
  const { dryRun } = await load();
  const second = 'https://example.com/other.xml', third = 'https://third.test/feed.xml';
  const f = fakeFetcher({
    [FEED]: ok(atom(entry('1', 'https://example.com/a'))), [second]: ok(atom(entry('2', 'https://example.com/b'))),
    [third]: ok(atom(entry('3', 'https://third.test/c', LONG), entry('4', 'https://example.com/d'))),
    'https://example.com/robots.txt': ok('User-agent: *\nDisallow: /b\n'), 'https://example.com/a': ok(html(LONG)),
  });
  const run = await dryRun([FEED, second, third], { fetcher: f, sleep: noSleep().sleep });
  assert.deepEqual(f.urls(), [FEED, 'https://example.com/robots.txt', 'https://example.com/a', second, third]);
  assert.equal(run.sources[1].disallowedByRobots, 1);
  assert.deepEqual(run.sources[2].robots, { state: 'not_read' }); assert.equal(run.sources[2].thinOtherHost, 1); assert.equal(run.sources[2].allowedByRobots, null);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(run)));
});

test('the command line is parsed strictly', async () => {
  const { parseArgs } = await load();
  assert.deepEqual(parseArgs(['https://a.test/f', 'https://b.test/f', '--max-pages', '3', '--json']), { urls: ['https://a.test/f', 'https://b.test/f'], maxPages: 3, json: true });
  assert.deepEqual(parseArgs(['https://a.test/f']), { urls: ['https://a.test/f'], maxPages: 5, json: false });
  for (const bad of [[], ['--json'], ['https://a.test/f', '--max-pages'], ['https://a.test/f', '--max-pages', 'x'], ['https://a.test/f', '--max-pages', '51'], ['https://a.test/f', '--store']]) assert.ok(parseArgs(bad).error, bad.join(' '));
});

test('the dry run stores nothing: it loads no store and writes no file', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map(m => m[1]).sort();
  assert.deepEqual(imports, ['../app/research/feed.js', '../app/research/fetcher.js', '../app/research/page-text.js', '../app/research/reader-job.js', '../app/research/robots.js', 'node:url']);
  assert.doesNotMatch(src, /require\(|import\(|node:fs|node:sqlite|writeFile|store\.js/);
});
})();

// ==== research-robots.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRobots, isAllowed, crawlDelayFor, readRobots, TOKEN } = require('../app/research/robots');

const UA = 'LocalAI-feed-reader';
const ok = (text, path, ua = UA) => isAllowed(parseRobots(text), ua, path);

test('our token is the product token of the fetcher\'s user agent', () => {
  assert.equal(TOKEN, UA);
});
test('allowed and disallowed', () => {
  const t = 'User-agent: *\nDisallow: /private/\n';
  assert.equal(ok(t, '/blog/post'), true);
  assert.equal(ok(t, '/private/x'), false);
  assert.equal(ok(t, '/private'), true); // the rule ends with a slash
  assert.equal(ok('User-agent: *\nDisallow: /\n', '/anything?x=1'), false);
});
test('the longest match wins, and Allow wins a tie', () => {
  const t = 'User-agent: *\nDisallow: /a/\nAllow: /a/public/\nDisallow: /a/public/secret\n';
  assert.equal(ok(t, '/a/x'), false);
  assert.equal(ok(t, '/a/public/x'), true);
  assert.equal(ok(t, '/a/public/secret/y'), false);
  assert.equal(ok('User-agent: *\nDisallow: /page\nAllow: /page\n', '/page'), true);
  assert.equal(ok('User-agent: *\nAllow: /page\nDisallow: /page\n', '/page'), true);
});
test('* matches any run and $ anchors the end', () => {
  const t = 'User-agent: *\nDisallow: /*.pdf$\nDisallow: /tmp*/x\nDisallow: /exact$\nDisallow: /*?print=\n';
  assert.equal(ok(t, '/docs/a.pdf'), false);
  assert.equal(ok(t, '/docs/a.pdf?x=1'), true);
  assert.equal(ok(t, '/docs/a.pdfx'), true);
  assert.equal(ok(t, '/tmp123/x/y'), false);
  assert.equal(ok(t, '/tmp/y'), true);
  assert.equal(ok(t, '/exact'), false);
  assert.equal(ok(t, '/exact/more'), true);
  assert.equal(ok(t, '/post?print=1'), false);
  assert.equal(ok('User-agent: *\nDisallow: /a*b$\n', '/ab'), false);
  assert.equal(ok('User-agent: *\nDisallow: /a*bb$\n', '/ab'), true); // the two parts may not overlap
  assert.equal(ok('User-agent: *\nDisallow: *\n', '/x'), false);
});
test('our token\'s group is used instead of *, compared without case', () => {
  const t = 'User-agent: *\nDisallow: /\n\nUser-agent: localai-FEED-reader\nDisallow: /only-this/\n';
  assert.equal(ok(t, '/blog'), true);
  assert.equal(ok(t, '/only-this/x'), false);
  assert.equal(ok(t, '/blog', 'SomeOtherBot'), false);
  // Another crawler's group is not ours, and a longer name that starts with ours is not ours either.
  const other = 'User-agent: Googlebot\nDisallow: /\n\nUser-agent: LocalAI-feed-reader-beta\nDisallow: /\n';
  assert.equal(ok(other, '/blog'), true);
});
test('several User-agent lines share one group, and a group written twice is merged', () => {
  const t = 'User-agent: a\nUser-agent: LocalAI-feed-reader\nDisallow: /one\n\nUser-agent: LocalAI-feed-reader\nDisallow: /two\n';
  assert.equal(ok(t, '/one'), false); assert.equal(ok(t, '/two'), false); assert.equal(ok(t, '/three'), true);
});
test('an empty Disallow, no matching group, no groups and rules before any group all allow', () => {
  assert.equal(ok('User-agent: *\nDisallow:\n', '/x'), true);
  assert.equal(ok('User-agent: Googlebot\nDisallow: /\n', '/x'), true);
  assert.equal(ok('', '/x'), true);
  assert.equal(ok('Disallow: /\nSitemap: https://example.com/s.xml\n', '/x'), true);
  assert.equal(isAllowed(parseRobots(''), UA, undefined), true);
});
test('no rules object is never "allowed"', () => {
  for (const rules of [undefined, null, false, 0, '', 'User-agent: *\nAllow: /', [], {}, { groups: null }, { groups: 'x' }, { state: 'none' }, { state: 'unreadable' }]) assert.equal(isAllowed(rules, UA, '/x'), false, JSON.stringify(rules));
  for (const text of [undefined, null, 7, {}, ['User-agent: *']]) { assert.equal(parseRobots(text), null); assert.equal(isAllowed(parseRobots(text), UA, '/x'), false); }
  assert.equal(crawlDelayFor(null, UA), null);
});
test('a group that names our product token with a version is ours', () => {
  const t = 'User-agent: LocalAI-feed-reader/1\nDisallow: /\n\nUser-agent: *\nAllow: /\n';
  assert.equal(ok(t, '/blog'), false);
  assert.equal(ok(t, '/blog', 'SomeOtherBot'), true);
  assert.equal(ok('User-agent: localai-feed-reader/2.0 (+https://example.com)\nDisallow: /x\n\nUser-agent: *\nDisallow: /\n', '/blog'), true);
  assert.equal(ok('User-agent: LocalAI-feed-reader/1\nCrawl-delay: 7\n', '/blog'), true);
  assert.equal(crawlDelayFor(parseRobots('User-agent: LocalAI-feed-reader/1\nCrawl-delay: 7\n\nUser-agent: *\nCrawl-delay: 1\n'), UA), 7);
  assert.equal(ok('User-agent: LocalAI-feed-reader-beta/1\nDisallow: /\n', '/blog'), true); // another product
});
test('a rule written raw matches the path as a URL writes it (RFC 9309 2.2.2)', () => {
  const cases = [['/caf\u00E9', '/caf%C3%A9/x'], ['/a b', '/a%20b/x'], ['/a"b', '/a%22b/x'], ['/a{b', '/a%7Bb/x'], ['/caf%C3%A9', '/caf%C3%A9/x'], ['/caf%c3%a9', '/caf%C3%A9/x'],
    ['/a^b|c', '/a%5Eb|c'], ['/\u65E5\u672C/*.html$', '/%E6%97%A5%E6%9C%AC/a.html'], ['/\uD83D\uDE00', '/%F0%9F%98%80']];
  for (const [rule, path] of cases) {
    assert.equal(ok(`User-agent: *\nDisallow: ${rule}\n`, path), false, rule);
    // And as Node's own URL parser writes that path, which is what the fetcher sends.
    if (!/[*$]/.test(rule)) assert.equal(ok(`User-agent: *\nDisallow: ${rule}\n`, new URL('https://example.com' + rule + '/x').pathname), false, rule);
    assert.equal(ok(`User-agent: *\nDisallow: /\nAllow: ${rule}\n`, path), true, rule);
  }
  // The path may arrive raw too, and what a rule escapes stays distinct from the character itself where that matters.
  assert.equal(ok('User-agent: *\nDisallow: /caf%C3%A9\n', '/caf\u00E9/x'), false);
  assert.equal(ok('User-agent: *\nDisallow: /a%2Fb\n', '/a/b'), true);
  assert.equal(ok('User-agent: *\nDisallow: /a%3Fb\n', '/a?b'), true);
  assert.equal(ok('User-agent: *\nDisallow: /caf\u00E9\n', '/cafe/x'), true);
  assert.equal(ok('User-agent: *\nDisallow: /100%\n', '/100%/x'), false); // a % that starts no escape is itself
});
test('Crawl-delay is read for the chosen group', () => {
  const t = 'User-agent: *\nCrawl-delay: 10\nDisallow: /x\n\nUser-agent: LocalAI-feed-reader\nCrawl-delay: 2.5\n';
  const rules = parseRobots(t);
  assert.equal(crawlDelayFor(rules, UA), 2.5);
  assert.equal(crawlDelayFor(rules, 'Other'), 10);
  assert.equal(crawlDelayFor(parseRobots('User-agent: *\nDisallow: /x\n'), UA), null);
  assert.equal(crawlDelayFor(parseRobots('User-agent: *\nCrawl-delay: soon\nCrawl-delay: -1\nCrawl-delay: 1e9\n'), UA), null);
  assert.equal(isAllowed(rules, UA, '/x'), true); // our group has no rule for /x
});
test('CRLF, comments, blank lines, case and a BOM', () => {
  const t = '\uFEFF# robots for example\r\nUSER-AGENT : *   # everyone\r\n\r\ndisallow: /private/ # keep out\r\n  Allow:/private/ok\r\n';
  assert.equal(ok(t, '/private/x'), false);
  assert.equal(ok(t, '/private/ok'), true);
  assert.equal(ok('User-agent: *\rDisallow: /old-mac\r', '/old-mac'), false);
});
test('percent-escapes compare the same however they are written', () => {
  const t = 'User-agent: *\nDisallow: /a%2fb\nDisallow: /%7Euser/\n';
  assert.equal(ok(t, '/a%2Fb'), false);
  assert.equal(ok(t, '/~user/x'), false);
  assert.equal(ok(t, '/a/b'), true);
});
test('parsing never throws and is bounded', () => {
  for (const v of [null, 7, {}, '\u0000\u0001', '<html>', 'x'.repeat(100000), ':::\n:\n', 'User-agent\nDisallow']) assert.doesNotThrow(() => isAllowed(parseRobots(v), UA, '/x'));
  const big = 'User-agent: *\n' + 'Disallow: /' + '*a'.repeat(2000) + '\n';
  const started = Date.now();
  assert.equal(ok(big, '/' + 'a'.repeat(50000) + 'b'), false);
  assert.ok(Date.now() - started < 2000);
});

// readRobots: three states that are never mixed.
const fetcherOf = result => { const calls = []; return { calls, fetchText: async (url, o) => { calls.push({ url, o }); if (result instanceof Error) throw result; return result; } }; };
const body = text => ({ ok: true, status: 200, body: text, etag: '', lastModified: '', finalUrl: 'https://example.com/robots.txt', bytes: text.length });

test('readRobots asks for the host\'s robots.txt with the robots kind and the host as the only allowed host', async () => {
  const f = fetcherOf(body('User-agent: *\nDisallow: /private/\nCrawl-delay: 3\n'));
  const r = await readRobots(f, 'example.com');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://example.com/robots.txt');
  assert.equal(f.calls[0].o.kind, 'robots'); assert.deepEqual(f.calls[0].o.allowHosts, ['example.com']);
  assert.equal(r.state, 'rules'); assert.equal(r.crawlDelay, 3);
  assert.equal(isAllowed(r.rules, TOKEN, '/private/x'), false);
  assert.equal(isAllowed(r.rules, TOKEN, '/blog'), true);
});
test('readRobots: 404 is none', async () => {
  assert.deepEqual(await readRobots(fetcherOf({ ok: false, reason: 'server answered 404', code: 'http_status', status: 404 }), 'example.com'), { state: 'none' });
});
test('readRobots: a timeout, a 500, a 403, a refused host and a status-less failure are unreadable, never none or rules', async () => {
  const cases = [
    [{ ok: false, reason: 'no complete answer within 20000 ms', code: 'timeout' }, 'timeout'],
    [{ ok: false, reason: 'server answered 500', code: 'http_status', status: 500 }, 'http_status'],
    [{ ok: false, reason: 'server answered 403', code: 'http_status', status: 403 }, 'http_status'],
    [{ ok: false, reason: 'server answered 404', code: 'http_status' }, 'http_status'], // no status: not proven to be a 404
    [{ ok: false, reason: 'host is not on the allow list', code: 'host_not_allowed' }, 'host_not_allowed'],
    [{ ok: false, reason: 'not a plain text content type', code: 'bad_content_type' }, 'bad_content_type'],
    [{ ok: false }, 'fetch_failed'],
    [{ ok: true, status: 304, notModified: true, finalUrl: 'https://example.com/robots.txt' }, 'no_body'],
    [{ ok: true, status: 200 }, 'no_body'],
    [null, 'internal'],
    [new Error('boom'), 'internal'],
  ];
  for (const [result, code] of cases) {
    const r = await readRobots(fetcherOf(result), 'example.com');
    assert.equal(r.state, 'unreadable', code); assert.equal(r.code, code); assert.ok(r.reason);
    assert.equal(r.rules, undefined);
  }
});
test('readRobots: a body that is not robots.txt text is unreadable', async () => {
  const bad = ['<!doctype html><html><body>Not found</body></html>', '  <html>\nUser-agent: *\nDisallow:\n</html>', '\uFEFF<?xml version="1.0"?><x/>',
    'Sitemap: gone\nplease go away', 'Sitemap: https://example.com/s.xml\nSitemap: https://example.com/t.xml\nSitemap: https://example.com/u.xml\nsorry, we are closed',
    'Crawl-delay: 5\nHost: example.com\n???\n', 'PK\u0003\u0004\u0000\u0000binary', '\uFFFD\uFFFD\uFFFDJFIF', 'Welcome to our site.\nNothing to see here.', '{"error": "not found"}\nmore\nlines here\n', 'Page: one\nTitle: two\n'];
  for (const text of bad) {
    const r = await readRobots(fetcherOf(body(text)), 'example.com');
    assert.deepEqual(r, { state: 'unreadable', reason: 'the answer is not robots.txt text', code: 'robots_unparsable' }, text);
  }
});
test('readRobots: an empty file, comments only, and a file with a few stray lines are rules', async () => {
  for (const text of ['', '\n\n', '# nothing here\n', 'Sitemap: https://example.com/sitemap.xml\n', 'Sitemap: https://example.com/s.xml\nHost: example.com\n', 'User-agent: *\nDisallow: /x\nContent-Signal: search=yes\nstray line\n']) {
    const r = await readRobots(fetcherOf(body(text)), 'example.com');
    assert.equal(r.state, 'rules', JSON.stringify(text)); assert.equal(r.crawlDelay, null);
  }
});
test('readRobots needs a fetcher and a host', async () => {
  await assert.rejects(() => readRobots(null, 'example.com'), TypeError);
  const f = fetcherOf(body(''));
  assert.equal((await readRobots(f, '')).state, 'unreadable'); assert.equal(f.calls.length, 0);
});
})();

// ==== research-routes-step2.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createResearchStore } = require('../app/research/store');
const { createResearchRoutes } = require('../app/server/research');

test('research step 2 routes: findings, decide, promote, and outcomes', async () => {
  const db = new DatabaseSync(':memory:');
  const store = createResearchStore({ db });
  const intake = { state: () => ({ enabled: true, paused: false }) };

  const fakeJson = (res, status, data) => {
    res.statusCode = status;
    res.body = data;
    return res;
  };

  const fakeReadBody = async (req) => req.body || {};

  const routes = createResearchRoutes({
    intake,
    store,
    json: fakeJson,
    readBody: fakeReadBody,
    storageError: (res, e) => { res.statusCode = 500; res.body = { error: e.message }; },
    changes: {
      addResearchItem: (f, sources, title) => ({ id: 'chg-456', title })
    }
  });

  // 1. Setup doc and finding
  const src = store.addSource({ name: 'FastAPI Releases', url: 'https://fastapi.tiangolo.com/release.xml' });
  store.saveEntries(src.id, [{
    id: 'entry-fastapi-1',
    title: 'FastAPI 0.165.0 Released',
    text: 'Adds support for Pydantic v2.10 and async Lifespan state optimization.',
    url: 'https://fastapi.tiangolo.com/0.165'
  }]);
  const doc = store.listDocuments({ sourceId: src.id })[0];

  const finding = store.addFinding({
    documentId: doc.id,
    sourceId: src.id,
    claim: 'FastAPI adds async lifespan state optimization',
    quote: 'async Lifespan state optimization',
    targetProject: 'pi-hub',
    relevance: 'Direct Dependency'
  });

  // 2. GET /api/research/findings
  const resList = {};
  await routes.apiResearchFindings({}, resList, new URL('http://localhost/api/research/findings?limit=10'));
  assert.equal(resList.statusCode, 200);
  assert.equal(resList.body.findings.length, 1);
  assert.equal(resList.body.findings[0].id, finding.id);

  // 3. POST /api/research/findings/decide
  const resDecide = {};
  await routes.apiResearchFindingDecide({ body: { id: finding.id, status: 'kept' } }, resDecide);
  assert.equal(resDecide.statusCode, 200);
  assert.equal(resDecide.body.finding.status, 'kept');

  // 4. POST /api/research/findings/promote
  const resPromote = {};
  await routes.apiResearchFindingPromote({ body: { id: finding.id } }, resPromote);
  assert.equal(resPromote.statusCode, 200);
  assert.equal(resPromote.body.changeId, 'chg-456');
  assert.equal(resPromote.body.finding.status, 'promoted');

  // 4. POST /api/improve/outcome
  const resOutcome = {};
  await routes.apiImproveOutcome({
    body: {
      findingId: finding.id,
      changeId: 'chg-456',
      metricName: 'request_latency_ms',
      beforeVal: 12.5,
      afterVal: 9.8,
      verdict: 'validated',
      notes: 'Confirmed 2.7ms reduction in pi-hub gateway response time.'
    }
  }, resOutcome, 'host');

  assert.equal(resOutcome.statusCode, 200);
  assert.equal(resOutcome.body.outcome.verdict, 'validated');
});
})();
