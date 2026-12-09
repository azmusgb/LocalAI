import './browser-target-guard.mjs';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';

const base = process.env.LOCALAI_URL || 'http://127.0.0.1:3080';
const shots = process.env.MOBILE_SHELL_SHOTS || '';
if (shots) mkdirSync(shots, { recursive: true });
const browser = await chromium.launch({ headless: true });
const failures = [];
async function check(name, fn) {
  try { await fn(); console.log('PASS', name); } catch (error) { failures.push(`${name}: ${error.message}`); console.error('FAIL', name, error.message); }
}
const json = (r, body, status = 200) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const HOUR = 3600e3, NOW = Date.now();
let seq = 0;
const item = (kind, title, ageMs, status = 'completed') => {
  const n = ++seq;
  const badge = status === 'awaiting_approval' ? { label: 'Review', tone: 'attention' } : status === 'failed' ? { label: 'Failed', tone: 'bad' } : { label: 'Done', tone: 'good' };
  return { id: `run-${NOW - ageMs}-${n}`, type: kind, status, progress: 100, createdAt: new Date(NOW - ageMs).toISOString(), updatedAt: new Date(NOW - ageMs).toISOString(),
    card: { kind, icon: 'system', title, summary: `${kind} · ${n}`, badge, preview: null, action: { label: 'Open' }, approval: null } };
};
const recent = () => [item('chat', 'Plan the garden', 5 * 60e3), item('image', 'A red fox at dusk', 2 * HOUR), item('chat', 'Why is sqlite so fast', 3 * HOUR), item('agent', 'Summarise the inbox', 4 * HOUR), item('research', 'Heat pump prices', 5 * HOUR), item('automation', 'Nightly backup', 6 * HOUR)];
const needsRuns = () => [item('engineering', 'Fix the login bug', 10 * 60e3, 'awaiting_approval'), item('agent', 'Weekly report mission', 2 * HOUR, 'failed'), ...recent()];
const caps = () => ({ services: ['ollama', 'search', 'comfy', 'n8n'].map(name => ({ name, label: name, state: 'HEALTHY', required: true })), models: { defaultInstalled: true }, images: { available: true }, version: '1' });

const okStatus = () => ({ overall: 'HEALTHY', checkedAt: new Date().toISOString(), services: caps().services.map(x => ({ ...x, impact: 'Works.' })), certification: {} });
async function open(viewport, hash, { scheme = 'dark', runs = needsRuns, capabilities = caps, hub = null, status = null, capStatus = 200, text = false, inset = 0, touch = viewport.width < 760, safe = null } = {}) {
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport, colorScheme: scheme, isMobile: touch, hasTouch: touch });
  await ctx.addInitScript(s => { try { if (!sessionStorage.getItem('seeded')) { sessionStorage.setItem('seeded', '1'); for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v); } } catch {} }, { 'localai.firstRun.done': '1' });
  const page = await ctx.newPage();
  await ctx.route(u => u.pathname === '/api/approvals', r => json(r, { items: [] }));
  await ctx.route(u => u.pathname === '/api/home/hub-needs', r => json(r, { items: hub }));
  await ctx.route(u => u.pathname === '/api/capabilities', r => json(r, capabilities(), capStatus));
  await ctx.route(u => u.pathname === '/api/status', r => status ? status(r) : json(r, okStatus()));
  await ctx.route(u => u.pathname === '/api/runs', r => json(r, { items: runs(), summary: {} }));
  if (inset || safe) { const cdp = await ctx.newCDPSession(page); await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: safe || { top: inset, bottom: 0, left: 0, right: 0 } }); }
  await page.goto(base + '/' + hash, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof window.showView === 'function' && window.LocalAIRouter && window.LocalAIHome && location.hash, null, { timeout: 8000 });
  await page.waitForSelector('#uxMobileNav', { state: 'attached', timeout: 8000 });
  if (text) await bigText(page);
  return page;
}
const phone = { width: 390, height: 844 };


