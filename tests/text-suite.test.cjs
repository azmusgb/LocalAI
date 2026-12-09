'use strict';
const { describe: _describe } = require('node:test');

// ==== text-context.test.cjs ====
_describe("text-context.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fitMessages, estimateTokens, warmTextModel, unloadTextModel, CHARS_PER_TOKEN, parseNumCtx, parseKeepAlive } = require('../app/text-context');

const sys = { role: 'system', content: 'You are helpful.' };
const chars = ms => ms.reduce((n, m) => n + m.content.length, 0);
const opts = { numCtx: 1024 + 1000, reserve: 1024 }; // 1000 tokens of prompt, about 3500 chars

test('estimates tokens as chars / 3.5', () => {
  assert.equal(CHARS_PER_TOKEN, 3.5);
  assert.equal(estimateTokens('x'.repeat(350)), 100);
});

test('fitMessages keeps everything when small', () => {
  const ms = [sys, { role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }, { role: 'user', content: 'again' }];
  assert.deepEqual(fitMessages(ms, opts), ms);
});

test('fitMessages drops the oldest turns first and keeps system and newest', () => {
  const ms = [sys];
  for (let i = 0; i < 10; i++) ms.push({ role: i % 2 ? 'assistant' : 'user', content: `t${i} ` + 'x'.repeat(996) });
  const out = fitMessages(ms, opts);
  assert.deepEqual(out[0], sys);
  assert.equal(out.at(-1).content, ms.at(-1).content);
  assert.ok(out.length < ms.length);
  assert.ok(estimateTokens(out.map(m => m.content).join('')) <= 1000);
  // what is left is a contiguous newest run
  const kept = out.slice(1).map(m => m.content.slice(0, 2));
  assert.deepEqual(kept, ms.slice(-kept.length).map(m => m.content.slice(0, 2)));
});

test('a single huge message is truncated to fit, not dropped', () => {
  const out = fitMessages([sys, { role: 'user', content: 'q'.repeat(50000) }], opts);
  assert.equal(out.length, 2);
  assert.equal(out[1].role, 'user');
  assert.ok(out[1].content.length > 1000);
  assert.ok(estimateTokens(out.map(m => m.content).join('')) <= 1000);
});

test('sources are trimmed before user turns', () => {
  const user = { role: 'user', content: 'u'.repeat(1500) };
  const ms = [sys, { role: 'system', kind: 'sources', content: 's'.repeat(6000) }, user, { role: 'assistant', content: 'a'.repeat(500) }, { role: 'user', content: 'last' }];
  const out = fitMessages(ms, opts);
  assert.equal(out.length, 5, 'no turn dropped');
  const src = out.find(m => m.content.startsWith('s'));
  assert.ok(src.content.length < 6000 && src.content.length > 0);
  assert.equal(out.find(m => m.content.startsWith('u')).content, user.content);
  assert.ok(out.every(m => !('kind' in m)), 'marker not sent to the model');
  assert.ok(chars(out) <= 3500);
});

test('sources are dropped entirely when they cannot help', () => {
  const ms = [sys, { role: 'system', kind: 'sources', content: 's'.repeat(9000) }, { role: 'user', content: 'u'.repeat(3400) }];
  const out = fitMessages(ms, opts);
  assert.ok(!out.some(m => m.content.startsWith('s')));
  assert.ok(out.some(m => m.content.startsWith('u')));
});

// Project notes (kind: 'memory', app/project-memory.js) are a fixed slice: sources go first, then history, then notes.
const notes = { role: 'system', kind: 'memory', content: 'n'.repeat(1500) };

test('project notes: sources are trimmed before history, and history before notes', () => {
  const ms = [sys, notes, { role: 'system', kind: 'sources', content: 's'.repeat(3000) }];
  for (let i = 0; i < 6; i++) ms.push({ role: i % 2 ? 'assistant' : 'user', content: `t${i} ` + 'x'.repeat(400) });
  ms.push({ role: 'user', content: 'last' });
  const out = fitMessages(ms, opts);
  assert.deepEqual(out[0], sys);
  assert.equal(out[1].content, notes.content, 'the notes are kept whole, right after the system prompt');
  assert.ok(!out.some(m => m.content.startsWith('s')), 'the sources went first');
  assert.ok(out.length < ms.length - 1, 'then the oldest turns');
  assert.equal(out.at(-1).content, 'last');
  assert.ok(out.every(m => !('kind' in m)), 'marker not sent to the model');
  assert.ok(chars(out) <= 3500);
});

test('project notes are left out whole, only when the newest message alone needs the room', () => {
  const out = fitMessages([sys, notes, { role: 'user', content: 'old ' + 'o'.repeat(500) }, { role: 'user', content: 'q'.repeat(3000) }], opts);
  assert.ok(!out.some(m => m.content.startsWith('n')), 'no part of the notes is kept');
  assert.equal(out.length, 2);
  assert.equal(out[1].content, 'q'.repeat(3000), 'the newest message is not cut while the notes can go');
});

test('warm and unload send the right bodies and never throw', async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true }; };
  await warmTextModel({ fetch, url: 'http://o', model: 'm', numCtx: 8192, keepAlive: '30m' });
  await unloadTextModel({ fetch, url: 'http://o', model: 'm' });
  assert.equal(calls[0].url, 'http://o/api/generate');
  assert.equal(calls[0].body.model, 'm');
  assert.equal(calls[0].body.keep_alive, '30m');
  assert.equal(calls[0].body.options.num_ctx, 8192);
  assert.equal(calls[0].body.options.num_predict, 1);
  assert.equal(calls[1].body.keep_alive, 0);
  const boom = async () => { throw new Error('down'); };
  await warmTextModel({ fetch: boom, url: 'http://o', model: 'm' });
  await unloadTextModel({ fetch: boom, url: 'http://o', model: 'm' });
});

