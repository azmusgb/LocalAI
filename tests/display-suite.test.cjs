'use strict';
const { describe: _describe } = require('node:test');

// ==== display-feed.test.cjs ====
_describe("display-feed.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { buildFeed, jpegUrl, todaySentence, nextSentence, attentionCards } = require('../app/display-feed');
const { spawnAppServer } = require('./spawn-server.cjs');

test('nothing to report is one All clear card', () => {
  const f = buildFeed({ needs: { count: 0, speech: 'Nothing needs you right now.' } });
  assert.deepEqual(f.cards.map((c) => [c.kind, c.title, c.tone]), [['needs', 'All clear', 'ok']]);
});

test('needs, watchdog findings, running work, weather and the latest image become cards in that order', () => {
  const f = buildFeed({
    needs: { count: 2, speech: 'Needs you: 1 approval and 1 failed run. One run is in progress.' },
    watch: [{ severity: 'high', title: 'Mac disk is 97% full' }, { severity: 'medium', title: 'b' }, { severity: 'medium', title: 'c' }],
    running: [{ title: 'Research NAS drives' }, { title: 'x' }],
    weather: '72° and sunny.',
    image: { title: 'A red fox', imageUrl: '/api/images/view?filename=a.png&preview=jpeg%3B80' }
  });
  assert.deepEqual(f.cards.map((c) => c.kind), ['needs', 'watch', 'watch', 'running', 'weather', 'image']);
  assert.equal(f.cards[0].text, '1 approval and 1 failed run.');
  assert.equal(f.cards[1].tone, 'attention');
  assert.equal(f.cards[3].text, 'Research NAS drives · 1 more');
});

test('text is cut to what fits a 480x320 card', () => {
  const f = buildFeed({ needs: { count: 0 }, running: [{ title: 'x'.repeat(300) }] });
  const c = f.cards.find((k) => k.kind === 'running');
  assert.equal([...c.text].length, 90);
  assert.ok(c.text.endsWith('…'));
});

test('the image card says when it was made, when known', () => {
  const at = 1792500000;
  const withAt = buildFeed({ needs: { count: 0 }, image: { title: 'A fox', imageUrl: '/api/images/view?filename=a.png', at } });
  assert.equal(withAt.cards.find((c) => c.kind === 'image').at, at);
  const without = buildFeed({ needs: { count: 0 }, image: { title: 'A fox', imageUrl: '/api/images/view?filename=a.png' } });
  assert.equal('at' in without.cards.find((c) => c.kind === 'image'), false);
});

test('feed v2: every card has an id and the question a tap asks; finished work, the gallery and the fullest disk', () => {
  const now = Date.parse('2026-10-20T14:00:00Z');
  const f = buildFeed({
    now,
    needs: { count: 0 },
    done: [{ id: 'r1', title: 'Research NAS drives\nmore', status: 'completed', finishedAt: '2026-10-20T13:48:00Z' }],
    images: [{ title: 'A fox', imageUrl: '/api/images/view?filename=fox.png', at: 1792500000 }, { title: 'A cat', imageUrl: '/api/images/view?filename=cat.png' }],
    disk: { label: 'C:', freeBytes: 80e9, totalBytes: 1000e9 }
  });
  assert.equal(f.v, 2);
  assert.deepEqual(f.cards.map((c) => [c.kind, c.ask ?? null]), [['needs', 'needs'], ['done', 'today'], ['image', null], ['disk', 'health']]);
  assert.ok(f.cards.every((c) => c.id && c.id.length <= 48));
  assert.equal(f.cards[1].text, 'Research NAS drives · 12 min ago');
  assert.equal(f.cards[2].id, 'image-1792500000');
  assert.equal(f.cards[3].tone, 'attention');
  assert.equal(f.cards[3].percent, 92);
  assert.deepEqual(f.images.map((i) => i.title), ['A fox', 'A cat']);
  assert.equal('at' in f.images[1], false);
  const failed = buildFeed({ now, needs: { count: 0 }, done: [{ id: 'r2', title: 'Build', status: 'failed', finishedAt: '2026-10-20T13:00:00Z' }] });
  assert.deepEqual([failed.cards[1].title, failed.cards[1].tone], ["Didn't finish", 'warning']);
});

test('the signature ignores times and "ago" words, and changes with the cards', () => {
  const { signature } = require('../app/display-feed');
  const base = { needs: { count: 0 }, done: [{ id: 'r', title: 'T', status: 'completed', finishedAt: '2026-10-20T13:48:00Z' }] };
  assert.equal(signature(buildFeed({ ...base, now: Date.parse('2026-10-20T14:00:00Z') })), signature(buildFeed({ ...base, now: Date.parse('2026-10-20T14:30:00Z') })));
  assert.notEqual(signature(buildFeed(base)), signature(buildFeed({ ...base, needs: { count: 1, speech: 'Needs you: 1 approval.' } })));
});

test('ask answers for today and next, with no model', () => {
  assert.equal(todaySentence([]), 'Nothing has finished yet today.');
  assert.equal(todaySentence([{ title: 'A' }, { title: 'B' }]), '2 things finished today: A; B.');
  assert.equal(nextSentence({}), 'Nothing is waiting on you or queued.');
  assert.equal(nextSentence({ approvals: [{ title: 'Deploy' }], queued: [{ title: 'Render' }, { title: 'X' }] }), 'An approval waits: Deploy. 2 queued: Render; X.');
});

test('image links ask ComfyUI for a JPEG; anything else is refused', () => {
  assert.equal(jpegUrl('/api/images/view?filename=a.png&subfolder=&type=output'), '/api/images/view?filename=a.png&subfolder=&type=output&preview=jpeg%3B80');
  assert.equal(jpegUrl('https://evil.example/x.png'), null);
  assert.equal(jpegUrl(null), null);
});

test('materials inventory facts become a materials card with tone and ask', () => {
  const lowFeed = buildFeed({
    needs: { count: 0 },
    materials: {
      summary: { spools: 12, loaded: 4, low: 1, unknown: 0, queue: 1 },
      status: '1 spool low: Bambu PLA Basic'
    }
  });
  const lowCard = lowFeed.cards.find(c => c.kind === 'materials');
  assert.ok(lowCard);
  assert.equal(lowCard.tone, 'warning');
  assert.equal(lowCard.title, 'Materials');
  assert.equal(lowCard.text, '1 spool low: Bambu PLA Basic');
  assert.equal(lowCard.ask, 'health');

  const healthyFeed = buildFeed({
    needs: { count: 0 },
    materials: {
      summary: { spools: 12, loaded: 4, low: 0, unknown: 0, queue: 0 }
    }
  });
  const healthyCard = healthyFeed.cards.find(c => c.kind === 'materials');
  assert.ok(healthyCard);
  assert.equal(healthyCard.tone, 'ok');
  assert.equal(healthyCard.text, '4 spools loaded · 12 in inventory');
});

test('GET /api/display/feed answers cards with no model and no setup', { timeout: 30000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-feed-'));
  const dead = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: dead, SEARXNG_URL: dead, COMFY_URL: dead, N8N_URL: dead, PROXY_URL: dead, MAC_AI_HOME_URL: dead, MAC_DSH_URL: dead } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const r = await fetch(`${base}/api/display/feed`);
  assert.equal(r.status, 200);
  const feed = await r.json();
  assert.ok(Date.parse(feed.at));
  assert.equal(feed.cards[0].kind, 'needs');
  for (const c of feed.cards) { assert.ok([...c.title].length <= 24); assert.ok([...c.text].length <= 90); }
});

