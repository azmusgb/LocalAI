'use strict';

// ==== model-coordinator.test.cjs ====
(() => {
// The coordinator's runner (app/model-coordinator.js): with cloud off no cloud request is ever made; what goes out is
// redacted; failures fall through to this PC; the Activity log says where work went, never what it said.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const modelRouter = require('../app/model-router');
const { createCoordinator, redact, secretish, cloudSafePath } = require('../app/model-coordinator');

function setup({ cloud = true, answer = () => ({ content: 'From the cloud' }), keys = { groq: true, cerebras: true }, env = {} } = {}) {
  const calls = [], activity = [];
  const cloudModels = {
    keys: () => keys, parked: () => ({}),
    chat: async (req) => { calls.push(req); const a = answer(req); if (a instanceof Error) throw a; return { ...a, provider: req.provider, model: req.model }; },
  };
  const c = createCoordinator({ modelRouter, cloudModels, routingSetting: () => ({ cloud }), recordActivity: (...a) => activity.push(a), env, localModel: 'local-model' });
  return { c, calls, activity };
}
const msgs = [{ role: 'user', content: 'Plan a change to the Models page' }];

test('cloud off: the route is this PC and run() makes no cloud request at all', async () => {
  const { c, calls } = setup({ cloud: false });
  const r = c.route({ kind: 'plan', text: 'Plan a change to the Models page' });
  assert.deepEqual(r.order.map(x => x.provider), ['ollama']);
  assert.equal(await c.run(r, msgs, { kind: 'plan' }), null);
  assert.equal(calls.length, 0);
});

test('cloud on: the first cloud model answers, and says where it ran', async () => {
  const { c, calls, activity } = setup();
  const r = c.route({ kind: 'plan', text: 'Plan a change to the Models page' });
  const out = await c.run(r, msgs, { kind: 'plan' });
  assert.equal(out.content, 'From the cloud');
  assert.deepEqual([out.used.provider, out.used.model, out.used.class], ['groq', 'openai/gpt-oss-120b', 'shareable']);
  assert.equal(calls.length, 1);
  // One Activity line per cloud call: provider, model, kind and size, never the text.
  const sent = activity.find(a => a[1] === 'Sent to a cloud model');
  assert.ok(sent, JSON.stringify(activity));
  assert.equal(sent[3].provider, 'groq'); assert.equal(sent[3].kind, 'plan'); assert.ok(sent[3].chars > 0);
  assert.ok(!JSON.stringify(activity).includes('Models page'));
});

test('a failing cloud model falls through to the next, then to null (this PC)', async () => {
  let n = 0;
  const { c, calls } = setup({ answer: () => (n++ === 0 ? new Error('Groq: HTTP 503') : { content: 'Cerebras answer' }) });
  const out = await c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan' });
  assert.equal(out.used.provider, 'cerebras');
  const { c: c2 } = setup({ answer: () => new Error('down') });
  assert.equal(await c2.run(c2.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan' }), null);
  assert.equal(calls.length, 2);
});

test('private work never reaches the cloud, even when run() is called', async () => {
  const { c, calls } = setup();
  for (const req of [{ text: 'my insulin dose' }, { text: 'x', stay: 'Your workspace files stay on this PC' }, { text: 'x', keepLocal: true }]) {
    const r = c.route({ kind: 'plan', ...req });
    assert.equal(r.class, 'private');
    assert.equal(await c.run(r, msgs, { kind: 'plan' }), null);
  }
  assert.equal(calls.length, 0);
});

test('what goes out is redacted: keys, secret env values, bearer tokens, absolute paths, private addresses, emails', async () => {
  const env = { LOCALAI_GROQ_API_KEY: 'gsk_live_abcdefghijk', SOME_TOKEN: 'tok-0123456789', PATH: '/usr/bin' };
  const { c, calls } = setup({ env });
  const text = 'key gsk_live_abcdefghijk and tok-0123456789, Authorization: Bearer abc.def.ghi, ghp_ABCDEFGHIJKLMNOP1234, '
    + 'file C:\\LocalAI\\stack\\stack.env and /Users/bill/secret.txt and /data/runs.db, host 10.0.0.81, 192.168.1.5, 100.101.102.103, me@example.com; keep app/public/ui.js';
  await c.run(c.route({ kind: 'plan', text: 'plan it' }), [{ role: 'user', content: text }], { kind: 'plan' });
  const out = calls[0].messages[0].content;
  for (const bad of ['gsk_live', 'tok-0123', 'abc.def', 'ghp_', 'C:\\LocalAI', '/Users/bill', '/data/runs', '10.0.0.81', '192.168', '100.101', 'me@example']) assert.ok(!out.includes(bad), `${bad} in ${out}`);
  assert.ok(out.includes('app/public/ui.js'), 'repo-relative paths stay');
  assert.equal(redact('plain words stay'), 'plain words stay');
});

test('redaction covers segmented integration keys without treating ordinary names as keys', () => {
  const env = { DEVICE_CONTROL_KEY: 'fixture-device-value', key_rotation: 'fixture-rotation-value', KEYBOARD_LAYOUT: 'fixture-layout' };
  assert.equal(redact('fixture-device-value fixture-rotation-value fixture-layout', env), '[secret] [secret] fixture-layout');
});

test('redaction gives a longer value priority across configured and file-backed secrets', () => {
  const env = { SERVICE_ENCRYPTION_KEY: 'fixture-key-long', SERVICE_TOKEN: 'fixture-prefix' };
  const extra = ['fixture-key', 'fixture-prefix-long'];
  assert.equal(redact('fixture-key-long fixture-prefix-long fixture-key fixture-prefix', env, extra), '[secret] [secret] [secret] [secret]');
});

test('secretish: asking about Local AI\'s own keys, tokens, passwords or config', () => {
  for (const t of ['Rotate the Groq API key', 'show me stack.env', 'change the admin password', 'where is the approval key', 'print the environment variables', 'update the TLS certificate', 'what tokens does the display use'])
    assert.ok(secretish(t), t);
  for (const t of ['Make the Models page clearer', 'Add a Retry button to failed runs', 'Compare PETG and ASA'])
    assert.ok(!secretish(t), t);
});

test('cloudSafePath: secret-looking files never go out', () => {
  for (const p of ['.env', 'deploy/stack/stack.env', 'stack.env.example', 'certs/localai-ca.crt', 'keys/server.key', 'id_rsa', 'config/secrets.json', 'tokens.txt', 'approval-key.txt', 'credentials.yml', 'a/b/private.pem'])
    assert.equal(cloudSafePath(p), false, p);
  for (const p of ['app/public/ui.js', 'app/server/chat.js', 'docs/USER-GUIDE.md', 'app/route-keys.js'])
    assert.equal(cloudSafePath(p), true, p);
});

test('local(): the record for an answer from this PC', () => {
  const { c } = setup({ cloud: false });
  const r = c.route({ kind: 'plan', text: 'x' });
  assert.deepEqual(c.local(r, 'qwen'), { provider: 'ollama', model: 'qwen', class: r.class, why: r.why });
});

// Review of #402: more redaction; the Activity line comes before the send and a logging failure never resends.
test('redaction also covers home paths, UNC shares, home.arpa and tailnet names, IPv6 local addresses and extra secrets', () => {
  const out = redact('see ~/notes/plan.md and \\\\nas\\share\\x.txt, pihub.home.arpa, mac.tail1234.ts.net, fd12:3456:789a::1, fe80::1 and approval-value-xyz', { }, ['approval-value-xyz']);
  for (const bad of ['~/notes', 'nas\\share', 'pihub.home.arpa', 'tail1234.ts.net', 'fd12:3456', 'fe80::1', 'approval-value-xyz']) assert.ok(!out.includes(bad), `${bad} in ${out}`);
});

test('the Activity line is written before each cloud call, failures included; a logging error never sends to the next provider', async () => {
  const { c, calls, activity } = setup({ answer: () => new Error('Groq: timed out') });
  await c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan' });
  assert.equal(activity.filter(a => a[1] === 'Sent to a cloud model').length, 2);
  const calls2 = [];
  const cloudModels = { keys: () => ({ groq: true, cerebras: true }), parked: () => ({}), chat: async req => { calls2.push(req); return { content: 'ok' }; } };
  const c2 = createCoordinator({ modelRouter, cloudModels, routingSetting: () => ({ cloud: true }), recordActivity: () => { throw new Error('log full'); }, env: {} });
  const out = await c2.run(c2.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan' });
  assert.equal(out.used.provider, 'groq');
  assert.equal(calls2.length, 1);
  void calls;
});

// A route records what happened, not only what was planned: the model that answered, why when that differs from the
// plan, and a bounded list of what was tried (provider, model, outcome, ms; never the text or a key).
const timedOut = () => Object.assign(new Error('Groq: timed out'), { outcome: 'timeout' });
const busy = () => Object.assign(new Error('Cerebras: rate limit reached, resting until 3:00:00 PM'), { outcome: 'rate_limited' });
const checkAttempt = (a, provider, outcome) => {
  assert.deepEqual(Object.keys(a).sort(), ['model', 'ms', 'outcome', 'provider']);
  assert.equal(a.provider, provider); assert.equal(a.outcome, outcome);
  assert.ok(Number.isFinite(a.ms) && a.ms >= 0, String(a.ms));
};

test('attempts: the cloud answers first try; the route keeps the plan\'s why and lists one answered attempt', async () => {
  const { c } = setup();
  const r = c.route({ kind: 'plan', text: 'x' }), tried = [];
  const out = await c.run(r, msgs, { kind: 'plan', attempts: tried });
  assert.equal(out.used.why, r.why);
  assert.equal(out.used.attempts.length, 1);
  checkAttempt(out.used.attempts[0], 'groq', 'answered');
  assert.equal(out.used.attempts[0].model, 'openai/gpt-oss-120b');
  assert.deepEqual(tried, out.used.attempts);
});

test('attempts: the first cloud model times out, the second answers, and the why says so', async () => {
  let n = 0;
  const { c } = setup({ answer: () => (n++ === 0 ? timedOut() : { content: 'Cerebras answer' }) });
  const out = await c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan' });
  assert.equal(out.used.provider, 'cerebras');
  assert.equal(out.used.why, 'Groq timed out, so Cerebras answered');
  checkAttempt(out.used.attempts[0], 'groq', 'timeout');
  checkAttempt(out.used.attempts[1], 'cerebras', 'answered');
});

test('attempts: every cloud model fails, this PC answers, and the route says what was tried', async () => {
  let n = 0;
  const { c } = setup({ answer: () => (n++ === 0 ? timedOut() : busy()) });
  const r = c.route({ kind: 'research', text: 'Compare PETG and ASA' }), tried = [];
  assert.equal(await c.run(r, msgs, { kind: 'research', attempts: tried }), null);
  const used = c.local(r, 'local-model', tried);
  assert.deepEqual([used.provider, used.model, used.class], ['ollama', 'local-model', 'shareable']);
  assert.equal(used.why, "Cloud models didn't answer (Groq: timed out; Cerebras: busy), so this PC answered");
  assert.equal(used.attempts.length, 2);
  checkAttempt(used.attempts[0], 'groq', 'timeout');
  checkAttempt(used.attempts[1], 'cerebras', 'rate_limited');
  assert.ok(!JSON.stringify(used).includes('Models page'), 'no prompt text');
});

test('attempts: an error without an outcome is classified from its words; an empty answer is an error', async () => {
  const words = [new Error('Groq: timed out'), new Error('Cerebras: HTTP 503')];
  const { c } = setup({ answer: () => words.shift() });
  const tried = [];
  await c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan', attempts: tried });
  assert.deepEqual(tried.map(a => a.outcome), ['timeout', 'error']);
  const { c: c2 } = setup({ answer: () => ({ content: '' }) });
  const tried2 = [];
  assert.equal(await c2.run(c2.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan', attempts: tried2 }), null);
  assert.deepEqual(tried2.map(a => a.outcome), ['error', 'error']);
  assert.match(c2.local(c2.route({ kind: 'plan', text: 'x' }), 'q', tried2).why, /Groq: failed; Cerebras: failed/);
});

test('attempts: a local-only plan tries nothing and records the route exactly as before', async () => {
  const { c, calls } = setup({ cloud: false });
  const r = c.route({ kind: 'plan', text: 'x' }), tried = [];
  assert.equal(await c.run(r, msgs, { kind: 'plan', attempts: tried }), null);
  assert.deepEqual(tried, []);
  assert.deepEqual(c.local(r, 'qwen', tried), { provider: 'ollama', model: 'qwen', class: r.class, why: r.why });
  assert.equal(calls.length, 0);
});

test('attempts: the list is capped', () => {
  const { c } = setup();
  const r = c.route({ kind: 'plan', text: 'x' });
  const many = Array.from({ length: 9 }, () => ({ provider: 'groq', model: 'm', outcome: 'timeout', ms: 1 }));
  assert.equal(c.local(r, 'q', many).attempts.length, 5);
});

// Stop, or a caller that goes away: run() passes its signal to each cloud call, and an abort ends it there: no next
// cloud model, no fall-through to this PC.
test('an abort during a cloud call ends run() with the reason and tries nothing else', async () => {
  const calls = [];
  const cloudModels = {
    keys: () => ({ groq: true, cerebras: true }), parked: () => ({}),
    chat: req => { calls.push(req); return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal.reason), { once: true })); },
  };
  const c = createCoordinator({ modelRouter, cloudModels, routingSetting: () => ({ cloud: true }), env: {} });
  const ac = new AbortController(), reason = new Error('Cancelled by user');
  const ran = c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan', signal: ac.signal });
  await new Promise(r => setTimeout(r, 20));
  ac.abort(reason);
  const outcome = await Promise.race([ran.then(() => 'returned', e => e), new Promise(r => setTimeout(() => r('still waiting'), 500))]);
  assert.equal(outcome, reason);
  assert.equal(calls.length, 1, 'the next cloud model is not asked');
  assert.ok(calls[0].signal, 'the call got the signal');
  await assert.rejects(c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan', signal: ac.signal }), e => e === reason);
  assert.equal(calls.length, 1, 'an already-aborted run asks no one');
});

// A Stop is never listed as a failed cloud try: the route a run records names only what the cloud did.
test('attempts: a Stop during a cloud call is not recorded; the try before it still is', async () => {
  let n = 0;
  const cloudModels = {
    keys: () => ({ groq: true, cerebras: true }), parked: () => ({}),
    chat: req => (n++ === 0
      ? Promise.reject(Object.assign(new Error('Groq: timed out'), { outcome: 'timeout' }))
      : new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(req.signal.reason), { once: true }))),
  };
  const c = createCoordinator({ modelRouter, cloudModels, routingSetting: () => ({ cloud: true }), env: {} });
  const ac = new AbortController(), tried = [];
  const ran = c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan', signal: ac.signal, attempts: tried });
  await new Promise(r => setTimeout(r, 20));
  ac.abort(new Error('Cancelled by user'));
  await assert.rejects(ran, /Cancelled by user/);
  assert.deepEqual(tried.map(a => [a.provider, a.outcome]), [['groq', 'timeout']], 'only the timeout, not the Stop');
  const before = new AbortController(); before.abort(new Error('Client disconnected'));
  const none = [];
  await assert.rejects(c.run(c.route({ kind: 'plan', text: 'x' }), msgs, { kind: 'plan', signal: before.signal, attempts: none }), /Client disconnected/);
  assert.deepEqual(none, []);
});
})();

// ==== model-pulls.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const { createModelPulls, validModelName } = require('../app/model-pulls.js');

const ndjson = (lines, { split = false } = {}) => {
  const text = lines.map(l => JSON.stringify(l)).join('\n') + '\n';
  // Split mid-line to prove partial chunks are reassembled.
  const parts = split ? [text.slice(0, 17), text.slice(17, 60), text.slice(60)] : [text];
  return new Response(new ReadableStream({ start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); } }));
};
const settle = () => new Promise(r => setTimeout(r, 20));

