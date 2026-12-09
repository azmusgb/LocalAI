'use strict';
const { describe: _describe } = require('node:test');

// ==== claude-board-api.test.cjs ====
_describe("claude-board-api.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

test('Claude board ingests progress and findings, ranks them, and records votes and decisions', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-claude-'));
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const post = async (p, body, status = 201) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json();
    assert.equal(r.status, status, JSON.stringify(j));
    return j;
  };
  const board = async (q = '') => (await fetch(`${base}/api/claude/board${q}`)).json();

  await post('/api/claude/events', { sessionId: 'Review 1', sessionTitle: 'Code review', events: [
    { kind: 'phase', title: 'Review', status: 'started', phase: 'review' },
    { tool: 'Bash', title: 'Run tests', status: 'done' }
  ] });
  await post('/api/claude/events', { sessionId: 'other', title: 'Unrelated', status: 'bogus' });
  await post('/api/claude/findings', { sessionId: 'review-1', findings: [
    { id: 'sec-1', title: 'LAN to host execution', category: 'security', severity: 'high' },
    { id: 'perf-1', title: 'Full rewrites', category: 'performance', severity: 'medium', summary: '<b>x</b>' },
    { id: 'ui-1', title: 'Dead code', category: 'cleanup', severity: 'low' }
  ] });

  let b = await board();
  assert.deepEqual(b.events.slice(0, 3).map(e => e.title), ['Unrelated', 'Run tests', 'Review'], 'newest event first');
  assert.equal(b.events[0].status, 'info', 'unknown status normalized');
  assert.equal(b.sessions.find(s => s.id === 'review-1').eventCount, 2);
  assert.deepEqual(b.findings.map(f => f.id), ['sec-1', 'perf-1', 'ui-1'], 'ranked by severity');
  assert.deepEqual(b.summary.byCategory.security, { high: 1, medium: 0, low: 0, open: 1, total: 1 });
  assert.equal((await board('?session=other')).events.length, 1, 'session filter');
  // Improve's In progress needs only the sessions: ?only=sessions leaves out events and findings (the whole board was ~439 KB).
  const only = await board('?only=sessions');
  assert.deepEqual(Object.keys(only), ['sessions']);
  assert.deepEqual(only.sessions, b.sessions);

  for (let i = 0; i < 3; i++) await post('/api/claude/findings/vote', { id: 'ui-1', delta: 1 }, 200);
  await post('/api/claude/findings/vote', { id: 'perf-1', delta: 2 }, 400);
  b = await board();
  assert.deepEqual(b.findings.map(f => f.id), ['sec-1', 'ui-1', 'perf-1'], 'three up-votes lift a low finding (5 + 18) above a medium one (15), not a high one (30)');

  await post('/api/claude/findings/decision', { id: 'sec-1', status: 'fixed' }, 200);
  await post('/api/claude/findings/decision', { id: 'perf-1', status: 'approved', note: 'do next' }, 200);
  await post('/api/claude/findings/decision', { id: 'perf-1', status: 'done' }, 400);
  await post('/api/claude/findings/decision', { id: 'missing', status: 'fixed' }, 404);
  const activity = (await (await fetch(`${base}/api/activity`)).json()).items.filter(x => x.type === 'claude');
  assert.deepEqual(activity.map(x => x.detail).slice(0, 2).sort(), ['Full rewrites', 'LAN to host execution'], 'the audit log names the finding, not its id');
  assert.ok(!activity.some(x => x.detail === 'missing'), 'a decision on a missing finding is not logged');
  b = await board();
  assert.equal(b.findings.at(-1).id, 'sec-1', 'fixed findings sink');
  assert.equal(b.summary.byStatus.fixed, 1);

  // Re-reporting a finding updates its text but keeps operator votes and decisions.
  await post('/api/claude/findings', { findings: [{ id: 'perf-1', title: 'Full rewrites (updated)' }] });
  const perf = (await board()).findings.find(f => f.id === 'perf-1');
  assert.equal(perf.title, 'Full rewrites (updated)');
  assert.equal(perf.status, 'approved');
  assert.equal(perf.severity, 'medium');

  const priorities = await (await fetch(`${base}/api/claude/priorities`)).json();
  assert.deepEqual(priorities.items.map(f => f.id), ['perf-1', 'ui-1'], 'open work in rank order, fixed excluded');
  assert.equal(priorities.items[0].decisionNote, 'do next');
});
});

