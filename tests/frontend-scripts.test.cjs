'use strict';
// Every front-end module must be loaded by index.html and precached by the service worker. A merge that resolves the
// one-line <script> list or SHELL by keeping one side silently drops a module (it dropped run-bodies.js once, in #151).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.join(__dirname, '..', 'app', 'public');
// Not a page module: the service worker itself.
const NOT_PAGE_SCRIPTS = new Set(['sw.js']);
const modules = fs.readdirSync(pub).filter(f => f.endsWith('.js') && !NOT_PAGE_SCRIPTS.has(f));

// Loaded on first use, not on every page load (still precached by the service worker): each by the shell file named.
const ON_DEMAND = new Map([['agent-world-watch.js', 'ui.js'], ['model-routing.js', 'ui.js'], ['answer-feedback.js', 'components.js'], ['owner-facts.js', 'ui.js'], ['fact-suggestion-line.js', 'answer-feedback.js'], ['research-page.js', 'ui.js'], ['gpu-panel.js', 'ui.js'], ['qr.js', 'ui.js']]);
// Written for the findings inbox (plan 2026-11-20-research-findings-step-2) and not wired yet: an ES module that no page loads.
const NOT_WIRED = new Set(['research-findings.js']);

test('index.html loads every front-end module', () => {
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  const loaded = new Set([...html.matchAll(/<script[^>]*\ssrc="\/([^"]+\.js)"/g)].map(m => m[1]));
  assert.deepEqual(modules.filter(f => !loaded.has(f) && !ON_DEMAND.has(f) && !NOT_WIRED.has(f)), []);
  for (const [f, by] of ON_DEMAND) assert.ok(fs.readFileSync(path.join(pub, by), 'utf8').includes(`'/${f}'`), `${by} loads ${f} on demand`);
  assert.deepEqual([...ON_DEMAND.keys()].filter(f => loaded.has(f)), [], 'an on-demand module is not in index.html');
});

test('the service worker precaches every front-end module', () => {
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  const shell = sw.match(/const SHELL=\[([^\]]*)\]/);
  assert.ok(shell, 'sw.js defines SHELL');
  const cached = new Set([...shell[1].matchAll(/'\/([^']+\.js)'/g)].map(m => m[1]));
  assert.deepEqual(modules.filter(f => !cached.has(f)), []);
});

// The same for stylesheets: /ui/tokens.css joined the page in #531 without joining the precache, so a phone offline
// would have drawn the kit's parts with no values.
test('the service worker precaches every stylesheet the page links', () => {
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8'), sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  const sheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), shell = sw.match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.ok(sheets.length >= 4);
  assert.deepEqual(sheets.filter(s => !shell.includes(`'${s}'`)), []);
});

// The Archivo font comes from the kit (/ui/tokens.css declares it, relative to /ui/), so the shell precaches that copy;
// app/public/fonts/ held a second, identical copy until it was removed.
test('the service worker precaches the kit font and nothing from /fonts/', () => {
  const shell = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8').match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.ok(shell.includes(`'/ui/archivo-latin-ui.woff2'`), 'sw.js SHELL precaches /ui/archivo-latin-ui.woff2');
  assert.ok(!shell.includes(`'/fonts/`), 'sw.js SHELL lists nothing under /fonts/');
  assert.ok(!fs.existsSync(path.join(pub, 'fonts')), 'app/public/fonts/ is gone; the kit copy is the only one');
});

// Agent World's on-demand modules (app/public/aw/*.js) are not in index.html: ui.js loads the ones in AW_MODS the first
// time the city is on screen, and the service worker precaches them so the city works offline too.
test('every Agent World on-demand module is in the loader and precached, and none is in index.html', () => {
  const aw = fs.readdirSync(path.join(pub, 'aw')).filter(f => f.endsWith('.js')).map(f => f.slice(0, -3)).sort();
  const ui = fs.readFileSync(path.join(pub, 'agent-world-city.js'), 'utf8'), list = ui.match(/AW_MODS=\[([^\]]*)\]/);
  assert.ok(list, 'agent-world-city.js defines AW_MODS');
  assert.deepEqual([...list[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort(), aw);
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8'), shell = sw.match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.deepEqual(aw.filter(m => !shell.includes(`'/aw/${m}.js'`)), []);
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert.deepEqual(aw.filter(m => html.includes(`/aw/${m}.js`)), []);
});

// Main Street's modules (app/public/street/*.js) are not in index.html either: home.js loads the ones in STREET_MODS when
// Home shows the street, and the service worker precaches them so the street works offline too.
test('every Main Street module is in the loader and precached, and none is in index.html', () => {
  const st = fs.readdirSync(path.join(pub, 'street')).filter(f => f.endsWith('.js')).map(f => f.slice(0, -3)).sort();
  const home = fs.readFileSync(path.join(pub, 'home.js'), 'utf8'), list = home.match(/STREET_MODS=\[([^\]]*)\]/);
  assert.ok(list, 'home.js defines STREET_MODS');
  assert.deepEqual([...list[1].matchAll(/'([^']+)'/g)].map(m => m[1]).sort(), st);
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8'), shell = sw.match(/const SHELL=\[([^\]]*)\]/)[1];
  assert.deepEqual(st.filter(m => !shell.includes(`'/street/${m}.js'`)), []);
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert.deepEqual(st.filter(m => html.includes(`/street/${m}.js`)), []);
});

// The Agent World city is its own deferred script, not a section of ui.js (so the kit's literals check can allow-list the
// art). It still has to run after ui.js: it reads LocalAIKit and LocalAIMissionStream, which ui.js's earlier sections set.
test('agent-world-city.js is a deferred script after ui.js in index.html and is precached', () => {
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  const tags = [...html.matchAll(/<script[^>]*\ssrc="\/([^"]+\.js)"[^>]*>/g)];
  const at = f => tags.findIndex(m => m[1] === f);
  assert.ok(at('agent-world-city.js') >= 0, 'index.html has a script tag for agent-world-city.js');
  assert.ok(/\sdefer[\s>]/.test(tags[at('agent-world-city.js')][0]), 'agent-world-city.js is deferred');
  assert.ok(at('ui.js') >= 0 && at('agent-world-city.js') > at('ui.js'), 'it runs after ui.js');
  const shell = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8').match(/const SHELL=\[([^\]]*)\]/);
  assert.ok(shell && shell[1].includes(`'/agent-world-city.js'`), 'sw.js SHELL precaches /agent-world-city.js');
  assert.ok(!fs.readFileSync(path.join(pub, 'ui.js'), 'utf8').includes('// ==== agent-world-city.js ===='), 'the city is not also in ui.js');
});
