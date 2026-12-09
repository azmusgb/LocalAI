'use strict';

// ==== street-chat-draw.test.cjs ====
(() => {
// The Chat Café's drawing (app/public/street/chat.js) against a recording fake 2D context: a figure and a bubble per
// running chat (up to 3), the "+" badge only when more wait, no one and no light when quiet or down, and only what moves
// drawn each frame. How it looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { art, draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const chat = require(path.join(__dirname, '..', 'app', 'public', 'street', 'chat.js'));

const job = i => ({ id: 'j' + i, title: 'Job ' + i, status: 'running' });
const world = (running, waiting = 0, needsYou = 0) => ({ street: { chat: {
  running: Array.from({ length: running }, (_, i) => job(i)), waiting, needsYou: Array.from({ length: needsYou }, (_, i) => job(9 + i)), failedUnseen: [] } } });

test('busy: a figure per running chat, up to 3; a waiting one adds the badge, not a figure', () => {
  for (const [n, want] of [[1, 1], [2, 2], [3, 3], [7, 3]]) assert.equal(draw(chat, world(n)).live.person, want, `${n} running`);
  const badge = r => r.liveRec.sets.some(([k, v]) => k === 'fillStyle' && v === '#7a3a10');
  assert.ok(!badge(draw(chat, world(2))), 'no badge with none waiting');
  assert.ok(badge(draw(chat, world(2, 3))), 'a badge when more wait');
});

test('a chat that needs you shows a figure with an amber bubble even with none running', () => {
  const r = draw(chat, world(0, 0, 1));
  assert.equal(r.still.person, 1, 'the figure is in the still');
  assert.ok(fills(r.stillRec).includes('#ffc640'), 'the amber bubble is in the still');
  assert.deepEqual(r.live, {}); assert.deepEqual(r.liveRec.log, [], 'a needs-you-only live frame is empty');
});

test('quiet and down: no one, no light; down is boarded', () => {
  for (const t of [0, 500, 77777]) {
    const q = draw(chat, world(0), t);
    assert.equal(q.calls.person || 0, 0); assert.equal(q.calls.rays || 0, 0);
    assert.equal(q.calls.glow || 0, 0); assert.equal(q.still.lamp, 1);
    // The kit's glow inside lamp() isn't counted above, so count every radial gradient: the wall lamp's is the only light.
    assert.equal(q.stillRec.log.filter(m => m === 'createRadialGradient').length, 1, 'only the wall lamp is lit');
    assert.deepEqual(q.liveRec.log, [], 'nothing moves');
  }
  const d = draw(chat, { street: null });
  assert.ok(d.s.down);
  assert.equal(d.calls.person || 0, 0); assert.equal(d.calls.glow || 0, 0); assert.equal(d.calls.rays || 0, 0);
  assert.ok(d.still.boards >= 2, 'window and door boarded');
  assert.equal(d.stillRec.log.filter(m => m === 'createRadialGradient').length, 0, 'not even the lamp');
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [world(3, 2, 1), world(0), { street: null }]) for (const t of [0, 16, 1e6]) assertClean(draw(chat, w, t));
});

test('a busy frame draws only what moves', () => {
  const r = draw(chat, world(2, 1));
  for (const col of ['#7a5228', '#3c6b57']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.ok(stops(r.stillRec).includes('#6a3d26') && !stops(r.liveRec).includes('#6a3d26'), 'the room is in the still only');
  assert.equal(r.live.brick || 0, 0); assert.equal(r.live.glow || 0, 0); assert.equal(r.live.rays || 0, 0);
  assert.equal(r.still.person || 0, 0, 'people are not in the still');
  assert.ok(art.palette.lamp);
});

test('stills are cached by stillKey: busy and needs-you-only keys differ, and only the ask still holds the cue', () => {
  const busy = draw(chat, world(1)), ask = draw(chat, world(0, 0, 1)), both = draw(chat, world(1, 0, 1));
  assert.notEqual(chat.stillKey(busy.s), chat.stillKey(ask.s));
  assert.equal(chat.stillKey(both.s), chat.stillKey(busy.s), 'running with asks is the busy still');
  assert.equal(ask.still.person, 1); assert.ok(fills(ask.stillRec).includes('#ffc640'), 'the ask still has the cue');
  for (const r of [busy, both]) { assert.equal(r.still.person, undefined, 'a busy still has no static people'); assert.ok(!fills(r.stillRec).includes('#ffc640')); }
});
})();