test('GET /api/display/ask answers the six fixed questions, and refuses others', { timeout: 30000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-ask-'));
  const dead = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: dead, SEARXNG_URL: dead, COMFY_URL: dead, N8N_URL: dead, PROXY_URL: dead, MAC_AI_HOME_URL: dead, MAC_DSH_URL: dead } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  for (const q of ['needs', 'running', 'health', 'today', 'next', 'weather']) {
    const r = await fetch(`${base}/api/display/ask?q=${q}`);
    assert.equal(r.status, 200, q);
    const j = await r.json();
    assert.equal(j.question, q);
    assert.ok(j.answer.length > 5 && [...j.answer].length <= 200, q);
  }
  assert.equal((await (await fetch(`${base}/api/display/ask?q=running`)).json()).answer, 'Nothing is running right now.');
  assert.equal((await fetch(`${base}/api/display/ask?q=delete-everything`)).status, 400);
  // The long poll answers at once when the display's signature is old, with the current one.
  const ev = await (await fetch(`${base}/api/display/events?since=old`)).json();
  assert.equal(ev.changed, true);
  assert.match(ev.sig, /^[0-9a-f]{16}$/);
  // A message posted for the display is in the feed, and changes the long poll's signature.
  const posted = await fetch(`${base}/api/display/notify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'Render done', text: 'The fox', action: { type: 'show', page: 'image' } }) });
  assert.equal(posted.status, 200);
  const feed = await (await fetch(`${base}/api/display/feed`)).json();
  assert.deepEqual(feed.messages.map((m) => [m.title, m.action.page]), [['Render done', 'image']]);
  assert.equal((await (await fetch(`${base}/api/display/events?since=${ev.sig}`)).json()).changed, true);
  assert.equal((await fetch(`${base}/api/display/notify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'no title' }) })).status, 400);

  // Approvals: the display may decide a low-risk one, never a higher one.
  const post = (path, body) => fetch(`${base}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const low = (await (await post('/api/approvals/create', { title: 'Restart the n8n container', risk: 'low' })).json()).item;
  const high = (await (await post('/api/approvals/create', { title: 'Delete old backups', risk: 'high' })).json()).item;
  assert.ok(low && high, "approvals were created"); {
    const list = (await (await fetch(`${base}/api/display/approvals`)).json()).items;
    assert.equal(list.find((a) => a.id === low.id).decidable, true);
    assert.equal(list.find((a) => a.id === high.id).decidable, false);
    assert.equal((await post('/api/display/approvals/decide', { id: high.id, decision: 'approved' })).status, 403);
    const ok = await post('/api/display/approvals/decide', { id: low.id, decision: 'approved' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).status, 'approved');
  }
  assert.equal((await post('/api/display/heartbeat', { version: '12.6.0', uptimeS: 42, rssi: -55, extra: 'dropped' })).status, 200);
  const watch = await (await fetch(`${base}/api/watch`)).json();
  assert.deepEqual([watch.display.version, watch.display.uptimeS, 'extra' in watch.display], ['12.6.0', 42, false]);
});

test('beside a problem the needs card says No approvals, not All clear', () => {
  const clear = buildFeed({ needs: { count: 0 } }).cards[0];
  assert.equal(clear.title, 'All clear');
  const f = buildFeed({ needs: { count: 0 }, watch: [{ id: 'mac-disk', title: 'Mac disk is 92% full', severity: 'medium' }] });
  assert.equal(f.cards[0].title, 'No approvals');
  assert.equal(f.cards[0].text, 'Nothing is waiting for your answer.');
  assert.equal(f.cards[0].tone, 'ok');
  assert.equal(buildFeed({ needs: { count: 0 }, materials: { summary: { spools: 3, loaded: 0, low: 1, unknown: 0, queue: 0 }, status: 'Grey PLA · 100 g left' } }).cards[0].title, 'No approvals');
  assert.equal(buildFeed({ needs: { count: 2, speech: 'Needs you: two approvals.' }, watch: [{ id: 'x', title: 'y' }] }).cards[0].title, 'Needs you');
});

// Pi Hub's one "Needs you" list (GET /api/needs, built by the hub) rides along as feed.needs: the same list on every
// screen, cut like the cards (title 24, detail 90: the display's 28-byte buffers hold a cut title and its 3-byte …) and at most 6. It never becomes cards.
test('needs from Pi Hub are cut and capped at 6', () => {
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `pi:thing-${i}`, source: 'pi', tone: i ? 'warn' : 'bad', title: `T${i} ${'x'.repeat(40)}`, detail: 'd'.repeat(200), link: 'http://10.0.0.80/' }));
  const f = buildFeed({ needs: { count: 0 }, piNeeds: { count: 8, items, unread: 0 } });
  assert.equal(f.v, 2);
  assert.equal(f.needs.length, 6);
  assert.equal(f.needsCount, 8, "needsCount is Pi Hub's count, for +N more");
  assert.deepEqual(Object.keys(f.needs[0]).sort(), ['detail', 'id', 'source', 'title', 'tone']);
  assert.deepEqual([f.needs[0].id, f.needs[0].tone, f.needs[0].source], ['pi:thing-0', 'bad', 'pi']);
  assert.equal([...f.needs[0].title].length, 24);
  assert.ok(f.needs[0].title.endsWith('…'));
  assert.equal([...f.needs[0].detail].length, 90);
  assert.ok(f.cards.every((c) => !String(c.id).startsWith('pi:')), 'needs never become cards');
  // Only strings pass; an item without an id or a title is left out, and an unknown tone is warn.
  const odd = buildFeed({ needs: { count: 0 }, piNeeds: { items: [{ id: 'a', tone: 'boom', title: 'A', detail: null }, { id: 'b', title: { x: 1 } }, null, { tone: 'bad', title: 'no id' }, 'str'] } });
  assert.deepEqual(odd.needs, [{ id: 'a', source: '', tone: 'warn', title: 'A', detail: '' }]);
  // The hub answered with nothing: an empty list. The hub is down: no needs at all.
  assert.deepEqual(buildFeed({ needs: { count: 0 }, piNeeds: { count: 0, items: [] } }).needs, []);
  assert.equal('needs' in buildFeed({ needs: { count: 0 }, piNeeds: null }), false);
  assert.equal('needsCount' in buildFeed({ needs: { count: 0 }, piNeeds: null }), false);
  assert.equal(buildFeed({ needs: { count: 0 }, piNeeds: { items: items.slice(0, 2) } }).needsCount, 2, 'no count: the items');
  // A change in the list is news for the display's long poll.
  const { signature } = require('../app/display-feed');
  assert.notEqual(signature(f), signature(buildFeed({ needs: { count: 0 }, piNeeds: { items: items.slice(1) } })));
  assert.notEqual(signature(f), signature(buildFeed({ needs: { count: 0 }, piNeeds: { count: 9, items } })), 'a new count is news');
});

test('needs: a slow Pi Hub is left out, and the feed still answers in time', { timeout: 30000 }, async (t) => {
  const http = require('node:http');
  const crypto = require('node:crypto');
  const slow = http.createServer((req, res) => { setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"count":0,"items":[]}'); }, 5000); });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-feed-'));
  const key = 'wsd_' + 's'.repeat(48);
  fs.writeFileSync(path.join(dataDir, 'workshop-display-key.sha256'), crypto.createHash('sha256').update(key).digest('hex'));
  const dead = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: dead, SEARXNG_URL: dead, COMFY_URL: dead, N8N_URL: dead, PROXY_URL: dead, MAC_AI_HOME_URL: dead, MAC_DSH_URL: dead, LOCALAI_BAMBUDDY_URL: 'off', LOCALAI_PI_HUB_URL: `http://127.0.0.1:${slow.address().port}` } });
  t.after(async () => {
    slow.closeAllConnections(); slow.close();
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const started = Date.now();
  const r = await fetch(`${base}/api/display/feed`, { headers: { 'X-LocalAI-Display-Key': key } });
  const took = Date.now() - started;
  assert.equal(r.status, 200);
  const feed = await r.json();
  assert.ok(took < 3500, `feed took ${took} ms`);
  assert.equal('needs' in feed, false);
  assert.equal(feed.cards[0].kind, 'needs');
});

// Pi Hub reads this feed (without a key) to build its Needs you list, and the feed reads Pi Hub's list: only the
// display (its key) gets `needs`, so Pi Hub's read never starts a needs fetch, and one fetch at a time serves the rest.
test('needs: only the display key gets them; Pi Hub\'s unkeyed read makes no /api/needs call; ten at once make one', { timeout: 30000 }, async (t) => {
  const http = require('node:http');
  const crypto = require('node:crypto');
  let needsCalls = 0;
  const hub = http.createServer((req, res) => {
    if (req.url === '/api/needs') {
      needsCalls++;
      return setTimeout(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ count: 11, items: [{ id: 'pi:disk', tone: 'bad', title: 'Disk', detail: 'Full' }], unread: 0 })); }, 300);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-feed-'));
  const key = 'wsd_' + 'n'.repeat(48);
  fs.writeFileSync(path.join(dataDir, 'workshop-display-key.sha256'), crypto.createHash('sha256').update(key).digest('hex'));
  const dead = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: dead, SEARXNG_URL: dead, COMFY_URL: dead, N8N_URL: dead, PROXY_URL: dead, MAC_AI_HOME_URL: dead, MAC_DSH_URL: dead, LOCALAI_BAMBUDDY_URL: 'off', LOCALAI_PI_HUB_URL: `http://127.0.0.1:${hub.address().port}` } });
  t.after(async () => {
    hub.closeAllConnections(); hub.close();
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const unkeyed = await (await fetch(`${base}/api/display/feed`)).json();
  assert.equal(needsCalls, 0, 'an unkeyed feed read never fetches the needs');
  assert.equal('needs' in unkeyed, false);
  assert.equal('needsCount' in unkeyed, false);
  const keyed = () => fetch(`${base}/api/display/feed`, { headers: { 'X-LocalAI-Display-Key': key } }).then((r) => r.json());
  await Promise.all(Array.from({ length: 10 }, keyed));
  assert.equal(needsCalls, 1, 'ten keyed feeds at once with the cache expired: one /api/needs call');
  const feed = await keyed();
  assert.deepEqual(feed.needs.map((n) => n.id), ['pi:disk']);
  assert.equal(feed.needsCount, 11);
  assert.equal(needsCalls, 1, 'then cached');
});

