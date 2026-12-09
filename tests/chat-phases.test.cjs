'use strict';

// ==== chat-action-cards-phase4.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('run-bodies.js implements Amendment A30 Phase 4 action proposal cards', () => {
  const code = fs.readFileSync(path.join(__dirname, '../app/public/run-bodies.js'), 'utf8');

  // Verify action proposal logic and UI result card pattern
  assert.ok(code.includes('ui-result-card run-action-proposal'), 'uses ui-result-card for action proposals');
  assert.ok(code.includes('Confirm on Pi Hub ↗'), 'button links to confirmation on Pi Hub');
  assert.ok(code.includes('source_run='), 'carries run id in source_run parameter for audit');

  // Verify dangerous action styling
  assert.ok(code.includes("action.danger ? 'ui-btn--danger' : 'ui-btn--primary'"), 'dangerous actions use ui-btn--danger');

  // Verify printer vs system routing
  assert.ok(code.includes('/workshop'), 'printer actions target /workshop');
  assert.ok(code.includes('/system#fixes'), 'system fix actions target /system#fixes');

  // Verify detection of proposed actions
  assert.ok(code.includes('restart:plex') && code.includes('restart:pi') && code.includes('pause'), 'lists standard Pi Hub actions');
});
})();

// ==== chat-readers-phase3.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createChatReaders } = require('../app/chat-readers');

test('createChatReaders exposes the 4 Amendment A30 D2 read-only tools', () => {
  const fakePiHub = {
    now: async () => ({ status: 'ok', nowPlaying: { title: 'Dune' } }),
    prints: async () => ({ ok: true, prints: [{ id: 'p1', name: 'Gridfinity' }] }),
    needs: async () => ({ count: 1, items: [{ title: 'Filter change' }] }),
    printer: async () => ({ status: 'printing', bedTemp: 60, nozzleTemp: 220 })
  };

  const tools = createChatReaders({ piHub: fakePiHub });
  assert.equal(tools.length, 4);

  const names = tools.map(t => t.name);
  assert.ok(names.includes('read_hub_now'));
  assert.ok(names.includes('read_hub_prints'));
  assert.ok(names.includes('read_hub_needs'));
  assert.ok(names.includes('read_hub_printer'));
});

test('chat readers mark output as untrusted and return structured card evidence', async () => {
  const fakePiHub = {
    now: async () => ({ status: 'ok', summary: 'System healthy' }),
    prints: async () => ({ ok: false, source: 'pi-hub' }),
    needs: async () => null,
    printer: async () => ({ status: 'idle' })
  };

  const tools = createChatReaders({ piHub: fakePiHub });
  const readNow = tools.find(t => t.name === 'read_hub_now');
  const resNow = await readNow.execute({});

  assert.ok(resNow.evidence.length > 0);
  assert.ok(resNow.evidence[0].source.startsWith('pi-hub:now'));
  assert.equal(resNow.data.status, 'ok');

  const readNeeds = tools.find(t => t.name === 'read_hub_needs');
  const resNeeds = await readNeeds.execute({});
  assert.equal(resNeeds.data.available, false);
  assert.equal(resNeeds.data.reason, 'source_down');
});
})();

// ==== chat-view-phase2.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('run-bodies.js adopts Amendment A30 Phase 2 semantic chat kit tokens', () => {
  const code = fs.readFileSync(path.join(__dirname, '../app/public/run-bodies.js'), 'utf8');

  // Verify chat thread adoption
  assert.ok(code.includes('ui-chat-thread'), 'turns container has ui-chat-thread class');

  // Verify composer and action adoption
  assert.ok(code.includes('ui-chat-composer'), 'reply form has ui-chat-composer class');
  assert.ok(code.includes('ui-chat-composer__input'), 'reply textarea has ui-chat-composer__input class');
  assert.ok(code.includes('ui-chat-composer__action'), 'send button has ui-chat-composer__action class');

  // Verify message bubble adoption
  assert.ok(code.includes('ui-chat-msg'), 'message bubble has ui-chat-msg class');
  assert.ok(code.includes('ui-chat-msg--streaming'), 'streaming message bubble has ui-chat-msg--streaming class');
});
})();