// ==== claude-live.test.cjs ====
_describe("claude-live.test.cjs", () => {
// GET /api/claude/board `live`: which Claude Code sessions are active right now, derived from each session's newest event.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Storage } = require('../app/storage');
const { spawnAppServer } = require('./spawn-server.cjs');

test('Claude board live sessions: working, waiting, excluded, ordered, titled with the short id', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-claude-live-'));
  const now = Date.now();
  const ago = s => new Date(now - s * 1000).toISOString();
  // Events are seeded directly so they can be old; the API always stamps "now".
  const storage = new Storage({ dataDir });
  let n = 0;
  const seed = (id, title, events) => {
    storage.writeSetting(`claude-session/${id}`, { id, title, status: 'active', startedAt: ago(7200), updatedAt: events[0].at, eventCount: events.length });
    for (const e of events) storage.writeSetting(`claude-event/${String(now - n * 1000).padStart(14, '0')}-${(n++).toString(36).padStart(3, '0')}`, { sessionId: id, kind: 'action', tool: '', detail: '', status: 'info', phase: '', ...e });
  };
  // Newest event first within a session.
  seed('cc-aaaa1111', 'home · Claude Code', [{ at: ago(30), title: 'Edit app/server.js' }, { at: ago(3000), title: 'Finished responding' }]);
  seed('cc-bbbb2222', 'home · Claude Code', [{ at: ago(300), title: 'Finished responding' }]);
  seed('cc-cccc3333', 'api · Claude Code', [{ at: ago(600), title: 'Run tests' }]);
  seed('cc-dddd4444', 'old · Claude Code', [{ at: ago(2400), title: 'Run tests' }]);
  seed('cc-eeee5555', 'home · Claude Code', [{ at: ago(10), title: 'Read README.md' }]);
  seed('cc-ffff6666', 'stale-stop · Claude Code', [{ at: ago(2400), title: 'Finished responding' }]);
  // A findings-only session: fresh updatedAt and a stale lastEvent, but no events at all.
  storage.writeSetting('claude-session/cc-gggg7777', { id: 'cc-gggg7777', title: 'findings only', status: 'active', startedAt: ago(60), updatedAt: ago(5), eventCount: 0, lastEvent: 'Run tests' });
  storage.close();

  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;

  const { live } = await (await fetch(`${base}/api/claude/board`)).json();
  assert.ok(Array.isArray(live), 'board has a live array');
  const by = id => live.find(l => l.id === id);
  assert.equal(by('cc-aaaa1111').state, 'working', 'a 30 s old non-Stop event is working, even after an older Stop');
  assert.equal(by('cc-aaaa1111').lastEvent, 'Edit app/server.js');
  assert.equal(by('cc-bbbb2222').state, 'waiting', 'a Stop 5 min old is waiting');
  assert.equal(by('cc-cccc3333').state, 'waiting', 'a non-Stop event 10 min old is idle, so waiting');
  assert.equal(by('cc-dddd4444'), undefined, '40 min old is excluded');
  assert.equal(by('cc-ffff6666'), undefined, 'a 40 min old Stop is excluded');
  assert.equal(by('cc-gggg7777'), undefined, 'a session with no events is not live, whatever its updatedAt');
  assert.deepEqual(live.map(l => l.id), ['cc-eeee5555', 'cc-aaaa1111', 'cc-bbbb2222', 'cc-cccc3333'], 'working first, newest first within each group');
  assert.equal(by('cc-aaaa1111').title, 'home · Claude Code · aaaa1111', 'title carries the short id without the cc- prefix');
  assert.notEqual(by('cc-aaaa1111').title, by('cc-eeee5555').title, 'identical session titles stay distinguishable');
  assert.ok(Number.isFinite(Date.parse(by('cc-bbbb2222').at)), 'at is an ISO time');
});
});

