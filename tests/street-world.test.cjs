'use strict';
const { describe: _describe } = require('node:test');

// ==== street-clock-draw.test.cjs ====
_describe("street-clock-draw.test.cjs", () => {
// The Clock Tower's drawing (app/public/street/clock.js) against a recording fake 2D context: hands on the real local
// time (pinned here with clock.setNow, a CommonJS-only test seam), the minute hand sweeping and the bell swinging only while busy, still hands and a still
// bell when quiet, a boarded belfry and a dark face when down, and only what moves drawn each frame. How it looks is
// checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const clock = require(path.join(__dirname, '..', 'app', 'public', 'street', 'clock.js'));

const job = i => ({ id: 'c' + i, title: 'Automation ' + i, status: 'running' });
const world = (running, waiting = 0, needsYou = 0) => ({ street: { clock: {
  running: Array.from({ length: running }, (_, i) => job(i)), waiting, needsYou: Array.from({ length: needsYou }, (_, i) => job(9 + i)), failedUnseen: [] } } });
const BRONZE = '#c08a3e', FACE = '#f6eed6', AMBER = '#ffc640', TAU = Math.PI * 2;
const at = (h, m) => clock.setNow(() => new Date(2026, 9, 28, h, m, 0));
test.afterEach(() => clock.setNow(null));
// Each hand is drawn as translate(face centre) then rotate(angle), hour hand first; the face sits below the belfry
// (y > 150) and the bell hangs in it (translate to its pivot, y < 150, then rotate).
const turns = (rec, below) => rec.args.filter((a, i) => a[0] === 'rotate' && rec.args[i - 1]?.[0] === 'translate' && (rec.args[i - 1][2] > 150) === below).map(a => a[1]);
const hands = rec => { const h = turns(rec, true); return h.length ? h.slice(-2) : null; };
const near = (a, b) => Math.abs(((a - b) % TAU + TAU + Math.PI) % TAU - Math.PI) < 1e-6;
const bellAngle = rec => turns(rec, false)[0];

test('setup: Clock Tower, 140 wide, roof line at 60, a clock that reads the real time', () => {
  assert.equal(clock.id, 'clock'); assert.equal(clock.width, 140); assert.equal(clock.roof, 60);
  assert.equal(clock.chip(clock.state(world(1))).title, 'Clock Tower');
  assert.equal(typeof clock.lights, 'function'); // its lights: street-night.test.cjs
  assert.equal(clock.now, undefined, 'no clock on the def');
});

test('busy: the hands and the bell are in the live frame only, the hands read the real time between sweeps', () => {
  at(3, 0);
  const r = draw(clock, world(1), 3000);
  assert.ok(stops(r.liveRec).includes(BRONZE), 'the bell swings in the live frame');
  assert.ok(!stops(r.stillRec).includes(BRONZE), 'and is not in a busy still');
  assert.equal(hands(r.stillRec), null, 'no hands in a busy still');
  const [h, m] = hands(r.liveRec);
  assert.ok(near(h, TAU / 4), 'hour hand at 3'); assert.ok(near(m, 0), 'minute hand at 12');
  at(10, 30);
  const [h2, m2] = hands(draw(clock, world(1), 3000).liveRec);
  assert.ok(near(h2, TAU * 10.5 / 12), 'hour hand half past 10'); assert.ok(near(m2, Math.PI), 'minute hand at 6');
});

test('busy: the minute hand sweeps fast and the bell swings, both with t', () => {
  at(3, 0);
  const ms = [0, 200, 400, 600, 800].map(t => hands(draw(clock, world(1), t).liveRec)[1]);
  assert.equal(new Set(ms.map(x => x.toFixed(4))).size, ms.length, 'the minute hand moves frame to frame: ' + ms);
  const hs = [0, 400, 800].map(t => hands(draw(clock, world(1), t).liveRec)[0]);
  assert.ok(hs.every(x => near(x, TAU / 4)), 'the hour hand keeps the real hour');
  const bs = [0, 300, 700, 1100].map(t => bellAngle(draw(clock, world(1), t).liveRec));
  assert.ok(new Set(bs.map(x => x.toFixed(4))).size >= 3, 'the bell swings: ' + bs);
  assert.ok(bs.every(b => Math.abs(b) < .6), 'within its arch');
});

test('quiet: still hands at the time of the rebuild, a still bell, no glow, nothing live at any t', () => {
  at(3, 0);
  for (const t of [0, 500, 77777]) {
    const q = draw(clock, world(0), t);
    assert.deepEqual(q.liveRec.log, [], 'nothing moves');
    assert.equal(q.calls.glow || 0, 0); assert.equal(q.calls.rays || 0, 0);
    assert.ok(stops(q.stillRec).includes(BRONZE), 'the bell hangs in the still');
    const [h, m] = hands(q.stillRec);
    assert.ok(near(h, TAU / 4) && near(m, 0), 'the still shows 3:00');
  }
  at(9, 15);
  const [h, m] = hands(draw(clock, world(0)).stillRec);
  assert.ok(near(h, TAU * 9.25 / 12) && near(m, TAU / 4), 'a later rebuild shows the later time');
  assert.equal(clock.stillKey(clock.state(world(0))), 'unlit', 'the key does not depend on the time');
});

// The engine caches a still by its stillKey and stamp; only the stillKey counts as a change (one that moves the camera).
test('stamp: a quiet tower stamps its still with the hour and five-minute step, so the hands are redrawn every 5 minutes; busy and down do not', () => {
  at(3, 59); const a = clock.stamp(clock.state(world(0)));
  at(4, 0); const b = clock.stamp(clock.state(world(0)));
  at(4, 4); const b2 = clock.stamp(clock.state(world(0)));
  at(4, 5); const c = clock.stamp(clock.state(world(0)));
  assert.equal(a, '3:11'); assert.equal(b, '4:0'); assert.equal(b2, '4:0', 'same 5 minutes: same stamp'); assert.equal(c, '4:1');
  at(4, 0);
  assert.equal(clock.stamp(clock.state(world(0, 0, 1))), '4:0', 'needs you only: still hands too');
  assert.equal(clock.stamp(clock.state(world(1))), '', 'busy: the hands are live');
  assert.equal(clock.stamp(clock.state({ street: null })), '', 'down: no hands');
});

test('an automation that needs you: lit and still, hands and the cue in the still, an empty live frame', () => {
  at(3, 0);
  const r = draw(clock, world(0, 0, 1));
  assert.equal(clock.stillKey(r.s), 'ask');
  assert.ok(fills(r.stillRec).includes(AMBER), 'the cue is in the still');
  assert.ok(hands(r.stillRec), 'still hands'); assert.ok(stops(r.stillRec).includes(BRONZE), 'a still bell');
  assert.ok((r.still.glow || 0) > 0, 'the face is lit');
  assert.deepEqual(r.liveRec.log, [], 'nothing moves');
  const both = draw(clock, world(1, 0, 1));
  assert.ok(!fills(both.stillRec).includes(AMBER)); assert.ok(fills(both.liveRec).includes(AMBER), 'busy with an ask: the cue rides the live frame');
});

test('down: a boarded belfry and a dark face, no hands, no bell, no light at all', () => {
  const d = draw(clock, { street: null });
  assert.ok(d.s.down);
  assert.ok(d.still.boards >= 1, 'the belfry is boarded');
  assert.ok(!stops(d.stillRec).includes(FACE) && !fills(d.stillRec).includes(FACE), 'the face is dark');
  assert.ok(!hands(d.stillRec)); assert.ok(!stops(d.stillRec).includes(BRONZE));
  assert.equal(d.calls.glow || 0, 0); assert.equal(d.stillRec.log.filter(m => m === 'createRadialGradient').length, 0, 'no light');
  assert.deepEqual(d.liveRec.log, []);
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [world(3, 2, 1), world(1), world(0, 0, 1), world(0), { street: null }]) for (const t of [0, 16, 1e6]) assertClean(draw(clock, w, t));
});

test('a busy frame draws only what moves', () => {
  at(3, 0);
  const r = draw(clock, world(1, 1), 900);
  for (const col of [FACE, '#3f8f7c']) {
    assert.ok(stops(r.stillRec).includes(col) || fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!stops(r.liveRec).includes(col) && !fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.equal(r.live.tex || 0, 0); assert.equal(r.live.steel || 0, 0); assert.equal(r.live.glow || 0, 0);
});
});

// ==== street-world.test.cjs ====
_describe("street-world.test.cjs", () => {
// ==== street-art.test.cjs ====
(() => {
// Main Street's drawing kit (app/public/street/art.js), run against a recording fake 2D context: every helper draws
// without throwing, and none ever turns image smoothing off (the street is drawn at full resolution, never pixelated).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'public', 'street', 'art.js'), 'utf8');

function load() {
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: 'art.js' });
  return ctx.window.LocalAIStreetArt;
}

// A 2D context that records every call and property set. Gradients and patterns are objects with addColorStop.
function fakeCtx() {
  const log = [], sets = [], props = { canvas: { width: 800, height: 360 } };
  const grad = () => ({ addColorStop(o, c) { log.push('addColorStop'); assert.ok(o >= 0 && o <= 1, `stop ${o} in [0,1]`); assert.equal(typeof c, 'string'); } });
  const ctx = new Proxy(props, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k !== 'string') return undefined;
      return (...a) => {
        log.push(k);
        for (const v of a) if (typeof v === 'number') assert.ok(Number.isFinite(v), `${k} got a finite number`);
        if (k === 'createLinearGradient' || k === 'createRadialGradient' || k === 'createPattern') return grad();
        if (k === 'measureText') return { width: 10 };
        if (k === 'getTransform') return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
        return undefined;
      };
    },
    set(t, k, v) { sets.push([k, v]); t[k] = v; return true; },
  });
  return { ctx, log, sets };
}