// The text size a reader sets in the browser: html's font-size doubles, so rem (every kit token) follows.
const bigText = page => page.addStyleTag({ content: 'html{font-size:200%!important}' });
const areaViews = ['home', 'inbox', 'work', 'agents', 'projects', 'library', 'backlog', 'signals', 'architecture', 'system', 'status', 'tools'];

for (const scheme of ['light', 'dark']) for (const large of [false, true]) {
  await check(`phone ${scheme}${large ? ', text at 200%' : ''}: one local nav row under the global bar, no overlap, no clipped label`, async () => {
    const page = await open(phone, '#home', { scheme });
    if (large) await bigText(page);
    let stuck = 0;
    for (const view of areaViews) {
      await page.evaluate(v => window.showView(v), view);
      await page.waitForTimeout(250);
      for (const scrolled of [false, true]) {
        if (scrolled) { await page.evaluate(() => window.scrollTo(0, 1e6)); await page.waitForTimeout(150); }
        const at = `${view}${scrolled ? ' scrolled' : ''}`;
        const r = await page.evaluate(() => {
          const vis = e => e && getComputedStyle(e).display !== 'none' && e.getBoundingClientRect().width > 0;
          const box = e => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom }; };
          const bar = document.getElementById('uxContextBar'), strip = document.getElementById('uxPageStrip');
          const levels = [...document.querySelectorAll('.ux-breadcrumb-home,.ux-context-sep,.ux-context-view')].filter(vis).length;
          const buttons = [...strip.querySelectorAll('button')], hasStrip = vis(strip);
          const unreachable = [], clipped = [];
          strip.style.scrollSnapType = 'none'; // a swipe snaps to a tab's start; reachability is about where the strip can scroll
          if (hasStrip) for (const b of buttons) {
            { const rg = document.createRange(); rg.selectNodeContents(b); const t = rg.getBoundingClientRect(), bb = b.getBoundingClientRect(); if (t.right > bb.right + 1 || t.left < bb.left - 1) clipped.push(b.textContent); }
            b.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'instant' });
            const sr = strip.getBoundingClientRect(), br = b.getBoundingClientRect();
            if (br.left < sr.left - 1 || br.right > sr.right + 1) unreachable.push(b.textContent);
          }
          const nav = document.getElementById('uxMobileNav'), spans = [...nav.querySelectorAll('button>span')];
          const navClipped = spans.filter(sp => sp.scrollWidth > sp.clientWidth + 1 || sp.getBoundingClientRect().right > sp.closest('button').getBoundingClientRect().right + 1 || sp.getBoundingClientRect().left < sp.closest('button').getBoundingClientRect().left - 1).map(sp => sp.textContent);
          const sr = spans.map(sp => sp.getBoundingClientRect()), navOverlap = sr.some((a, i) => sr.slice(i + 1).some(b => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5));
          const overflowX = document.documentElement.scrollWidth > innerWidth;
          return { bar: box(bar), strip: hasStrip ? box(strip) : null, levels, unreachable, clipped, navClipped, navOverlap, overflowX, n: buttons.length, sy: scrollY };
        });
        if (r.strip) assert.equal(r.levels, 0, `${at}: breadcrumb pieces still show next to the strip`);
        assert.equal(r.strip === null, ['system', 'status', 'tools'].includes(view), `${at}: strip shown only where the area has more than one page`);
        if (r.strip) assert.ok(r.strip.top >= r.bar.bottom - 0.5, `${at}: strip top ${r.strip.top} overlaps the header bottom ${r.bar.bottom}`);
        if (scrolled && r.sy > 60) stuck++;
        if (scrolled && r.strip && r.sy > 60) assert.ok(Math.abs(r.strip.top - r.bar.bottom) <= 1 && r.bar.top >= -1 && r.bar.top <= 1, `${at}: sticky header and strip stay stacked: ${JSON.stringify(r)}`);
        assert.deepEqual(r.unreachable, [], `${at}: strip items out of reach`);
        assert.deepEqual(r.clipped, [], `${at}: strip labels clipped`);
        assert.deepEqual(r.navClipped, [], `${at}: tab bar labels clipped`);
        assert.equal(r.navOverlap, false, `${at}: tab bar labels run together`);
        assert.equal(r.overflowX, false, `${at}: the page scrolls sideways`);
      }
    }
    assert.ok(stuck >= 1, 'at least one page was long enough to scroll the header into its stuck position');
    await page.context().close();
  });
}

