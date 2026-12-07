// Models › GPU now, and a GPU refusal on the Images page. /api/gpu is mocked with fixed answers, so no GPU, Ollama or
// ComfyUI is needed. Each state must say the right words; an unread source is never "idle" or "No model loaded"; an old
// reading is never drawn as current; a poll keeps focus and open Details and stops when the page is left.
import './browser-target-guard.mjs';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.LOCALAI_URL || 'http://127.0.0.1:3080';
const browser = await chromium.launch();
let failed = 0;
async function check(name, fn) { try { await fn(); console.log('PASS', name) } catch (e) { failed++; console.log('FAIL', name, e.message) } }

const iso = (plusMs = 0) => new Date(Date.now() + plusMs).toISOString();
const src = (state = 'ok', error = null) => ({ state, checked_at: iso(), error });
const queue = (r = [0, 0], p = [0, 0]) => ({ running: { total: r[0] + r[1], localAI: r[0], other: r[1] }, pending: { total: p[0] + p[1], localAI: p[0], other: p[1] } });
const LONG = 'registry.example.internal/library/a-very-long-unbroken-model-name-that-would-push-the-row-wider-than-any-phone:4b-instruct-32k-q4_K_M';
const model = (over = {}) => ({ name: 'qwen3:4b-instruct-32k', sizeBytes: 2.6e9, sizeVramBytes: 3.9e9, gpuOffloadPct: 100, contextLength: 32768, expiresAt: iso(120000), heldByLocalAI: false, ...over });
const reading = (over = {}) => ({
  as_of: iso(), age_ms: 0, stale: false, state: 'idle',
  sources: { ollama: src(), comfy: src(), vram: src() },
  policy: { exclusive: false, keepAlive: '2m' },
  text: { active: [], activeCount: 0, resident: [] },
  image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: queue() },
  missions: { active: 0, waiting: 0 }, vram: null,
  wouldRefuseImage: { refuse: false, code: null, reason: null, until: null },
  ...over
});
const RESIDENT_REASON = 'Ollama has resident model(s) (qwen3:4b-instruct-32k) whose external ownership is uncertain; deferring unload to avoid interrupting external inference.';
const resident = (over = {}) => {
  const m = model();
  return reading({ state: 'text_resident', text: { active: [], activeCount: 0, resident: [m] }, wouldRefuseImage: { refuse: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: RESIDENT_REASON, until: m.expiresAt }, ...over });
};
const sourceFailed = () => reading({
  state: 'unknown', sources: { ollama: src('failed', 'HTTP 500'), comfy: src(), vram: src() }, text: { active: [], activeCount: 0, resident: null },
  wouldRefuseImage: { refuse: true, code: 'GPU_UNLOAD_FAILED', reason: 'Could not verify resident Ollama models before image generation (HTTP 500).', until: null }
});

// One page whose /api/gpu answer the test sets; `reads` counts the requests.
async function openModels({ viewport = { width: 1280, height: 900 }, first = reading(), clock = false } = {}) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport });
  await context.addInitScript(() => localStorage.setItem('localai.firstRun.done', '1'));
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const gpu = { answer: route => route.fulfill({ json: first }), reads: 0 };
  await page.route(u => u.pathname === '/api/gpu', route => { gpu.reads++; return gpu.answer(route); });
  if (clock) await page.clock.install();
  await page.goto(base + '/#models', { waitUntil: 'networkidle' });
  await page.waitForSelector('#models.active #gpuPanel #gpuNow');
  await page.waitForFunction(() => document.getElementById('gpuPanel').getAttribute('aria-busy') === 'false');
  // Set the next answer and read it now (what the Refresh button does), without waiting out the interval.
  const show = async body => {
    gpu.answer = typeof body === 'function' ? body : route => route.fulfill({ json: body });
    await page.evaluate(() => window.LocalAIGpu.refresh());
  };
  const text = () => page.locator('#gpuPanel').innerText();
  const clockText = (value, seconds = false) => page.evaluate(([v, s]) => window.LocalAIGpu.clock(v, s), [value, seconds]);
  return { page, context, gpu, show, text, clockText, errors };
}
const visible = (page, selector) => page.locator(selector).evaluateAll(es => es.filter(e => e.getClientRects().length).map(e => e.textContent.trim()));
const until = async (done, ms = 5000) => { const end = Date.now() + ms; while (!done()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise(r => setTimeout(r, 25)); } };
const overflow = page => page.evaluate(() => { const d = document.documentElement; return d.scrollWidth - d.clientWidth; });

