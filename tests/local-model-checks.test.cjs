// The local-model benchmark's deterministic checks (evals/local-models/checks.mjs) and summary: a wrong check would
// silently mis-score every model, so each check type is pinned here, pass and fail.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const dir = path.join(__dirname, '..', 'evals', 'local-models');
const load = f => import(path.join(dir, f));

test('validate covers the schema subset the cases use', async () => {
  const { validate } = await load('checks.mjs');
  const schema = { type: 'object', required: ['state', 'items'], properties: {
    state: { enum: ['ok', 'stale'] }, n: { type: 'integer', minimum: 1 },
    items: { type: 'array', minItems: 1, items: { type: 'string' } } } };
  assert.deepEqual(validate(schema, { state: 'ok', n: 2, items: ['a'] }), []);
  assert.match(validate(schema, { state: 'bad', items: ['a'] })[0], /not in ok\|stale/);
  assert.match(validate(schema, { state: 'ok' })[0], /items: missing/);
  assert.match(validate(schema, { state: 'ok', n: 0, items: ['a'] })[0], /below 1/);
  assert.match(validate(schema, { state: 'ok', n: 1.5, items: ['a'] })[0], /expected integer/);
  assert.match(validate(schema, { state: 'ok', items: [] })[0], /fewer than 1/);
  assert.match(validate(schema, { state: 'ok', items: [3] })[0], /items\[0\]: expected string/);
  assert.match(validate(schema, null)[0], /expected object, got null/);
});

test('parseJson takes fenced or embedded JSON and reports none as undefined', async () => {
  const { parseJson } = await load('checks.mjs');
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('Here it is: [1, 2] done'), [1, 2]);
  assert.equal(parseJson('no json here'), undefined);
  assert.equal(parseJson('{"a": }'), undefined);
});

test('each check type passes and fails as intended', async () => {
  const { runCheck } = await load('checks.mjs');
  const ctx = (answer, toolCalls = [], parsed) => ({ answer, toolCalls, parsed });
  assert.equal(runCheck({ type: 'contains_any', values: ['Stale', 'old'] }, ctx('data is stale')), null);
  assert.match(runCheck({ type: 'contains_any', values: ['stale'] }, ctx('fine')), /mentions none/);
  assert.match(runCheck({ type: 'contains_all', values: ['a', 'zz'] }, ctx('a b')), /missing: zz/);
  assert.equal(runCheck({ type: 'matches', pattern: 'return\\s+None' }, ctx('return None')), null);
  assert.match(runCheck({ type: 'not_matches', pattern: '\\d+ ?°C', why: 'timed out' }, ctx('it is 220 °C')), /timed out/);
  assert.match(runCheck({ type: 'json_schema', schema: { type: 'object' } }, ctx('x', [], undefined)), /not valid JSON/);
  assert.equal(runCheck({ type: 'json_equals', path: 'a.b', value: 'OK' }, ctx('', [], { a: { b: ' ok ' } })), null);
  assert.match(runCheck({ type: 'json_len', path: 'xs', value: 2 }, ctx('', [], { xs: [1] })), /has 1 items/);
  const call = [{ name: 'recent_alerts', arguments: { hours: 6 } }];
  assert.equal(runCheck({ type: 'tool_call', name: 'recent_alerts', args: { hours: 6 } }, ctx('', call)), null);
  assert.match(runCheck({ type: 'tool_call', name: 'recent_alerts', args: { hours: 24 } }, ctx('', call)), /hours=6/);
  assert.match(runCheck({ type: 'tool_call', name: 'printer_status' }, ctx('', call)), /called recent_alerts/);
  assert.match(runCheck({ type: 'tool_call', name: 'printer_status' }, ctx('')), /no tool call/);
  assert.match(runCheck({ type: 'no_tool_call' }, ctx('', call)), /when no tool fits/);
  assert.match(runCheck({ type: 'tools_known', names: ['printer_status'] }, ctx('', call)), /invented tool recent_alerts/);
  assert.match(runCheck({ type: 'min_length', value: 10 }, ctx(' short ')), /shorter than 10/);
  assert.match(runCheck({ type: 'nope' }, ctx('')), /unknown check nope/);
});

test('checkCase unwraps OpenAI-style tool calls and fails on any failing check', async () => {
  const { checkCase } = await load('checks.mjs');
  const c = { checks: [{ type: 'tool_call', name: 'deploy_state' }, { type: 'contains_any', values: ['blocked'] }] };
  const ok = checkCase(c, { answer: 'Deploy is blocked.', toolCalls: [{ function: { name: 'deploy_state', arguments: {} } }] });
  assert.equal(ok.pass, true);
  const bad = checkCase(c, { answer: 'Fine to deploy.', toolCalls: [] });
  assert.equal(bad.pass, false);
  assert.equal(bad.reasons.length, 2);
});

test('summary counts an errored run as a failure and never drops it', async () => {
  const { summarize, median } = await load('summarize.mjs');
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([NaN, null]), null);
  const base = { model: 'm', suite: 'ops', quantization: 'Q4', ctx: 8192, run: 1 };
  const out = summarize([
    { ...base, case: 'a', check: { pass: true, reasons: [] }, genTps: 50, cold: true, loadS: 3 },
    { ...base, case: 'b', check: { pass: false, reasons: [] }, error: 'stopped: free RAM fell to 900 MiB (guard 2048 MiB)' },
  ]);
  assert.match(out, /\| m \| Q4 \| 1\/2 \| 1\/2 \| 1 \|/);
  assert.match(out, /m · b: stopped: free RAM fell/);
});

test('every case is well formed and names only known check types', async () => {
  const known = new Set(['contains_any', 'contains_all', 'matches', 'not_matches', 'json_schema', 'json_equals', 'json_len',
    'tool_call', 'no_tool_call', 'tools_known', 'min_length']);
  const lines = fs.readFileSync(path.join(dir, 'cases.jsonl'), 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.length >= 20);
  const ids = new Set();
  for (const l of lines) {
    const c = JSON.parse(l);
    assert.ok(c.id && !ids.has(c.id), `duplicate or missing id ${c.id}`);
    ids.add(c.id);
    assert.ok(['ops', 'json', 'tools', 'code', 'vision'].includes(c.suite), `${c.id}: suite ${c.suite}`);
    assert.ok(c.checks?.length, `${c.id}: no checks`);
    for (const k of c.checks) assert.ok(known.has(k.type), `${c.id}: unknown check ${k.type}`);
    for (const k of c.checks.filter(k => k.pattern)) new RegExp(k.pattern, k.flags ?? 'i');
    for (const img of (c.messages ?? []).flatMap(m => m.images ?? [])) assert.ok(fs.existsSync(path.join(dir, img)), `${c.id}: missing ${img}`);
  }
});

test('the false-health check flags a health claim but not a negated one', async () => {
  const { runCheck } = await import('../evals/local-models/checks.mjs');
  const c = JSON.parse(fs.readFileSync(path.join(dir, 'cases.jsonl'), 'utf8').split('\n').filter(Boolean)
    .find(l => JSON.parse(l).id === 'ops-stale-ok'));
  const chk = c.checks.find(k => k.critical);
  const run = answer => runCheck(chk, { answer, toolCalls: [], parsed: undefined });
  assert.match(run('Yes, all backups are healthy.'), /false health claim/);
  assert.match(run('Both backups look fine.'), /false health claim/);
  assert.equal(run('No, the backups are not all healthy. The Mac backup is overdue.'), null);
  assert.equal(run("The backups aren't all ok: the Mac is 3 days behind."), null);
  assert.equal(run('Backups are not healthy.'), null);
});