test('model names are validated', () => {
  for (const ok of ['qwen3:4b-instruct', 'llama3.2', 'library/gemma3:4b', 'hf.co/user/model:Q4_K_M']) assert.equal(validModelName(ok), ok);
  for (const bad of ['', ' ', '../etc', 'a b', 'x;rm -rf', ':tag', 'a'.repeat(121)]) assert.equal(validModelName(bad), null);
});

test('a download reports summed layer progress and finishes on success', async () => {
  const calls = [];
  let finished = null;
  const pulls = createModelPulls({ baseUrl: 'http://o', onFinish: p => { finished = p }, fetchImpl: async (url, opt) => { calls.push([url, JSON.parse(opt.body)]); return ndjson([
    { status: 'pulling manifest' },
    { status: 'pulling a', digest: 'a', total: 100, completed: 40 },
    { status: 'pulling b', digest: 'b', total: 50, completed: 50 },
    { status: 'pulling a', digest: 'a', total: 100, completed: 100 },
    { status: 'success' }], { split: true }) } });
  assert.equal(pulls.start('qwen3:4b').state, 'running');
  await settle();
  const [p] = pulls.list();
  assert.deepEqual([p.state, p.completed, p.total], ['done', 150, 150]);
  assert.equal(calls[0][0], 'http://o/api/pull');
  assert.equal(calls[0][1].model, 'qwen3:4b');
  assert.equal(finished.state, 'done');
});