// Home's Needs you reads Pi Hub's list through Local AI (the browser can't reach the hub): the same cached, one-at-a-time
// fetch the display uses; null when the hub doesn't answer, so Home shows only its own rows.
test('home hub-needs: Pi Hub\'s items with their links; null when the hub is down', { timeout: 30000 }, async (t) => {
  const http = require('node:http');
  let needsCalls = 0;
  const hub = http.createServer((req, res) => {
    if (req.url === '/api/needs') {
      needsCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ count: 2, items: [{ id: 'printer:plate', source: 'Printer', tone: 'attention', title: 'Clear the plate', detail: 'Finished', link: '/workshop' },
        { id: 'localai:watch-mac-disk', source: 'Local AI', tone: 'warn', title: 'Worth a look', detail: 'Mac disk is 94% full', link: 'tool:assistant' }] }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
  });
  await new Promise((r) => hub.listen(0, '127.0.0.1', r));
  const dirs = [fs.mkdtempSync(path.join(os.tmpdir(), 'localai-hubneeds-')), fs.mkdtempSync(path.join(os.tmpdir(), 'localai-hubneeds-'))];
  const dead = 'http://127.0.0.1:9';
  const env = { OLLAMA_URL: dead, SEARXNG_URL: dead, COMFY_URL: dead, N8N_URL: dead, PROXY_URL: dead, MAC_AI_HOME_URL: dead, MAC_DSH_URL: dead, LOCALAI_BAMBUDDY_URL: 'off' };
  const up = spawnAppServer({ env: { ...env, DATA_DIR: dirs[0], WORKSPACE_ROOT: dirs[0], LOCALAI_PI_HUB_URL: `http://127.0.0.1:${hub.address().port}` } });
  const down = spawnAppServer({ env: { ...env, DATA_DIR: dirs[1], WORKSPACE_ROOT: dirs[1], LOCALAI_PI_HUB_URL: dead } });
  t.after(async () => {
    hub.closeAllConnections(); hub.close();
    for (const { child } of [up, down]) if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });
  const base = await up.ready;
  const got = await (await fetch(`${base}/api/home/hub-needs`)).json();
  assert.deepEqual(got.items.map((i) => [i.id, i.tone, i.title, i.link]), [['printer:plate', 'attention', 'Clear the plate', '/workshop'], ['localai:watch-mac-disk', 'warn', 'Worth a look', '']]);
  await fetch(`${base}/api/home/hub-needs`);
  assert.equal(needsCalls, 1, 'cached like the display\'s');
  const none = await (await fetch(`${await down.ready}/api/home/hub-needs`)).json();
  assert.equal(none.items, null);
});