await check('the open tab bar destination differs in background, icon weight, label weight and an edge bar, not colour alone', async () => {
  const page = await open(phone, '#home');
  const r = await page.evaluate(() => {
    const on = document.querySelector('#uxMobileNav [data-active="true"]'), off = document.querySelector('#uxMobileNav [data-active="false"]');
    const s = (e, sel, p) => getComputedStyle(sel ? e.querySelector(sel) : e)[p];
    return { bg: [s(on, 'b', 'backgroundColor'), s(off, 'b', 'backgroundColor')], icon: [s(on, '.icon', 'strokeWidth'), s(off, '.icon', 'strokeWidth')], weight: [s(on, null, 'fontWeight'), s(off, null, 'fontWeight')], bar: [s(on, null, 'borderTopColor'), s(off, null, 'borderTopColor')], current: on.getAttribute('aria-current') };
  });
  assert.notEqual(r.bg[0], r.bg[1], 'background');
  assert.ok(parseFloat(r.icon[0]) > parseFloat(r.icon[1]), 'icon weight');
  assert.ok(Number(r.weight[0]) > Number(r.weight[1]), 'label weight');
  assert.notEqual(r.bar[0], r.bar[1], 'edge bar'); assert.equal(r.bar[1], 'rgba(0, 0, 0, 0)', 'edge bar off');
  assert.equal(r.current, 'true');
  await page.context().close();
});

// Exercise both browser viewport models; the physical Safari keyboard/VoiceOver still need a phone.
for (const [view, sel, wrap] of [['home', '#commandInput', '#homeComposer'], ['ask', '#chatInput', '.view.active .composer-wrap']]) {
  await check(`${view}: focus without an on-screen keyboard keeps the tabs, visual viewport resize docks the composer`, async () => {
    const page = await open(phone, '#home', { safe: { top: 0, left: 0, right: 0, bottom: 34 } });
    if (view === 'ask') await page.evaluate(() => window.LocalAIRouter.open('ask'));
    await page.locator(sel).focus();
    assert.equal(await page.locator('#uxMobileNav').isVisible(), true, 'hardware keyboard focus must not hide tabs');
    await page.evaluate(() => {
      const vv = window.visualViewport;
      Object.defineProperty(vv, 'height', { configurable: true, value: 500 });
      vv.dispatchEvent(new Event('resize'));
    });
    await page.locator('#uxMobileNav').waitFor({ state: 'hidden' });
    await page.waitForFunction(w => document.querySelector(w).getBoundingClientRect().bottom <= 501, wrap);
    if (shots) await page.screenshot({ path: `${shots}/iphone-${view}-keyboard.png` });
    // Safari can restore the viewport while the field still has focus.
    await page.evaluate(() => {
      const vv = window.visualViewport;
      delete vv.height;
      vv.dispatchEvent(new Event('resize'));
    });
    await page.locator('#uxMobileNav').waitFor({ state: 'visible' });
    await page.waitForFunction(w => document.querySelector(w).getBoundingClientRect().bottom <= document.getElementById('uxMobileNav').getBoundingClientRect().top + 1, wrap);
    // Leaving while the keyboard is open also restores navigation, without relying on focusout.
    await page.evaluate(() => {
      document.addEventListener('focusout', e => e.stopPropagation(), { capture: true, once: true });
      const vv = window.visualViewport;
      Object.defineProperty(vv, 'height', { configurable: true, value: 500 });
      vv.dispatchEvent(new Event('resize'));
    });
    await page.locator('#uxMobileNav').waitFor({ state: 'hidden' });
    await page.evaluate(() => window.LocalAIRouter.go('#work'));
    await page.waitForSelector('#work.view.active');
    await page.locator('#uxMobileNav').waitFor({ state: 'visible' });
    await page.context().close();
  });
}