const A = load();

function callAll(ctx, t) {
  A.brick(ctx, 0, 0, 120, 80, {});
  A.brick(ctx, 0, 0, 120, 80, { tone: 'side' });
  A.brick(ctx, 0, 0, 120, 80, { tone: 'warm' });
  A.brickSide(ctx, 0, 0, 30, 80);
  A.corrugated(ctx, 0, 0, 100, 40);
  A.steel(ctx, 0, 0, 100, 8);
  A.glass(ctx, 0, 0, 80, 60);
  A.glow(ctx, 50, 50, 40, 20, '#ffb04a', 0.6);
  A.rays(ctx, [[0, 0], [10, 0], [30, 80], [5, 80]], '#ffd38a', 0.35);
  A.softShadow(ctx, 50, 300, 60, 6);
  A.person(ctx, 40, 300, {});
  A.crate(ctx, 10, 10, 20);
  A.smoke(ctx, 50, 40, t);
  A.fire(ctx, 0, 0, 40, 60, t);
  A.sidewalk(ctx, 0, 400);
  A.road(ctx, 0, 400);
  A.skyline(ctx, 0, 400, 0);
  A.skyline(ctx, 0, 400, 1);
  A.brickSide(ctx, 0, 0, 30, 80, { skew: 6, tone: 'sand' });
  A.tex(ctx, A.brick, 0, 0, 60, 40, { tone: 'slate' });
  A.plank(ctx, 0, 0, 40, 10, 6);
  A.boards(ctx, 0, 0, 120, 60);
  A.boards(ctx, 0, 0, 30, 80);
  A.lamp(ctx, 20, 40, true);
  A.lamp(ctx, 20, 40, false);
  A.person(ctx, 40, 300, { prop: 'brush', reach: [4, -6], tip: '#ff0000' });
  A.car(ctx, 100, 318, { color: '#3a7bd5', hazard: t % 1, wheel: t * 3 });
  A.car(ctx, 100, 336, {});
  A.beacon(ctx, 120, 106, { glow: t % 1, color: '#ffb02e' });
  A.beacon(ctx, 120, 106, {});
}