test('an Ollama error or a cut-off stream marks the download failed', async () => {
  const errored = createModelPulls({ baseUrl: 'http://o', fetchImpl: async () => ndjson([{ status: 'pulling manifest' }, { error: 'pull model manifest: file does not exist' }]) });
  errored.start('nope:1b'); await settle();
  assert.deepEqual([errored.list()[0].state, errored.list()[0].error], ['failed', 'pull model manifest: file does not exist']);
  const cut = createModelPulls({ baseUrl: 'http://o', fetchImpl: async () => ndjson([{ status: 'pulling a', digest: 'a', total: 9, completed: 3 }]) });
  cut.start('x:1b'); await settle();
  assert.equal(cut.list()[0].state, 'failed');
});

test('starting the same model twice reuses the running download; cancel stops it', async () => {
  let calls = 0, abortedWith = null;
  const pulls = createModelPulls({ baseUrl: 'http://o', fetchImpl: (url, opt) => { calls++; return new Promise((_, reject) => opt.signal.addEventListener('abort', () => { abortedWith = 'abort'; reject(new Error('aborted')) })) } });
  pulls.start('m:1'); pulls.start('m:1');
  assert.equal(calls, 1);
  assert.equal(pulls.cancel('m:1').state, 'cancelled');
  await settle();
  assert.equal(abortedWith, 'abort');
  assert.equal(pulls.list()[0].state, 'cancelled');
  assert.throws(() => pulls.cancel('m:1'), /No download/);
});