for (const vp of [{ width: 844, height: 390 }, { width: 932, height: 430 }]) {
  for (const touch of [true, false]) {
    await check(`${vp.width}×${vp.height}: ${touch ? 'touch keeps the five tabs above side and bottom insets' : 'desktop keeps its rail'}`, async () => {
      const page = await open(vp, '#home', { touch, safe: { top: 0, bottom: 21, left: 47, right: 47 } });
      assert.equal(await page.locator('#uxMobileNav').isVisible(), touch);
      assert.equal(await page.locator('.app>aside').isVisible(), !touch);
      if (touch) {
        const r = await page.locator('#uxMobileNav button').evaluateAll(bs => bs.map(b => { const r = b.getBoundingClientRect(); return { l: r.left, r: r.right, h: r.height, w: r.width, b: r.bottom }; }));
        assert.equal(r.length, 5);
        assert.ok(r.every(x => x.l >= 47 && x.r <= vp.width - 47 && x.h >= 44 && x.w >= 44 && x.b <= vp.height - 21));
        if (shots) await page.screenshot({ path: `${shots}/iphone-landscape-${vp.width}.png` });
      }
      await page.context().close();
    });
  }
}

await check('bottom tabs remember Library, keep Home a reset, and do not remember the System detail card', async () => {
  const page = await open(phone, '#library');
  const active = view => page.waitForSelector(`#${view}.view.active`);
  const tab = id => page.locator(`#uxMobileNav [data-domain="${id}"]`).tap();
  await active('library');
  await tab('work'); await active('work');
  await tab('projects'); await active('library');
  assert.equal(new URL(page.url()).hash, '#library');
  await page.goBack(); await active('work');
  await page.goForward(); await active('library');
  await page.evaluate(() => window.LocalAIRouter.go('#models')); await active('models');
  await tab('work'); await active('work');
  await tab('system'); await active('system');
  assert.equal(await page.locator('#uxContextDomain').innerText(), 'System');
  assert.equal(await page.locator('#uxContextDomain').isVisible(), true);
  assert.equal(await page.locator('#uxContextView').innerText(), 'Assistant');
  await page.evaluate(() => window.LocalAIRouter.go('#inbox')); await active('inbox');
  await tab('home'); await active('home');
  await page.context().close();
});

// The composer must clear the tab bar at any text size: at 200% the bar is taller than the stylesheet's first guess.
for (const vp of [{ width: 390, height: 844 }, { width: 360, height: 740 }]) for (const [view, wrap, field] of [['#ask', '.view.active .composer-wrap', '#chatInput'], ['#home', '#homeComposer', '#commandInput']]) for (const keyboard of [false, true]) {
  await check(`${vp.width}x${vp.height}, text at 200%, ${view} ${keyboard ? 'keyboard open' : 'keyboard closed'}: the composer clears the tab bar and its field is fully visible`, async () => {
    const page = await open(vp, '#home', { text: true });
    if (view === '#ask') await page.evaluate(() => window.showView('ask')); // #ask is an alias of Home's address; the Chat page opens by showView
    await page.waitForTimeout(500);
    if (keyboard) { await page.focus(field); await page.setViewportSize({ width: vp.width, height: Math.round(vp.height * 0.5) }); await page.waitForTimeout(500); }
    const r = await page.evaluate(([w, f]) => {
      const box = e => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right }; };
      const nav = document.getElementById('uxMobileNav'), navShown = getComputedStyle(nav).display !== 'none';
      return { wrap: box(document.querySelector(w)), field: box(document.querySelector(f)), nav: navShown ? box(nav) : null, vh: innerHeight };
    }, [wrap, field]);
    if (r.nav) assert.ok(r.wrap.bottom <= r.nav.top + 0.5 || r.wrap.top >= r.nav.bottom, `composer ${Math.round(r.wrap.top)}-${Math.round(r.wrap.bottom)} meets tab bar ${Math.round(r.nav.top)}-${Math.round(r.nav.bottom)}: ${JSON.stringify(r)}`);
    assert.ok(r.field.top >= -0.5 && r.field.bottom <= r.vh + 0.5, `field not fully on screen: ${JSON.stringify(r)}`);
    if (r.nav) assert.ok(r.field.bottom <= r.nav.top + 0.5, `field under the tab bar: ${JSON.stringify(r)}`);
    await page.context().close();
  });
}

