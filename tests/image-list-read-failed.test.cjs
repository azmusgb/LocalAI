'use strict';

// LA-02: a ComfyUI model list that could not be read (HTTP 500, or no answer within the 7 s limit while ComfyUI loads a
// model) is not an empty list. Through the real server and a stand-in ComfyUI: the engine, checkpoint or upscale that
// was asked for is refused with 503 IMAGE_MODELS_UNREAD instead of being swapped or dropped, and nothing is queued; a
// list ComfyUI answered as empty keeps the behaviour it had (the default engine, no upscale).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawnAppServer } = require('./spawn-server.cjs');

function fakeComfy() {
  const graphs = [];
  const lists = {
    CheckpointLoaderSimple: ['DreamShaper_8_pruned.safetensors'], UNETLoader: ['z_image_turbo_bf16.safetensors'],
    CLIPLoader: ['qwen_3_4b.safetensors'], VAELoader: ['ae.safetensors'], UpscaleModelLoader: ['4x-UltraSharp.pth']
  };
  const inputOf = { CheckpointLoaderSimple: 'ckpt_name', UNETLoader: 'unet_name', CLIPLoader: 'clip_name', VAELoader: 'vae_name', UpscaleModelLoader: 'model_name' };
  const mode = {}; // node -> 'empty' | 'error' | 'stall' | 'garbled'; unset answers its list
  const stalled = new Set();
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const node = /^\/object_info\/(\w+)$/.exec(req.url)?.[1];
      if (node) {
        if (mode[node] === 'stall') { stalled.add(res); return; } // never answers: the server's 7 s limit ends the read
        if (mode[node] === 'error') { res.statusCode = 500; return res.end('{"error":"loading"}'); }
        if (mode[node] === 'garbled') return res.end('<html>not json');
        return res.end(JSON.stringify(lists[node] && mode[node] !== 'empty' ? { [node]: { input: { required: { [inputOf[node]]: [lists[node]] } } } } : {}));
      }
      if (req.url === '/queue') return res.end(JSON.stringify({ queue_running: [], queue_pending: [] }));
      if (req.url === '/prompt' && req.method === 'POST') {
        graphs.push(JSON.parse(body).prompt);
        return res.end(JSON.stringify({ prompt_id: `p${graphs.length}` }));
      }
      const h = /^\/history\/(p\d+)$/.exec(req.url);
      if (h) return res.end(JSON.stringify({ [h[1]]: { status: { status_str: 'success' }, outputs: { 9: { images: [{ filename: `${h[1]}.png`, subfolder: '', type: 'output' }] }, 12: { images: [{ filename: `${h[1]}-up.png`, subfolder: '', type: 'output' }] } } } }));
      res.statusCode = 404; res.end('{}');
    });
  });
  const reset = () => { for (const k of Object.keys(mode)) delete mode[k]; for (const r of stalled) r.destroy(); stalled.clear(); };
  return { server, graphs, mode, reset };
}

test('a model list that could not be read refuses the request; an empty list keeps the fallback', { timeout: 90000 }, async t => {
  const comfy = fakeComfy();
  comfy.server.listen(0, '127.0.0.1');
  await once(comfy.server, 'listening');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localai-lists-'));
  const off = 'http://127.0.0.1:9';
  const { child, ready } = spawnAppServer({
    env: { DATA_DIR: dataDir, WORKSPACE_ROOT: dataDir, COMFY_URL: `http://127.0.0.1:${comfy.server.address().port}`, OLLAMA_URL: off, SEARXNG_URL: off, N8N_URL: off, PROXY_URL: off, GRIDCRAFT_URL: off, MAC_AI_HOME_URL: off, MAC_DSH_URL: off, LOCALAI_WORKSHOP_URL: off }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) { const done = once(child, 'exit'); child.kill('SIGTERM'); await done; }
    comfy.reset(); comfy.server.closeAllConnections(); comfy.server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const base = await ready;
  const generate = async (body, set = {}) => {
    comfy.reset(); Object.assign(comfy.mode, set);
    const before = comfy.graphs.length;
    const r = await fetch(base + '/api/images/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'a lighthouse at dusk', ...body }) });
    return { status: r.status, body: await r.json(), queued: comfy.graphs.length - before };
  };
  const refused = (r, what) => {
    assert.equal(r.status, 503, `${what}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'IMAGE_MODELS_UNREAD', what);
    assert.match(r.body.error, /could not be read/i, what);
    assert.equal(r.queued, 0, `${what}: nothing was sent to ComfyUI`);
  };

  // Everything readable: the engine asked for, upscaled.
  const ok = await generate({ engine: 'best', upscale: true });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual([ok.body.engine, ok.body.upscaled], ['best', true]);

  // The engine asked for needs a list that failed: HTTP 500, a body that isn't JSON, and no answer in time.
  refused(await generate({ engine: 'best' }, { UNETLoader: 'error' }), 'engine, list answered 500');
  refused(await generate({ engine: 'best' }, { CLIPLoader: 'garbled' }), 'engine, list was not JSON');
  refused(await generate({ engine: 'best' }, { VAELoader: 'stall' }), 'engine, list timed out');
  // The upscale asked for, its list unread.
  refused(await generate({ engine: 'fast', upscale: true }, { UpscaleModelLoader: 'error' }), 'upscale, list answered 500');
  // A quick preview is never upscaled, so the unread upscaler list does not concern it.
  const pv = await generate({ engine: 'best', preview: true, upscale: true }, { UpscaleModelLoader: 'error' });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.deepEqual([pv.body.preview, pv.body.upscaled], [true, false]);
  // The checkpoint list itself (it was a 500 with no code).
  refused(await generate({ engine: 'fast' }, { CheckpointLoaderSimple: 'error' }), 'checkpoints answered 500');
  refused(await generate({ checkpoint: 'DreamShaper_8_pruned.safetensors' }, { CheckpointLoaderSimple: 'garbled' }), 'checkpoints were not JSON');

  // What was asked for is confirmed by the lists that were read: another list failing does not refuse it.
  const fast = await generate({ engine: 'fast' }, { UNETLoader: 'error', UpscaleModelLoader: 'error' });
  assert.equal(fast.status, 200, JSON.stringify(fast.body));
  assert.deepEqual([fast.body.engine, fast.body.upscaled, fast.queued], ['fast', false, 1]);

  // ComfyUI answered, and the list is empty (the node or the file isn't installed): the behaviour it always had.
  const noBest = await generate({ engine: 'best' }, { UNETLoader: 'empty' });
  assert.equal(noBest.status, 200, JSON.stringify(noBest.body));
  assert.equal(noBest.body.engine, 'fast', 'an engine that is not installed falls back to the default one');
  const noUpscaler = await generate({ engine: 'fast', upscale: true }, { UpscaleModelLoader: 'empty' });
  assert.equal(noUpscaler.status, 200, JSON.stringify(noUpscaler.body));
  assert.equal(noUpscaler.body.upscaled, false, 'no upscaler installed: the picture is made without it');
  const noModels = await generate({ engine: 'fast' }, { CheckpointLoaderSimple: 'empty', UNETLoader: 'empty' });
  assert.equal(noModels.status, 500);
  assert.match(noModels.body.error, /No image models were found in ComfyUI/);
  assert.equal(noModels.body.code, undefined);
});