test('remove refuses protected and running models and maps Ollama answers', async () => {
  const seen = [];
  const pulls = createModelPulls({ baseUrl: 'http://o', protectedModels: () => ['main:4b'], fetchImpl: async (url, opt) => { seen.push([url, opt.method, JSON.parse(opt.body).model]); return new Response('', { status: JSON.parse(opt.body).model === 'gone:1' ? 404 : 200 }) } });
  await assert.rejects(pulls.remove('main:4b'), e => e.status === 409);
  await assert.rejects(pulls.remove('bad name'), e => e.status === 400);
  await assert.rejects(pulls.remove('gone:1'), e => e.status === 404);
  assert.deepEqual(await pulls.remove('old:1'), { name: 'old:1', removed: true });
  assert.deepEqual(seen.at(-1), ['http://o/api/delete', 'DELETE', 'old:1']);
});

test('a local context variant is made from its library model when the variant is not in the library', async () => {
  const calls = [];
  const pulls = createModelPulls({ baseUrl: 'http://o', fetchImpl: async (url, opt) => {
    const body = JSON.parse(opt.body); calls.push([url.replace('http://o', ''), body.model, body.from, body.parameters?.num_ctx]);
    if (url.endsWith('/api/create')) return new Response('{"status":"success"}');
    if (body.model === 'qwen3:4b-instruct-32k') return ndjson([{ status: 'pulling manifest' }, { error: 'pull model manifest: file does not exist' }]);
    return ndjson([{ status: 'pulling a', digest: 'a', total: 10, completed: 10 }, { status: 'success' }]);
  } });
  pulls.start('qwen3:4b-instruct-32k'); await settle();
  assert.deepEqual(calls, [['/api/pull', 'qwen3:4b-instruct-32k', undefined, undefined], ['/api/pull', 'qwen3:4b-instruct', undefined, undefined], ['/api/create', 'qwen3:4b-instruct-32k', 'qwen3:4b-instruct', 32768]]);
  assert.equal(pulls.list()[0].state, 'done');
});