// The bell's count sits beside the icon, never over it, at any text size and phone width.
for (const w of [320, 360, 390, 430]) for (const label of ['2', '99+']) {
  await check(`${w}px, text at 200%: the bell count (${label}) does not touch the bell icon and the header does not overflow`, async () => {
    const page = await open({ width: w, height: 800 }, '#home', { text: true });
    await page.evaluate(t => { document.getElementById('uxInboxBtn').dataset.empty = 'false'; document.getElementById('uxInboxCount').textContent = t; }, label); // geometry only: the count's value is not what is tested
    await page.waitForTimeout(200);
    const r = await page.evaluate(() => {
      const btn = document.getElementById('uxInboxBtn'), b = document.getElementById('uxInboxCount'), ico = btn.querySelector('svg');
      const box = e => { const x = e.getBoundingClientRect(); return { l: x.left, r: x.right, t: x.top, b: x.bottom, w: x.width, h: x.height }; };
      const bar = document.getElementById('uxContextBar');
      return { badge: box(b), icon: box(ico), btn: box(btn), shown: getComputedStyle(b).display !== 'none', overflowX: document.documentElement.scrollWidth > innerWidth, barScroll: bar.scrollWidth > bar.clientWidth + 1, vw: innerWidth };
    });
    assert.ok(r.shown && r.badge.w > 0, 'the count is shown: ' + JSON.stringify(r));
    const ix = Math.min(r.badge.r, r.icon.r) - Math.max(r.badge.l, r.icon.l), iy = Math.min(r.badge.b, r.icon.b) - Math.max(r.badge.t, r.icon.t);
    assert.ok(!(ix > 0 && iy > 0), `badge overlaps the bell icon by ${ix.toFixed(1)}x${iy.toFixed(1)}: ${JSON.stringify(r)}`);
    assert.ok(r.badge.r <= r.vw + 0.5 && r.badge.l >= -0.5, 'badge inside the screen');
    assert.equal(r.overflowX, false); assert.equal(r.barScroll, false);
    await page.context().close();
  });
}

// (2) Scrolling with a taller bar: 200% text and a notch (safe-area top inset). The strip must sit exactly under the bar.
for (const [label, opts] of [['normal', {}], ['text at 200%', { text: true }], ['safe-area top 47px', { inset: 47 }], ['text at 200% and safe-area top 47px', { text: true, inset: 47 }]]) {
  await check(`scrolling (${label}): the document scrolls; header and page strip stay stacked with no gap or overlap`, async () => {
    const page = await open(phone, '#library', opts);
    await page.waitForTimeout(400);
    const h = await page.evaluate(() => ({ doc: document.documentElement.scrollHeight, vh: innerHeight, strip: !!document.getElementById('uxPageStrip') && getComputedStyle(document.getElementById('uxPageStrip')).display !== 'none' }));
    assert.ok(h.strip, 'Library shows a page strip');
    await page.evaluate(() => document.querySelector('main').insertAdjacentHTML('beforeend', '<div id="tallPad" style="height:3000px"></div>'));
    for (const y of [0, 400, 1500]) {
      await page.evaluate(v => window.scrollTo(0, v), y);
      await page.waitForTimeout(150);
      const r = await page.evaluate(() => {
        const b = document.getElementById('uxContextBar').getBoundingClientRect(), s = document.getElementById('uxPageStrip').getBoundingClientRect();
        return { barTop: b.top, barBottom: b.bottom, stripTop: s.top, sy: scrollY };
      });
      if (y) assert.ok(r.sy > 0, 'the document scrolled, not an inner box');
      if (y) assert.ok(Math.abs(r.barTop) <= 0.5, `bar stays at the top at scroll ${y}: ${JSON.stringify(r)}`);
      assert.ok(Math.abs(r.stripTop - r.barBottom) <= 0.5, `strip sits ${r.stripTop - r.barBottom}px from the bar at scroll ${y}: ${JSON.stringify(r)}`);
    }
    await page.context().close();
  });
}