// Print lab cards (app/print-lab.js labCards) go in after the needs card, cut like the others.
test('lab cards sit after the needs card; a judge card is not All clear', () => {
  const lab = [{ kind: 'lab', id: 'judge-PR-021-01', title: 'Judge E-021', text: `Look at: ${'the seam '.repeat(20)}`, tone: 'attention', ask: 'lab-judge', run: 'PR-021-01' }];
  const f = buildFeed({ needs: { count: 0 }, weather: 'Sunny.', lab });
  assert.deepEqual(f.cards.map((c) => c.kind), ['needs', 'lab', 'weather']);
  assert.equal(f.cards[0].title, 'No approvals');
  const j = f.cards[1];
  assert.deepEqual([j.id, j.title, j.tone, j.ask, j.run], ['judge-PR-021-01', 'Judge E-021', 'attention', 'lab-judge', 'PR-021-01']);
  assert.equal([...j.text].length, 90);
  const busy = buildFeed({ needs: { count: 0 }, lab: [{ kind: 'lab', id: 'lab-PR-021-01', title: 'Lab · E-021', text: 'The seam', tone: 'busy' }] });
  assert.equal(busy.cards[0].title, 'All clear');
  assert.equal('ask' in busy.cards[1], false);
});

test('Pi Hub reads watch cards as the finding and why, not "Heads up" (GET /api/attention)', () => {
  const watch = [{ id: 'mac-disk', severity: 'high', title: 'Mac disk is 97% full', detail: '14 GB free. Builds, updates and images start failing when it runs out.', since: new Date(0).toISOString() }];
  const feed = buildFeed({ needs: { count: 0 }, watch });
  const shown = feed.cards.find((c) => c.kind === 'watch');
  assert.equal(shown.title, 'Heads up');  // the display keeps its short card
  const card = attentionCards(feed.cards, watch).find((c) => c.kind === 'watch');
  assert.equal(card.title, 'Mac disk is 97% full');
  assert.equal(card.text, '14 GB free. Builds, updates and images start failing when it runs out.');
  assert.equal(card.id, shown.id);
  assert.deepEqual(attentionCards(null), []);
});
});

