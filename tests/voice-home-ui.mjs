import './browser-target-guard.mjs';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const base = process.env.LOCALAI_URL || 'http://127.0.0.1:3080';
const browser = await chromium.launch({ headless: true });
const failures = [];
async function check(label, fn) { try { await fn(); console.log('PASS', label); } catch (e) { failures.push(`${label}: ${e.message}`); console.error('FAIL', label, e.message); } }

const context = await browser.newContext({ viewport: { width: 1000, height: 800 }, serviceWorkers: 'block' });
const page = await context.newPage();
let home = {};
const posts = [];
await page.route('**/api/voice/home', route => {
  const req = route.request();
  if (req.method() === 'POST') {
    const { place } = JSON.parse(req.postData() || '{}');
    posts.push(place);
    if (/nowhere/i.test(place)) return route.fulfill({ status: 400, json: { error: "Couldn't find that place." } });
    home = { place: 'Phoenix', lat: 33.45, lon: -112.07, timeZone: 'America/Phoenix' };
    return route.fulfill({ json: home });
  }
  return route.fulfill({ json: home });
});
await page.goto(base, { waitUntil: 'load' });
await page.waitForFunction(() => typeof window.showView === 'function');
await page.evaluate(() => window.showView('settings'));
await page.waitForSelector('#settings.active .voice-home-pref');

await check('an unset home location says so', async () => {
  await page.waitForFunction(() => /Home location: Not set/.test(document.querySelector('.voice-home-pref')?.textContent || ''));
});

await check('Change… asks for a place and shows the saved one', async () => {
  await page.locator('.voice-home-pref button').click();
  await page.locator('.ask-sheet input').fill('Phoenix, AZ');
  await page.locator('.ask-sheet__ok').click();
  await page.waitForFunction(() => /Home location: Phoenix/.test(document.querySelector('.voice-home-pref')?.textContent || ''));
  assert.deepEqual(posts, ['Phoenix, AZ']);
});

await check('a place that cannot be found shows the reason and keeps the old home', async () => {
  await page.locator('.voice-home-pref button').click();
  await page.locator('.ask-sheet input').fill('nowhere');
  await page.locator('.ask-sheet__ok').click();
  await page.waitForFunction(() => /Couldn't find that place\./.test(document.querySelector('.voice-home-pref')?.textContent || ''));
  assert.match(await page.locator('.voice-home-pref').innerText(), /Home location: Phoenix/);
});

// LA-06: a read that failed is its own state, never "Not set", and it is read again on the next page change.
{
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 }, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  let answer = 'error', gets = 0;
  await p.route('**/api/voice/home', route => {
    gets++;
    if (answer === 'error') return route.fulfill({ status: 500, json: { error: 'storage is busy' } });
    if (answer === 'down') return route.abort();
    return route.fulfill({ json: answer });
  });
  const label = () => p.locator('[data-voice-home-label]').innerText();
  const openSettings = async () => { await p.evaluate(() => window.LocalAIRouter.open('home')); await p.evaluate(() => window.LocalAIRouter.open('settings')); await p.waitForSelector('#settings.active .voice-home-pref'); };
  await p.goto(base, { waitUntil: 'load' });
  await p.waitForFunction(() => typeof window.showView === 'function' && window.LocalAIRouter);
  await openSettings();
  await check('a home location that could not be read (HTTP 500) says so, not "Not set"', async () => {
    await p.waitForFunction(() => /Home location: Couldn't read it/.test(document.querySelector('.voice-home-pref')?.textContent || ''), null, { timeout: 5000 });
    assert.doesNotMatch(await label(), /Not set/);
  });
  await check('no answer at all says the same', async () => {
    answer = 'down';
    await openSettings();
    await p.waitForTimeout(300);
    assert.match(await label(), /Home location: Couldn't read it/);
  });
  await check('the next time Settings opens it is read again', async () => {
    answer = { place: 'Tucson', lat: 32.2, lon: -110.9, timeZone: 'America/Phoenix' };
    await openSettings();
    await p.waitForFunction(() => /Home location: Tucson/.test(document.querySelector('.voice-home-pref')?.textContent || ''), null, { timeout: 5000 });
  });
  await check('once read, opening Settings does not read it again', async () => {
    const before = gets;
    await openSettings();
    await p.waitForTimeout(300);
    assert.equal(gets, before);
    assert.match(await label(), /Home location: Tucson/);
  });
  await ctx.close();
}

await browser.close();
if (failures.length) { console.error('\nVoice home failures:\n' + failures.map(x => ' - ' + x).join('\n')); process.exit(1); }
console.log('\nAll voice home checks passed.');