const main = await openModels();
const { page, show, text, clockText } = main;

await check('the section sits above the model list, with one heading and kit rows', async () => {
  assert.equal(await page.locator('#gpuPanel > h2').innerText(), 'GPU now');
  assert.equal(await page.evaluate(() => !!(document.getElementById('gpuPanel').compareDocumentPosition(document.getElementById('modelRuntimeList')) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
  assert.equal(await page.locator('#gpuPanel .ui-rows > .ui-row').count(), 5);
  assert.equal(await page.locator('#gpuPanel .card, #gpuPanel .ui-card, #gpuPanel canvas, #gpuPanel svg').count(), 0);
  assert.equal(await page.locator('#gpuNow').getAttribute('aria-live'), 'polite');
  assert.equal(await page.locator('#gpuPanel [aria-live]').count(), 1);
});

await check('idle: a confirmed reading with an ok lamp, and an image can start', async () => {
  await show(reading());
  assert.equal(await page.locator('#gpuNow').innerText(), 'Nothing is using the GPU');
  assert.equal(await page.locator('#gpuLamp').innerText(), 'Idle');
  assert.match(await page.locator('#gpuLamp').getAttribute('class'), /ui-chip--ok/);
  assert.match(await page.locator('#gpuText').innerText(), /No model loaded/);
  assert.match(await page.locator('#gpuImages').innerText(), /Nothing is running or waiting in ComfyUI/);
  assert.match(await page.locator('#gpuAdmission').innerText(), /An image can start now/);
  assert.match(await page.locator('#gpuPolicy').innerText(), /Keep-alive 2m · Shared GPU \(other clients may use it\)/);
  assert.match(await page.locator('#gpuSources').innerText(), /Sources:\s+Ollama: ok checked [^\n]+\s+ComfyUI: ok checked /);
  assert.equal(await page.locator('#gpuNotice').isHidden(), true);
  assert.doesNotMatch(await text(), /GB free|VRAM/);
});

await check('resident: loaded, not answering, with the unload time and the way out; no lamp, no countdown', async () => {
  const body = resident();
  await show(body);
  const at = await clockText(body.text.resident[0].expiresAt);
  assert.equal(await page.locator('#gpuNow').innerText(), 'qwen3:4b-instruct-32k is loaded but not answering');
  assert.equal(await page.locator('#gpuLamp').isHidden(), true, 'a known, neutral state has no lamp');
  const t = await text();
  assert.ok(t.includes(`qwen3:4b-instruct-32k: loaded, not answering. Ollama plans to unload it at ${at}`), t);
  assert.doesNotMatch(t, /answering now|is answering|No model loaded|Nothing is using/);
  assert.match(t, /An image would be refused now/);
  assert.ok(t.includes(`Wait for the model to unload (keep-alive 2m). Ollama plans to unload it at ${at}; another request before then moves that time.`), t);
  assert.doesNotMatch(t, /free in|\d+ ?(min|s) left/i);
  // The raw code and the server's own reason are one click away, not in the row.
  assert.equal(await page.locator('#gpuAdmission details').evaluate(d => d.open), false);
  assert.match(await page.locator('#gpuAdmission details').evaluate(d => d.textContent), /whose external ownership is uncertain.*Code: GPU_OWNERSHIP_UNCERTAIN/);
});

await check('a read that fails after a good one keeps that reading, marked old with its time, never as current', async () => {
  const body = resident();
  await show(body);
  await show(route => route.fulfill({ status: 500, json: { error: 'GPU status unavailable' } }));
  const at = await clockText(body.as_of, true);
  const notice = await page.locator('#gpuNotice .ui-notice--bad').innerText();
  assert.ok(notice.includes(`Couldn't read the GPU status (HTTP 500). This is the last reading, from ${at}`), notice);
  assert.equal(await page.locator('#gpuLamp').innerText(), 'Out of date');
  assert.match(await page.locator('#gpuLamp').getAttribute('class'), /ui-chip--unknown/);
  assert.equal(await page.locator('#gpuNow').innerText(), `At ${at}: qwen3:4b-instruct-32k is loaded but not answering`);
  assert.match(await page.locator('#gpuAdmission').innerText(), /An image would have been refused then/);
});

await check('stale: the reading says how old it is and loses its ok lamp', async () => {
  await show(reading({ stale: true, age_ms: 9000 }));
  assert.match(await page.locator('#gpuNotice .ui-notice--warn').innerText(), /This reading is about 9 s old/);
  assert.equal(await page.locator('#gpuLamp').innerText(), 'Out of date');
  assert.doesNotMatch(await page.locator('#gpuLamp').getAttribute('class'), /ui-chip--ok/);
  assert.match(await page.locator('#gpuAdmission').innerText(), /An image could have started then/);
});

await check('a failed source: can\'t tell, never idle and never "No model loaded"', async () => {
  await show(sourceFailed());
  const t = await text();
  assert.equal(await page.locator('#gpuNow').innerText(), 'Can\'t tell what is using the GPU');
  assert.equal(await page.locator('#gpuLamp').innerText(), 'Can\'t tell');
  assert.match(await page.locator('#gpuLamp').getAttribute('class'), /ui-chip--unknown/);
  assert.doesNotMatch(t, /No model loaded/);
  assert.doesNotMatch(t, /idle/i);
  assert.match(await page.locator('#gpuNotice .ui-notice--warn').innerText(), /Ollama couldn't be read, so what Ollama has loaded is not known/);
  assert.match(await page.locator('#gpuText').innerText(), /Couldn't read what Ollama has loaded/);
  assert.match(await page.locator('#gpuText details').evaluate(d => d.textContent), /HTTP 500/);
  assert.match(await page.locator('#gpuAdmission').innerText(), /Check that Ollama is running, then press Refresh/);
  assert.match(await page.locator('#gpuSources').innerText(), /Ollama: couldn't be read checked .+ \(HTTP 500\)/);
});

await check('ComfyUI unreadable: the queue could not be read, not "queue empty"', async () => {
  await show(reading({ state: 'unknown', sources: { ollama: src(), comfy: src('failed', 'fetch failed (ECONNREFUSED)'), vram: src('failed', 'fetch failed') }, image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: null }, wouldRefuseImage: { refuse: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'ComfyUI queue is unavailable.', until: null } }));
  assert.match(await page.locator('#gpuImages').innerText(), /Couldn't read ComfyUI's queue/);
  assert.doesNotMatch(await text(), /Nothing is running|idle/i);
  assert.match(await page.locator('#gpuAdmission').innerText(), /Check that ComfyUI is running, then press Refresh/);
});

await check('active: Local AI is answering, kept apart from a model that is only loaded', async () => {
  await show(reading({ state: 'text_active', text: { active: ['qwen3:4b-instruct-32k'], activeCount: 1, resident: [model({ heldByLocalAI: true }), model({ name: 'gemma3:4b' })] },
    wouldRefuseImage: { refuse: true, code: 'GPU_BUSY', reason: 'GPU is busy with active local inference (qwen3:4b-instruct-32k).', until: null } }));
  assert.equal(await page.locator('#gpuNow').innerText(), 'Local AI is answering with qwen3:4b-instruct-32k');
  assert.equal(await page.locator('#gpuLamp').innerText(), 'Answering');
  assert.match(await page.locator('#gpuLamp').getAttribute('class'), /ui-chip--ok ui-chip--live/);
  const rows = await visible(page, '#gpuText .ui-row__detail');
  assert.equal(rows[0], 'qwen3:4b-instruct-32k: answering now');
  assert.match(rows[1], /^gemma3:4b: loaded, not answering/);
  assert.match(await page.locator('#gpuAdmission').innerText(), /Wait for the answer to finish/);
});

await check('an image Local AI is drawing', async () => {
  await show(reading({ state: 'image_active', image: { reserved: true, active: true, waiters: 1, unresolved: [], comfy: queue([1, 0]) }, wouldRefuseImage: { refuse: true, code: 'GPU_BUSY', reason: 'GPU is reserved by another image job. Retry after it finishes.', until: null } }));
  assert.equal(await page.locator('#gpuNow').innerText(), 'Local AI is drawing an image');
  assert.match(await page.locator('#gpuImages').innerText(), /Local AI is drawing an image now[\s\S]*1 Local AI request is waiting for the GPU[\s\S]*Running: Local AI 1, other clients 0/);
});

await check('unresolved: an earlier Local AI image, matched by client id only, with its prompt id in Details', async () => {
  await show(reading({ state: 'image_unresolved', image: { reserved: false, active: false, waiters: 0, comfy: queue([1, 0]), unresolved: [{ promptId: 'c0ffee-0001', runId: null, since: null, inQueue: 'running', recognisedBy: 'client_id', ownership: 'client_id_only' }] },
    wouldRefuseImage: { refuse: true, code: 'GPU_BUSY', reason: 'ComfyUI is still working on Local AI\'s earlier image job.', until: null } }));
  assert.equal(await page.locator('#gpuNow').innerText(), 'ComfyUI is still working on an earlier Local AI image');
  assert.match(await page.locator('#gpuNowDetail').innerText(), /Matched by client id only/);
  assert.match(await page.locator('#gpuImages').innerText(), /1 earlier Local AI image is still in ComfyUI \(matched by client id only\)/);
  assert.doesNotMatch(await page.locator('#gpuImages').innerText(), /c0ffee-0001/, 'the prompt id is in Details, not in the row');
  await page.locator('#gpuImages summary').click();
  const id = page.locator('#gpuImages details .gpu-panel__mono');
  assert.match(await id.innerText(), /Prompt c0ffee-0001 · running in ComfyUI/);
  assert.match(await id.evaluate(e => getComputedStyle(e).fontFamily), /mono/i);
});

await check('another client\'s image job is said to be theirs', async () => {
  await show(reading({ state: 'external_image', image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: queue([0, 1], [0, 2]) }, wouldRefuseImage: { refuse: true, code: 'GPU_BUSY', reason: 'ComfyUI is busy with an external image job.', until: null } }));
  assert.equal(await page.locator('#gpuNow').innerText(), 'ComfyUI is working on another client\'s image job');
  assert.match(await page.locator('#gpuImages').innerText(), /Running: Local AI 0, other clients 1[\s\S]*Waiting: Local AI 0, other clients 2/);
  assert.match(await page.locator('#gpuAdmission').innerText(), /Wait for that job to finish/);
});

await check('exclusive mode and ComfyUI\'s VRAM figure are in the settings line', async () => {
  await show(reading({ policy: { exclusive: true, keepAlive: '30m' }, vram: { device: 'cuda:0 GTX 1660 SUPER', totalBytes: 6 * 2 ** 30, freeBytes: 3.1 * 2 ** 30 } }));
  assert.equal(await page.locator('#gpuPolicy').innerText(), 'Keep-alive 30m · Exclusive GPU · 3.1 of 6.0 GB free (ComfyUI\'s figure)');
  assert.doesNotMatch(await text(), /Shared GPU/);
});

await check('the Now sentence is not redrawn (so not re-announced) when it has not changed', async () => {
  await show(resident());
  await page.evaluate(() => { window.__gpuNowNode = document.getElementById('gpuNow'); window.__gpuNowWrites = 0; new MutationObserver(m => { window.__gpuNowWrites += m.length; }).observe(window.__gpuNowNode, { childList: true, characterData: true, subtree: true }); });
  await show(resident());
  await show(resident());
  assert.deepEqual(await page.evaluate(() => [window.__gpuNowNode === document.getElementById('gpuNow'), window.__gpuNowWrites]), [true, 0]);
});

await check('Refresh reads the GPU as well as the model list, and leaves focus on the button', async () => {
  await show(reading());
  const before = main.gpu.reads;
  main.gpu.answer = route => route.fulfill({ json: resident() });
  await page.focus('#modelRuntimeRefresh');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /loaded but not answering/.test(document.getElementById('gpuNow').textContent));
  assert.equal(main.gpu.reads, before + 1);
  await page.waitForFunction(() => document.getElementById('modelRuntimeRefresh').textContent === 'Refresh');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'modelRuntimeRefresh');
});
await check('no script errors', async () => assert.deepEqual(main.errors, []));
await main.context.close();

await check('loading is rows taking shape, and a first read that fails says so: neither reads as idle', async () => {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  const p = await context.newPage();
  let release; const held = new Promise(r => { release = r; });
  let mode = 'hold';
  await p.route(u => u.pathname === '/api/gpu', async route => {
    if (mode === 'hold') { await held; return route.fulfill({ status: 500, json: { error: 'GPU status unavailable' } }); }
    if (mode === 'abort') return route.abort('connectionrefused');
    return route.fulfill({ body: 'not json', contentType: 'text/html' });
  });
  try {
    await p.goto(base + '/#models', { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('#models.active #gpuNow');
    assert.equal(await p.locator('#gpuPanel').getAttribute('aria-busy'), 'true');
    assert.equal(await p.locator('#gpuNow').innerText(), 'Reading the GPU status…');
    assert.equal(await p.locator('#gpuWait .ui-skeleton').isVisible(), true);
    assert.doesNotMatch(await p.locator('#gpuPanel').innerText(), /idle|No model loaded|can start/i);
    release();
    await p.waitForSelector('#gpuNotice .ui-notice--bad');
    assert.match(await p.locator('#gpuNotice').innerText(), /Couldn't read the GPU status \(HTTP 500\)\. Press Refresh to try again\./);
    assert.equal(await p.locator('#gpuNow').innerText(), 'Can\'t tell what is using the GPU');
    assert.equal(await p.locator('#gpuLamp').innerText(), 'Can\'t tell');
    assert.equal(await p.locator('#gpuWait').isHidden(), true);
    assert.doesNotMatch(await p.locator('#gpuPanel').innerText(), /idle|No model loaded|can start|Nothing/i);
    // The network dropping, and an answer that is not a reading, are failures too.
    mode = 'abort';
    await p.evaluate(() => window.LocalAIGpu.refresh());
    assert.match(await p.locator('#gpuNotice').innerText(), /Couldn't read the GPU status \(Local AI didn't answer\)/);
    mode = 'garbage';
    await p.evaluate(() => window.LocalAIGpu.refresh());
    assert.match(await p.locator('#gpuNotice').innerText(), /Couldn't read the GPU status \(/);
    assert.doesNotMatch(await p.locator('#gpuPanel').innerText(), /idle|No model loaded/i);
  } finally { await context.close(); }
});

for (const width of [320, 390]) {
  await check(`${width} px: long model names and errors wrap, nothing scrolls sideways`, async () => {
    const many = reading({
      state: 'text_resident', sources: { ollama: src(), comfy: src(), vram: src('failed', `fetch failed ${LONG}`) },
      text: { active: [], activeCount: 0, resident: [model({ name: LONG }), model({ name: `${LONG}-second` })] },
      image: { reserved: false, active: false, waiters: 0, comfy: queue([1, 0], [0, 3]), unresolved: [{ promptId: `${LONG}-prompt`, runId: 'run-1', since: iso(-60000), inQueue: 'running', recognisedBy: 'prompt_id', ownership: 'tracked' }] },
      wouldRefuseImage: { refuse: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: `Ollama has resident model(s) (${LONG}) whose external ownership is uncertain.`, until: iso(120000) }
    });
    const m = await openModels({ viewport: { width, height: 800 }, first: many });
    try {
      for (const d of await m.page.locator('#gpuPanel details').all()) await d.locator('summary').click();
      assert.equal(await m.page.locator('#gpuPanel details[open]').count(), 2);
      assert.equal(await overflow(m.page), 0);
      const out = await m.page.evaluate(() => { const box = document.getElementById('gpuPanel').getBoundingClientRect(); return [...document.querySelectorAll('#gpuPanel *')].filter(e => e.getClientRects().length && (e.getBoundingClientRect().right > box.right + 1 || e.getBoundingClientRect().left < box.left - 1)).map(e => e.className || e.tagName); });
      assert.deepEqual(out, []);
      await m.show(sourceFailed());
      assert.equal(await overflow(m.page), 0);
    } finally { await m.context.close(); }
  });
}

await check('a poll keeps keyboard focus and an open Details, and comes no sooner than 5 s', async () => {
  const m = await openModels({ first: resident(), clock: true });
  try {
    assert.equal(m.gpu.reads, 1);
    await m.page.locator('#gpuAdmission summary').focus();
    await m.page.keyboard.press('Enter');
    assert.equal(await m.page.locator('#gpuAdmission details').evaluate(d => d.open), true);
    await m.page.clock.fastForward(4000);
    assert.equal(m.gpu.reads, 1, 'no poll inside 5 s');
    // The next poll changes the row (another model, another reason), so it really is redrawn.
    const next = resident();
    next.text.resident = [model({ name: 'gemma3:4b' })];
    next.wouldRefuseImage.reason = 'Ollama has resident model(s) (gemma3:4b) whose external ownership is uncertain.';
    m.gpu.answer = route => route.fulfill({ json: next });
    await m.page.clock.fastForward(1500);
    await m.page.waitForFunction(() => /gemma3:4b is loaded/.test(document.getElementById('gpuNow').textContent));
    assert.equal(m.gpu.reads, 2);
    assert.equal(await m.page.locator('#gpuAdmission details').evaluate(d => d.open), true);
    assert.match(await m.page.locator('#gpuAdmission details').innerText(), /gemma3:4b/);
    assert.equal(await m.page.evaluate(() => document.activeElement?.matches('#gpuAdmission summary')), true);
    // Focus elsewhere on the page is left alone too.
    await m.page.focus('#modelPullName');
    await m.page.clock.fastForward(5500);
    await until(() => m.gpu.reads === 3);
    await m.page.evaluate(() => window.LocalAIGpu.refresh === undefined);
    assert.equal(await m.page.evaluate(() => document.activeElement?.id), 'modelPullName');
    assert.deepEqual(m.errors, []);
  } finally { await m.context.close(); }
});

await check('polling stops when the Models page is left, and a failed read is not retried early', async () => {
  const m = await openModels({ first: reading(), clock: true });
  try {
    m.gpu.answer = route => route.fulfill({ status: 500, json: { error: 'GPU status unavailable' } });
    await m.page.clock.fastForward(5500);
    await m.page.waitForSelector('#gpuNotice .ui-notice--bad');
    assert.equal(m.gpu.reads, 2);
    await m.page.clock.fastForward(4000);
    assert.equal(m.gpu.reads, 2, 'a failure keeps the normal interval');
    await m.page.clock.fastForward(1500);
    await until(() => m.gpu.reads === 3);
    await m.page.evaluate(() => window.showView('status'));
    await m.page.waitForSelector('#models:not(.active)', { state: 'attached' });
    const left = m.gpu.reads;
    await m.page.clock.fastForward(30000);
    assert.equal(m.gpu.reads, left, 'no reads while another page shows');
    m.gpu.answer = route => route.fulfill({ json: reading() });
    await m.page.evaluate(() => window.showView('models'));
    await m.page.waitForFunction(() => document.getElementById('gpuLamp').textContent === 'Idle');
    assert.equal(m.gpu.reads, left + 1, 'coming back reads once');
  } finally { await m.context.close(); }
});

await check('the loaded list unread: "Loaded now" says Unknown, and a model\'s card does not say it is not loaded', async () => {
  const MODELS = { available: true, runtimeAvailable: false, runtimeError: 'Ollama /api/ps unavailable.', default: 'qwen3:4b', defaultInstalled: true, defaultLoaded: null, installedCount: 1, loadedCount: null, loaded: null,
    installed: [{ name: 'qwen3:4b', loaded: null, sizeBytes: 2.5e9, details: { family: 'qwen3', parameterSize: '4.0B' }, runtime: null }], protectedModels: ['qwen3:4b'] };
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  const p = await context.newPage();
  try {
    await p.route(u => u.pathname === '/api/gpu', r => r.fulfill({ json: sourceFailed() }));
    await p.route(u => u.pathname === '/api/models', r => r.fulfill({ json: MODELS }));
    await p.route(u => u.pathname === '/api/capabilities', async r => {
      const res = await r.fetch().catch(() => null); if (!res) return r.abort().catch(() => {});
      await r.fulfill({ json: { ...(await res.json()), models: MODELS } });
    });
    await p.goto(base + '/#models', { waitUntil: 'networkidle' });
    await p.click('#modelRuntimeRefresh');
    await p.waitForSelector('#modelRuntimeList .model-runtime-card');
    const tiles = await p.locator('#modelRuntimeSummary .model-runtime-metric').evaluateAll(es => Object.fromEntries(es.map(e => [e.querySelector('span').textContent.trim(), e.querySelector('strong').textContent.trim()])));
    assert.equal(tiles['Installed'], '1');
    assert.equal(tiles['Loaded now'], 'Unknown');
    const card = p.locator('#modelRuntimeList .model-runtime-card').first();
    assert.equal(await card.locator('.statuschip').innerText(), 'Installed, loaded state unknown');
    assert.doesNotMatch(await card.innerText(), /Not loaded/);
    assert.match(await p.locator('#modelRuntimeNote').innerText(), /which ones are loaded is not/);
  } finally { await context.close(); }
});

await check('an image refused for the GPU says why, links to GPU now, keeps the server\'s words in Details and the prompt', async () => {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  await context.addInitScript(() => localStorage.setItem('localai.firstRun.done', '1'));
  const p = await context.newPage();
  const errors = []; let posts = 0;
  p.on('pageerror', e => errors.push(e.message));
  const engines = { engines: [{ id: 'fast', label: 'Fast', blurb: 'Quick drafts.', family: 'sd15', base: 512, estimateSec: 16 }], custom: [], upscale: false, defaultEngine: 'fast', aspects: [{ id: 'square', label: 'Square', sizes: { 512: [512, 512], 1024: [1024, 1024] } }], styles: [{ id: 'none', label: 'None' }] };
  try {
    await p.route('**/api/images/models', r => r.fulfill({ json: engines }));
    await p.route('**/api/images/generate', r => { posts++; return r.fulfill({ status: 409, json: { error: RESIDENT_REASON, code: 'GPU_OWNERSHIP_UNCERTAIN', runId: 'run-77' } }); });
    await p.route(u => u.pathname === '/api/gpu', r => r.fulfill({ json: resident() }));
    await p.goto(base, { waitUntil: 'networkidle' });
    await p.evaluate(() => window.showView('create'));
    await p.waitForSelector('[data-engine="fast"]');
    await p.fill('#imagePrompt', 'a lighthouse at dusk');
    await p.click('#generateBtn');
    // gpu-panel.js is fetched on this first use, so the words arrive a moment after the failure.
    await p.waitForFunction(() => /The image didn't start/.test(document.querySelector('.img-error')?.textContent || ''));
    const shown = await p.locator('.img-error').innerText();
    assert.match(shown, /Local AI can't confirm the GPU is free/);
    assert.match(shown, /See what's using the GPU/);
    assert.doesNotMatch(shown, /GPU_OWNERSHIP_UNCERTAIN|whose external ownership/, 'the code and the server\'s words are in Details');
    assert.match(await p.locator('.img-error details').evaluate(d => d.textContent), /whose external ownership is uncertain.*Code: GPU_OWNERSHIP_UNCERTAIN/);
    assert.equal(await p.inputValue('#imagePrompt'), 'a lighthouse at dusk');
    assert.equal(await p.locator('#generateBtn').isEnabled(), true);
    await p.waitForTimeout(1200);
    assert.equal(posts, 1, 'nothing is retried by itself');
    await p.click('.img-error a[data-gpu-open]');
    await p.waitForSelector('#models.active #gpuPanel');
    await p.waitForFunction(() => /loaded but not answering/.test(document.getElementById('gpuNow').textContent));
    assert.equal(await p.locator('#gpuPanel > h2').isVisible(), true);
    // Any other failure keeps the server's own words, as before.
    await p.unroute('**/api/images/generate');
    await p.route('**/api/images/generate', r => r.fulfill({ status: 500, json: { error: 'ComfyUI ran out of memory' } }));
    await p.evaluate(() => window.showView('create'));
    await p.click('#generateBtn');
    await p.waitForFunction(() => /out of memory/.test(document.querySelector('.img-error')?.textContent || ''));
    assert.equal(await p.locator('.img-error a').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

await check('the section\'s script not loading is said in the section, and opening the page again retries', async () => {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  const p = await context.newPage();
  let block = true;
  try {
    await p.route(u => u.pathname === '/gpu-panel.js', r => (block ? r.abort() : r.continue()));
    await p.route(u => u.pathname === '/api/gpu', r => r.fulfill({ json: reading() }));
    await p.goto(base + '/#models', { waitUntil: 'networkidle' });
    await p.waitForSelector('#gpuPanel .ui-notice--bad:not([hidden])');
    assert.match(await p.locator('#gpuPanel').innerText(), /GPU now\s+Couldn.t load this\. Open the page again to retry\./);
    assert.doesNotMatch(await p.locator('#gpuPanel').innerText(), /idle|No model loaded/i);
    block = false;
    await p.evaluate(() => window.showView('status'));
    await p.evaluate(() => window.showView('models'));
    await p.waitForFunction(() => document.getElementById('gpuLamp')?.textContent === 'Idle');
  } finally { await context.close(); }
});

await browser.close();
if (failed) { console.log(`${failed} gpu-panel check(s) failed`); process.exit(1) }