// ==== claude-session-cap.test.cjs ====
_describe("claude-session-cap.test.cjs", () => {
// Claude session records are bounded: the board keeps the most recent sessions plus any an open finding still names,
// and a session stored "active" with no event for the live window is reported idle, not active forever.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Storage } = require('../app/storage');
const { spawnAppServer } = require('./spawn-server.cjs');
const changes = require('../app/server/changes');

const NOW = Date.parse('2026-11-19T12:00:00Z');
const iso = msAgo => new Date(NOW - msAgo).toISOString();
const session = (id, msAgo, extra = {}) => ({ id, title: id, status: 'active', startedAt: iso(msAgo), updatedAt: iso(msAgo), eventCount: 1, ...extra });

test('claudeKeptSessions keeps the newest `cap` sessions and drops the rest', () => {
  const sessions = Array.from({ length: 10 }, (_, i) => session(`s${i}`, i * 60000));
  const { keep, drop } = changes.claudeKeptSessions(sessions.slice().reverse(), [], 3);
  assert.deepEqual(keep.map(s => s.id), ['s0', 's1', 's2'], 'newest first, cap respected');
  assert.deepEqual(drop.map(s => s.id).sort(), ['s3', 's4', 's5', 's6', 's7', 's8', 's9']);
});

test('claudeKeptSessions never drops a session an open finding names, and does drop one only closed findings name', () => {
  const sessions = Array.from({ length: 6 }, (_, i) => session(`cc-${i}aaaaaaa`, i * 60000));
  const findings = [
    { id: 'a', sessionId: 'cc-4aaaaaaa', status: 'proposed' },
    { id: 'b', sessionId: '5aaaaaaa-full-uuid', status: 'in_progress' }, // Improve matches cc-<first 8> too
    { id: 'c', sessionId: 'cc-3aaaaaaa', status: 'fixed' },
    { id: 'd', sessionId: 'cc-2aaaaaaa', status: 'rejected' }
  ];
  const { keep, drop } = changes.claudeKeptSessions(sessions, findings, 1);
  assert.deepEqual(keep.map(s => s.id), ['cc-0aaaaaaa', 'cc-4aaaaaaa', 'cc-5aaaaaaa'], 'cap plus open-finding sessions, newest first');
  assert.deepEqual(drop.map(s => s.id).sort(), ['cc-1aaaaaaa', 'cc-2aaaaaaa', 'cc-3aaaaaaa'], 'fixed and rejected findings do not hold a session');
});

test('claudeSessionView reports a stored-active session with no event for the live window as idle', () => {
  const window = changes.CLAUDE_LIVE_WINDOW_MS;
  const fresh = changes.claudeSessionView(session('a', 0, { lastEventAt: iso(window - 1000) }), NOW);
  assert.equal(fresh.status, 'active', 'an event inside the window stays active');
  assert.equal(fresh.stale, undefined);
  const old = changes.claudeSessionView(session('b', 0, { lastEventAt: iso(window + 1000) }), NOW);
  assert.equal(old.status, 'idle', 'a fresh updatedAt (a findings post) does not keep it active when the last event is old');
  assert.equal(old.stale, true);
  assert.equal(changes.claudeSessionView(session('c', window + 1000), NOW).status, 'idle', 'older records without lastEventAt fall back to updatedAt');
  assert.equal(changes.claudeSessionView(session('d', 0, { updatedAt: 'not a date' }), NOW).status, 'idle', 'an unreadable time is not shown as active');
  assert.equal(changes.claudeSessionView(session('e', window * 10, { status: 'done' }), NOW).status, 'done', 'done and failed are left as reported');
  assert.equal(changes.claudeSessionView(session('f', window * 10, { status: 'failed' }), NOW).status, 'failed');
});

test('board: posting events prunes stored sessions to the cap, keeps open-finding sessions, and reports stale ones idle', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-claude-cap-'));
  const cap = changes.CLAUDE_MAX_SESSIONS;
  const now = Date.now(), at = msAgo => new Date(now - msAgo).toISOString();
  const storage = new Storage({ dataDir });
  // cap + 50 stale "active" sessions, the oldest of which has an open finding and one a fixed finding.
  for (let i = 0; i < cap + 50; i++) {
    const id = `cc-${String(i).padStart(8, '0')}`;
    storage.writeSetting(`claude-session/${id}`, { id, title: 'billrahe · Claude Code', status: 'active', startedAt: at(86400000), updatedAt: at(3600000 + i * 60000), eventCount: 1 });
  }
  const oldest = `cc-${String(cap + 49).padStart(8, '0')}`, closed = `cc-${String(cap + 48).padStart(8, '0')}`;
  storage.writeSetting('claude-finding/keep-me', { id: 'keep-me', sessionId: oldest, title: 'open', category: 'other', severity: 'medium', status: 'approved', votes: { up: 0, down: 0 }, createdAt: at(0), updatedAt: at(0) });
  storage.writeSetting('claude-finding/done', { id: 'done', sessionId: closed, title: 'done', category: 'other', severity: 'medium', status: 'fixed', votes: { up: 0, down: 0 }, createdAt: at(0), updatedAt: at(0) });
  storage.close();

  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const board = async () => (await fetch(`${base}/api/claude/board`)).json();

  let b = await board();
  assert.ok(b.sessions.length <= cap + 1, `board lists at most the cap plus open-finding sessions before any prune (got ${b.sessions.length})`);
  assert.ok(b.sessions.some(s => s.id === oldest), 'the session an open finding names is listed');
  assert.ok(b.sessions.every(s => s.status !== 'active'), 'sessions with no event for 30 min are not reported active');

  const r = await fetch(`${base}/api/claude/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'cc-newone01', sessionTitle: 'new', sessionStatus: 'active', events: [{ title: 'Run tests' }] }) });
  assert.equal(r.status, 201);
  b = await board();
  assert.equal(b.sessions[0].id, 'cc-newone01');
  assert.equal(b.sessions[0].status, 'active', 'a session with a fresh event is active');
  assert.ok(b.sessions[0].lastEventAt, 'events stamp lastEventAt');

  const stored = new Storage({ dataDir, readOnly: true });
  try {
    const ids = stored.listSettings('claude-session/').map(s => s.id);
    assert.equal(ids.length, cap + 1, 'stored sessions pruned to the cap plus the open-finding session');
    assert.ok(ids.includes(oldest), 'a session with an open finding is never pruned');
    assert.ok(!ids.includes(closed), 'a session whose only finding is fixed is pruned');
  } finally { stored.close(); }
});
});