test('every helper draws without throwing', () => {
  for (const t of [0, 0.5, 3.7, 1000]) {
    const { ctx, log } = fakeCtx();
    callAll(ctx, t);
    assert.ok(log.includes('fill'), 'something was filled');
    assert.ok(log.includes('createLinearGradient'), 'gradients are used');
  }
  assert.ok(Object.isFrozen(A.palette), 'palette is frozen');
  for (const [k, v] of Object.entries(A.palette)) assert.match(v, /^#[0-9a-f]{6}$/i, `palette.${k} is a colour`);
});

test('helpers leave the context as they found it (save and restore balance)', () => {
  const { ctx, log } = fakeCtx();
  callAll(ctx, 1.2);
  for (const p of ['clipboard', 'wrench', 'tablet', 'hammer', 'brush', null]) A.person(ctx, 0, 300, { prop: p });
  assert.equal(log.filter(m => m === 'save').length, log.filter(m => m === 'restore').length);
});

test('art never turns off smoothing', () => {
  const { ctx, sets } = fakeCtx();
  callAll(ctx, 2);
  for (const p of ['clipboard', 'wrench', 'tablet', 'hammer', 'brush', null]) A.person(ctx, 0, 300, { prop: p, pose: 1 });
  assert.deepEqual(sets.filter(([k, v]) => k === 'imageSmoothingEnabled' && v === false), []);
  assert.ok(!/imageSmoothingEnabled\s*=\s*(false|0)/.test(src), 'art.js never sets imageSmoothingEnabled false');
});

test('person draws every prop', () => {
  const counts = {};
  for (const p of ['clipboard', 'wrench', 'tablet', 'hammer', 'brush', null]) {
    const { ctx, log } = fakeCtx();
    A.person(ctx, 0, 300, { prop: p, vest: '#ff7e46', hat: '#ffc640', skin: '#e9b88f', pose: 0.5 });
    assert.ok(log.includes('fill'), `person with ${p} fills`);
    counts[p] = log.length;
  }
  for (const p of ['clipboard', 'wrench', 'tablet', 'hammer', 'brush']) assert.ok(counts[p] > counts.null, `${p} draws more than no prop`);
});

// The street's traffic: a car (nose right, y its middle, wheels on y + 14) whose hazard lamps glow with hazard 0..1 and
// whose wheels turn by wheel radians, and a roof beacon standing on y whose halo grows with glow 0..1.
test('car and beacon draw, and their lights follow hazard and glow', () => {
  const lights = (fn, o) => { const { ctx, log } = fakeCtx(); fn(ctx, 100, 300, o); return log.filter(m => m === 'createRadialGradient').length; };
  assert.ok(lights(A.car, { hazard: 1 }) > lights(A.car, { hazard: 0 }), 'hazard lamps glow when on');
  assert.ok(lights(A.beacon, { glow: 1 }) > lights(A.beacon, { glow: 0 }), 'the beacon has a halo when it glows');
  for (const fn of [A.car, A.beacon]) {
    const { ctx, log, sets } = fakeCtx();
    fn(ctx, 0, 0, { color: '#c0392b', hazard: 0.5, glow: 0.5, wheel: 1 });
    assert.ok(log.includes('fill'));
    assert.equal(log.filter(m => m === 'save').length, log.filter(m => m === 'restore').length);
    assert.deepEqual(sets.filter(([k, v]) => k === 'imageSmoothingEnabled' && v === false), []);
  }
});
})();