test('unload waits at most about 2 seconds', async () => {
  // A ref'd timer keeps the event loop alive while the fetch never answers (Node 22 would otherwise cancel the test).
  const hang = () => new Promise(() => { setTimeout(() => {}, 1000); });
  const t0 = Date.now();
  await unloadTextModel({ fetch: hang, url: 'http://o', model: 'm', waitMs: 50 });
  assert.ok(Date.now() - t0 < 1000);
});

test('a huge message keeps its head and its tail, the middle is cut', () => {
  const body = 'INSTRUCTIONS: do it.' + 'm'.repeat(50000) + 'QUESTION?';
  const out = fitMessages([sys, { role: 'user', content: body }], opts);
  const c = out[1].content;
  assert.ok(c.startsWith('INSTRUCTIONS:'));
  assert.ok(c.endsWith('QUESTION?'));
  assert.ok(c.includes('\n…\n'));
  assert.ok(estimateTokens(out.map(m => m.content).join('')) <= 1000);
  const head = c.indexOf('\n…\n');
  assert.ok(head > (c.length - 3) * 0.55 && head < (c.length - 3) * 0.65, 'head gets about 60%');
});

test('LOCALAI_NUM_CTX parser: integers 2048..131072 only', () => {
  const warn = () => { warn.n++; }; warn.n = 0;
  assert.equal(parseNumCtx(undefined, 8192, 'X', warn), 8192);
  assert.equal(parseNumCtx('4096', 8192, 'X', warn), 4096);
  assert.equal(parseNumCtx('2048', 8192, 'X', warn), 2048);
  assert.equal(parseNumCtx('131072', 8192, 'X', warn), 131072);
  assert.equal(warn.n, 0);
  for (const bad of ['2047', '131073', 'abc', 'Infinity', '8192.5', '-1', '0', '']) assert.equal(parseNumCtx(bad, 8192, 'X', warn), 8192, bad);
  assert.equal(warn.n, 7, 'warns for each bad value except empty');
});

test('LOCALAI_KEEP_ALIVE parser: durations, -1 and 0 only', () => {
  const warn = () => { warn.n++; }; warn.n = 0;
  assert.equal(parseKeepAlive(undefined, warn), '30m');
  for (const ok of ['30m', '1h', '90s', '1.5h', '5m']) assert.equal(parseKeepAlive(ok, warn), ok);
  assert.equal(parseKeepAlive('-1', warn), -1);
  assert.equal(parseKeepAlive('0', warn), 0);
  assert.equal(warn.n, 0);
  for (const bad of ['forever', '30', '5 m', '-5m', '1d', 'm']) assert.equal(parseKeepAlive(bad, warn), '30m', bad);
  assert.equal(warn.n, 6);
});