// ==== display-lab.test.cjs ====
_describe("display-lab.test.cjs", () => {
// The Workshop display's Judge it sheet (app/display-lab.js): GET /api/display/lab/judge and POST /api/display/lab/verdict.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { Readable } = require('node:stream');
const { Storage } = require('../app/storage');
const { createPrintLab } = require('../app/print-lab');
const { createDisplayLab } = require('../app/display-lab');
const { spawnAppServer } = require('./spawn-server.cjs');

const NOW = '2026-10-26T12:00:00.000Z';
const RUN = 'PR-021-01';
const CRITERIA = [
  { key: 'print', label: 'Printed cleanly?', choices: ['clean', 'flawed', 'failed'] },
  { key: 'apart', label: 'Twists apart by hand?', choices: ['yes', 'hard', 'no'] }
];
const VARIANTS = [{ id: 'E-021-A', tab: '21A' }, { id: 'E-021-B', tab: '21B' }];
const indexExp = (extra = {}) => ({ id: 'E-021', status: 'printing', question_text: 'Does a 0.2 mm seam gap hide the join?', judge_on: 'the seam on the top face', run: RUN, runs: [{ id: RUN, started_at: '2026-10-26T09:00:00Z' }], due_at: '2026-10-26T11:00:00Z', verdict: null, criteria: CRITERIA, variants: VARIANTS, ...extra });
const record = (extra = {}) => ({ id: 'E-021', judge_on: 'the seam on the top face', criteria: CRITERIA, variants: VARIANTS, print_runs: [{ id: RUN }], ...extra });
let gen = 0;
const index = (exp = indexExp(), rec = record()) => ({
  schema: 'print-lab-index/1', project: 'hex-tile', generated_at: new Date(Date.parse('2026-10-26T10:00:00Z') + (gen++) * 1000).toISOString(), fingerprint: `f${gen}`,
  experiments: [exp], records: { 'E-021': { type: 'experiment', file: 'experiments/E-021.json', sha256: crypto.createHash('sha256').update(JSON.stringify(rec)).digest('hex'), payload: rec } }
});
const GRADES = { '21A': { print: 'clean', apart: 'no' }, '21B': { print: 'failed', apart: null } };

function fakeRes() {
  return { headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, writeHead(s, h = {}) { this.status = s; Object.assign(this.headers, h); }, end(d) { this.body = d; } };
}
function fakeReq(method, url, body, extra = {}) {
  const raw = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const req = Readable.from(raw ? [raw] : []);
  return Object.assign(req, { method, url, headers: { host: 'localai.test', ...(raw ? { 'content-length': String(raw.length) } : {}) } }, extra);
}

function harness(t, { printer = { state: 'idle' } } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-display-lab-'));
  const storage = new Storage({ dataDir });
  t.after(() => { storage.close?.(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const json = (res, status, body) => { res.status = status; res.body = body; };
  let clockMs = Date.parse(NOW);
  const lab = createPrintLab({ storage, dataDir, json, macAuthorized: req => Boolean(req.mac), deviceFor: req => req.device || null, now: () => NOW, clock: () => clockMs, printer: () => printer });
  const display = createDisplayLab({ labStore: lab, json, authorized: req => req.displayKey === true });
  const judge = async (run = RUN, { key = true } = {}) => { const res = fakeRes(); await display.judge(fakeReq('GET', `/api/display/lab/judge?run=${run}`, undefined, { displayKey: key }), res, new URL(`http://x/api/display/lab/judge?run=${run}`)); return res; };
  const verdict = async (body, { key = true } = {}) => { const res = fakeRes(); await display.verdict(fakeReq('POST', '/api/display/lab/verdict', body, { displayKey: key }), res); return res; };
  const phone = async body => { const res = fakeRes(); await lab.handle(fakeReq('POST', '/api/lab/hex-tile/requests', body, { device: { id: 'dev-phone-1' } }), res, '/api/lab/hex-tile/requests'); return res; };
  const pending = async () => { const res = fakeRes(); await lab.handle(fakeReq('GET', '/api/lab/hex-tile/requests?status=pending', undefined, { mac: true }), res, '/api/lab/hex-tile/requests'); return res.body.items; };
  const sync = ix => assert.equal(lab.sync('hex-tile', ix)[0], 200);
  return { lab, judge, verdict, phone, pending, sync, advance: ms => { clockMs += ms; } };
}

test('display key required', async t => {
  const h = harness(t);
  h.sync(index());
  assert.equal((await h.judge(RUN, { key: false })).status, 401);
  const r = await h.verdict({ run: RUN, requestId: 'rq-0000000000000001', grades: GRADES, inconclusive: null }, { key: false });
  assert.equal(r.status, 401);
  assert.deepEqual(await h.pending(), []);
});

test('judge returns only the record\'s tabs and criteria', async t => {
  const h = harness(t);
  // The index's own copy says something else: the record is what counts.
  h.sync(index(indexExp({ criteria: [{ key: 'x', label: 'X', choices: ['a'] }], variants: [{ id: 'E-021-Z', tab: '21Z' }] }),
    record({ variants: [...VARIANTS, { id: 'E-021-R', tab: '21R', role: 'reference' }], criteria: [...CRITERIA, { key: 42, label: 'broken' }] })));
  const r = await h.judge();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { experiment: 'E-021', run: RUN, judgeOn: 'the seam on the top face', tabs: ['21A', '21B'], criteria: CRITERIA, judged: null, pending: null });
});

test('no criteria → phoneOnly', async t => {
  const h = harness(t);
  h.sync(index(indexExp({ criteria: undefined }), record({ criteria: undefined })));
  const r = await h.judge();
  assert.equal(r.status, 200);
  assert.equal(r.body.phoneOnly, true);
  assert.match(r.body.reason, /Judge it on your phone/);
  const v = await h.verdict({ run: RUN, requestId: 'rq-0000000000000001', grades: {}, inconclusive: null });
  assert.equal(v.status, 409);
  assert.deepEqual(await h.pending(), []);
});

test('verdict queues the same body the phone does', async t => {
  const a = harness(t), b = harness(t);
  a.sync(index()); b.sync(index());
  const id = 'rq-00000000000000aa';
  const p = await a.phone({ id, kind: 'verdict', experiment: 'E-021', run: RUN, payload: { grades: GRADES, lighting: 'diagnostic', note: null, inconclusive: null, replace: false } });
  assert.equal(p.status, 200);
  const d = await b.verdict({ run: RUN, requestId: id, grades: GRADES, inconclusive: null, replace: false });
  assert.equal(d.status, 202);
  assert.deepEqual(d.body, { id, status: 'pending' });
  const [fromPhone] = await a.pending(), [fromDisplay] = await b.pending();
  assert.equal(fromPhone.by, 'dev-phone-1');
  assert.equal(fromDisplay.by, 'display');
  const { by: _p, ...phoneBody } = fromPhone, { by: _d, ...displayBody } = fromDisplay;
  assert.deepEqual(displayBody, phoneBody);

  // Now it shows as judged on the display, with the request's state.
  const j = await b.judge();
  assert.deepEqual(j.body.judged, { at: NOW, by: 'display' });
  assert.deepEqual(j.body.pending, { id, status: 'pending', message: null });
  assert.deepEqual((await a.judge()).body.judged, { at: NOW, by: 'phone' });
});

test('inconclusive and replace are passed on as the phone sends them', async t => {
  const h = harness(t);
  h.sync(index());
  const r = await h.verdict({ run: RUN, requestId: 'rq-00000000000000ab', grades: {}, inconclusive: 'bed adhesion failure', replace: true });
  assert.equal(r.status, 202);
  const [item] = await h.pending();
  assert.deepEqual(item.payload, { grades: {}, lighting: 'diagnostic', note: null, inconclusive: 'bed adhesion failure', replace: true });
  assert.equal((await h.verdict({ run: RUN, requestId: 'rq-00000000000000ac', grades: {}, inconclusive: 7 })).status, 400);
  assert.equal((await h.verdict({ run: RUN, requestId: 'rq-00000000000000ad', grades: {}, inconclusive: '  ' })).status, 400);
});

test('bad choice → 400, nothing queued', async t => {
  const h = harness(t);
  h.sync(index());
  for (const grades of [
    { ...GRADES, '21A': { print: 'shiny', apart: 'no' } },
    { ...GRADES, '21A': { print: 'clean', apart: 'no', colour: 'red' } },
    { ...GRADES, '21A': { print: '–', apart: 'no' } },
    { '21A': GRADES['21A'] }, // a strip left out
    { ...GRADES, '21A': { print: 'clean' } }, // a criterion left out
    'print:clean'
  ]) {
    const r = await h.verdict({ run: RUN, requestId: 'rq-0000000000000002', grades, inconclusive: null });
    assert.equal(r.status, 400, JSON.stringify(grades));
    assert.ok(r.body.error);
  }
  assert.deepEqual(await h.pending(), []);
});

test('unknown tab → 400', async t => {
  const h = harness(t);
  h.sync(index());
  const r = await h.verdict({ run: RUN, requestId: 'rq-0000000000000003', grades: { ...GRADES, '21Z': { print: 'clean', apart: 'no' } }, inconclusive: null });
  assert.equal(r.status, 400);
  const ref = await h.verdict({ run: RUN, requestId: 'rq-0000000000000003', grades: { ...GRADES, 'E-021-A': { print: 'clean', apart: 'no' } }, inconclusive: null });
  assert.equal(ref.status, 400);
  assert.deepEqual(await h.pending(), []);
});

test('verdict refused when the record moved', async t => {
  const h = harness(t);
  h.sync(index());
  const body = { run: 'PR-021-02', requestId: 'rq-0000000000000004', grades: GRADES, inconclusive: null };
  const r = await h.verdict(body);
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'This print has changed. Open it again.');
  assert.equal((await h.judge('PR-021-02')).status, 409);
  // A new run started: the old run's sheet is refused too.
  h.sync(index(indexExp({ run: 'PR-021-02', runs: [{ id: RUN }, { id: 'PR-021-02', started_at: '2026-10-26T11:30:00Z' }] })));
  assert.equal((await h.verdict({ ...body, run: RUN })).status, 409);
  // Nothing to judge (still printing).
  const busy = harness(t, { printer: { state: 'printing' } });
  busy.sync(index());
  assert.equal((await busy.verdict({ ...body, run: RUN })).status, 409);
  assert.deepEqual(await h.pending(), []);
});

test('same requestId twice → one request', async t => {
  const h = harness(t);
  h.sync(index());
  const body = { run: RUN, requestId: 'rq-0000000000000005', grades: GRADES, inconclusive: null };
  assert.equal((await h.verdict(body)).status, 202);
  const again = await h.verdict(body);
  assert.equal(again.status, 202);
  assert.deepEqual(again.body, { id: 'rq-0000000000000005', status: 'pending' });
  assert.equal((await h.pending()).length, 1);
});

// After the Mac applies the verdict, lab pull syncs and the experiment is answered: the judge card is gone, but the
// display that just sent the verdict still opens the sheet (and shows Done) for 24 h after its request.
const applied = async (h, id) => {
  const res = fakeRes();
  await h.lab.handle(fakeReq('POST', `/api/lab/hex-tile/requests/${id}/result`, { status: 'applied', message: 'Recorded.' }, { mac: true }), res, `/api/lab/hex-tile/requests/${id}/result`);
  assert.equal(res.status, 200);
};
const answeredIndex = () => index(indexExp({ status: 'answered', verdict: { at: '2026-10-26T12:05:00Z', by: 'owner' } }), record({ verdict: { at: '2026-10-26T12:05:00Z', by: 'owner' } }));

test('judge after the verdict is applied and synced → 200 with pending applied', async t => {
  const h = harness(t);
  h.sync(index());
  const id = 'rq-00000000000000b1';
  assert.equal((await h.verdict({ run: RUN, requestId: id, grades: GRADES, inconclusive: null })).status, 202);
  await applied(h, id);
  h.sync(answeredIndex());
  const j = await h.judge();
  assert.equal(j.status, 200);
  assert.deepEqual(j.body, { experiment: 'E-021', run: RUN, judgeOn: 'the seam on the top face', tabs: ['21A', '21B'], criteria: CRITERIA,
    judged: { at: '2026-10-26T12:05:00Z', by: 'owner' }, pending: { id, status: 'applied', message: 'Recorded.' } });
});

test('the same requestId resent after the card moved → 202 with the stored status, nothing new queued', async t => {
  const h = harness(t);
  h.sync(index());
  const id = 'rq-00000000000000b2';
  const body = { run: RUN, requestId: id, grades: GRADES, inconclusive: null };
  assert.equal((await h.verdict(body)).status, 202);
  await applied(h, id);
  h.sync(answeredIndex());
  const again = await h.verdict(body);
  assert.equal(again.status, 202);
  assert.deepEqual(again.body, { id, status: 'applied' });
  // Another id for that run is a new verdict on a print that moved on: refused.
  assert.equal((await h.verdict({ ...body, requestId: 'rq-00000000000000b3' })).status, 409);
  assert.deepEqual(await h.pending(), []);
});

test('a run with no verdict request in the last 24 h → 409', async t => {
  const h = harness(t);
  h.sync(answeredIndex());
  assert.equal((await h.judge(RUN)).status, 409);
  assert.equal((await h.judge('PR-099-01')).status, 409);
  assert.equal((await h.verdict({ run: 'PR-099-01', requestId: 'rq-00000000000000b4', grades: GRADES, inconclusive: null })).status, 409);
  // A request older than 24 h no longer counts.
  const old = harness(t);
  old.sync(index());
  assert.equal((await old.verdict({ run: RUN, requestId: 'rq-00000000000000b5', grades: GRADES, inconclusive: null })).status, 202);
  old.sync(answeredIndex());
  old.advance(25 * 3600 * 1000);
  assert.equal((await old.judge(RUN)).status, 409);
});

test('20 pending → 429', async t => {
  const h = harness(t);
  h.sync(index());
  for (let i = 0; i < 20; i++) assert.equal((await h.phone({ id: `rq-${String(i).padStart(16, '0')}`, kind: 'verdict', experiment: 'E-021', run: RUN, payload: {} })).status, 200);
  const r = await h.verdict({ run: RUN, requestId: 'rq-00000000000000ff', grades: GRADES, inconclusive: null });
  assert.equal(r.status, 429);
  assert.equal((await h.pending()).length, 20);
});

test('the routes are wired to the display key', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-display-lab-srv-'));
  const key = 'wsd_' + 'c'.repeat(48);
  fs.writeFileSync(path.join(dataDir, 'workshop-display-key.sha256'), crypto.createHash('sha256').update(key).digest('hex'));
  const dead = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: dead, SEARXNG_URL: dead, COMFY_URL: dead, N8N_URL: dead, PROXY_URL: dead, MAC_AI_HOME_URL: dead, MAC_DSH_URL: dead, LOCALAI_MATERIALS_URL: 'off', LOCALAI_PI_HUB_URL: 'off' } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  // Through Caddy (X-Forwarded-For) so the host's own pass doesn't apply.
  const via = { 'X-Forwarded-For': '10.0.0.99' };
  assert.equal((await fetch(`${base}/api/display/lab/judge?run=${RUN}`, { headers: via })).status, 401);
  const post = headers => fetch(`${base}/api/display/lab/verdict`, { method: 'POST', headers: { ...via, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ run: RUN, requestId: 'rq-0000000000000006', grades: GRADES, inconclusive: null }) });
  assert.equal((await post({})).status, 401);
  // With the key: nothing is being judged on this empty appliance.
  assert.equal((await fetch(`${base}/api/display/lab/judge?run=${RUN}`, { headers: { ...via, 'X-LocalAI-Display-Key': key } })).status, 409);
  assert.equal((await post({ 'X-LocalAI-Display-Key': key })).status, 409);
});
});