// ==== street-buildings.test.cjs ====
(() => {
// Main Street's first six buildings (app/public/street/*.js): pure state(world), stillKey(state) and chip(state).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const load = n => require(path.join(__dirname, '..', 'app', 'public', 'street', n + '.js'));
const LONG = 'x'.repeat(300);
const item = i => ({ id: 'i' + i });
const src = o => Object.assign({ running: [], waiting: 0, needsYou: [], failedUnseen: [], recent: [] }, o);
const street = o => ({ chat: src(), images: src(), missions: src(), garage: src(), sheets: src(), clock: src(), ...o });
const fits = c => { assert.ok(c.detail.length <= 60); assert.ok(c.detail.endsWith('…')); };

for (const [id, name, width, roof] of [['chat', 'Chat Café', 240], ['images', 'Image Studio', 240], ['missions', 'Missions HQ', 260, 90], ['garage', 'Repair Garage', 240, 160], ['clock', 'Clock Tower', 140, 60]]) {
  test(id + ': state and chip', () => {
    const d = load(id);
    assert.equal(d.id, id); assert.equal(d.width, width);
    if (roof) { assert.equal(d.roof, roof); assert.equal(typeof d.lights, 'function'); } // lights: street-night.test.cjs
    const busy = d.state({ street: street({ [id]: src({ running: [item(1), item(2), item(3)], waiting: 47 }) }) });
    assert.deepEqual(busy, { running: 3, more: 47, needsYou: 0, failed: 0, first: null, firstRun: item(1), down: false });
    assert.deepEqual(d.chip(busy), { title: name, detail: '50 running', tone: 'busy' });
    const need = d.state({ street: street({ [id]: src({ running: [item(1)], needsYou: [item(2), item(3)], failedUnseen: [item(4)] }) }) });
    assert.equal(need.failed, 1);
    assert.deepEqual(d.chip(need), { title: name, detail: '1 running · 2 need you · 1 failed', tone: 'attention' });
    const quiet = d.state({ street: street() });
    assert.deepEqual(d.chip(quiet), { title: name, detail: 'Quiet', tone: 'quiet' });
    const down = d.state({ street: null });
    assert.equal(down.down, true);
    assert.deepEqual(d.chip(down), { title: name, detail: 'Not answering', tone: 'down' });
    // Chat/Images detail is built from counts only (a 300-character title can't reach it), so the cut is unreachable: it stays short.
    const huge = d.state({ street: street({ [id]: src({ running: [item(1)], waiting: 1e300, needsYou: [item(2)] }) }) });
    assert.ok(d.chip(huge).detail.length <= 60);
    assert.notEqual(d.stillKey(busy), d.stillKey(quiet));
    assert.notEqual(d.stillKey(down), d.stillKey(quiet));
    assert.equal(typeof d.drawStill, 'function'); assert.equal(typeof d.drawLive, 'function');
  });
}

test('sheets: state and chip', () => {
  const d = load('sheets');
  assert.equal(d.width, 220);
  const mk = (sheets, st) => d.state({ sheets, street: st || street() });
  const quiet0 = () => mk({ bridge: true, excel: true, inFlight: 0 });
  const busy = mk({ bridge: true, excel: true, inFlight: 1 });
  assert.deepEqual(busy, { working: true, bridge: true, excel: true, needsYou: 0, failed: 0, first: null, down: false });
  assert.equal(d.chip(busy).detail, 'Working');
  const asks = mk({ bridge: true, excel: true, inFlight: 0 }, street({ sheets: src({ needsYou: [item(1)], failedUnseen: [item(2)] }) }));
  assert.deepEqual(d.chip(asks), { title: 'Spreadsheets Office', detail: 'Ready · 1 need you · 1 failed', tone: 'attention' });
  // first: the ask the engine's beacon and stalled car key their pulse on (needs you before a failure); not in the still key.
  assert.deepEqual(asks.first, item(1));
  assert.deepEqual(mk({ bridge: true, excel: true, inFlight: 0 }, street({ sheets: src({ failedUnseen: [item(2)] }) })).first, item(2));
  assert.equal(d.stillKey(asks), d.stillKey(quiet0()));
  assert.deepEqual(d.chip(mk({ bridge: true, excel: true, inFlight: 1 }, street({ sheets: src({ failedUnseen: [item(2)] }) }))), { title: 'Spreadsheets Office', detail: 'Working · 1 failed', tone: 'attention' });
  assert.equal(mk({ bridge: true, excel: true, inFlight: 0 }, street({ sheets: src({ running: [item(1)] }) })).working, true);
  const quiet = mk({ bridge: true, excel: true, inFlight: 0 });
  assert.deepEqual(d.chip(quiet), { title: 'Spreadsheets Office', detail: 'Ready', tone: 'quiet' });
  assert.equal(d.chip(mk({ bridge: true, excel: false, inFlight: 0 })).detail, 'Excel not open');
  const down = mk({ bridge: null, excel: null, inFlight: 0 });
  assert.equal(down.down, true);
  assert.deepEqual(d.chip(down), { title: 'Spreadsheets Office', detail: 'Not answering', tone: 'down' });
  assert.equal(d.state({ sheets: null, street: null }).down, true);
  // Fixed copy only ('Working', 'Ready', 'Excel not open'): a 300-character value cannot reach the detail, so '…' is unreachable.
  assert.ok(d.chip(mk({ bridge: true, excel: false, inFlight: 0 }, street({ sheets: src({ running: [item(1)] }) }))).detail.length <= 60);
  assert.notEqual(d.stillKey(busy), d.stillKey(quiet));
});

test('foundry: state and chip', () => {
  const d = load('foundry');
  assert.equal(d.width, 320);
  const m = (loaded, waiting) => d.state({ models: { loaded, queue: { active: 1, waiting }, busy: false } });
  const busy = m([{ name: 'llama3', sizeMb: 1, vramMb: 1 }, { name: 'b' }], 4);
  assert.deepEqual(busy, { model: 'llama3', loaded: 2, queued: 4, down: false });
  assert.deepEqual(d.chip(busy), { title: 'Model Foundry', detail: 'llama3 loaded · 4 waiting', tone: 'busy' });
  assert.equal(d.chip(m([{ name: 'llama3' }], 0)).detail, 'llama3 loaded');
  const quiet = m([], 0);
  assert.deepEqual(d.chip(quiet), { title: 'Model Foundry', detail: 'No model loaded', tone: 'quiet' });
  const down = m(null, 0);
  assert.equal(down.down, true);
  assert.deepEqual(d.chip(down), { title: 'Model Foundry', detail: 'Not answering', tone: 'down' });
  assert.equal(d.state({ models: null }).down, true);
  fits(d.chip(m([{ name: LONG }], 2)));
  assert.notEqual(d.stillKey(busy), d.stillKey(quiet));
});

test('workshop: state and chip', () => {
  const d = load('workshop');
  assert.equal(d.width, 260);
  const p = o => d.state({ printer: Object.assign({ setUp: true, access: 'ok', state: 'idle', progress: null, minutesLeft: null, errorCode: null }, o) });
  const busy = p({ state: 'printing', progress: 42, minutesLeft: 17 });
  assert.deepEqual(d.chip(busy), { title: 'Workshop Garage', detail: 'Printing · 42% · 17 min left', tone: 'busy' });
  const quiet = p({});
  assert.deepEqual(d.chip(quiet), { title: 'Workshop Garage', detail: 'Idle', tone: 'quiet' });
  const err = p({ state: 'error' });
  assert.equal(err.error, true);
  assert.deepEqual(d.chip(err), { title: 'Workshop Garage', detail: 'Error', tone: 'attention' });
  const off = p({ setUp: false, access: null });
  assert.equal(off.down, false);
  assert.deepEqual(d.chip(off), { title: 'Workshop Garage', detail: 'Not set up', tone: 'quiet' });
  const down = p({ access: 'denied' });
  assert.equal(down.down, true);
  assert.deepEqual(d.chip(down), { title: 'Workshop Garage', detail: 'Not answering', tone: 'down' });
  // Set up but not read yet (the poller's first look is pending): checking, not down, and not boarded.
  const checking = p({ access: null });
  assert.equal(checking.down, false);
  assert.deepEqual(d.chip(checking), { title: 'Workshop Garage', detail: 'Checking…', tone: 'quiet' });
  assert.notEqual(d.stillKey(checking), 'down');
  for (const a of ['denied', 'unreachable', 'error', '', false]) assert.equal(p({ access: a }).down, true, `access ${JSON.stringify(a)} stays down`);
  assert.equal(d.state({ printer: null }).down, true);
  assert.notEqual(d.stillKey(busy), d.stillKey(quiet));
  assert.equal(d.stillKey(p({ state: 'printing', progress: 10 })), d.stillKey(p({ state: 'printing', progress: 90 })));
  fits(d.chip(p({ state: 'printing', progress: 5, minutesLeft: 'y'.repeat(300) })));
  const paused = p({ state: 'paused', progress: 30 });
  assert.deepEqual(d.chip(paused), { title: 'Workshop Garage', detail: 'Paused · 30%', tone: 'quiet' });
  assert.equal(d.chip(p({ state: 'paused' })).detail, 'Paused');
  assert.equal(d.stillKey(paused), d.stillKey(busy));
  for (const st of ['cancelled', 'ended']) assert.equal(d.chip(p({ state: st })).detail, 'Idle');
});

test('kiosk: state and chip', () => {
  const d = load('kiosk');
  assert.equal(d.width, 140);
  const k = o => d.state({ kiosk: Object.assign({ setUp: true, online: true, signIn: true, firmware: '1.2.3' }, o) });
  const on = k({});
  assert.deepEqual(on, { setUp: true, online: true, firmware: '1.2.3', down: false });
  assert.deepEqual(d.chip(on), { title: 'Kiosk Billboard', detail: 'Online · 1.2.3', tone: 'quiet' });
  assert.equal(d.chip(k({ firmware: null })).detail, 'Online');
  const off = k({ setUp: false, online: null, firmware: null });
  assert.deepEqual(d.chip(off), { title: 'Kiosk Billboard', detail: 'Not set up', tone: 'quiet' });
  const down = k({ online: false });
  assert.equal(down.down, true);
  assert.deepEqual(d.chip(down), { title: 'Kiosk Billboard', detail: 'Not answering', tone: 'down' });
  assert.equal(d.state({ kiosk: null }).down, true);
  fits(d.chip(k({ firmware: LONG })));
  assert.notEqual(d.stillKey(on), d.stillKey(off));
});

// The Claude Yard isn't a work building: its chip counts Claude sessions (world.crews), never lists them.
test('yard: state and chip', () => {
  const d = load('yard');
  assert.equal(d.width, 260); assert.equal(d.roof, 180);
  const crews = (w, q, title) => ({ crews: [...Array.from({ length: w }, (_, i) => ({ id: 'k' + i, title: title || 'S' + i, state: 'working' })), ...Array.from({ length: q }, (_, i) => ({ id: 'q' + i, title: title || 'Q' + i, state: 'waiting' }))] });
  for (const [w, q, detail, tone] of [[2, 1, '2 working · 1 waiting', 'busy'], [1, 0, '1 working', 'busy'], [0, 3, '3 waiting', 'quiet'], [0, 0, 'No sessions', 'quiet']])
    assert.deepEqual(d.chip(d.state(crews(w, q))), { title: 'Claude Yard', detail, tone }, `${w} working, ${q} waiting`);
  assert.deepEqual(d.chip(d.state({ crews: null })), { title: 'Claude Yard', detail: 'No sessions', tone: 'quiet' });
  const c = d.chip(d.state(crews(1, 1, LONG)));
  assert.ok(!c.detail.includes('xxx') && !c.title.includes('xxx'), 'a session title never reaches the chip');
  assert.ok(c.detail.length <= 60);
  assert.equal(d.item(d.state(crews(1, 0))), null);
  assert.notEqual(d.stillKey(d.state(crews(1, 0))), d.stillKey(d.state(crews(0, 0))));
});

// animates(state): each building says whether its live layer moves. The engine stops its loop when no building on view
// animates, so a building that says false must draw the same live frame at any t.
const kit = require('./street-draw-kit.cjs');
const pr = o => ({ printer: Object.assign({ setUp: true, access: 'ok', state: 'idle', progress: null, minutesLeft: null, errorCode: null }, o) });
const ANIM = {
  chat: [[{ street: street({ chat: src({ running: [item(1)] }) }) }, true], [{ street: street({ chat: src({ needsYou: [item(1)] }) }) }, false], [{ street: street() }, false], [{ street: null }, false]],
  images: [[{ street: street({ images: src({ running: [item(1)] }) }) }, true], [{ street: street() }, false], [{ street: null }, false]],
  missions: [[{ street: street({ missions: src({ running: [item(1)] }) }) }, true], [{ street: street({ missions: src({ waiting: 2 }) }) }, true], [{ street: street({ missions: src({ needsYou: [item(1)] }) }) }, false], [{ street: street() }, false], [{ street: null }, false]],
  garage: [[{ street: street({ garage: src({ running: [item(1)] }) }) }, true], [{ street: street({ garage: src({ needsYou: [item(1)] }) }) }, false], [{ street: street() }, false], [{ street: null }, false]],
  clock: [[{ street: street({ clock: src({ running: [item(1)] }) }) }, true], [{ street: street({ clock: src({ needsYou: [item(1)] }) }) }, false], [{ street: street() }, false], [{ street: null }, false]],
  sheets: [[{ sheets: { bridge: true, excel: true, inFlight: 1 }, street: street() }, true], [{ sheets: { bridge: true, excel: true, inFlight: 0 }, street: street() }, false], [{ sheets: { bridge: true, excel: false, inFlight: 0 }, street: street() }, false], [{ sheets: null, street: null }, false]],
  foundry: [[{ models: { loaded: [{ name: 'm' }], queue: { waiting: 2 } } }, true], [{ models: { loaded: [], queue: { waiting: 0 } } }, false], [{ models: null }, false]],
  workshop: [[pr({ state: 'printing', progress: 40 }), true], [pr({ state: 'error' }), true], [pr({}), false], [pr({ state: 'paused', progress: 30 }), false], [pr({ access: null }), false], [pr({ setUp: false, access: null }), false], [pr({ access: 'denied' }), false], [{ printer: null }, false]],
  yard: [[{ crews: [{ id: 'a', title: 'A', state: 'working' }] }, true], [{ crews: [{ id: 'a', title: 'A', state: 'waiting' }] }, false], [{ crews: [] }, false], [{ crews: null }, false]],
  kiosk: [[{ kiosk: { setUp: true, online: true, firmware: '1' } }, true], [{ kiosk: { setUp: false, online: null } }, false], [{ kiosk: { setUp: true, online: false } }, false], [{ kiosk: null }, false]],
};
for (const [id, cases] of Object.entries(ANIM)) {
  test(id + ': animates(state) is declared, and a still building draws the same live frame at any t', () => {
    const d = load(id);
    assert.equal(typeof d.animates, 'function', id + ' declares animates');
    for (const [w, want] of cases) {
      const s = d.state(w);
      assert.equal(d.animates(s), want, id + ' ' + JSON.stringify(w).slice(0, 120));
      if (want) continue;
      const frame = t => { const r = kit.draw(d, w, t); return JSON.stringify([r.liveRec.args, r.liveRec.sets]); };
      assert.equal(frame(0), frame(12345), id + ' is still at any t: ' + JSON.stringify(w).slice(0, 120));
      assert.equal(frame(0), frame(777), id + ' is still at any t');
    }
  });
}


test('workshop distinguishes expired readings and a finished print waiting for plate confirmation', () => {
  const d = load('workshop');
  assert.deepEqual(d.chip(d.state({ printer: { setUp: true, access: 'stale', state: null } })),
    { title: 'Workshop Garage', detail: 'Reading expired', tone: 'down' });
  assert.deepEqual(d.chip(d.state({ printer: { setUp: true, access: 'ok', state: 'idle', needsPlateClear: true } })),
    { title: 'Workshop Garage', detail: 'Done · clear the plate', tone: 'attention' });
});
})();