// (3) Selection: one tab, said four ways; hidden pages light the area that owns them.
await check('tab bar: tapping each area marks exactly one tab (aria-current and data-active) with non-colour cues', async () => {
  const page = await open(phone, '#home');
  const ids = await page.evaluate(() => window.LocalAIViews.DOMAINS.map(d => d.id));
  assert.equal(ids.length, 5);
  for (const id of ids) {
    await page.tap(`#uxMobileNav [data-domain="${id}"]`);
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => {
      const tabs = [...document.querySelectorAll('#uxMobileNav [data-domain]')];
      const on = tabs.filter(t => t.dataset.active === 'true'), cur = tabs.filter(t => t.getAttribute('aria-current') === 'true');
      const off = tabs.find(t => t.dataset.active !== 'true'), g = (e, sel, p) => getComputedStyle(sel ? e.querySelector(sel) : e)[p];
      const e = on[0];
      return { on: on.map(t => t.dataset.domain), cur: cur.map(t => t.dataset.domain), n: tabs.length, domain: document.body.dataset.domain,
        cues: { bg: g(e, 'b', 'backgroundColor') !== g(off, 'b', 'backgroundColor'), icon: parseFloat(g(e, '.icon', 'strokeWidth')) > parseFloat(g(off, '.icon', 'strokeWidth')), weight: Number(g(e, null, 'fontWeight')) > Number(g(off, null, 'fontWeight')), edge: g(e, null, 'borderTopColor') !== g(off, null, 'borderTopColor') } };
    });
    assert.deepEqual(r.on, [id], `data-active after tapping ${id}`);
    assert.deepEqual(r.cur, [id], `aria-current after tapping ${id}`);
    assert.equal(r.n, 5);
    assert.deepEqual(r.cues, { bg: true, icon: true, weight: true, edge: true }, `non-colour cues for ${id}`);
  }
  await page.context().close();
});
for (const [hash, owner] of [['ask', 'home'], ['create', 'home'], ['runs', 'work'], ['spreadsheets', 'work']]) {
  await check(`tab bar: the hidden page ${hash} lights its owning area (${owner})`, async () => {
    const page = await open(phone, '#home');
    await page.evaluate(v => window.showView(v), hash);
    await page.waitForTimeout(400);
    const r = await page.evaluate(() => ({ on: [...document.querySelectorAll('#uxMobileNav [data-active="true"]')].map(t => t.dataset.domain), cur: [...document.querySelectorAll('#uxMobileNav [aria-current="true"]')].map(t => t.dataset.domain), view: document.body.dataset.view }));
    assert.deepEqual(r.on, [owner], JSON.stringify(r)); assert.deepEqual(r.cur, [owner], JSON.stringify(r));
    await page.context().close();
  });
}

