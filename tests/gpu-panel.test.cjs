'use strict';

// "GPU now" on the Models page (app/public/gpu-panel.js): the words it makes from GET /api/gpu. The rules under test:
// a field that is null or missing is "not known" (never 0, none or idle), an old or failed reading is never drawn as
// current, and a refusal reads the same on the Models page and the Images page.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const gpuPanel = require('../app/public/gpu-panel.js');
const { describe, explainRefusal, nowLine, clock, unloadPlan } = gpuPanel;

const NOW = Date.parse('2026-12-06T18:14:40.000Z');
const ok = { state: 'ok', checked_at: '2026-12-06T18:14:40.000Z', error: null };
const emptyQueue = { running: { total: 0, localAI: 0, other: 0 }, pending: { total: 0, localAI: 0, other: 0 } };
const allow = { refuse: false, code: null, reason: null, until: null };
function reading(over = {}) {
  return {
    as_of: '2026-12-06T18:14:40.000Z', age_ms: 0, stale: false, state: 'idle',
    sources: { ollama: ok, comfy: ok, vram: ok },
    policy: { exclusive: false, keepAlive: '2m' },
    text: { active: [], activeCount: 0, resident: [] },
    image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: emptyQueue },
    missions: { active: 0, waiting: 0 },
    vram: null,
    wouldRefuseImage: allow,
    ...over
  };
}
const model = (over = {}) => ({ name: 'qwen3:4b-instruct-32k', sizeBytes: 2.6e9, sizeVramBytes: 3.9e9, gpuOffloadPct: 100, contextLength: 32768, expiresAt: '2026-12-06T18:16:40.000Z', heldByLocalAI: false, ...over });
const residentRefusal = { refuse: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'Ollama has resident model(s) (qwen3:4b-instruct-32k) whose external ownership is uncertain; deferring unload to avoid interrupting external inference.', until: '2026-12-06T18:16:40.000Z' };
const say = (gpu, extra = {}) => describe({ gpu, receivedAt: NOW, now: NOW, ...extra });
// Every word the section would show for a description (or a part of one), and nothing else.
const everything = d => JSON.stringify(d?.sources || d?.notices ? [d.notices, d.now && [d.now.word, d.now.text, d.now.detail], d.text, d.images, d.admission, d.policy, (d.sources || []).map(x => [x.name, x.word, x.at, x.error])] : d).replace(/null,?/g, '');

