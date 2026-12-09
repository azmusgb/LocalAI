'use strict';
const { describe: _describe } = require('node:test');

// ==== host-allowlist.test.cjs ====
_describe("host-allowlist.test.cjs", () => {
// The DNS-rebinding guard (hostAllowed in app/server/http.js): only host names that can't be an attacker's are answered.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');
const { allowedHosts, hostAllowed } = require('../app/server/http');

test('hostAllowed: IPs, dotless names, private suffixes and the configured names; any other name is refused', () => {
  const allowed = allowedHosts({ LOCALAI_HOST_IP: '10.0.0.81', LOCALAI_REMOTE_NAME: 'localai-pc.tail1234.ts.net', LOCALAI_ALLOWED_HOSTS: 'ai.example.org, Other.Example.NET ' });
  for (const h of [
    '127.0.0.1:3080', 'localhost:3080', 'localhost', '[::1]:3080', '[::1]', '10.0.0.81', '10.0.0.81:443', '192.168.1.9:3080',
    'local-ai-appliance:3080', 'myhost:3080', 'localai.home.arpa', 'LocalAI.Home.Arpa', 'localai.home.arpa.', 'localai.test:3180',
    'pc.local', 'app.localhost:3080', 'localai-pc.tail1234.ts.net', 'LOCALAI-PC.tail1234.ts.net:443', 'ai.example.org', 'other.example.net',
    'router.lan', 'svc.internal', undefined, ''
  ]) assert.equal(hostAllowed(h, allowed), true, String(h));
  for (const h of [
    'evil.example', 'evil.example:3080', 'attacker.com', 'localai.home.arpa.evil.com', 'someone-else.tail9999.ts.net', 'local.evil.com',
    '10.0.0.81.nip.io', 'example.org', 'ai.example.org.attacker.io', 'bad host', 'a/b', 'x@10.0.0.81'
  ]) assert.equal(hostAllowed(h, allowed), false, h);
  assert.ok(allowedHosts({}).has('localai.home.arpa'), 'Caddy\'s default name with nothing set');
  assert.ok(allowedHosts({ LOCALAI_NAME: 'ai.my-house.net' }).has('ai.my-house.net'));
  assert.equal(hostAllowed('ai.my-house.net', allowedHosts({})), false, 'a name of your own must be configured');
});

test('the server answers a rebound name with 421 before any route, and its own names as usual', { timeout: 30000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-hosts-'));
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({ env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, LOCALAI_ALLOWED_HOSTS: 'ai.example.org', OLLAMA_URL: off, COMFY_URL: off, N8N_URL: off, PROXY_URL: off, SEARXNG_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off, GRIDCRAFT_URL: off } });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const port = Number(new URL(await ready).port);
  const request = (method, route, host, headers = {}, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, agent: false, method, path: route, headers: { Host: host, ...headers } }, res => {
      let text = ''; res.on('data', c => text += c); res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject); req.end(body);
  });
  for (const host of [`evil.example:${port}`, 'attacker.com']) {
    for (const route of ['/', '/healthz', '/api/claude/priorities']) {
      const r = await request('GET', route, host);
      assert.equal(r.status, 421, `${host} ${route}`);
      assert.doesNotMatch(r.text, /releaseCommit|<html/i, 'nothing of the app is served');
    }
    // A rebound page is same-origin to the browser, so its POST carries a matching Origin: refused all the same.
    const post = await request('POST', '/api/improve/handoff', host, { 'Content-Type': 'application/json', Origin: `http://${host}` }, '{"text":"x"}');
    assert.equal(post.status, 421);
  }
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'localai.home.arpa', '10.0.0.81', 'local-ai-appliance:3080', 'ai.example.org']) {
    assert.equal((await request('GET', '/healthz', host)).status, 200, host);
  }
  const prio = JSON.parse((await request('GET', '/api/claude/priorities', `127.0.0.1:${port}`)).text);
  assert.equal(prio.items.length, 0, 'the refused POST handed nothing to Claude');
});

test('the app\'s public registry name (LOCALAI_PUBLIC_HOST, default assistant.rahe-home.duckdns.org) is answered; other public names are not', () => {
  const a = allowedHosts({});
  assert.equal(hostAllowed('assistant.rahe-home.duckdns.org', a), true);
  assert.equal(hostAllowed('evil.com', a), false);
  assert.equal(hostAllowed('pc.rahe-home.duckdns.org', a), false);
  assert.equal(hostAllowed('pc.rahe-home.duckdns.org', allowedHosts({ LOCALAI_PUBLIC_HOST: 'pc.rahe-home.duckdns.org' })), true);
});
});