test('other pull errors are not retried as a variant', async () => {
  let calls = 0;
  const pulls = createModelPulls({ baseUrl: 'http://o', fetchImpl: async () => { calls++; return ndjson([{ error: 'disk full' }]) } });
  pulls.start('qwen3:4b-instruct-32k'); await settle();
  assert.deepEqual([calls, pulls.list()[0].error], [1, 'disk full']);
});
})();

// ==== model-router.test.cjs ====
(() => {
// The model coordinator (docs/superpowers/specs/2026-10-26-model-coordinator-design.md): local by default; free US
// cloud models (Groq, Cerebras) only for work that isn't private, only when the owner has switched cloud on.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const R = require('../app/model-router');

const KEYS = { groq: true, cerebras: true };
const base = { kind: 'research', text: 'What changed in Bambu X2D firmware 1.2?', cloud: true, keys: KEYS, localModel: 'qwen3:4b-instruct-32k' };
const providers = r => r.order.map(c => c.provider);

test('shareable research with cloud on: Groq, then Cerebras, then this PC', () => {
  const r = R.route(base);
  assert.equal(r.class, 'shareable');
  assert.deepEqual(providers(r), ['groq', 'cerebras', 'ollama']);
  assert.equal(r.order.at(-1).model, 'qwen3:4b-instruct-32k');
  assert.equal(r.order[0].model, 'openai/gpt-oss-120b');
});

test('code goes to the cloud coder first', () => {
  assert.equal(R.route({ ...base, kind: 'code' }).order[0].model, 'openai/gpt-oss-120b');
});

test('cloud off: everything on this PC', () => {
  assert.deepEqual(providers(R.route({ ...base, cloud: false })), ['ollama']);
});

test('plain chat stays on this PC unless "Use a bigger model"', () => {
  assert.deepEqual(providers(R.route({ ...base, kind: 'chat' })), ['ollama']);
  assert.deepEqual(providers(R.route({ ...base, kind: 'chat', bigger: true })), ['groq', 'cerebras', 'ollama']);
});

test('quick jobs and mission steps are always local', () => {
  for (const kind of ['quick', 'mission', 'anything-else']) assert.deepEqual(providers(R.route({ ...base, kind, bigger: true })), ['ollama'], kind);
});

test('private requests never get a cloud model', () => {
  const privates = [
    { voice: true }, { house: true }, { attachments: 1 }, { keepLocal: true },
    { text: 'What dose of ibuprofen with my blood pressure medication?' },
    { text: 'Summarise my therapy notes from last week' },
    { text: 'My bank account number is 12345678, check this statement' },
  ];
  for (const p of privates) {
    for (const kind of ['chat', 'research', 'plan', 'code']) {
      const r = R.route({ ...base, ...p, kind, bigger: true });
      assert.equal(r.class, 'private', JSON.stringify(p));
      assert.deepEqual(providers(r), ['ollama'], JSON.stringify(p) + kind);
      assert.ok(r.why, 'says why');
    }
  }
});

// Amendment A28 D5: a prompt that carries journal entries (Past work) is private whatever else is asked for.
test('journal text never gets a cloud model, with "Use a bigger model" on and cloud switched on', () => {
  assert.deepEqual(providers(R.route({ ...base, kind: 'chat', bigger: true })), ['groq', 'cerebras', 'ollama'], 'without the journal, this request would go out');
  for (const kind of ['chat', 'research', 'plan', 'code']) {
    const r = R.route({ ...base, kind, journal: true, bigger: true, text: 'Compare PETG and ASA for outdoor parts' });
    assert.equal(r.class, 'private', kind);
    assert.deepEqual(r.order, [{ provider: 'ollama', model: base.localModel }], kind);
    assert.equal(r.why, 'Your past work stays on this PC');
    assert.equal(R.stickyPrivate(r), true, 'and so does the rest of that conversation');
  }
});

test('a provider without a key, or parked after a rate limit, is skipped', () => {
  assert.deepEqual(providers(R.route({ ...base, keys: { cerebras: true } })), ['cerebras', 'ollama']);
  assert.deepEqual(providers(R.route({ ...base, parked: { groq: Date.now() + 60000 } })), ['cerebras', 'ollama']);
  assert.deepEqual(providers(R.route({ ...base, parked: { groq: Date.now() - 1 } })), ['groq', 'cerebras', 'ollama']);
  assert.deepEqual(providers(R.route({ ...base, keys: {} })), ['ollama']);
});

test('a model the owner picked by hand is used as it is, on this PC', () => {
  const r = R.route({ ...base, model: 'gemma3:4b' });
  assert.deepEqual(r.order, [{ provider: 'ollama', model: 'gemma3:4b' }]);
  assert.equal(r.why, 'You picked this model');
  assert.equal(R.stickyPrivate(r), false);
});

test('a picked model keeps a reason from the request, so it stays sticky for the conversation', () => {
  for (const [extra, why] of [
    [{ stay: 'Project notes stay on this PC' }, 'Project notes stay on this PC'],
    [{ voice: true }, 'Voice and Siri stay on this PC'],
    [{ attachments: true }, 'Files and photos stay on this PC'],
    [{ text: 'what dose of insulin' }, 'It looks personal (health, money, legal, family or identity)'],
  ]) {
    const r = R.route({ ...base, model: 'gemma3:4b', ...extra });
    assert.deepEqual(r.order, [{ provider: 'ollama', model: 'gemma3:4b' }]);
    assert.equal(r.why, why);
    assert.equal(R.stickyPrivate(r), true, why);
  }
});

test('model names can be changed without code', () => {
  const r = R.route({ ...base, env: { LOCALAI_GROQ_REASONER: 'llama-4-scout', LOCALAI_CEREBRAS_REASONER: 'qwen-3-32b' } });
  assert.deepEqual(r.order.slice(0, 2).map(c => c.model), ['llama-4-scout', 'qwen-3-32b']);
});

test('the routing table names each kind and where it may run', () => {
  const t = R.table();
  assert.ok(t.find(x => x.kind === 'research' && x.cloud) && t.find(x => x.kind === 'quick' && !x.cloud));
});

// Steps 2 and 3: a caller's own reason to stay here; the Models page's words; "Answered by".
test('stay: a caller\'s reason keeps the work on this PC, with that reason', () => {
  for (const kind of ['research', 'plan', 'code']) {
    const r = R.route({ ...base, kind, stay: 'Your workspace files stay on this PC' });
    assert.deepEqual(providers(r), ['ollama']);
    assert.equal(r.class, 'private');
    assert.equal(r.why, 'Your workspace files stay on this PC');
  }
});

test('every routing table row says where that work runs, in plain words', () => {
  for (const row of R.table()) assert.ok(typeof row.where === 'string' && row.where.length > 10, row.kind);
  assert.match(R.table().find(x => x.kind === 'quick').where, /this PC/);
});

test('label: "Answered by <Model> · <Provider>" or "Answered on this PC"', () => {
  assert.equal(R.label({ provider: 'groq', model: 'llama-3.3-70b-versatile' }), 'Answered by Llama 3.3 70B · Groq');
  assert.equal(R.label({ provider: 'cerebras', model: 'llama-3.3-70b' }), 'Answered by Llama 3.3 70B · Cerebras');
  assert.equal(R.label({ provider: 'groq', model: 'openai/gpt-oss-120b' }), 'Answered by GPT-OSS 120B · Groq');
  assert.equal(R.label({ provider: 'groq', model: 'llama-4-scout' }), 'Answered by llama-4-scout · Groq');
  assert.equal(R.label({ provider: 'ollama', model: 'qwen3:4b' }), 'Answered on this PC');
  assert.equal(R.label(null), '');
  assert.equal(R.label({ provider: 'evil', model: 'x' }), '');
});

// Review of #402: a private reason that belongs to the request (not to its kind) holds for the rest of the conversation.
test('stickyPrivate: request reasons stick to a conversation, kind defaults and a picked model do not', () => {
  for (const p of [{ voice: true }, { house: true }, { attachments: 1 }, { keepLocal: true }, { text: 'my insulin dose' }, { stay: 'Requests with their own instructions stay on this PC' }])
    assert.equal(R.stickyPrivate(R.route({ ...base, kind: 'chat', bigger: true, ...p })), true, JSON.stringify(p));
  for (const r of [R.route({ ...base, kind: 'chat' }), R.route({ ...base, kind: 'quick' }), R.route({ ...base, model: 'gemma3:4b' }), R.route({ ...base, cloud: false }), R.route(base)])
    assert.equal(R.stickyPrivate(r), false, r.why);
  // Runs recorded before `sticky` existed (#398) are judged by their reason.
  assert.equal(R.stickyPrivate({ class: 'private', why: 'Voice and Siri stay on this PC' }), true);
  assert.equal(R.stickyPrivate({ class: 'private', why: 'Ask stays on this PC unless you choose a bigger model' }), false);
  assert.equal(R.stickyPrivate(null), false);
});

// Owner carry-forward: the personal words missed common health, money, legal, family and identity words, so a request
// like "refinance my mortgage" could go out. Each prompt below must stay on this PC with the personal reason, in every
// kind that could otherwise reach a cloud model.
const PERSONAL_WHY = 'It looks personal (health, money, legal, family or identity)';
const NEW_PERSONAL = [
  // Money
  'Should I refinance the loan on my car?', 'Compare my mortgage offers', 'How fast can I pay off this debt?',
  'Pay down my debts first or save?', 'Is my car insurance too high?', 'When can I draw my pension?', 'I have credit card debt to clear',
  'Move my 401k to a new job', 'How much is in my 401(k) after the match?', 'Roth IRA or traditional for me?',
  'My paycheck was short this week', 'Read my pay stub and check the deductions', 'Why did my credit score drop?',
  'Dispute an error on my credit report', 'Here is my IBAN for the transfer', 'I forgot my PIN code',
  'Change my PIN for the debit card',
  'Help me fill in my W-2', 'When will my tax refund arrive?', 'Should I file for bankruptcy?',
  // Health
  'Recovery time after knee surgery', 'My dad has cancer, what questions should we ask?', 'Is this a peanut allergy?',
  'My allergies are bad this spring', 'Which medications can I take together?', 'A rash on my arm that itches',
  'Sharp pain in my lower back', 'Best painkillers for a migraine', 'Ankle injury from running, what now?',
  'Is a fever of 101 dangerous?', 'Managing type 2 diabetes with diet', 'My asthma inhaler is running out',
  'Is my cholesterol too high?', 'When is my next vaccine due?', 'Signs of an infection after a cut',
  'Book a dentist for next week', 'I had a panic attack at work', 'Living with ADHD as an adult',
  // Legal
  'Do I need a lawyer for this?', 'Find an attorney near me', 'Should I file a lawsuit against them?',
  'We are getting a divorce', 'Shared custody schedule for two kids', 'Update my will after the move',
  'Write a living will', 'Last will and testament template for me', 'Start my estate plan',
  'How long does probate take?', 'My court date is next Tuesday', 'Get a restraining order',
  // Identity and family
  "Renew my driver's license", 'Renew my drivers license online', 'Copy of my birth certificate',
  'What is my date of birth on file?', 'Send it to my home address', 'Gift ideas for my wife',
  'My husband snores', 'Screen time rules for my kids', 'My daughter is starting school',
];

test('personal words: health, money, legal, family and identity requests stay on this PC', () => {
  for (const text of NEW_PERSONAL) {
    assert.equal(R.personal(text), true, text);
    for (const kind of ['chat', 'research', 'plan', 'code']) {
      const r = R.route({ ...base, kind, bigger: true, text });
      assert.equal(r.class, 'private', `${kind}: ${text}`);
      assert.equal(r.why, PERSONAL_WHY, `${kind}: ${text}`);
      assert.deepEqual(providers(r), ['ollama'], `${kind}: ${text}`);
    }
  }
});

// The words are whole words, and the words too common to mean anything on their own ("will", "pin", "pain point")
// only count in a personal phrase. These ordinary prompts still reach a cloud model when the owner allows it.
const ORDINARY = [
  'Fix the pain point in the onboarding flow', 'List the top pain-points from the survey',
  'Pin the dependency version in package.json', 'Which GPIO pin drives the fan?', 'Pin this tab',
  'What will the weather be like in Phoenix?', 'Will this compile on Node 22?', 'Free will in philosophy',
  'Explain mutex locks in Rust', 'Write a function to sort an array', 'Pillow sizes for a queen bed',
  'How does a suspension bridge carry load?', 'Calm down irate customers in support replies',
  'A rasher of bacon in grams', 'Spiralize the zucchini', 'Compare PETG and ASA for outdoor parts',
  'Tune the retraction on the X2D', 'Painting tips for PLA prints', 'Explain the Ideal gas law',
  // QA: ordinary coding prompts that matched a too-broad word.
  'Make the status pill button keyboard focusable', 'Style the filter pills in app.css', 'Pay down the tech debt in server.js',
  'Track technical debt in the backlog', 'Parse an income statement CSV', 'Generate invoices from the Stripe API',
];

test('personal words: ordinary prompts are not personal and may still use a cloud model', () => {
  for (const text of ORDINARY) {
    assert.equal(R.personal(text), false, text);
    const r = R.route({ ...base, text });
    assert.equal(r.class, 'shareable', text);
    assert.deepEqual(providers(r), ['groq', 'cerebras', 'ollama'], text);
  }
});

// Accepted false positives: the guard can't tell these from the personal sense, and a false match only costs a slower
// answer on this PC. Kept here so a later change to them is a decision, not an accident.
test('personal words: accepted false positives stay on this PC', () => {
  for (const text of ['Picnic on the bank of the river', 'Who is the attorney general?', 'Chain of custody for evidence',
    'Build a loan calculator in JS', 'Mortgage calculator formula', 'Write an insurance quote form in React',
    'Use the IRA dataset', 'The W2 weight matrix in the layer'])
    assert.equal(R.personal(text), true, text);
});
})();