// (4) Text enlargement on the tab bar.
for (const width of [320, 390, 430]) await check(`${width}px text at 200%: tab bar labels sit inside their column and the page does not scroll sideways`, async () => {
  const page = await open({ ...phone, width }, '#home');
  const label = page.locator('#uxMobileNav button span').first();
  const defaultSize = await label.evaluate(e => parseFloat(getComputedStyle(e).fontSize));
  await bigText(page);
  await page.waitForTimeout(300);
  const r = await page.evaluate(() => {
    const tabs = [...document.querySelectorAll('#uxMobileNav button')];
    const cols = tabs.map(t => t.getBoundingClientRect()), out = [];
    tabs.forEach((t, i) => { const sp = t.querySelector('span'), rg = document.createRange(); rg.selectNodeContents(sp); const tr = rg.getBoundingClientRect(), c = cols[i];
      if (tr.left < c.left - 0.5 || tr.right > c.right + 0.5 || tr.top < c.top - 0.5 || tr.bottom > Math.min(c.bottom, innerHeight) + 0.5 ||
          rg.getClientRects().length !== 1 || sp.scrollWidth > sp.clientWidth + 1) out.push(sp.textContent); });
    const overlap = cols.some((a, i) => cols.slice(i + 1).some(b => a.left < b.right - 0.5 && b.left < a.right - 0.5 && a.top < b.bottom - 0.5 && b.top < a.bottom - 0.5));
    return { out, overlap, overflowX: document.documentElement.scrollWidth > innerWidth, fs: getComputedStyle(tabs[0]).fontSize };
  });
  assert.deepEqual(r.out, [], JSON.stringify(r)); assert.equal(r.overlap, false); assert.equal(r.overflowX, false);
  assert.ok(parseFloat(r.fs) >= defaultSize * 1.9, `text grew from ${defaultSize}px to ${r.fs}`);
  if (shots) await page.screenshot({ path: `${shots}/iphone-large-text-${width}.png` });
  await page.context().close();
});

// (5) Windows services down: each is named, none is empty or healthy, and the shell still renders.
const svc = (down, state = 'DOWN') => () => ({ services: [['ollama', 'Ollama'], ['comfy', 'ComfyUI'], ['gridcraft', 'GridCraft'], ['artcraft', 'ArtCraft']].map(([name, label]) => ({ name, label, state: name === down ? state : 'HEALTHY', required: true, impact: `${label} is not answering.` })), models: { defaultInstalled: true }, images: { available: true }, version: '1' });
for (const down of ['ollama', 'comfy', 'gridcraft', 'artcraft']) {
  const label = { ollama: 'Ollama', comfy: 'ComfyUI', gridcraft: 'GridCraft', artcraft: 'ArtCraft' }[down];
  await check(`${down} down: Home and Status name it as down; the shell still renders`, async () => {
    const stat = r => json(r, { overall: 'DOWN', checkedAt: new Date().toISOString(), services: svc(down)().services, certification: {} });
    const page = await open(phone, '#home', { capabilities: svc(down), status: stat });
    await page.waitForFunction(l => document.getElementById('home')?.innerText.includes(l + ' is down'), label, { timeout: 8000 }).catch(() => {});
    const home = await page.evaluate(() => document.getElementById('home').innerText);
    assert.match(home, new RegExp(`${label} is down`), `Home names ${label} as down`);
    assert.doesNotMatch(home, /Nothing needs you/i);
    await page.evaluate(() => window.showView('status')); await page.waitForTimeout(500);
    const rows = await page.evaluate(() => [...document.querySelectorAll('#serviceList li')].map(li => li.innerText.replace(/\s+/g, ' ')));
    const row = rows.find(x => x.includes(label));
    assert.ok(row && /Down/.test(row), `Status row for ${label}: ${JSON.stringify(rows)}`);
    assert.ok(rows.filter(x => /Healthy/.test(x)).length === 3, 'the other three read healthy');
    assert.ok(await page.locator('#uxMobileNav button').count() === 5 && await page.locator('#uxContextBar').isVisible(), 'shell renders');
    await page.context().close();
  });
}
await check('both service reads failing (502): Home and Status say the check failed, never ready or empty; the shell renders', async () => {
  const page = await open(phone, '#home', { capStatus: 502, capabilities: () => ({ error: 'bad gateway' }), status: r => json(r, { error: 'bad gateway' }, 502) });
  await page.waitForFunction(() => /Status unavailable/.test(document.getElementById('home')?.innerText || ''), null, { timeout: 15000 });
  const home = await page.evaluate(() => document.getElementById('home').innerText);
  assert.doesNotMatch(home, /Nothing needs you|Everything is ready/i);
  await page.evaluate(() => window.showView('status')); await page.waitForTimeout(600);
  const st = await page.evaluate(() => ({ summary: document.getElementById('statusSummary').textContent, err: document.querySelector('#serviceList .status-error')?.textContent || '', dot: document.getElementById('homeState').textContent }));
  assert.match(st.summary, /Couldn't check the services/); assert.match(st.err, /couldn't be read/); assert.equal(st.dot, 'Unavailable');
  assert.ok(await page.locator('#uxMobileNav button').count() === 5, 'shell renders');
  await page.context().close();
});