// ==== host-notifications.test.cjs ====
_describe("host-notifications.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

async function startServer(t, seed) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-hostnote-'));
  if (seed) { const { Storage } = require('../app/storage'); const storage = new Storage({ dataDir }); seed(storage); storage.close?.(); }
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, OLLAMA_URL: 'http://127.0.0.1:9', SEARXNG_URL: 'http://127.0.0.1:9', COMFY_URL: 'http://127.0.0.1:9', N8N_URL: 'http://127.0.0.1:9', PROXY_URL: 'http://127.0.0.1:9', MAC_AI_HOME_URL: 'http://127.0.0.1:9', MAC_DSH_URL: 'http://127.0.0.1:9' }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  return base;
}

test('host jobs can post deploy, backup and monitor events to the Inbox', { timeout: 30000 }, async t => {
  const base = await startServer(t);
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  let r = await post('/api/notifications/system', { kind: 'deploy', title: 'Local AI updated to abc123', detail: 'Fix things', meta: { commit: 'abc123', outcome: 'deployed' } });
  assert.equal(r.status, 201);
  const item = (await r.json()).item;
  assert.equal(item.kind, 'deploy');
  assert.equal(item.meta.source, 'host');
  assert.equal(item.meta.outcome, 'deployed');
  assert.equal((await post('/api/notifications/system', { kind: 'chat', title: 'x' })).status, 400, 'unknown kinds are rejected');
  assert.equal((await post('/api/notifications/system', { kind: 'backup', title: '  ' })).status, 400, 'a title is required');
  const inbox = await (await fetch(`${base}/api/notifications`)).json();
  assert.ok((inbox.items || []).some(n => n.title === 'Local AI updated to abc123'), 'shows in the Inbox');
});

const post = (base, p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('a failed update shows its real cause, without Windows PowerShell\'s RemoteException filler lines', { timeout: 30000 }, async t => {
  const base = await startServer(t);
  const detail = 'The previous release is still running. System.Management.Automation.RemoteException\nSystem.Management.Automation.RemoteException\nCandidate tests failed: 2 of 40 suites';
  const item = (await (await post(base, '/api/notifications/system', { kind: 'deploy', title: 'Automatic update failed', detail, meta: { outcome: 'failed' } })).json()).item;
  assert.equal(item.detail, 'The previous release is still running.\nCandidate tests failed: 2 of 40 suites');
});

test('a successful update resolves earlier failed-update alerts, so the Inbox stops counting them', { timeout: 30000 }, async t => {
  const base = await startServer(t);
  await post(base, '/api/notifications/system', { kind: 'deploy', title: 'Automatic update failed', detail: 'x', meta: { outcome: 'failed', commit: 'f8e1bf0' } });
  await post(base, '/api/notifications/system', { kind: 'backup', title: 'Backup failed', detail: 'disk full', meta: { outcome: 'failed' } });
  let inbox = await (await fetch(`${base}/api/notifications`)).json();
  assert.equal(inbox.unread, 2);
  await post(base, '/api/notifications/system', { kind: 'deploy', title: 'Local AI updated to 2.0.390', detail: 'y', meta: { outcome: 'deployed' } });
  inbox = await (await fetch(`${base}/api/notifications`)).json();
  const failed = inbox.items.find(n => n.title === 'Automatic update failed');
  assert.equal(failed.resolved, true);
  assert.match(failed.meta.resolvedBy || '', /2\.0\.390/);
  assert.equal(inbox.items.find(n => n.title === 'Backup failed').resolved, false, 'other kinds are left alone');
  assert.equal(inbox.unread, 1);
});

test('a host notice stored before the clean-up is cleaned when the Inbox lists it', { timeout: 30000 }, async t => {
  const base = await startServer(t, s => s.put('notifications', { id: 'note-old', kind: 'deploy', level: 'attention', title: 'Automatic update to f8e1bf048432 failed', detail: 'The previous release is still running. System.Management.Automation.RemoteException System.Management.Automation.RemoteException', createdAt: '2026-10-15T21:00:00.000Z', read: false, resolved: false, meta: { source: 'host', outcome: 'failed' } }, 0));
  const inbox = await (await fetch(`${base}/api/notifications`)).json();
  assert.equal(inbox.items.find(n => n.id === 'note-old').detail, 'The previous release is still running.');
});
});