// ==== display-messages-pairing.test.cjs ====
_describe("display-messages-pairing.test.cjs", () => {
// ==== display-messages.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDisplayMessages, clean } = require('../app/display-messages');

const memoryStorage = () => { const m = new Map(); return { readSetting: (k, d) => (m.has(k) ? m.get(k) : d), writeSetting: (k, v) => m.set(k, v) }; };

test('a message is checked: a title, short text, a known tone, one allowed action', () => {
  assert.deepEqual(clean({ title: 'Render done', text: 'The fox' }), { title: 'Render done', text: 'The fox', tone: 'info', chime: true, action: null });
  assert.deepEqual(clean({ title: 'Tea', action: { type: 'timer', minutes: 4 }, chime: false, tone: 'ok' }).action, { type: 'timer', minutes: 4 });
  assert.equal(clean({ title: 'x'.repeat(60) }).title.length, 24);
  assert.throws(() => clean({ text: 'no title' }), /title/);
  assert.throws(() => clean({ title: 'x', action: { type: 'print', file: 'a.3mf' } }), /action/);
  assert.throws(() => clean({ title: 'x', action: { type: 'timer', minutes: 999 } }), /action/);
  assert.equal(clean({ title: 'x', tone: 'nope' }).tone, 'info');
});

test('seq only grows, messages last 15 minutes, and at most 6 a minute are taken', () => {
  let t = 1_000_000;
  const d = createDisplayMessages({ storage: memoryStorage(), now: () => t });
  const a = d.post({ title: 'a' }), b = d.post({ title: 'b' });
  assert.ok(b.seq > a.seq);
  for (let i = 0; i < 4; i++) d.post({ title: `m${i}` });
  assert.throws(() => d.post({ title: 'seventh' }), (e) => e.statusCode === 429);
  t += 61_000;
  d.post({ title: 'later' });
  t += 14 * 60_000; // the first six are older than 15 minutes now; "later" is not
  assert.deepEqual(d.recent().map((m) => m.title), ['later']);
  assert.equal('source' in d.recent()[0], false);
});

test('notifications show on the display for the kinds picked; in quiet hours only a failure chimes', () => {
  let t = Date.parse('2026-10-20T15:00:00Z'); // 11:00 in New York
  const d = createDisplayMessages({ storage: memoryStorage(), now: () => t, timeZone: 'America/New_York' });
  const m = d.fromNotification({ kind: 'needs-you', title: 'Approval needed', body: 'Deploy LocalAI' });
  assert.deepEqual([m.tone, m.chime, m.action], ['attention', true, { type: 'show', page: 'localai' }]);
  assert.equal(d.fromNotification({ kind: 'answer', title: 'x' }), null);
  t = Date.parse('2026-10-21T03:00:00Z'); // 23:00
  assert.equal(d.fromNotification({ kind: 'finished', title: 'Done', body: 'x' }).chime, false);
  assert.equal(d.fromNotification({ kind: 'failed', title: 'Failed', body: 'x' }).chime, true);
  d.updateSettings({ kinds: ['failed'] });
  assert.equal(d.fromNotification({ kind: 'finished', title: 'Done' }), null);
  assert.throws(() => d.updateSettings({ quiet: { start: '25:00' } }), /HH:MM/);
});
})();

