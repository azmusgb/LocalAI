'use strict';
// Pi Hub one home, step 5: Local AI wears the appliance-ui kit's colours (dark only), from an untouched synced copy.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const pub = path.join(__dirname, '..', 'app', 'public');
const read = f => fs.readFileSync(path.join(pub, f), 'utf8');

test('the kit copy in app/public/ui is untouched', () => {
  const r = spawnSync(process.execPath, [path.join(pub, 'ui', 'verify.mjs'), path.join(pub, 'ui')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

// Local AI's stylesheet named its colours --ds-* before the kit (they carried the kit's dark values, and a test kept
// them equal). Every rule reads the kit's --ui-* names now, so the --ds-* names are gone: nothing under app/public
// defines or reads one. A --ds-* name nobody defines draws as nothing (Agent World's watch caption read seven of them:
// no radius, and colours from before the kit), so every var() the watch caption reads is a name the kit defines.
test('no --ds-* name is left: the app reads the kit\'s --ui-* values', () => {
  const left = [];
  const walk = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (/\.(css|js|mjs|html)$/.test(e.name)) for (const n of new Set(fs.readFileSync(full, 'utf8').match(/--ds-[a-z0-9-]+/g) || [])) left.push(`${path.relative(pub, full)}: ${n}`);
  } };
  walk(pub);
  assert.deepEqual(left, []);
  const kit = new Set(read('ui/tokens.css').match(/--ui-[a-z0-9-]+(?=\s*:)/g));
  const watch = [...new Set([...read('agent-world-watch.js').matchAll(/var\(\s*(--[\w-]+)/g)].map(m => m[1]))];
  assert.ok(watch.length >= 9, 'the watch caption takes its colours, sizes and radii from variables');
  assert.deepEqual(watch.filter(n => !kit.has(n)), [], 'the watch caption reads a name the kit does not define');
});

// Pi Hub A22 1.3 (step 13, L3): the kit's values come from the kit's own file. index.html loads /ui/tokens.css before
// every other sheet, and Local AI's stylesheet defines no --ui-* name of its own (it used to alias each one, and held
// the small text at 13 px; the kit's sizes are rem on the kit's root curve now, the same as Pi Hub's).
test('the page loads the kit\'s tokens.css first and app.css defines no --ui-* name', () => {
  const sheets = [...read('index.html').matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]);
  assert.deepEqual(sheets, ['/ui/tokens.css', '/ui/components.css', '/app.css', '/ui/needs.css']);
  const own = [...read('app.css').matchAll(/(?:^|[;{\s])(--ui-[a-z0-9-]+)\s*:/g)].map(m => m[1]);
  assert.deepEqual([...new Set(own)], []);
  // L10: the page follows the system's theme (the kit's tokens.css); nothing pins it dark.
  assert.match(read('index.html'), /<html lang="en">/);
  assert.doesNotMatch(read('app.css'), /color-scheme\s*:\s*dark/);
});

// The navy shades from before the kit are gone (and since 1.4, Faceplate, the Slate + Sky ones too) from the app's chrome (the canvas's own night palette, --aw-*, stays).
test('no old navy shades in the app chrome', () => {
  const css = read('app.css').replace(/\s+/g, '');
  const old = ['#0c1828', '#182b45', '#1f2c42', '#8698b1', '#293348', '#aebdd0', '#778597', '#0a0d12', '#090c10',
    'rgba(9,11,15,', 'rgba(7,11,17,', 'rgba(7,10,15,', 'rgba(9,14,22,', 'rgba(4,8,14,',
    '#0b1118', '#121a24', '#1a2431', '#5ab4ff', 'rgba(92,184,255,', 'rgba(90,180,255,', 'Figtree'];
  assert.deepEqual(old.filter(c => css.includes(c)), []);
});

// Fresh look review, 25 Oct: the last colours from before the kit (the lavender logo tile, a periwinkle blue, a navy
// glow, a cyan progress bar, dim nav labels) are gone from the app's own styles.
test('no off-palette colours left in the app chrome', () => {
  const css = read('app.css').replace(/\s+/g, '');
  const old = ['#99c7ff', '#8b75ff', '#a9c4ff', '#7f89ff', 'rgba(111,132,255', 'rgba(121,169,255', '#b9d2ff', '#9fc1ff',
    '#c8b5ff', 'rgba(169,140,255', 'rgba(75,120,210', '#55dff1', '#758398', '#8090a5'];
  assert.deepEqual(old.filter(c => css.includes(c)), []);
});

// Look review: on Services, a printer error on the Workshop display card was plain grey next to a green "Online".
test('a printer error on the Services card is marked as one', () => {
  const ui = read('ui.js'), css = read('app.css').replace(/\s+/g, '');
  assert.match(ui, /box\.dataset\.tone = p\?\.state === 'error' \? 'bad'/);
  assert.ok(css.includes('.ux-int-guidance[data-tone="bad"]{border-left-color:var(--ui-bad);color:var(--ui-text)'));
});

// Look review: phone filter chips cut off with no cue; awkward Signals copy. (Its print-lab command check went with the lab page, N5.)
test('chips fade at the edge, Signals says what to do', () => {
  const css = read('app.css').replace(/\s+/g, '');
  assert.ok(css.includes('.work-chips.ux-tabs{mask-image:linear-gradient(90deg,#000calc(100%-28px),transparent)'));
  assert.ok(read('improve.js').includes('Press Run checks to look for some now.'));
});

// Look review: Inbox cards sat inside another card (a double border); every audit entry carried a full "Open run" button.
test('Inbox is one layer of cards and the audit log opens runs from a small link', () => {
  const css = read('app.css').replace(/\s+/g, '');
  assert.ok(css.includes('#inbox>.card{background:transparent;border:0;padding:0;box-shadow:none;'));
  assert.match(read('app.js'), /<button class="link-btn" type="button" data-open-run=/);
  assert.ok(css.includes('.link-btn{'));
});

// Pi Hub A22 6.4 (step 13, L3): on its own address the Assistant starts with the kit's back bar, "← Pi Hub", where the
// header's "← Home" link was. It is in the page itself, so it is born with Pi Hub's address (N5: nothing waits for a
// script to correct a bare IP); ui.js then keeps it in step with the tool registry, and backbar.js sends a visitor who
// came from a Pi Hub page back to that page.
test('the page starts with the kit\'s back bar to Pi Hub, and the header has no "← Home" link', () => {
  const html = read('index.html'), ui = read('ui.js');
  const bar = '<nav class="ui-backbar" aria-label="Pi Hub"><a id="uxPiHubLink" href="https://hub.rahe-home.duckdns.org/" aria-label="Back to Pi Hub"><span aria-hidden="true">←</span>Pi Hub</a></nav>';
  assert.equal(html.split('class="ui-backbar"').length - 1, 1, 'one bar');
  assert.ok(html.includes('<body>\n' + bar) || html.includes('<body>' + bar), 'the bar is the first thing in the body');
  assert.ok(!/10\.0\.0\.\d+/.test(bar));
  assert.match(html, /<script src="\/ui\/backbar\.js"[^>]*><\/script>/);
  assert.ok(!ui.includes('← Home') && !ui.includes('ux-pihub-link'), 'the header no longer draws its own link');
  assert.match(ui, /q\('#uxPiHubLink'\)/, 'ui.js keeps the bar\'s address in step with the registry');
});
