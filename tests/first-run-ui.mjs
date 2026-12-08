// First run: the Get started card on Home, and no developer-tools switch to find (navigation update, 2 Nov).
import './browser-target-guard.mjs';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.env.LOCALAI_URL || 'http://127.0.0.1:3080';
const browser = await chromium.launch();
let failed = 0;
async function check(name, fn) { try { await fn(); console.log('PASS', name) } catch (e) { failed++; console.log('FAIL', name, e.message) } }

const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
// Start as a new user: no saved choices (an old developer-tools choice of off changes nothing).
await context.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { localStorage.clear(); localStorage.setItem('localai.devTools', '0'); sessionStorage.setItem('seeded', '1') } });
const page = await context.newPage({ serviceWorkers: 'block' });
const errors = [];
page.on('pageerror', e => errors.push(e.message));
await page.goto(base, { waitUntil: 'networkidle' });
const runs = await (await fetch(base + '/api/runs?limit=1')).json();   // anything in Work means a first task was tried
const models = await (await fetch(base + '/api/models')).json().catch(() => ({}));
const expectCard = !models.defaultInstalled || !(runs.items || []).length;

await check('Get started appears for a new install and finishes its checks', async () => {
  if (!expectCard) return;
  await page.waitForSelector('#firstRun');
  await page.waitForFunction(() => !document.querySelector('#firstRun [data-state="checking"]'));
  const states = await page.locator('#firstRun [data-step]').evaluateAll(els => els.map(e => e.dataset.state));
  assert.equal(states.length, 3);
  assert.ok(states.every(s => s === 'done' || s === 'todo'), states.join());
});
await check('a missing model offers a one-click download', async () => {
  if (!expectCard || models.defaultInstalled) return;
  // With the model server not answering, nobody knows the model is missing: Get started offers Check again, not Download.
  if (models.available === false) {
    assert.equal(await page.locator('#firstRun [data-first-run-download]').count(), 0);
    assert.equal(await page.locator('#firstRun [data-first-run-recheck]').isVisible(), true);
    return;
  }
  assert.equal(await page.locator('#firstRun [data-first-run-download]').isVisible(), true);
});
// One story: while Get started is on Home, Needs you does not repeat its step 1 as red "Fix" rows.
const status = await (await fetch(base + '/api/status')).json().catch(() => ({}));
const coreDown = (status.services || []).filter(s => s.required !== false && s.state !== 'HEALTHY');
await check('while Get started shows, Needs you lists no service rows', async () => {
  if (!expectCard) return;
  await page.waitForFunction(() => window.LocalAIHome && document.querySelector('#firstRun'));
  await page.waitForTimeout(300);
  // Pi Hub's items (data-hub-need) aren't service rows; a server that can reach a real hub may list them.
  assert.equal(await page.locator('#homeNeedsList .ui-need:not([data-hub-need])').count(), 0);
});
await check('a sample task that cannot start says what Chat needs; step 3 is done only once a run opens', async () => {
  if (!expectCard) return;
  const gated = await page.locator('.mode[data-mode="ask"]').isDisabled();
  await page.locator('#firstRun [data-sample="0"]').click();
  if (gated) {
    await page.waitForSelector('#homeComposerError:not([hidden])');
    assert.equal(await page.locator('#homeComposerError').innerText(), 'Chat needs Intelligence running. See Assistant status');
    assert.equal(await page.locator('#firstRun [data-step="try"]').getAttribute('data-state'), 'todo', 'a failed send is not a done step');
    // A run opening (the pending run resolves to a real id) is what completes the step.
    await page.evaluate(() => window.LocalAIRuns.openPending({ kind: 'ask', title: 'Q' }).resolve('run_first'));
  } else {
    await page.waitForFunction(() => /^#run\/(?!pending)/.test(location.hash));
  }
  await page.waitForFunction(() => document.querySelector('#firstRun [data-step="try"]')?.dataset.state === 'done');
  await page.waitForLoadState('networkidle');
  // Leave the run view the way the owner would, so Home is clickable again.
  await page.evaluate(() => window.LocalAIRouter.go('#home'));
  await page.waitForSelector('#runDrawerBackdrop:not(.show)', { state: 'attached' });
  await page.evaluate(() => window.showView('home'));
});
await check('Health: a stopped core service says what to do about it', async () => {
  if (!coreDown.length) return;
  await page.evaluate(() => window.showView('status'));
  await page.waitForSelector('#status.active #serviceList .service-card');
  const card = page.locator('#serviceList .service-card', { hasText: 'Intelligence' });
  if (coreDown.some(s => s.name === 'ollama')) assert.match(await card.innerText(), /Start Ollama on the Windows host\./);
  assert.doesNotMatch(await page.locator('#serviceList').innerText(), /capability/i);
  await page.evaluate(() => window.showView('home'));
});
// No developer-tools switch (2 Nov): a new install sees Improve and Tools, and Settings has no switch to find.
await check('a new install sees Improve and System › Tools, and Settings has no developer-tools switch', async () => {
  assert.equal(await page.locator('.ux-primary-item[data-domain="improve"]').isVisible(), true);
  await page.evaluate(() => window.showView('tools'));
  await page.waitForSelector('#tools.active #toolsCards .tool-card');
  assert.equal(await page.locator('#toolsCards .tool-card').count(), 5);
  await page.evaluate(() => window.showView('settings'));
  await page.waitForSelector('#settings.active');
  assert.equal(await page.locator('.dev-tools-pref').count(), 0);
});
await check('Health shows the secure-connection card (the host itself counts as secure)', async () => {
  await page.evaluate(() => window.showView('status'));
  await page.waitForSelector('#status.active .secure-card[data-state]');
  assert.equal(await page.locator('.secure-card').getAttribute('data-state'), 'good');
});
await check('dismissing Get started keeps it hidden after reload', async () => {
  if (!expectCard) return;
  await page.evaluate(() => window.showView('home'));
  await page.locator('#firstRun .first-run-foot [data-first-run-dismiss]').click();
  assert.equal(await page.locator('#firstRun').count(), 0);
  // With Get started gone, Needs you takes over the service rows.
  if (coreDown.length) await page.waitForFunction(() => document.querySelectorAll('#homeNeedsList .ui-need').length > 0);
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#firstRun').count(), 0);
});
await check('no script errors', async () => assert.deepEqual(errors, []));

// LA-07: Get started is for an install with something missing. A read that failed says nothing about that, so the card
// stays away (an owner with years of work must not be asked to "get started" because one request failed) and the
// reads are made again on the next page change. The config read is not remembered as empty either.
{
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => { if (!sessionStorage.getItem('seeded')) { localStorage.clear(); sessionStorage.setItem('seeded', '1') } });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  const state = { runs: 'error', models: { available: true, default: 'house-model', defaultInstalled: true, models: ['house-model'], installed: ['house-model'] }, config: 'error' };
  const answer = (route, v) => v === 'error' ? route.fulfill({ status: 500, json: { error: 'storage is busy' } }) : v === 'down' ? route.abort() : route.fulfill({ json: v });
  await p.route('**/api/runs?limit=1', route => answer(route, state.runs));
  await p.route('**/api/models', route => answer(route, state.models));
  await p.route('**/api/config', route => answer(route, state.config));
  const go = async id => { await p.evaluate(v => window.LocalAIRouter.open(v), id); await p.waitForTimeout(600); };
  await p.goto(base, { waitUntil: 'networkidle' });
  await p.waitForFunction(() => window.LocalAIRouter);
  await check('Get started does not appear when the list of work could not be read (HTTP 500)', async () => {
    await p.waitForTimeout(600);
    assert.equal(await p.locator('#firstRun').count(), 0);
  });
  await check('nor when the models could not be read at all', async () => {
    state.models = 'down'; state.runs = { items: [] };
    await go('settings'); await go('home');
    assert.equal(await p.locator('#firstRun').count(), 0);
  });
  await check('work that could be read on the next page change, and exists, keeps it away', async () => {
    state.models = { available: true, default: 'house-model', defaultInstalled: true, models: ['house-model'], installed: ['house-model'] };
    state.runs = { items: [{ id: 'run-1', type: 'chat', title: 'Earlier work', status: 'completed' }] };
    await go('settings'); await go('home');
    assert.equal(await p.locator('#firstRun').count(), 0);
  });
  await check('a new install whose first reads failed gets the card once they answer', async () => {
    await p.reload({ waitUntil: 'networkidle' });
    await p.waitForFunction(() => window.LocalAIRouter);
    assert.equal(await p.locator('#firstRun').count(), 0, 'the reload read existing work');
    state.runs = 'error';
    await p.reload({ waitUntil: 'networkidle' });
    await p.waitForFunction(() => window.LocalAIRouter);
    state.runs = { items: [] }; state.models = 'down';
    await go('settings');
    assert.equal(await p.locator('#firstRun').count(), 0);
    // The model server not answering is an answer (502 with available: false): Get started says it can't check yet.
    state.models = { available: false, default: 'house-model', models: ['house-model'], installed: [] };
    await go('home');
    await p.waitForSelector('#firstRun', { timeout: 5000 });
    assert.equal(await p.locator('#firstRun').count(), 1, 'one card, however many times the reads were retried');
  });
  await check('a config read that failed is read again, not remembered as empty', async () => {
    // With no model list, the model's name comes from the config: unread the first time, read on Check again.
    state.models = 'down';
    await p.locator('#firstRun [data-first-run-recheck]').click();
    await p.waitForFunction(() => /the default model/.test(document.querySelector('#firstRun [data-step="model"]')?.textContent || ''), null, { timeout: 5000 });
    state.config = { model: 'config-model' };
    await p.locator('#firstRun [data-first-run-recheck]').click();
    await p.waitForFunction(() => /config-model/.test(document.querySelector('#firstRun [data-step="model"]')?.textContent || ''), null, { timeout: 5000 });
  });
  await check('no script errors with failed reads', async () => assert.deepEqual(errs, []));
  await ctx.close();
}

await browser.close();
if (failed) { console.log(`${failed} first-run check(s) failed`); process.exit(1) }