// ==== display-pairing.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createDisplayPairing } = require('../app/display-pairing');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'localai-pair-'));
const codeOf = (start) => start.code;

test('the right code gives a new key, whose SHA-256 replaces the old one, once', () => {
  const dir = tmp();
  let paired = 0;
  const p = createDisplayPairing({ dataDir: dir, onPaired: () => paired++ });
  fs.writeFileSync(path.join(dir, 'workshop-display-key.sha256'), 'old');
  const code = codeOf(p.start());
  assert.match(code, /^\d{6}$/);
  assert.equal(p.status().pending, true);
  const r = p.pair({ code });
  assert.match(r.key, /^wsd_[0-9a-f]{48}$/);
  assert.equal(r.tlsName, 'localai.home.arpa');
  assert.equal(fs.readFileSync(path.join(dir, 'workshop-display-key.sha256'), 'utf8'), crypto.createHash('sha256').update(r.key).digest('hex'));
  assert.equal(paired, 1);
  assert.equal(p.status().pending, false);
  assert.ok(p.status().pairedAt);
  assert.throws(() => p.pair({ code }), (e) => e.statusCode === 410);
});

test('a wrong code is refused; five end the attempt; a code runs out after 10 minutes', () => {
  let t = 0;
  const p = createDisplayPairing({ dataDir: tmp(), now: () => t });
  const code = codeOf(p.start());
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 4; i++) assert.throws(() => p.pair({ code: wrong }), (e) => e.statusCode === 403);
  assert.throws(() => p.pair({ code: wrong }), (e) => e.statusCode === 429);
  assert.throws(() => p.pair({ code }), (e) => e.statusCode === 410);
  const again = codeOf(p.start());
  assert.throws(() => p.pair({ code: 'abc' }), (e) => e.statusCode === 400);
  t += 10 * 60 * 1000;
  assert.throws(() => p.pair({ code: again }), (e) => e.statusCode === 410);
});
})();
});