// ==== street-common.test.cjs ====
(() => {
// Main Street's shared building helpers (app/public/street/common.js): cut, count, asks and runsBuilding.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', 'app', 'public', 'street');
const C = require(path.join(dir, 'common.js'));
const item = i => ({ id: 'i' + i });
const src = o => Object.assign({ running: [], waiting: 0, needsYou: [], failedUnseen: [], recent: [] }, o);
const street = o => ({ chat: src(), ...o });

test('cut: short strings pass, long ones end in an ellipsis at n', () => {
  assert.equal(C.cut('abc'), 'abc');
  assert.equal(C.cut('x'.repeat(60)), 'x'.repeat(60));
  assert.equal(C.cut('x'.repeat(61)), 'x'.repeat(59) + '…');
  assert.equal(C.cut('abcdef', 4), 'abc…');
  assert.equal(C.cut('abcd', 4), 'abcd');
});

test('count: a finite positive number floored, else 0', () => {
  for (const [v, want] of [[3, 3], [3.9, 3], [0, 0], [-2, 0], [NaN, 0], [Infinity, 0], ['5', 0], [null, 0], [undefined, 0], [0.5, 0], [1e300, 1e300]]) assert.equal(C.count(v), want, String(v));
});

test('asks: counts and the first item (needs you, then failed)', () => {
  assert.deepEqual(C.asks(undefined), { needsYou: 0, failed: 0, first: null });
  assert.deepEqual(C.asks(src()), { needsYou: 0, failed: 0, first: null });
  assert.deepEqual(C.asks(src({ failedUnseen: [item(4), item(5)] })), { needsYou: 0, failed: 2, first: item(4) });
  assert.deepEqual(C.asks(src({ needsYou: [item(1)], failedUnseen: [item(4)] })), { needsYou: 1, failed: 1, first: item(1) });
});

const B = C.runsBuilding({ id: 'chat', key: 'chat', title: 'Chat Café', width: 240, roof: 'flat' });
const st = o => B.state({ street: street({ chat: src(o) }) });

test('runsBuilding: identity and state', () => {
  assert.equal(B.id, 'chat'); assert.equal(B.width, 240); assert.equal(B.roof, 'flat');
  const busy = st({ running: [item(1), item(2), item(3), item(4)], waiting: 47 });
  assert.equal(busy.running, 3); assert.equal(busy.more, 47); assert.equal(busy.down, false);
  assert.equal(B.state({ street: null }).down, true);
  assert.equal(B.state(null).down, true);
});

test('runsBuilding: chip copy', () => {
  const chip = s => B.chip(s);
  assert.deepEqual(chip(st()), { title: 'Chat Café', detail: 'Quiet', tone: 'quiet' });
  assert.deepEqual(chip(st({ running: [item(1), item(2), item(3)] })), { title: 'Chat Café', detail: '3 running', tone: 'busy' });
  assert.deepEqual(chip(st({ running: [item(1), item(2), item(3)], waiting: 47 })), { title: 'Chat Café', detail: '50 running', tone: 'busy' });
  assert.deepEqual(chip(st({ running: [item(1), item(2)], needsYou: [item(3)] })), { title: 'Chat Café', detail: '2 running · 1 need you', tone: 'attention' });
  assert.deepEqual(chip(st({ failedUnseen: [item(1)] })), { title: 'Chat Café', detail: '1 failed', tone: 'attention' });
  assert.deepEqual(chip(st({ running: [item(1)], needsYou: [item(2)], failedUnseen: [item(3)] })), { title: 'Chat Café', detail: '1 running · 1 need you · 1 failed', tone: 'attention' });
  assert.deepEqual(chip(st({ needsYou: [item(2)] })), { title: 'Chat Café', detail: '1 need you', tone: 'attention' });
  assert.deepEqual(chip(B.state({ street: null })), { title: 'Chat Café', detail: 'Not answering', tone: 'down' });
  assert.ok(chip(st({ running: [item(1)], waiting: 1e300, needsYou: [item(2)] })).detail.length <= 60);
});

test('runsBuilding: stillKey, item and animates', () => {
  assert.equal(B.stillKey(B.state({ street: null })), 'down');
  assert.equal(B.stillKey(st()), 'unlit');
  assert.equal(B.stillKey(st({ running: [item(1)] })), 'lit');
  assert.equal(B.stillKey(st({ needsYou: [item(1)] })), 'ask');
  assert.equal(B.stillKey(st({ running: [item(1)], needsYou: [item(1)] })), 'lit');
  assert.equal(B.stillKey(st({ failedUnseen: [item(1)] })), 'unlit');
  assert.equal(B.item(st()), null);
  assert.deepEqual(B.item(st({ running: [item(1)] })), item(1));
  assert.deepEqual(B.item(st({ running: [item(1)], failedUnseen: [item(2)] })), item(2));
  assert.deepEqual(B.item(st({ running: [item(1)], failedUnseen: [item(2)], needsYou: [item(3)] })), item(3));
  assert.equal(B.animates(st()), false);
  assert.equal(B.animates(st({ running: [item(1)] })), true);
  assert.equal(B.animates(st({ waiting: 2 })), true);
  assert.equal(B.animates(st({ needsYou: [item(1)] })), false, 'needs-you-only is static');
  assert.equal(B.animates(B.state({ street: null })), false);
});

test('every building file declares animates', () => {
  const files = fs.readdirSync(dir).filter(f => f.endsWith('.js') && !['art.js', 'street.js', 'common.js', 'traffic.js', 'night.js'].includes(f));
  assert.ok(files.length >= 6);
  for (const f of files) assert.equal(typeof require(path.join(dir, f)).animates, 'function', f);
});
})();
});