test('nothing read yet is loading, and a first read that failed says so: neither is idle or empty', () => {
  assert.deepEqual(describe({}), { loading: true, notices: [], loaded: null });
  const d = describe({ failure: { message: 'HTTP 500' } });
  assert.equal(d.failed, true);
  assert.equal(d.notices[0].tone, 'bad');
  assert.match(d.notices[0].text, /Couldn't read the GPU status \(HTTP 500\).*Refresh/);
  assert.doesNotMatch(everything(d), /idle|No model loaded|Nothing/i);
});

test('idle is a confirmed reading with an ok lamp, and an image can start', () => {
  const d = say(reading());
  assert.deepEqual([d.now.tone, d.now.word, d.now.text], ['ok', 'Idle', 'Nothing is using the GPU']);
  assert.equal(d.now.detail, 'Another client can start at any moment.', 'the headline does not repeat the rows below');
  assert.deepEqual(d.text.lines, ['No model loaded']);
  assert.deepEqual(d.images.lines, ['Nothing is running or waiting in ComfyUI']);
  assert.equal(d.admission.title, 'An image can start now');
  assert.deepEqual(d.notices, []);
  assert.deepEqual(d.loaded, [], 'the model cards may say "not loaded"');
  assert.equal(d.policy, 'Keep-alive 2m · Shared GPU (other clients may use it)');
  assert.deepEqual(d.sources.map(s => [s.name, s.ok, s.word]), [['Ollama', true, 'ok'], ['ComfyUI', true, 'ok']]);
});

test('a model that is only loaded is plain words with no lamp, and each fact is said once', () => {
  const d = say(reading({ state: 'text_resident', text: { active: [], activeCount: 0, resident: [model()] }, wouldRefuseImage: residentRefusal }));
  assert.equal(d.now.tone, null, 'a known state that is neither fine nor wrong gets no lamp');
  assert.equal(d.now.text, 'qwen3:4b-instruct-32k is loaded but not answering');
  assert.equal(d.now.detail, 'Another client may be using it; Local AI can\'t tell.');
  const at = clock('2026-12-06T18:16:40.000Z');
  assert.deepEqual(d.text.lines, [`qwen3:4b-instruct-32k: loaded, not answering. Ollama plans to unload it at ${at}`]);
  assert.doesNotMatch(everything(d.text), /answering now/);
  assert.equal(d.admission.title, 'An image would be refused now');
  // The headline has said why; the row gives only the next step. The time is in the Text row, the keep-alive in the note.
  assert.deepEqual(d.admission.lines, ['Wait for the model to unload.']);
  assert.deepEqual(d.admission.details, [residentRefusal.reason, 'Code: GPU_OWNERSHIP_UNCERTAIN']);
  assert.equal(everything(d).split(`at ${at}`).length - 1, 1, 'the unload time is said once');
  assert.equal(everything(d).split('2m').length - 1, 1, 'the keep-alive is said once');
  assert.doesNotMatch(everything(d), /free in|minutes? left|countdown/i);
  assert.equal(d.loaded.length, 1);

  const two = say(reading({ state: 'text_resident', text: { active: [], activeCount: 0, resident: [model(), model({ name: 'gemma3:4b' })] }, wouldRefuseImage: residentRefusal }));
  assert.equal(two.now.text, 'qwen3:4b-instruct-32k and gemma3:4b are loaded but not answering');
  assert.equal(two.now.detail, 'Another client may be using them; Local AI can\'t tell.');
  assert.deepEqual(two.admission.lines, ['Wait for the models to unload.']);
});

test('an unload time is a plan only while it is ahead of the reading and within a day', () => {
  const at = Date.parse('2026-12-06T18:14:40.000Z');
  assert.equal(unloadPlan('soon', at), null);
  assert.equal(unloadPlan(null, at), null);
  assert.equal(unloadPlan('2026-12-06T18:16:40.000Z', NaN), null);
  assert.deepEqual(unloadPlan('2026-12-06T18:14:40.000Z', at), { when: 'past' });
  assert.deepEqual(unloadPlan('2026-12-06T18:10:00.000Z', at), { when: 'past' });
  assert.deepEqual(unloadPlan('2026-12-07T18:14:41.000Z', at), { when: 'kept' });
  assert.deepEqual(unloadPlan('2318-01-01T00:00:00.000Z', at), { when: 'kept' }, 'keep-alive -1 reports a date centuries off');
  assert.deepEqual(unloadPlan('2026-12-06T18:16:40.000Z', at), { when: 'soon', time: `at ${clock('2026-12-06T18:16:40.000Z')}` });
  // Twenty hours on is another calendar day in every time zone.
  assert.deepEqual(unloadPlan('2026-12-07T14:14:40.000Z', at), { when: 'soon', time: `tomorrow at ${clock('2026-12-07T14:14:40.000Z')}` });
  assert.doesNotMatch(clock('2026-12-06T08:05:00.000Z') || '', /^0\d:/, 'the hour is not zero-padded');

  const lines = expiresAt => say(reading({ state: 'text_resident', text: { active: [], activeCount: 0, resident: [model({ expiresAt })] }, wouldRefuseImage: { ...residentRefusal, until: expiresAt } }));
  assert.deepEqual(lines('soon').text.lines, ['qwen3:4b-instruct-32k: loaded, not answering']);
  assert.deepEqual(lines('2026-12-06T18:10:00.000Z').text.lines, ['qwen3:4b-instruct-32k: loaded, not answering'], 'a time already past is not a plan');
  assert.deepEqual(lines('2318-01-01T00:00:00.000Z').text.lines, ['qwen3:4b-instruct-32k: loaded, not answering. Ollama is set to keep it loaded']);
  assert.doesNotMatch(everything(lines('2318-01-01T00:00:00.000Z')), /2318|unload it at/);
  assert.match(lines('2026-12-07T14:14:40.000Z').text.lines[0], /Ollama plans to unload it tomorrow at /);
  assert.equal(clock('soon'), null);
  assert.equal(clock(null), null);
});

test('a model Local AI is answering with is active, kept apart from one that is only loaded', () => {
  const busy = { refuse: true, code: 'GPU_BUSY', reason: 'GPU is busy with active local inference (qwen3:4b-instruct-32k).', until: null };
  const d = say(reading({ state: 'text_active', text: { active: ['qwen3:4b-instruct-32k'], activeCount: 1, resident: [model({ heldByLocalAI: true }), model({ name: 'gemma3:4b' })] }, wouldRefuseImage: busy }));
  assert.deepEqual([d.now.tone, d.now.word, d.now.text], ['live', 'Answering', 'Local AI is answering with qwen3:4b-instruct-32k']);
  assert.equal(d.text.lines[0], 'qwen3:4b-instruct-32k: answering now');
  assert.match(d.text.lines[1], /^gemma3:4b: loaded, not answering/);
  assert.equal(d.now.detail, '');
  assert.deepEqual(d.admission.lines, ['Wait for the answer to finish.'], 'the headline has already said why');
});

test('Local AI drawing an image, and requests waiting behind it', () => {
  const d = say(reading({ state: 'image_active', image: { reserved: true, active: true, waiters: 2, unresolved: [], comfy: { running: { total: 1, localAI: 1, other: 0 }, pending: { total: 0, localAI: 0, other: 0 } } }, wouldRefuseImage: { refuse: true, code: 'GPU_BUSY', reason: 'GPU is reserved by another image job. Retry after it finishes.', until: null } }));
  assert.deepEqual([d.now.tone, d.now.text], ['live', 'Local AI is drawing an image']);
  assert.deepEqual(d.images.lines, ['Local AI is drawing an image now', '2 Local AI requests are waiting for the GPU', 'Running: Local AI 1, other clients 0', 'Waiting: Local AI 0, other clients 0']);
  assert.deepEqual(d.admission.lines, ['Wait for that image to finish.']);
});

test('an earlier Local AI image still in ComfyUI says how it was matched, with the prompt id in Details', () => {
  const job = { promptId: 'c0ffee-1', runId: null, since: null, inQueue: 'running', recognisedBy: 'client_id', ownership: 'client_id_only' };
  const image = { reserved: false, active: false, waiters: 0, unresolved: [job], comfy: { running: { total: 1, localAI: 1, other: 0 }, pending: { total: 0, localAI: 0, other: 0 } } };
  const refusal = { refuse: true, code: 'GPU_BUSY', reason: 'ComfyUI is still working on Local AI\'s earlier image job.', until: null };
  const d = say(reading({ state: 'image_unresolved', image, wouldRefuseImage: refusal }));
  assert.equal(d.now.text, 'ComfyUI is still working on an earlier Local AI image');
  assert.equal(d.now.detail, '');
  assert.equal(d.now.tone, 'live');
  assert.match(d.images.lines.at(-1), /^1 earlier Local AI image is still in ComfyUI \(matched by client id only\)$/);
  assert.deepEqual(d.images.details, ['Prompt c0ffee-1 · running in ComfyUI', 'Matched by client id only: Local AI has no record of starting it (it restarted since).']);
  assert.deepEqual(d.admission.lines, ['Wait for that image to finish.']);

  // One Local AI recorded itself is not "client id only"; without `ownership` the older `recognisedBy` decides.
  const tracked = say(reading({ state: 'image_unresolved', image: { ...image, unresolved: [{ promptId: 'p-2', runId: 'run-9', since: '2026-12-06T18:00:00.000Z', inQueue: 'pending', recognisedBy: 'prompt_id' }] }, wouldRefuseImage: refusal }));
  assert.doesNotMatch(everything(tracked), /client id only/i);
  assert.equal(tracked.images.details.at(-1), 'Local AI stopped waiting for it; ComfyUI did not stop.');
  assert.equal(tracked.now.tone, 'queued', 'a job that is only waiting is not drawn as running');
  assert.match(tracked.images.details[0], /^Prompt p-2 · pending in ComfyUI · run run-9 · since /);
});

test('a timed-out image that still holds the GPU says chat waits for it, and until when at the latest', () => {
  const job = { promptId: 'p-3', runId: 'run-3', since: '2026-12-06T18:00:03.000Z', holdsReservation: true, holdUntil: '2026-12-06T18:07:03.000Z', inQueue: 'running', recognisedBy: 'prompt_id', ownership: 'tracked' };
  const image = { reserved: true, active: false, waiters: 1, unresolved: [job], comfy: { running: { total: 1, localAI: 1, other: 0 }, pending: { total: 0, localAI: 0, other: 0 } } };
  const refusal = { refuse: true, code: 'GPU_BUSY', reason: 'GPU is still held by Local AI\'s earlier image job.', until: null };
  const d = say(reading({ state: 'image_unresolved', image, wouldRefuseImage: refusal }));
  assert.equal(d.now.text, 'ComfyUI is still working on an earlier Local AI image', 'held by a job nobody waits for is not "drawing an image"');
  assert.match(d.images.lines.at(-1), /^Chat and other text work can't start until it finishes, or \d{1,2}[:.]07.* at the latest$/);
  assert.ok(d.images.lines.includes('1 Local AI request is waiting for the GPU'));
  assert.deepEqual(d.admission.lines, ['Wait for that image to finish.']);

  // Past the bound, or after a restart, nothing is held: the line is not shown.
  for (const free of [{ ...job, holdsReservation: false, holdUntil: null }, { promptId: 'c0ffee-1', runId: null, since: null, inQueue: 'running', recognisedBy: 'client_id', ownership: 'client_id_only' }]) {
    assert.doesNotMatch(everything(say(reading({ state: 'image_unresolved', image: { ...image, reserved: false, waiters: 0, unresolved: [free] }, wouldRefuseImage: refusal }))), /can't start/);
  }
  // A hold with no readable time still says chat waits, without inventing one.
  assert.equal(say(reading({ state: 'image_unresolved', image: { ...image, unresolved: [{ ...job, holdUntil: null }] }, wouldRefuseImage: refusal })).images.lines.at(-1), 'Chat and other text work can\'t start until it finishes');
  // An out-of-date reading says what was so, not what is.
  assert.match(say({ ...reading({ state: 'image_unresolved', image, wouldRefuseImage: refusal }), stale: true, age_ms: 7200 }).images.lines.at(-1), /^Chat and other text work couldn't start until it finished, or /);
  // Two earlier images: "it" would not say which.
  const two = say(reading({ state: 'image_unresolved', image: { ...image, unresolved: [job, { promptId: 'c0ffee-1', runId: null, since: null, inQueue: 'pending', recognisedBy: 'client_id', ownership: 'client_id_only' }] }, wouldRefuseImage: refusal }));
  assert.match(two.images.lines.at(-1), /^Chat and other text work can't start until one of them finishes, or /);
});

test('another client\'s image job is named as theirs', () => {
  const d = say(reading({ state: 'external_image', image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: { running: { total: 1, localAI: 0, other: 1 }, pending: { total: 2, localAI: 0, other: 2 } } }, wouldRefuseImage: { refuse: true, code: 'GPU_BUSY', reason: 'ComfyUI is busy with an external image job.', until: null } }));
  assert.equal(d.now.text, 'ComfyUI is working on another client\'s image job');
  assert.deepEqual(d.images.lines, ['Running: Local AI 0, other clients 1', 'Waiting: Local AI 0, other clients 2']);
  assert.equal(d.now.detail, '');
  assert.deepEqual(d.admission.lines, ['Wait for that job to finish.']);
});

test('a source that failed is "can\'t tell": never idle, never "No model loaded", never an empty queue', () => {
  const failed = { state: 'failed', checked_at: '2026-12-06T18:14:40.000Z', error: 'HTTP 500' };
  const refusal = { refuse: true, code: 'GPU_UNLOAD_FAILED', reason: 'Could not verify resident Ollama models before image generation (HTTP 500).', until: null };
  const d = say(reading({ state: 'unknown', sources: { ollama: failed, comfy: ok, vram: ok }, text: { active: [], activeCount: 0, resident: null }, wouldRefuseImage: refusal }));
  assert.deepEqual([d.now.tone, d.now.word, d.now.text, d.now.detail], ['unknown', 'Unknown', 'Can\'t tell what is using the GPU', '']);
  assert.equal(d.loaded, null, 'the model cards say unknown, not "not loaded"');
  assert.deepEqual(d.text.lines, ['Couldn\'t read what Ollama has loaded']);
  assert.deepEqual(d.text.details, ['HTTP 500']);
  assert.doesNotMatch(everything(d), /No model loaded|idle|Nothing is using/i);
  assert.equal(d.notices[0].tone, 'warn');
  assert.match(d.notices[0].text, /Ollama couldn't be read, so what Ollama has loaded is not known/);
  assert.deepEqual(d.admission.lines, ['Check that Ollama is running, then press Refresh.'], 'the notice and the Text row have said it');
  assert.deepEqual(d.sources[0], { name: 'Ollama', ok: false, word: 'couldn\'t be read', at: clock('2026-12-06T18:14:40.000Z', true), error: 'HTTP 500' });

  const comfyDown = say(reading({ state: 'unknown', sources: { ollama: ok, comfy: { ...failed, error: 'fetch failed (ECONNRESET)' }, vram: failed }, image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: null }, wouldRefuseImage: { refuse: true, code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'ComfyUI queue is unavailable.', until: null } }));
  assert.deepEqual(comfyDown.images.lines, ['Couldn\'t read ComfyUI\'s queue']);
  assert.doesNotMatch(everything(comfyDown.images), /Nothing is running/);
  assert.deepEqual(comfyDown.admission.lines, ['Check that ComfyUI is running, then press Refresh.']);

  // A state word that says idle cannot outvote a source that was not read.
  assert.equal(nowLine(reading({ sources: { ollama: failed, comfy: ok } })).tone, 'unknown');
  assert.equal(nowLine(reading({ sources: {} })).tone, 'unknown');
  assert.equal(nowLine(reading({ state: 'something_new' })).tone, 'unknown');
});

test('missing and null fields are not known: no zero, no "can start", no VRAM line', () => {
  const d = say(reading({ text: {}, image: {}, missions: null, wouldRefuseImage: undefined, policy: {} }));
  assert.deepEqual(d.text.lines, ['Couldn\'t read what Ollama has loaded']);
  assert.deepEqual(d.images.lines, ['Couldn\'t read ComfyUI\'s queue']);
  assert.equal(d.admission.title, 'Can\'t tell whether an image could start');
  assert.equal(d.now.tone, 'unknown', 'the word "idle" without the list and the queue is not idle');
  assert.equal(d.policy, '');
  assert.doesNotMatch(everything(d), /\bnull\b|undefined|NaN/);
});

test('the settings line: exclusive mode, keep-alive values, and VRAM only when ComfyUI gave it', () => {
  assert.equal(say(reading({ policy: { exclusive: true, keepAlive: '30m' } })).policy, 'Keep-alive 30m · Exclusive GPU');
  assert.match(say(reading({ policy: { exclusive: false, keepAlive: 0 } })).policy, /^Keep-alive off: a model unloads after each answer · Shared GPU/);
  assert.match(say(reading({ policy: { exclusive: false, keepAlive: -1 } })).policy, /^Keep-alive: models stay loaded/);
  assert.match(say(reading({ vram: { device: 'cuda:0', totalBytes: 6 * 2 ** 30, freeBytes: 3.1 * 2 ** 30 } })).policy, / · 3\.1 of 6\.0 GB free \(ComfyUI's figure\)$/);
  assert.doesNotMatch(say(reading({ vram: null })).policy, /GB|VRAM/);
  assert.doesNotMatch(say(reading({ vram: { device: 'cuda:0', totalBytes: null, freeBytes: null } })).policy, /GB/);
});

test('Ollama not running is its own answer: no model loaded, no "couldn\'t be read", and not "can\'t tell"', () => {
  const stopped = { state: 'unknown', checked_at: '2026-12-06T18:14:40.000Z', error: 'Ollama is not running at its address (connection refused)' };
  const d = say(reading({ state: 'unknown', sources: { ollama: stopped, comfy: ok, vram: ok }, text: { active: [], activeCount: 0, resident: null } }));
  assert.deepEqual([d.now.tone, d.now.word, d.now.text], ['ok', 'Idle', 'Nothing is using the GPU']);
  assert.deepEqual(d.text.lines, ['Ollama isn\'t running, so it has no model loaded']);
  assert.deepEqual(d.text.details, []);
  assert.deepEqual(d.notices, [], 'nothing failed, so nothing warns');
  assert.equal(d.admission.title, 'An image can start now');
  assert.deepEqual(d.sources[0], { name: 'Ollama', ok: false, word: 'not running', at: clock('2026-12-06T18:14:40.000Z', true), error: '' });
  assert.doesNotMatch(everything(d), /couldn't be read|Can't tell|connection refused/i);
  assert.deepEqual(d.loaded, [], 'no model can be loaded, so the cards say "not loaded"');

  // The rest of the reading still decides the headline.
  const drawing = say(reading({ state: 'unknown', sources: { ollama: stopped, comfy: ok, vram: ok }, text: { active: [], activeCount: 0, resident: null }, image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: { running: { total: 1, localAI: 0, other: 1 }, pending: { total: 0, localAI: 0, other: 0 } } } }));
  assert.equal(drawing.now.text, 'ComfyUI is working on another client\'s image job');

  // No ComfyUI address is a setting, not a failure; a source that really failed is still "can't tell".
  const unset = { state: 'unknown', checked_at: '2026-12-06T18:14:40.000Z', error: 'No ComfyUI address is set' };
  const noComfy = say(reading({ state: 'unknown', sources: { ollama: ok, comfy: unset, vram: unset }, text: { active: [], activeCount: 0, resident: [model()] }, image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: null } }));
  assert.equal(noComfy.now.text, 'qwen3:4b-instruct-32k is loaded but not answering');
  assert.deepEqual(noComfy.images.lines, ['ComfyUI isn\'t set up: no address is set for it']);
  assert.deepEqual(noComfy.sources[1], { name: 'ComfyUI', ok: false, word: 'not set up', at: clock('2026-12-06T18:14:40.000Z', true), error: '' });
  assert.deepEqual(noComfy.notices, []);
  const both = say(reading({ state: 'unknown', sources: { ollama: stopped, comfy: { state: 'failed', checked_at: null, error: 'HTTP 500' }, vram: ok }, text: { active: [], activeCount: 0, resident: null }, image: { reserved: false, active: false, waiters: 0, unresolved: [], comfy: null } }));
  assert.equal(both.now.word, 'Unknown');
  assert.match(both.notices[0].text, /^ComfyUI couldn't be read/);
  assert.deepEqual(both.text.lines, ['Ollama isn\'t running, so it has no model loaded']);
});

test('an old reading is never drawn as current: stale, hidden for a while, or the next read failed', () => {
  const resident = reading({ state: 'text_resident', text: { active: [], activeCount: 0, resident: [model()] }, wouldRefuseImage: residentRefusal });
  const at = clock(resident.as_of, true);
  const quoted = at.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  const stale = say({ ...reading(), stale: true, age_ms: 7200 });
  assert.deepEqual([stale.now.tone, stale.now.word, stale.now.detail], ['unknown', 'Out of date', '']);
  assert.equal(stale.now.text, `At ${at}: Nothing was using the GPU`);
  assert.equal(stale.notices[0].tone, 'warn');
  assert.match(stale.notices[0].text, /about 7 s old/);
  assert.equal(stale.admission.title, 'An image could have started then');
  // Its rows are worded as of that time, and no source is "ok" any more.
  assert.equal(stale.text.title, `Text models (Ollama) at ${at}`);
  assert.deepEqual(stale.text.lines, ['No model was loaded']);
  assert.equal(stale.images.title, `Images (ComfyUI) at ${at}`);
  assert.deepEqual(stale.images.lines, ['Nothing was running or waiting in ComfyUI']);
  assert.deepEqual(stale.sources, [{ name: 'Ollama', ok: false, word: `last checked ${at}`, at: null, error: '' }, { name: 'ComfyUI', ok: false, word: `last checked ${at}`, at: null, error: '' }]);
  assert.equal(stale.loaded, null, 'the model cards go back to unknown');

  const failed = say(resident, { failure: { message: 'HTTP 502' } });
  assert.equal(failed.notices[0].tone, 'bad');
  assert.match(failed.notices[0].text, new RegExp(`Couldn't read the GPU status \\(HTTP 502\\)\\. This is the last reading, from ${quoted}`));
  assert.deepEqual([failed.now.tone, failed.now.word], ['unknown', 'Out of date']);
  assert.equal(failed.admission.title, 'An image would have been refused then');
  assert.deepEqual(failed.text.lines, [`qwen3:4b-instruct-32k: was loaded, not answering. Ollama planned to unload it at ${clock('2026-12-06T18:16:40.000Z')}`]);
  assert.doesNotMatch(everything([failed.text, failed.images, failed.sources.map(x => x.word)]), /\bis\b|\bplans\b|\bok\b|\bnow\b/);
  assert.equal(failed.old, true);

  const hidden = describe({ gpu: reading(), receivedAt: NOW, now: NOW + 60000 });
  assert.equal(hidden.now.tone, 'unknown');
  assert.match(hidden.notices[0].text, /about 60 s old/);

  assert.equal(say(reading()).old, false);
});

test('stale GPU refusals retain the evidence, not advice to wait on unverified work', () => {
  const refusal = { refuse: true, code: 'GPU_BUSY', reason: 'Text work is active', until: null };
  const gpu = reading({
    state: 'text_active', text: { active: ['gemma3:4b'], activeCount: 1, resident: [] }, wouldRefuseImage: refusal
  });
  const fresh = say(gpu);
  assert.equal(fresh.now.text, 'Local AI is answering with gemma3:4b');
  assert.deepEqual(fresh.admission.lines, ['Wait for the answer to finish.']);
  const stale = say({ ...gpu, stale: true, age_ms: 7200 });
  assert.equal(stale.now.text, `At ${clock(gpu.as_of, true)}: Local AI was answering with gemma3:4b`);
  assert.deepEqual(stale.admission, {
    title: 'An image would have been refused then',
    lines: ['Press Refresh to check whether an image can start now.'],
    details: ['Text work is active', 'Code: GPU_BUSY']
  });
  const failed = say(gpu, { failure: { message: 'HTTP 502' } });
  assert.deepEqual(failed.admission.lines, [], 'the failure notice already recommends Refresh');
  assert.deepEqual(failed.admission.details, stale.admission.details);
});

test('a refusal reads the same wherever it is shown, and only GPU refusals are explained', () => {
  const at = Date.parse('2026-12-06T18:14:40.000Z');
  assert.equal(explainRefusal({ code: 'SOMETHING_ELSE', reason: 'x' }), null);
  assert.equal(explainRefusal({ reason: 'ComfyUI ran out of memory' }), null);
  assert.equal(explainRefusal(null), null);
  // The Images page has no reading: the general wording, the server's words kept for Details.
  const busy = explainRefusal({ code: 'GPU_BUSY', reason: 'GPU is busy.' });
  assert.deepEqual(busy, { key: 'busy', text: 'The GPU is busy with other work.', action: 'Wait for it to finish, then try again.', details: ['GPU is busy.', 'Code: GPU_BUSY'] });
  const uncertain = explainRefusal({ code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'r' });
  assert.match(uncertain.text, /can't confirm the GPU is free/);
  assert.equal(uncertain.action, 'Look at what\'s using the GPU, then try again.');
  assert.equal(explainRefusal({ code: 'GPU_UNLOAD_FAILED', reason: 'r' }).action, 'Check that Ollama is running, then try again.');
  // `until` is only sent when a loaded model is the one reason, so it is enough to say so. The same rule as the Text
  // row: a time ahead and within a day is a plan, a past one is not, a far one is a model set to stay.
  const timed = explainRefusal({ code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'r', until: '2026-12-06T18:16:40.000Z' }, null, { now: at });
  assert.equal(timed.text, 'A text model is still loaded. Another client may be using it; Local AI can\'t tell.');
  assert.equal(timed.action, `Wait for the model to unload. Ollama plans to unload it at ${clock('2026-12-06T18:16:40.000Z')}; another request before then moves that time.`);
  assert.equal(explainRefusal({ code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'r', until: '2026-12-06T18:00:00.000Z' }, null, { now: at }).action, 'Wait for the model to unload.');
  assert.equal(explainRefusal({ code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'r', until: '2318-01-01T00:00:00.000Z' }, null, { now: at }).action, 'Wait for the model to unload. Ollama is set to keep it loaded, so it won\'t unload by itself.');
  assert.match(explainRefusal({ code: 'GPU_OWNERSHIP_UNCERTAIN', reason: 'r', until: '2026-12-07T14:14:40.000Z' }, null, { now: at }).action, /unload it tomorrow at /);
  // With a reading (the Models page), two loaded models are "them", and the time is left to the Text row.
  const two = explainRefusal({ ...residentRefusal }, reading({ text: { active: [], activeCount: 0, resident: [model(), model({ name: 'gemma3:4b' })] } }));
  assert.equal(two.text, 'Text models are still loaded. Another client may be using them; Local AI can\'t tell.');
  assert.equal(two.action, 'Wait for the models to unload.');
  for (const w of [busy, uncertain, timed, two]) assert.doesNotMatch(`${w.text} ${w.action}`, /GPU_|\bminutes?\b|seconds? left/);
});

test('the section is wired: loaded by the page, precached, polled no faster than every 5 s, and used by the Images page', () => {
  const pub = path.join(__dirname, '..', 'app', 'public');
  const read = f => fs.readFileSync(path.join(pub, f), 'utf8');
  assert.ok(gpuPanel.POLL_MS >= 5000);
  // Fetched on first use, so it costs the shell nothing; precached, so it is there offline.
  assert.doesNotMatch(read('index.html'), /gpu-panel\.js/);
  assert.match(read('sw.js'), /'\/gpu-panel\.js'/);
  assert.match(read('ui.js'), /<section id="gpuPanel" class="ui-section gpu-panel"/);
  assert.match(read('ui.js'), /window\.LocalAIGpu\?\.refresh\(\)/);
  assert.match(read('app.js'), /LocalAIModels\?\.gpu\(\)\.then\(g=>g\?\.showRefusal\(box,e\)\)/);
  const source = read('gpu-panel.js');
  for (const id of ['gpuHeading', 'gpuPolicy', 'gpuNotice', 'gpuNow', 'gpuNowDetail', 'gpuLamp', 'gpuWait', 'gpuText', 'gpuImages', 'gpuAdmission', 'gpuSources']) assert.ok(source.includes(`id="${id}"`), id);
  // It reads, and only reads: one GET, nothing posted.
  assert.deepEqual([...source.matchAll(/fetch\(([^,)]+)/g)].map(m => m[1]), ['\'/api/gpu\'']);
  assert.doesNotMatch(source, /method:\s*'(POST|PUT|DELETE|PATCH)'/);
});

test('the Models page does not show an unread loaded list as zero or as "not loaded"', () => {
  const ui = fs.readFileSync(path.join(__dirname, '..', 'app', 'public', 'ui.js'), 'utf8');
  const start = ui.indexOf('async function refreshModelsSurface'), end = ui.indexOf('// ---- Model downloads', start);
  assert.ok(start > 0 && end > start);
  assert.doesNotMatch(ui.slice(start, end), /loadedCount:\s*0|loaded:\s*\[\]|installedCount:\s*0/);
  assert.match(ui, /'Installed, loaded state unknown'/);
  // The card's loaded state comes from the section's reading, not from a second read of its own.
  assert.doesNotMatch(ui, /item\.loaded|runtimeAvailable === false \? 'Unavailable'|Loaded list/);
  assert.match(ui, /window\.LocalAIGpu\?\.paintCards\(\)/);
});