// ==== display-printer-clear.test.cjs ====
_describe("display-printer-clear.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');
const { createBambuddyControl, clearPlateMessage, plateClearRefusal } = require('../app/bambuddy-control');

test('clearPlate posts clear-plate and hms/clear with the control key, and reports each step', async () => {
  const calls = [];
  const control = createBambuddyControl({
    url: 'http://127.0.0.1:8000', key: 'bb_ctl', printer: 2,
    fetchImpl: async (u, o) => { calls.push([new URL(u).pathname, o.method, o.headers['X-API-Key']]); return { ok: !String(u).includes('hms'), status: 403 }; }
  });
  assert.deepEqual(await control.clearPlate(), { ok: true, plate: 'ok', errors: 'refused' });
  assert.deepEqual(calls, [['/api/v1/printers/2/clear-plate', 'POST', 'bb_ctl'], ['/api/v1/printers/2/hms/clear', 'POST', 'bb_ctl']]);
  assert.deepEqual(await createBambuddyControl({ url: 'off' }).clearPlate(), { ok: false, plate: 'off', errors: 'off' });
  const down = createBambuddyControl({ url: 'http://127.0.0.1:8000', fetchImpl: async () => { throw new Error('refused'); } });
  assert.equal((await down.clearPlate()).plate, 'no answer');
});

test('POST /api/display/printer/clear needs the display key and reaches Bambuddy', { timeout: 30000 }, async (t) => {
  const seen = [];
  let status = { connected: true, state: 'FINISH', awaiting_plate_clear: true }, holdClear = null;
  const bambuddy = http.createServer(async (req, res) => {
    seen.push([req.method, req.url, req.headers['x-api-key']]);
    if (req.method === 'GET') return res.end(JSON.stringify(status));
    if (holdClear && req.url.endsWith('/clear-plate')) await holdClear;
    res.end('{}');
  });
  bambuddy.listen(0, '127.0.0.1');
  await once(bambuddy, 'listening');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-clear-'));
  const key = 'wsd_' + 'a'.repeat(48);
  fs.writeFileSync(path.join(dataDir, 'workshop-display-key.sha256'), crypto.createHash('sha256').update(key).digest('hex'));
  const dead = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: dead, SEARXNG_URL: dead, COMFY_URL: dead, N8N_URL: dead, PROXY_URL: dead, MAC_AI_HOME_URL: dead, MAC_DSH_URL: dead,
    LOCALAI_BAMBUDDY_URL: `http://127.0.0.1:${bambuddy.address().port}`, LOCALAI_BAMBUDDY_CONTROL_KEY: 'bb_ctl', LOCALAI_MATERIALS_URL: 'off' } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    bambuddy.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const attention = await fetch(`${base}/api/attention`);
  assert.equal(attention.status, 200);
  assert.equal((await attention.json()).source, 'localai');
  assert.equal(seen.length, 0, 'own attention never contacts Bambuddy');
  const post = (headers = {}) => fetch(`${base}/api/display/printer/clear`, { method: 'POST', headers });
  assert.equal((await post()).status, 401);
  assert.equal((await post({ 'X-LocalAI-Display-Key': 'wsd_' + 'b'.repeat(48) })).status, 401);
  assert.equal(seen.length, 0, 'nothing reaches Bambuddy without the key');
  const r = await post({ 'X-LocalAI-Display-Key': key });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, plate: 'ok', errors: 'ok' });
  assert.deepEqual(seen, [['GET', '/api/v1/printers/1/status', 'bb_ctl'], ['POST', '/api/v1/printers/1/clear-plate', 'bb_ctl'], ['POST', '/api/v1/printers/1/hms/clear', 'bb_ctl']]);

  // Not waiting for a clear (printing, or a finished print whose plate was already cleared): 409, nothing posted.
  for (const s of [{ connected: true, state: 'RUNNING', awaiting_plate_clear: false }, { connected: true, state: 'FINISH', awaiting_plate_clear: false }, { connected: false, state: 'FINISH', awaiting_plate_clear: true }]) {
    status = s; seen.length = 0;
    const refused = await post({ 'X-LocalAI-Display-Key': key });
    assert.equal(refused.status, 409, JSON.stringify(s));
    assert.match((await refused.json()).error, /plate|printer/i);
    assert.deepEqual(seen.map(c => c[0]), ['GET'], 'a refused clear never posts to Bambuddy');
  }
  status = { connected: true, state: 'FAILED', awaiting_plate_clear: true };

  // Two overlapping requests: the second is refused and only one clear reaches Bambuddy.
  seen.length = 0;
  let release; holdClear = new Promise(r => { release = r; });
  const first = post({ 'X-LocalAI-Display-Key': key });
  while (!seen.some(c => c[1].endsWith('/clear-plate'))) await new Promise(r => setTimeout(r, 10));
  const second = await post({ 'X-LocalAI-Display-Key': key });
  assert.equal(second.status, 409);
  assert.deepEqual(await second.json(), { error: 'Already clearing' });
  release(); holdClear = null;
  assert.equal((await first).status, 200);
  assert.equal(seen.filter(c => c[1].endsWith('/clear-plate')).length, 1);
  // The guard is released afterwards.
  seen.length = 0;
  assert.equal((await post({ 'X-LocalAI-Display-Key': key })).status, 200);
});

test('status() reads Bambuddy and plateClearRefusal allows only a finished or failed print awaiting a clear', async () => {
  const body = { connected: true, state: 'finish', awaiting_plate_clear: true };
  const calls = [];
  const control = createBambuddyControl({ url: 'http://bambuddy.test', key: 'ctl', statusKey: 'rd', printer: 3, fetchImpl: async (u, o) => { calls.push([new URL(u).pathname, o.headers['X-API-Key'], !!o.signal]); return { ok: true, status: 200, json: async () => body }; } });
  assert.deepEqual(await control.status(), { ok: true, state: 'FINISH', awaitingPlateClear: true, connected: true });
  assert.deepEqual(calls, [['/api/v1/printers/3/status', 'rd', true]]);
  assert.equal(plateClearRefusal(await control.status()), null);
  assert.equal(plateClearRefusal({ ok: true, state: 'FAILED', awaitingPlateClear: true, connected: true }), null);
  for (const s of [{ ok: true, state: 'RUNNING', awaitingPlateClear: false, connected: true }, { ok: true, state: 'PAUSE', awaitingPlateClear: true, connected: true }, { ok: true, state: 'IDLE', awaitingPlateClear: false, connected: true }, { ok: true, state: 'FINISH', awaitingPlateClear: false, connected: true }, { ok: true, state: 'FINISH', awaitingPlateClear: true, connected: false }, { ok: false, reason: 'no answer' }, null]) {
    assert.equal(typeof plateClearRefusal(s), 'string', JSON.stringify(s));
  }
  assert.deepEqual(await createBambuddyControl({ url: 'off' }).status(), { ok: false, reason: 'off' });
  assert.deepEqual(await createBambuddyControl({ url: 'http://x.test', fetchImpl: async () => { throw new Error('t'); } }).status(), { ok: false, reason: 'no answer' });
  assert.deepEqual(await createBambuddyControl({ url: 'http://x.test', fetchImpl: async () => ({ ok: false, status: 403 }) }).status(), { ok: false, reason: 'refused' });
});


test('a failed plate action never clears the printer error list', async () => {
  for (const result of ['refused', 'no answer', 'HTTP 409']) {
    const calls = [];
    const control = createBambuddyControl({ url: 'http://bambuddy.test', fetchImpl: async url => {
      calls.push(new URL(url).pathname);
      if (result === 'no answer') throw new Error('timeout');
      return { ok: false, status: result === 'refused' ? 403 : 409 };
    } });
    assert.deepEqual(await control.clearPlate(), { ok: false, plate: result, errors: 'skipped' });
    assert.deepEqual(calls, ['/api/v1/printers/1/clear-plate']);
  }
});


test('printer feedback distinguishes confirmation, partial completion and failure without claiming physical verification', () => {
  assert.deepEqual(clearPlateMessage({ ok: true, errors: 'ok' }), {
    title: 'Plate confirmed', text: 'Bambuddy accepted the plate confirmation.', tone: 'ok'
  });
  assert.equal(clearPlateMessage({ ok: true, errors: 'refused' }).title, 'Check printer errors');
  assert.equal(clearPlateMessage({ ok: false, plate: 'no answer', errors: 'skipped' }).title, 'Plate not confirmed');
});
});