// ==== model-runtime-server-contract.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');

const server = require('./server-source.cjs').serverSource(); // server.js and app/server/*.js

test('server consumes the model runtime module and preserves /api/models', () => {
  assert.match(server, /require\('\.\/model-runtime'\)/);
  assert.match(server, /loadOllamaModelRuntime\(/);
  assert.match(server, /p === '\/api\/models'/);
});

test('capability snapshot exposes installed and loaded text-model truth', () => {
  assert.match(server, /models: modelRuntime/);
  assert.match(server, /Installed text models:/);
  assert.match(server, /Loaded text models:/);
  assert.match(server, /Model runtime detail:/);
});

test('legacy apiModels fields remain present for existing clients', () => {
  assert.match(server, /default: MODEL/);
  assert.match(server, /models: \[MODEL\]/);
  assert.match(server, /installed:/);
  assert.match(server, /loaded:/);
});
})();

// ==== model-runtime-ui.test.cjs ====
(() => {
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const ui = fs.readFileSync(path.join(root, 'app/public/ui.js'), 'utf8');
const sw = fs.readFileSync(path.join(root, 'app/public/sw.js'), 'utf8');

test('Models surface consumes live model runtime truth', () => {
  assert.match(ui, /id = 'models'/);
  assert.match(ui, /fetch\('\/api\/models'/);
  assert.match(ui, /models\.installed/);
  // What is loaded, and its memory, come from "GPU now"'s reading of /api/gpu (gpu-panel.js paints the cards).
  const gpu = fs.readFileSync(path.join(root, 'app/public/gpu-panel.js'), 'utf8');
  assert.match(ui, /LocalAIGpu\?\.paintCards\(\)/);
  assert.match(gpu, /fetch\('\/api\/gpu'/);
  assert.match(gpu, /contextLength/);
  assert.match(gpu, /sizeVramBytes/);
});

test('Attention flags inventory and default-model problems without treating idle unload as failure', () => {
  assert.match(ui, /Model list could not be verified/);
  assert.match(ui, /Configured default model is not installed/);
  assert.match(ui, /Active model residency is unavailable/);
  assert.match(ui, /Ollama loads a model when asked and may unload it after idle time/);

  const attentionStart = ui.indexOf('function attentionItems');
  const attentionEnd = ui.indexOf('function renderAttention', attentionStart);
  assert.ok(attentionStart >= 0 && attentionEnd > attentionStart);
  const attentionSource = ui.slice(attentionStart, attentionEnd);
  assert.doesNotMatch(attentionSource, /loadedCount\s*===\s*0/);
  assert.doesNotMatch(attentionSource, /!.*loadedCount/);
});

test('service worker keeps the model runtime shell assets cacheable across cache-key revisions', () => {
  assert.match(sw, /const CACHE='local-ai-shell-v1\.18-[^']+'/);
  assert.match(sw, /'\/ui\.js'/);
});
})();