// (6) Keep the fixed bottom nav free of iOS Safari detachment triggers (backdrop-filter and container-type on the fixed host).
await check('mobile nav stays viewport-fixed at bottom without backdrop-filter or containment on the fixed host', async () => {
  const page = await open(phone, '#home', { safe: { top: 47, bottom: 34, left: 0, right: 0 } });
  await page.evaluate(() => { document.getElementById('home').style.minHeight = '2400px'; window.scrollTo(0, 600); });
  await page.waitForTimeout(150);
  const r = await page.evaluate(() => {
    const nav = document.getElementById('uxMobileNav'), list = nav.querySelector('.ux-mobile-nav__list');
    const ncs = getComputedStyle(nav), lcs = list ? getComputedStyle(list) : null, bcs = getComputedStyle(document.body);
    const rect = nav.getBoundingClientRect();
    return {
      pos: ncs.position, bottom: ncs.bottom, width: rect.width, vw: innerWidth,
      navBottom: rect.bottom, vh: innerHeight,
      backdrop: ncs.backdropFilter, container: ncs.containerType,
      listContainer: lcs?.containerType || null, bodyPadBottom: bcs.paddingBottom
    };
  });
  assert.equal(r.pos, 'fixed');
  assert.equal(r.bottom, '0px');
  assert.ok(Math.abs(r.navBottom - r.vh) <= 1, `nav bottom ${r.navBottom} vs viewport ${r.vh}`);
  assert.ok(Math.abs(r.width - r.vw) <= 1, `nav width ${r.width} vs viewport ${r.vw}`);
  assert.equal(r.backdrop, 'none', 'fixed bottom nav must not inherit backdrop-filter');
  assert.equal(r.container, 'normal', 'fixed bottom nav must not set container-type directly');
  assert.equal(r.listContainer, 'inline-size', 'inner nav list keeps inline-size container queries');
  assert.equal(r.bodyPadBottom, '0px', 'body does not duplicate bottom safe-area padding on phone');
  await page.context().close();
});

// (7) axe on the changed regions at phone width.
await check('axe: Home at 390 px, tab bar, header bar and page strip have no violations', async () => {
  const { addAxe } = await import('./axe-helper.mjs');
  const { fileURLToPath } = await import('node:url'); const { dirname, join } = await import('node:path');
  const page = await open(phone, '#library');
  await page.waitForTimeout(500);
  await addAxe(page, join(dirname(fileURLToPath(import.meta.url)), 'vendor', 'axe.min.js'));
  for (const v of ['library', 'home']) {
    await page.evaluate(x => window.showView(x), v); await page.waitForTimeout(500);
    const res = await page.evaluate(() => window.axe.run({ include: [['#uxMobileNav'], ['#uxContextBar'], ['#uxPageStrip']] }, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag22aa', 'best-practice'] } }));
    assert.deepEqual(res.violations.map(x => `${x.id}: ${x.nodes.map(n => n.target.join(' ')).join(', ')}`), [], `axe on ${v}`);
  }
  await page.context().close();
});

if (shots) for (const scheme of ['light', 'dark']) for (const [name, hash] of [['home', '#home'], ['work', '#work'], ['library', '#library']]) {
  const page = await open(phone, hash, { scheme });
  if (name === 'home') await page.waitForSelector('#homeNeedsYou .ui-need', { timeout: 6000 }).catch(() => {});
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${shots}/${name}-390-${scheme}.png` });
  await page.context().close();
}
await browser.close();
if (failures.length) { console.error(`\n${failures.length} failed`); process.exit(1); }
