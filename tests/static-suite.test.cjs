'use strict';
const { describe: _describe } = require('node:test');

// ==== static-cache.test.cjs ====
_describe("static-cache.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

test('app code revalidates with ETags so a deploy shows up on the next load', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-static-'));
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  for (const file of ['/ui.js', '/components.js', '/app.css', '/index.html', '/sw.js']) {
    const first = await fetch(base + file);
    assert.equal(first.status, 200, file);
    assert.equal(first.headers.get('cache-control'), 'no-cache', `${file} must revalidate`);
    const etag = first.headers.get('etag');
    assert.match(etag, /^"[\w-]{22}"$/, file);
    await first.arrayBuffer();
    const again = await fetch(base + file, { headers: { 'If-None-Match': etag } });
    assert.equal(again.status, 304, `${file} unchanged should be 304`);
    const stale = await fetch(base + file, { headers: { 'If-None-Match': '"stale-release-etag-000"' } });
    assert.equal(stale.status, 200, `${file} changed should be sent in full`);
  }
  // The shell carries the build it came from, so a saved copy knows its release and a stale page can replace itself.
  const health = await (await fetch(base + '/healthz')).json();
  for (const file of ['/', '/index.html']) {
    const html = await (await fetch(base + file)).text();
    assert.match(html, new RegExp(`<meta name="localai-version" content="${health.version.replace(/\./g, '\\.')}">`), file);
    assert.match(html, new RegExp(`<meta name="localai-release" content="${health.releaseCommit || ''}">`), file);
  }
});
});

// ==== static-fallback.test.cjs ====
_describe("static-fallback.test.cjs", () => {
// The page shell is served for any unknown page path (the hash router owns pages), but never for /api/: an API address
// nothing serves must answer 404 JSON, or a removed or misspelt endpoint reads as a 200 and its caller fails to parse HTML.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createWeb } = require('../app/server/web.js');

function get(pathname) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-static-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head></head><body>shell</body></html>');
  return new Promise((resolve) => {
    const sent = (status, body, type) => { fs.rmSync(dir, { recursive: true, force: true }); resolve({ status, body: String(body), type }); };
    const { serveStatic } = createWeb({
      PUBLIC_DIR: dir, fs, path, crypto, APP_VERSION: 'test', release: () => ({}), accessAddresses: () => [],
      json: (res, status, obj) => sent(status, JSON.stringify(obj), 'application/json'),
      text: (res, status, body, type) => sent(status, body, type || 'text/plain'),
    });
    serveStatic({ headers: {} }, { writeHead() {}, end() {} }, pathname);
  });
}

test('an unknown /api/ address answers 404 JSON, not the page shell', async () => {
  for (const p of ['/api/no-such', '/api/atlas/nothing-here', '/api']) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    assert.match(r.type, /json/, p);
    assert.deepEqual(JSON.parse(r.body), { error: 'Not found' }, p);
  }
});

test('an unknown page path still gets the shell', async () => {
  const r = await get('/work');
  assert.equal(r.status, 200);
  assert.match(r.body, /shell/);
});

test('a path that merely starts with "api" is a page, not the API', async () => {
  assert.equal((await get('/apiary')).status, 200);
});
});