// The stack is built from deploy/stack/compose.yml and stack.env, so a setting the appliance reads only takes effect on
// the host if compose passes it. Without this line an operator's LOCALAI_KEEP_ALIVE never reached the container.
test('LOCALAI_KEEP_ALIVE reaches the appliance from stack.env: 30m unless the operator sets one', () => {
  const fs = require('node:fs'), path = require('node:path');
  const stack = (name) => fs.readFileSync(path.resolve(__dirname, '../deploy/stack', name), 'utf8');
  const compose = stack('compose.yml');
  const appliance = /\n {2}appliance:\n([\s\S]*?)\n {2}[a-z0-9-]+:\n/.exec(compose)[1];
  const line = /^ {6}LOCALAI_KEEP_ALIVE: (.+)$/m.exec(appliance);
  assert.ok(line, 'compose passes LOCALAI_KEEP_ALIVE to the appliance');
  // Compose's own rule for ${NAME:-default}: the default when the name is unset or empty.
  const render = (env) => line[1].replace(/\$\{([A-Z_]+):-([^}]*)\}/g, (_, name, fallback) => env[name] || fallback);
  const warn = () => { warn.n++; }; warn.n = 0;
  assert.equal(parseKeepAlive(render({}), warn), '30m', 'no line in stack.env');
  assert.equal(parseKeepAlive(render({ LOCALAI_KEEP_ALIVE: '' }), warn), '30m', 'an empty line in stack.env');
  assert.equal(parseKeepAlive(render({ LOCALAI_KEEP_ALIVE: '2m' }), warn), '2m', 'the operator\'s value');
  assert.equal(parseKeepAlive('', warn), '30m', 'an empty value in the container');
  assert.equal(warn.n, 0);
  assert.match(stack('stack.env.example'), /^LOCALAI_KEEP_ALIVE=$/m, 'named in the example, empty for the default');
  const exporter = stack('Export-LocalAI-StackEnv.ps1');
  assert.match(exporter, /LOCALAI_KEEP_ALIVE = \$app\['LOCALAI_KEEP_ALIVE'\]/, 'an export keeps the running value');
  assert.match(exporter, /-notin [^}]*'LOCALAI_KEEP_ALIVE'/, 'optional in the export: unset means the default');
  // Shared mode is untouched: off unless the operator says on.
  assert.match(appliance, /^ {6}LOCALAI_GPU_EXCLUSIVE: \$\{LOCALAI_GPU_EXCLUSIVE:-off\}$/m);
});
});

// ==== text-repair.test.cjs ====
_describe("text-repair.test.cjs", () => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { repairText } = require('../app/text-repair.js');

// Encode as UTF-8, decode as Windows-1252 (with C1 bytes kept as-is), like Windows PowerShell does.
const CP1252 = { 0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030, 0x8A: 0x0160, 0x8B: 0x2039, 0x8C: 0x0152, 0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201C, 0x94: 0x201D, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A, 0x9C: 0x0153, 0x9E: 0x017E, 0x9F: 0x0178 };
const garble = s => [...Buffer.from(s, 'utf8')].map(b => String.fromCodePoint(CP1252[b] || b)).join('');

test('repairs text garbled once, twice and three times', () => {
  for (const original of ['512 × 512 generated image', 'strengths — critical bugs', 'Here’s a plan…', 'Next → done']) {
    assert.equal(repairText(garble(original)), original);
    assert.equal(repairText(garble(garble(original))), original);
    assert.equal(repairText(garble(garble(garble(original)))), original);
  }
});

test('repairs the rows found on the appliance', () => {
  assert.equal(repairText('512 ÃƒÆ’Ã¢â‚¬â€\u009d 512 generated image'), '512 × 512 generated image');
  assert.equal(repairText('closer to a defensÃƒÂ¢Ã¢â€šÂ¬Ã‚Â¦'), 'closer to a defens…');
});

test('leaves correct text alone', () => {
  for (const s of ['café naïve résumé', 'Größe', '日本語 and emoji 🎉', '512 × 512', 'plain ascii', 'Ä Ö Ü ß', '—', '']) assert.equal(repairText(s), s);
  assert.equal(repairText(null), null);
  assert.equal(repairText(42), 42);
});

test('repairs only the broken part of mixed text', () => {
  assert.equal(repairText(`café ${garble('— ok')} 🎉`), 'café — ok 🎉');
});

// Old image-run summaries put the count before the size ("1 704 × 1024 image …"), so the count reads as a width.
test('rewrites old image-run summaries so the count no longer reads as a width', () => {
  const { repairImageSummary } = require('../app/text-repair.js');
  assert.equal(repairImageSummary('1 704 × 1024 image edited with Quality (X)'), '704 × 1024 image, edited with Quality (X)');
  assert.equal(repairImageSummary('1 512 × 512 image made with Fast'), '512 × 512 image, made with Fast');
  assert.equal(repairImageSummary('3 1024 × 680 images edited with Quality (X)'), '3 images, 1024 × 680, edited with Quality (X)');
  assert.equal(repairImageSummary('2 512 × 512 images made with Fast · seed 7'), '2 images, 512 × 512, made with Fast · seed 7');
  // Nothing after the size: no dangling comma.
  assert.equal(repairImageSummary('1 704 × 1024 image'), '704 × 1024 image');
  assert.equal(repairImageSummary('4 512 × 512 images'), '4 images, 512 × 512');
});

test('leaves modern and unrelated summaries alone', () => {
  const { repairImageSummary } = require('../app/text-repair.js');
  for (const s of ['Image edited with Quality (X) · 704 × 1024', '3 images made with Fast · 512 × 512', '704 × 1024 image, edited with Quality (X)',
    '12 imagery notes', 'An idée', '', '1 704 × 1024 imagery']) assert.equal(repairImageSummary(s), s);
  assert.equal(repairImageSummary(null), null);
  assert.equal(repairImageSummary(42), 42);
});
});