// ==== street-foundry-draw.test.cjs ====
(() => {
// The Model Foundry's drawing (app/public/street/foundry.js) against a recording fake 2D context: what each state shows
// (a crate per queued job up to 4, fire and smoke only while busy, no worker or light when down), and that it leaves the
// context balanced and never turns smoothing off. How it looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const art = require(path.join(__dirname, '..', 'app', 'public', 'street', 'art.js'));
const foundry = require(path.join(__dirname, '..', 'app', 'public', 'street', 'foundry.js'));
globalThis.Path2D = globalThis.Path2D || class Path2D { constructor(d) { this.d = d; } };

function fakeCtx() {
  const log = [], sets = [], props = {};
  const grad = () => ({ addColorStop(o, c) { log.push('stop:' + c); } });
  const ctx = new Proxy(props, {
    get(t, k) {
      if (k in t) return t[k];
      if (typeof k !== 'string') return undefined;
      return (...a) => {
        log.push(k);
        if (k === 'fill' && a[0] && a[0].d) log.push('fillPath:' + a[0].d);
        for (const v of a) if (typeof v === 'number') assert.ok(Number.isFinite(v), `${k} got a finite number`);
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return grad();
        if (k === 'getTransform') return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
        return undefined;
      };
    },
    set(t, k, v) { sets.push([k, v]); t[k] = v; return true; },
  });
  return { ctx, log, sets };
}

// Draw the still and one live frame with art helpers counted.
function draw(world, t = 1234) {
  const calls = {};
  globalThis.LocalAIStreetArt = Object.fromEntries(Object.entries(art).map(([k, f]) =>
    [k, typeof f === 'function' ? (...a) => { calls[k] = (calls[k] || 0) + 1; return f(...a); } : f]));
  const s = foundry.state(world), { ctx, log, sets } = fakeCtx();
  const env = { night: false, reduced: false, zoom: 1, dpr: 2 };
  foundry.drawStill(ctx, s, env);
  const still = { ...calls };
  foundry.drawLive(ctx, s, t, env);
  globalThis.LocalAIStreetArt = art;
  return { calls, still, log, sets };
}
const world = (loaded, waiting) => ({ models: { loaded, queue: { active: 0, waiting } } });
const busy = q => world([{ name: 'qwen3:14b' }], q);

test('busy: a crate per queued job, up to 4', () => {
  for (const [q, n] of [[0, 0], [1, 1], [2, 2], [4, 4], [9, 4]]) assert.equal(draw(busy(q)).calls.crate || 0, n, `${q} queued`);
});

test('busy burns and smokes; quiet is cold and still; down has no one and no light', () => {
  const b = draw(busy(2));
  assert.ok(b.calls.smoke > 0 && b.calls.rays > 0 && b.calls.person === 1);
  for (const t of [0, 500, 77777]) {
    const q = draw(world([], 3), t);
    assert.equal(q.calls.smoke || 0, 0); assert.equal(q.calls.rays || 0, 0); assert.equal(q.calls.crate || 0, 0);
    assert.equal(q.calls.person, 1, 'the worker still stands in the door');
    assert.ok(!q.log.includes('setLineDash'), 'nothing pours');
  }
  const d = draw(world(null, 0));
  assert.equal(d.calls.person || 0, 0); assert.equal(d.calls.smoke || 0, 0); assert.equal(d.calls.glow || 0, 0);
  assert.equal(d.calls.rays || 0, 0);
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [busy(3), world([], 0), world(null, 0)]) for (const t of [0, 16, 1e6]) {
    const { log, sets } = draw(w, t);
    assert.equal(log.filter(m => m === 'save').length, log.filter(m => m === 'restore').length);
    assert.deepEqual(sets.filter(([k, v]) => k === 'imageSmoothingEnabled' && !v), []);
  }
});

// The still is cached per stillKey and only what moves is drawn each frame (the engine's contract): a busy frame never
// repaints the hall's room, the furnace's brick body, the mould or the belt and its rollers.
test('a busy frame draws only what moves', () => {
  const s = foundry.state(busy(2)), env = { night: false, reduced: false, zoom: 1, dpr: 2 };
  const still = fakeCtx(), live = fakeCtx();
  foundry.drawStill(still.ctx, s, env);
  foundry.drawLive(live.ctx, s, 900, env);
  const P = art.palette, fills = r => r.sets.filter(([k]) => k === 'fillStyle').map(([, v]) => v);
  const statics = [P.belt, '#555c68', '#3a3f48', '#3b2a2a'];
  for (const col of statics) {
    assert.ok(fills(still).includes(col), `the still paints ${col}`);
    assert.ok(!fills(live).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.ok(still.log.includes('stop:' + P.interior0), 'the still paints the hall');
  assert.ok(!live.log.includes('stop:' + P.interior0), 'a busy frame does not repaint the hall');
  assert.ok(!live.log.some(m => m.startsWith('fillPath:M236')), 'a busy frame does not repaint the furnace body');
  assert.ok(!still.log.includes('stop:' + P.furnace0), 'the fire is not in the still');
  assert.ok(live.log.includes('stop:' + P.furnace0), 'the fire burns each frame');
});
})();

// ==== street-garage-draw.test.cjs ====
(() => {
// The Repair Garage's drawing (app/public/street/garage.js) against a recording fake 2D context: a car on a raised lift
// in the open bay with a mechanic under it while busy, sparks now and then, both bays shut and dark when quiet, boarded
// when down, and only what moves drawn each frame. How it looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const garage = require(path.join(__dirname, '..', 'app', 'public', 'street', 'garage.js'));

const job = i => ({ id: 'g' + i, title: 'Fix ' + i, status: 'running' });
const world = (running, waiting = 0, needsYou = 0) => ({ street: { garage: {
  running: Array.from({ length: running }, (_, i) => job(i)), waiting, needsYou: Array.from({ length: needsYou }, (_, i) => job(9 + i)), failedUnseen: [] } } });
const CAR = '#3f7fc4', SPARK = '#fff3b0', AMBER = '#ffc640';
const sparks = r => r.liveRec.sets.some(([k, v]) => (k === 'fillStyle' || k === 'strokeStyle') && v === SPARK);

test('setup: Repair Garage, 240 wide, roof line at 160', () => {
  assert.equal(garage.id, 'garage'); assert.equal(garage.width, 240); assert.equal(garage.roof, 160);
  assert.equal(garage.chip(garage.state(world(1))).title, 'Repair Garage');
  assert.equal(typeof garage.lights, 'function'); // its lights: street-night.test.cjs
});

test('busy: the car is up on the lift in the open bay and the mechanic works under it', () => {
  const r = draw(garage, world(2));
  assert.ok(fills(r.stillRec).includes(CAR), 'the car is in the still');
  assert.equal(r.live.person, 1, 'one mechanic'); assert.equal(r.still.person || 0, 0);
  const a = draw(garage, world(1), 0), b = draw(garage, world(1), 400);
  assert.notDeepEqual(a.liveRec.args, b.liveRec.args, 'the wrench works');
});

test('busy: sparks now and then, not all the time', () => {
  const ts = Array.from({ length: 160 }, (_, i) => i * 50), on = ts.filter(t => sparks(draw(garage, world(1), t)));
  assert.ok(on.length > 0, 'sparks fly sometimes'); assert.ok(on.length < ts.length / 2, 'but not most of the time');
});

test('a job that needs you: lit and still, the mechanic with an amber cue in the still, an empty live frame', () => {
  const r = draw(garage, world(0, 0, 1));
  assert.equal(garage.stillKey(r.s), 'ask');
  assert.equal(r.still.person, 1); assert.ok(fills(r.stillRec).includes(AMBER));
  assert.ok(fills(r.stillRec).includes(CAR), 'the bay is open');
  assert.deepEqual(r.liveRec.log, [], 'nothing moves');
  const both = draw(garage, world(1, 0, 1));
  assert.ok(!fills(both.stillRec).includes(AMBER)); assert.ok(fills(both.liveRec).includes(AMBER));
});

// The pier lamp's glow is drawn inside art.js (lamp), so the glow counts below only cover what garage.js draws itself.
test('quiet: both bays shut, no car, no one, no glow or rays of its own, nothing moves; down: boarded, no radial gradient at all', () => {
  for (const t of [0, 500, 77777]) {
    const q = draw(garage, world(0), t);
    assert.equal(q.calls.person || 0, 0); assert.equal(q.calls.glow || 0, 0); assert.equal(q.calls.rays || 0, 0);
    assert.ok(!fills(q.stillRec).includes(CAR), 'the bays are shut');
    assert.deepEqual(q.liveRec.log, [], 'nothing moves');
  }
  const d = draw(garage, { street: null });
  assert.ok(d.s.down);
  assert.equal(d.calls.person || 0, 0); assert.equal(d.calls.glow || 0, 0); assert.equal(d.calls.rays || 0, 0);
  assert.ok(!fills(d.stillRec).includes(CAR));
  assert.ok(d.still.boards >= 2, 'both bays boarded');
  assert.equal(d.stillRec.log.filter(m => m === 'createRadialGradient').length, 0, 'no light');
  assert.deepEqual(d.liveRec.log, []);
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [world(3, 2, 1), world(1), world(0, 0, 1), world(0), { street: null }]) for (const t of [0, 16, 1e6]) assertClean(draw(garage, w, t));
});

test('a busy frame draws only what moves', () => {
  const r = draw(garage, world(1, 1), 900);
  for (const col of [CAR, '#e05a2a', '#2d3a2a']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.ok(stops(r.stillRec).includes('#5c5e66') && !stops(r.liveRec).includes('#5c5e66'), 'the bay is in the still only');
  assert.equal(r.live.brick || 0, 0); assert.equal(r.live.steel || 0, 0);
});
})();

// ==== street-images-draw.test.cjs ====
(() => {
// The Image Studio's drawing (app/public/street/images.js) against a recording fake 2D context: the painter and the
// filling canvas only while busy, no one and no light when quiet or down, and only what moves drawn each frame. How it
// looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const images = require(path.join(__dirname, '..', 'app', 'public', 'street', 'images.js'));

const job = i => ({ id: 'j' + i, title: 'Job ' + i, status: 'running' });
const world = (running, waiting = 0, needsYou = 0) => ({ street: { images: {
  running: Array.from({ length: running }, (_, i) => job(i)), waiting, needsYou: Array.from({ length: needsYou }, (_, i) => job(9 + i)), failedUnseen: [] } } });
const bands = r => ['#7fc4f0', '#f6d27a', '#e98a5a', '#6aaa6e', '#3f7a4c'].filter(c => fills(r.liveRec).includes(c)).length;

test('busy: the painter paints and the canvas fills band by band over 6 s', () => {
  const r = draw(images, world(1));
  assert.equal(r.live.person, 1); assert.equal(r.live.rays, 1);
  assert.equal(bands(draw(images, world(1), 0)), 1, 'blank at the start of the cycle (only the brush tip carries colour)');
  assert.equal(bands(draw(images, world(1), 1500)), 2);
  assert.equal(bands(draw(images, world(1), 5900)), 5, 'full by the end');
  const ask = draw(images, world(0, 0, 1));
  assert.deepEqual(ask.liveRec.log, [], 'a needs-you-only live frame is empty');
  assert.equal(images.stillKey(ask.s), 'ask', 'the studio stays lit in its own still');
});

test('quiet and down: no painter, no light; down is boarded', () => {
  for (const t of [0, 500, 77777]) {
    const q = draw(images, world(0), t);
    assert.equal(q.calls.person || 0, 0); assert.equal(q.calls.rays || 0, 0); assert.equal(q.calls.glow || 0, 0);
    assert.deepEqual(q.liveRec.log, [], 'nothing moves');
  }
  const d = draw(images, { street: null });
  assert.ok(d.s.down);
  assert.equal(d.calls.person || 0, 0); assert.equal(d.calls.glow || 0, 0); assert.equal(d.calls.rays || 0, 0);
  assert.equal(d.still.boards, 2, 'window and door boarded');
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [world(3, 2, 1), world(0), { street: null }]) for (const t of [0, 16, 1e6]) assertClean(draw(images, w, t));
});

test('a busy frame draws only what moves', () => {
  const r = draw(images, world(2), 3000);
  for (const col of ['#6b3a5a', '#fbf8f2', '#c9bfae']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.ok(stops(r.stillRec).includes('#f3e6cf') && !stops(r.liveRec).includes('#f3e6cf'), 'the room is in the still only');
  assert.equal(r.live.brick || 0, 0); assert.equal(r.live.glow || 0, 0); assert.equal(r.still.person || 0, 0);
});
})();

// ==== street-kiosk-draw.test.cjs ====
(() => {
// The Kiosk Billboard's drawing (app/public/street/kiosk.js) against a recording fake 2D context: online, the screen
// shows the weather and glows; not set up it is dark and still; down it is dark, boarded and still. How it looks is
// checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const kiosk = require(path.join(__dirname, '..', 'app', 'public', 'street', 'kiosk.js'));

const online = { kiosk: { setUp: true, online: true } }, unset = { kiosk: { setUp: false } }, offline = { kiosk: { setUp: true, online: false } };

test('online: the weather on a glowing screen, the lamps lit', () => {
  const r = draw(kiosk, online);
  assert.ok(fills(r.stillRec).includes('#ffd34a'), 'the sun'); assert.equal(r.still.rays, 1);
  assert.equal(r.live.glow, 1);
  assert.notDeepEqual(draw(kiosk, online, 0).liveRec.args, draw(kiosk, online, 2000).liveRec.args, 'the glow breathes');
});

test('not set up, offline and gone: dark and still; down is boarded', () => {
  for (const w of [unset, offline, {}]) for (const t of [0, 999]) {
    const r = draw(kiosk, w, t);
    assert.deepEqual(r.liveRec.log, []); assert.equal(r.calls.rays || 0, 0); assert.equal(r.calls.glow || 0, 0);
    assert.ok(!fills(r.stillRec).includes('#ffd34a'));
    assert.equal(r.still.boards || 0, r.s.down ? 1 : 0);
  }
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [online, unset, offline]) for (const t of [0, 16, 1e6]) assertClean(draw(kiosk, w, t));
});

test('an online frame draws only what moves', () => {
  const r = draw(kiosk, online, 1500);
  for (const col of ['#ffd34a', '#ffffff', '#3c434f']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a frame does not repaint ${col}`);
  }
  assert.ok(stops(r.stillRec).includes('#3a7bd5') && !stops(r.liveRec).includes('#3a7bd5'), 'the screen is in the still');
  assert.equal(r.live.steel || 0, 0);
});
})();

// ==== street-missions-draw.test.cjs ====
(() => {
// Missions HQ's drawing (app/public/street/missions.js) against a recording fake 2D context: a figure per running
// mission (up to 3, one per floor), the roof antenna's light blinking only while busy, no one and no light when quiet or
// down, and only what moves drawn each frame. How it looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const missions = require(path.join(__dirname, '..', 'app', 'public', 'street', 'missions.js'));

const job = i => ({ id: 'm' + i, title: 'Mission ' + i, status: 'running' });
const world = (running, waiting = 0, needsYou = 0) => ({ street: { missions: {
  running: Array.from({ length: running }, (_, i) => job(i)), waiting, needsYou: Array.from({ length: needsYou }, (_, i) => job(9 + i)), failedUnseen: [] } } });
const BEACON = '#ff4d3d', AMBER = '#ffc640';

test('setup: Missions HQ, 260 wide, roof line at 90', () => {
  assert.equal(missions.id, 'missions'); assert.equal(missions.width, 260); assert.equal(missions.roof, 90);
  assert.equal(missions.chip(missions.state(world(2))).title, 'Missions HQ');
  assert.equal(typeof missions.lights, 'function'); // its lights: street-night.test.cjs
});

test('busy: a figure per running mission, up to 3, each on its own floor and moving', () => {
  for (const [n, want] of [[1, 1], [2, 2], [3, 3], [8, 3]]) assert.equal(draw(missions, world(n)).live.person, want, `${n} running`);
  const a = draw(missions, world(3), 0), b = draw(missions, world(3), 2500);
  assert.notDeepEqual(a.liveRec.args.filter(x => x[0] === 'translate'), b.liveRec.args.filter(x => x[0] === 'translate'), 'the figures move');
  assert.equal(draw(missions, world(0, 2)).live.person || 0, 0, 'waiting missions light the building but add no one');
});

test('busy: the antenna light blinks; it is never lit in the still', () => {
  const on = draw(missions, world(1), 100), off = draw(missions, world(1), 1000);
  assert.ok(fills(on.liveRec).includes(BEACON), 'on early in the cycle');
  assert.ok(!fills(off.liveRec).includes(BEACON), 'off later in the cycle');
  assert.ok(!fills(on.stillRec).includes(BEACON));
});

// The engine's chip sits over the roof line (y 90) at the building's centre, so the busy signal must blink below it and
// the antenna stand at the roof's far end.
test('busy: status lamps below the roof line blink with the antenna, which stands at the far end of the roof', () => {
  const lamps = r => r.liveRec.args.filter(([k, x, y, rad]) => k === 'arc' && y > 90 && rad === 3.5);
  assert.equal(lamps(draw(missions, world(1), 100)).length, 2, 'two lamps lit below the roof line');
  assert.equal(lamps(draw(missions, world(1), 1000)).length, 0, 'and dark half the cycle');
  const ant = draw(missions, world(1), 100).liveRec.args.filter(([k, x, y, rad]) => k === 'arc' && y < 90 && rad === 2.6);
  assert.ok(ant.length > 0 && ant.every(([, x]) => x >= 236), 'the antenna light is at the roof\'s far end');
});

test('a mission that needs you: lit and still, a figure with an amber cue in the still, an empty live frame', () => {
  const r = draw(missions, world(0, 0, 1));
  assert.equal(missions.stillKey(r.s), 'ask');
  assert.equal(r.still.person, 1); assert.ok(fills(r.stillRec).includes(AMBER), 'the cue is in the still');
  assert.deepEqual(r.liveRec.log, [], 'nothing moves');
  const both = draw(missions, world(2, 0, 1));
  assert.equal(both.still.person || 0, 0, 'a busy still has no static people');
  assert.ok(!fills(both.stillRec).includes(AMBER)); assert.ok(fills(both.liveRec).includes(AMBER), 'busy with an ask: the cue rides the live frame');
  assert.equal(missions.stillKey(both.s), missions.stillKey(draw(missions, world(1)).s));
});

test('quiet and down: dark floors, antenna off, no one; down is boarded with no light at all', () => {
  for (const t of [0, 500, 77777]) {
    const q = draw(missions, world(0), t);
    assert.equal(q.calls.person || 0, 0); assert.equal(q.calls.glow || 0, 0); assert.equal(q.calls.rays || 0, 0);
    assert.ok(!fills(q.stillRec).includes(BEACON), 'antenna light off');
    assert.deepEqual(q.liveRec.log, [], 'nothing moves');
  }
  const d = draw(missions, { street: null });
  assert.ok(d.s.down);
  assert.equal(d.calls.person || 0, 0); assert.equal(d.calls.glow || 0, 0); assert.equal(d.calls.rays || 0, 0);
  assert.ok(d.still.boards >= 4, 'every floor and the door boarded');
  assert.equal(d.stillRec.log.filter(m => m === 'createRadialGradient').length, 0, 'no light');
  assert.deepEqual(d.liveRec.log, []);
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [world(3, 2, 1), world(1), world(0, 0, 1), world(0), { street: null }]) for (const t of [0, 16, 1e6]) assertClean(draw(missions, w, t));
});

test('a busy frame draws only what moves', () => {
  const r = draw(missions, world(3, 1));
  for (const col of ['#1f4f8a', '#2a5d9e', '#7a5228']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  for (const col of ['#12305a', '#f4e2c2']) assert.ok(stops(r.stillRec).includes(col) && !stops(r.liveRec).includes(col), `the room (${col}) is in the still only`);
  assert.equal(r.live.brick || 0, 0); assert.equal(r.live.steel || 0, 0);
  assert.equal(r.still.person || 0, 0, 'people are not in the still');
});
})();

// ==== street-sheets-draw.test.cjs ====
(() => {
// The Spreadsheets Office's drawing (app/public/street/sheets.js) against a recording fake 2D context: cells tick and the
// clerk types while working; with the bridge up and Excel shut (its own 'dim' still) the clerk sits in a lit office at a
// dim screen and nothing is drawn each frame; quiet is dark and empty; down is boarded with no light; only what moves is
// drawn each frame. How it looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const sheets = require(path.join(__dirname, '..', 'app', 'public', 'street', 'sheets.js'));

const world = (bridge, excel, inFlight) => ({ sheets: { bridge, excel, inFlight } });
const cells = r => r.liveRec.sets.filter(([k, v]) => k === 'fillStyle' && (v === '#ffd98a' || v === '#fff7d6')).length;

test('working: the clerk types at a bright screen and cells light in turn', () => {
  const r = draw(sheets, world(true, true, 1));
  assert.equal(r.still.person, 1, 'the clerk sits in the lit still');
  assert.ok(fills(r.stillRec).includes('#d8f2dc'), 'a bright screen');
  assert.ok(r.liveRec.log.includes('stroke'), 'the forearm types');
  assert.equal(cells(draw(sheets, world(true, true, 1), 0)), 0, 'the sheet starts empty');
  assert.equal(cells(draw(sheets, world(true, true, 1), 350 * 4)), 4, 'four cells after four ticks');
  assert.equal(cells(draw(sheets, world(true, true, 1), 350 * 12)), 10, 'all ten, then it clears');
});

test('bridge up, Excel shut: its own still, lit with the clerk at a dim screen; nothing drawn each frame', () => {
  const s = sheets.state(world(true, false, 0));
  assert.equal(sheets.stillKey(s), 'dim');
  assert.notEqual(sheets.stillKey(s), sheets.stillKey(sheets.state(world(true, true, 0))));
  const r = draw(sheets, world(true, false, 0), 100);
  assert.equal(r.still.person, 1);
  assert.ok(fills(r.stillRec).includes('#2c4a3a') && !fills(r.stillRec).includes('#d8f2dc'), 'a dim screen');
  assert.ok(stops(r.stillRec).includes('#f2e2c2'), 'a lit office');
  for (const t of [0, 100, 5000]) assert.deepEqual(draw(sheets, world(true, false, 0), t).liveRec.log, []);
});

test('quiet and down: no one, no light; down is boarded', () => {
  for (const t of [0, 500, 77777]) {
    const q = draw(sheets, world(true, true, 0), t);
    assert.equal(q.calls.person || 0, 0); assert.equal(q.calls.glow || 0, 0); assert.deepEqual(q.liveRec.log, []);
  }
  const d = draw(sheets, world(null, null, 0));
  assert.ok(d.s.down);
  assert.equal(d.calls.person || 0, 0); assert.equal(d.calls.glow || 0, 0);
  assert.equal(d.still.boards, 3, 'both windows and the door boarded');
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [world(true, true, 2), world(true, false, 0), world(true, true, 0), world(null, null, 0)]) for (const t of [0, 16, 1e6]) assertClean(draw(sheets, w, t));
});

test('a busy frame draws only what moves', () => {
  const r = draw(sheets, world(true, true, 1), 2000);
  for (const col of ['#e6d6b8', '#cfe8d4', '#8fa7b8']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.ok(stops(r.stillRec).includes('#f2e2c2') && !stops(r.liveRec).includes('#f2e2c2'), 'the office is in the still only');
  for (const col of ['#6f4a2a', '#d8f2dc']) assert.ok(!fills(r.liveRec).includes(col), `no desk or screen repaint (${col})`);
  assert.equal(r.live.steel || 0, 0); assert.equal(r.live.lamp || 0, 0); assert.equal(r.live.person || 0, 0); assert.equal(r.live.box || 0, 0);
});

test('item: the first needs-you run opens that run; none otherwise', () => {
  const src = o => ({ running: [], waiting: 0, needsYou: [], failedUnseen: [], recent: [], ...o });
  const w = { sheets: { bridge: true, excel: true, inFlight: 0 }, street: { sheets: src({ needsYou: [{ id: 's9', title: 'T', status: 'needs_you' }] }) } };
  assert.equal(sheets.item(sheets.state(w)).id, 's9');
  assert.equal(sheets.item(sheets.state(world(true, true, 0))), null);
});
})();

// ==== street-workshop-draw.test.cjs ====
(() => {
// The Workshop Garage's drawing (app/public/street/workshop.js) against a recording fake 2D context: printing runs the
// head, fills the bar to the progress and lights the shop; paused shows the printer with no light, motion or beacon;
// an error flashes the beacon with the door shut; idle and not set up are dark and still; down is boarded with no light;
// the still never shows progress. How it looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills } = require('./street-draw-kit.cjs');
const workshop = require(path.join(__dirname, '..', 'app', 'public', 'street', 'workshop.js'));

const world = p => ({ printer: Object.assign({ setUp: true, access: 'ok' }, p) });
const norm = rec => rec.sets.map(([k, v]) => [k, typeof v === 'object' ? 'gradient' : v]);
const printing = (progress = 42) => world({ state: 'printing', progress, minutesLeft: 10 });
// The bar's fill: the fillRect right after the bar colour is set.
function bar(r) {
  const { sets } = r.liveRec;
  const i = sets.findIndex(([k, v]) => k === 'fillStyle' && (v === '#5bd37a' || v === '#e3a51b'));
  return i < 0 ? null : sets[i][1];
}

test('printing: the head runs, the bar fills, the shop is lit and the mechanic stands in the door', () => {
  const a = draw(workshop, printing(), 0), b = draw(workshop, printing(), 900);
  assert.equal(a.live.person, 1); assert.ok(a.live.glow >= 3);
  assert.equal(bar(a), '#5bd37a');
  assert.notDeepEqual(a.liveRec.args, b.liveRec.args, 'the head moves');
  assert.equal(a.calls.boards || 0, 0);
});

test('the still never depends on progress; the part and bar do', () => {
  const lo = draw(workshop, printing(10)), hi = draw(workshop, printing(90));
  assert.deepEqual(lo.stillRec.log, hi.stillRec.log); assert.deepEqual(norm(lo.stillRec), norm(hi.stillRec));
  assert.notDeepEqual(lo.liveRec.log.filter(m => m === 'fillRect').length, hi.liveRec.log.filter(m => m === 'fillRect').length);
});

test('paused: door up, printer shown, no light, no motion, no beacon', () => {
  const a = draw(workshop, world({ state: 'paused', progress: 42 }), 0), b = draw(workshop, world({ state: 'paused', progress: 42 }), 4321);
  assert.equal(a.live.glow || 0, 0); assert.equal(a.live.person || 0, 0);
  assert.equal(bar(a), '#e3a51b');
  assert.ok(!fills(a.liveRec).includes('#ff3b30'));
  assert.deepEqual(a.liveRec.args, b.liveRec.args); assert.deepEqual(norm(a.liveRec), norm(b.liveRec));
});

test('error: the door stays shut and the beacon flashes', () => {
  const r = draw(workshop, world({ state: 'error' }));
  assert.ok(fills(r.liveRec).includes('#ff3b30')); assert.equal(r.live.glow, 2); assert.equal(bar(r), null);
  assert.equal(r.live.person || 0, 0);
});

test('idle, not set up and down: still and dark; down is boarded', () => {
  for (const w of [world({ state: 'idle' }), { printer: { setUp: false } }]) for (const t of [0, 777]) {
    const r = draw(workshop, w, t);
    assert.deepEqual(r.liveRec.log, []); assert.equal(r.calls.person || 0, 0);
  }
  const d = draw(workshop, world({ access: 'unreachable', state: null }));
  assert.ok(d.s.down); assert.deepEqual(d.liveRec.log, []);
  assert.equal(d.calls.glow || 0, 0); assert.equal(d.still.boards, 2);
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [printing(), printing(null), world({ state: 'paused' }), world({ state: 'error' }), world({ state: 'idle' }), { printer: { setUp: false } }, world({ access: 'x' })])
    for (const t of [0, 16, 1e6]) assertClean(draw(workshop, w, t));
});

test('a printing frame draws only what moves', () => {
  const r = draw(workshop, printing(), 1500);
  for (const col of ['#7a5f40', '#262629', '#3a3f48']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.equal(r.live.corrugated || 0, 0); assert.equal(r.live.crate || 0, 0); assert.equal(r.still.person || 0, 0);
});
})();

// ==== street-yard-draw.test.cjs ====
(() => {
// The Claude Yard's drawing (app/public/street/yard.js) against a recording fake 2D context: a fenced yard under a
// striped canopy with a Claude-orange worker at a laptop for each session shown (up to 3), typing while that session
// works and still while it waits, a '+' badge when there are more, and an empty yard with closed laptops when there are
// none. Only what moves is drawn each frame. How it looks is checked by eye in tests/street-gallery.html.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { draw, assertClean, fills, stops } = require('./street-draw-kit.cjs');
const yard = require(path.join(__dirname, '..', 'app', 'public', 'street', 'yard.js'));

const crew = (i, state = 'working', title) => ({ id: 'c' + i, title: title || 'Session ' + i, state, lastAction: 'Edit' });
const world = (working, waiting = 0) => ({ crews: [...Array.from({ length: working }, (_, i) => crew(i)), ...Array.from({ length: waiting }, (_, i) => crew(10 + i, 'waiting'))] });
const ORANGE = '#d97757', BADGE = '#b5513a', SCREEN = '#1f1b19';

test('setup: Claude Yard, 260 wide, roof line at 180, a tap always opens Agent World', () => {
  assert.equal(yard.id, 'yard'); assert.equal(yard.width, 260); assert.equal(yard.roof, 180);
  const s = yard.state(world(2, 1));
  assert.equal(yard.chip(s).title, 'Claude Yard');
  assert.equal(typeof yard.lights, 'function'); // its lights: street-night.test.cjs
  assert.equal(yard.item(s), null); assert.equal(yard.item(yard.state(world(0))), null);
});

test('state: counts, at most 3 sessions shown (working first), the rest as more; no document means not hidden', () => {
  const s = yard.state({ crews: [crew(1, 'waiting'), crew(2), crew(3, 'waiting'), crew(4), crew(5)] });
  assert.deepEqual(s, { hidden: false, working: 3, waiting: 2, more: 2, down: false,
    sessions: [{ id: 'c2', title: 'Session 2', state: 'working' }, { id: 'c4', title: 'Session 4', state: 'working' }, { id: 'c5', title: 'Session 5', state: 'working' }] });
  // An unreadable board is "No sessions", never boarded: it isn't a service the owner runs.
  for (const w of [{ crews: null }, {}, null, { crews: 'x' }]) {
    const e = yard.state(w);
    assert.deepEqual(e, { hidden: false, working: 0, waiting: 0, sessions: [], more: 0, down: false });
    assert.deepEqual(yard.chip(e), { title: 'Claude Yard', detail: 'No sessions', tone: 'quiet' });
  }
});

test('a session keeps its seat and its look as it switches between working and waiting', () => {
  const a = yard.state({ crews: [crew('a'), crew('b'), crew('c', 'waiting')] }), b = yard.state({ crews: [crew('a', 'waiting'), crew('b'), crew('c')] });
  assert.deepEqual(a.sessions.map(x => x.id), ['ca', 'cb', 'cc']); assert.deepEqual(b.sessions.map(x => x.id), ['ca', 'cb', 'cc']);
  assert.deepEqual(a.sessions.map(x => x.state), ['working', 'working', 'waiting']); assert.deepEqual(b.sessions.map(x => x.state), ['waiting', 'working', 'working']);
  assert.equal(yard.stamp(a).replace(/[kq]/g, ''), yard.stamp(b).replace(/[kq]/g, ''), 'skins follow the sessions');
  // Working sessions are still picked first when there are more than three.
  const c = yard.state({ crews: [crew('a', 'waiting'), crew('b', 'waiting'), crew('c', 'waiting'), crew('d')] });
  assert.ok(c.sessions.some(x => x.id === 'cd')); assert.equal(c.more, 1);
});

// The developer-tools switch is gone (navigation update, 2 Nov): the yard always stands, whatever the page's classes.
test('never hidden', () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'document'), old = globalThis.document;
  try {
    globalThis.document = { body: { classList: { contains: c => c === 'dev-tools-off' } } };
    const s = yard.state(world(1));
    assert.equal(s.hidden, false); assert.notEqual(yard.stillKey(s), 'hidden'); assert.equal(yard.animates(s), true);
  } finally { if (had) globalThis.document = old; else delete globalThis.document; }
});

test('stillKey and stamp: busy or idle, and the stamp names each shown session and the badge', () => {
  assert.equal(yard.stillKey(yard.state(world(1))), 'busy');
  assert.equal(yard.stillKey(yard.state(world(0, 2))), 'busy', 'waiting sessions still sit at open laptops');
  assert.equal(yard.stillKey(yard.state(world(0))), 'idle');
  const seats = w => yard.stamp(yard.state(w)).replace(/\d/g, '');
  assert.equal(seats(world(2, 1)), 'kkq');
  assert.equal(seats(world(1, 3)), 'kqq+');
  assert.match(yard.stamp(yard.state(world(2, 1))), /^(k[0-2]){2}q[0-2]$/, 'each seat names its skin too');
  assert.equal(yard.stamp(yard.state(world(0))), '');
  assert.equal(yard.animates(yard.state(world(1))), true);
  assert.equal(yard.animates(yard.state(world(0, 2))), false);
  assert.equal(yard.animates(yard.state(world(0))), false);
});

test('busy: a worker in Claude orange at an open laptop per session, in the still; working ones type in the live frame', () => {
  const r = draw(yard, world(2, 1));
  assert.equal(r.still.person, 3, 'three workers'); assert.equal(r.live.person || 0, 0, 'no worker is redrawn each frame');
  assert.ok(fills(r.stillRec).includes(SCREEN), 'open laptops');
  const a = draw(yard, world(2, 1), 0), b = draw(yard, world(2, 1), 130);
  assert.notDeepEqual(a.liveRec.args, b.liveRec.args, 'the forearms move');
  const strokes = rec => rec.log.filter(m => m === 'stroke').length;
  assert.equal(strokes(a.liveRec), 4, 'two forearms for each of the two working sessions');
  // The waiting session's forearms rest in the still.
  assert.ok(strokes(r.stillRec) > 0);
});

test('only waiting sessions: workers at open laptops, all still, an empty live frame', () => {
  for (const t of [0, 400, 98765]) {
    const r = draw(yard, world(0, 2), t);
    assert.equal(r.still.person, 2); assert.ok(fills(r.stillRec).includes(SCREEN));
    assert.deepEqual(r.liveRec.log, [], 'nothing moves');
  }
});

test("a '+' badge when there are more sessions than workers", () => {
  assert.ok(fills(draw(yard, world(2, 2)).stillRec).includes(BADGE));
  assert.ok(!fills(draw(yard, world(2, 1)).stillRec).includes(BADGE));
});

test('idle (and an unreadable board): an empty yard, laptops closed, no light, nothing moves', () => {
  for (const w of [world(0), { crews: null }]) for (const t of [0, 500, 77777]) {
    const r = draw(yard, w, t);
    assert.equal(r.calls.person || 0, 0, 'no one'); assert.equal(r.calls.glow || 0, 0, 'no light'); assert.equal(r.calls.rays || 0, 0);
    assert.ok(!fills(r.stillRec).includes(SCREEN), 'laptops closed');
    assert.ok(fills(r.stillRec).includes(ORANGE), 'the canopy still stands');
    assert.deepEqual(r.liveRec.log, [], 'nothing moves');
    assert.equal(r.s.down, false); assert.equal(r.calls.boards || 0, 0, 'never boarded');
  }
});

test('balanced save/restore, finite numbers, smoothing never off', () => {
  for (const w of [world(3, 3), world(1), world(0, 1), world(0), { crews: null }]) for (const t of [0, 16, 1e6]) assertClean(draw(yard, w, t));
});

test('a busy frame draws only what moves', () => {
  const r = draw(yard, world(3, 2), 900);
  for (const col of [ORANGE, SCREEN, BADGE, '#b89c74', '#d9b98c']) {
    assert.ok(fills(r.stillRec).includes(col), `the still paints ${col}`);
    assert.ok(!fills(r.liveRec).includes(col), `a busy frame does not repaint ${col}`);
  }
  assert.ok(!stops(r.liveRec).length, 'no gradients each frame');
  assert.equal(r.live.steel || 0, 0); assert.equal(r.live.glow || 0, 0);
});
})();
