// Local model benchmark: runs the cases in cases.jsonl against an Ollama server and records Ollama's own timings,
// whether each answer passed its checks, and the PC's GPU, CPU and memory while it ran.
//
//   node evals/local-models/bench.mjs --host http://10.0.0.81:11434 --models qwen3:4b-instruct,gemma3:4b \
//     [--suites ops,json,tools,code,vision] [--cases id,id] [--ctx 8192] [--runs 3] [--sampler windows] [--out results.jsonl]
//   node evals/local-models/bench.mjs --sweep --models qwen3:4b-instruct --ctx 4096,8192,16384 ...   load/speed only
//
// Every request is temperature 0 with a fixed seed, so a model's answer to a case is repeatable; repeated runs measure
// timing. The first run after a model or context change is cold (Ollama loads the model); the rest are warm.
// --sampler <ssh host> streams nvidia-smi and Windows performance counters once a second over one ssh session.
// A failed or timed-out request is recorded as an error, never as a pass or a zero.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkCase } from './checks.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

export function parseArgs(argv) {
  const a = { host: 'http://127.0.0.1:11434', models: [], suites: null, cases: null, ctx: [8192], runs: 3, sampler: null,
    out: null, sweep: false, think: false, timeoutMs: 300000, numPredict: 900, minFreeMiB: 2048 };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--host') { a.host = v; i++; }
    else if (k === '--models') { a.models = v.split(',').filter(Boolean); i++; }
    else if (k === '--suites') { a.suites = v.split(',').filter(Boolean); i++; }
    else if (k === '--cases') { a.cases = v.split(',').filter(Boolean); i++; }
    else if (k === '--ctx') { a.ctx = v.split(',').map(Number).filter(n => n > 0); i++; }
    else if (k === '--runs') { a.runs = Math.max(1, Number(v) || 1); i++; }
    else if (k === '--sampler') { a.sampler = v; i++; }
    else if (k === '--out') { a.out = v; i++; }
    else if (k === '--timeout') { a.timeoutMs = Number(v) * 1000; i++; }
    else if (k === '--num-predict') { a.numPredict = Number(v); i++; }
    else if (k === '--min-free-mib') { a.minFreeMiB = Number(v); i++; }
    else if (k === '--sweep') a.sweep = true;
    else if (k === '--think') a.think = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.models.length) throw new Error('--models is required');
  return a;
}

export function loadCases(file = path.join(here, 'cases.jsonl')) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
}

// Images are read at run time so cases.jsonl stays text.
function messagesFor(c) {
  return c.messages.map(m => m.images
    ? { ...m, images: m.images.map(p => fs.readFileSync(path.resolve(here, p)).toString('base64')) }
    : m);
}

async function post(host, route, body, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(host + route, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: ctl.signal });
    if (!r.ok) throw new Error(`${route} HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  } finally { clearTimeout(timer); }
}

export async function showModel(host, model) {
  const r = await post(host, '/api/show', { model }, 30000);
  const j = await r.json();
  return { digest: null, quantization: j.details?.quantization_level ?? null, family: j.details?.family ?? null,
    parameters: j.details?.parameter_size ?? null, capabilities: j.capabilities ?? [] };
}

async function digestOf(host, model) {
  const r = await fetch(host + '/api/tags');
  if (!r.ok) return null;
  const j = await r.json();
  return j.models?.find(m => m.name === model || m.model === model)?.digest ?? null;
}

export async function loaded(host) {
  const r = await fetch(host + '/api/ps');
  if (!r.ok) throw new Error(`/api/ps HTTP ${r.status}`);
  return (await r.json()).models ?? [];
}

export async function unloadAll(host) {
  for (const m of await loaded(host)) await post(host, '/api/generate', { model: m.name, keep_alive: 0 }, 60000);
}

// One streamed chat turn. Time to first token is measured here; every other timing is Ollama's own.
export async function chat(host, { model, messages, tools, format, ctx, think, numPredict, timeoutMs }) {
  const body = { model, messages, stream: true, keep_alive: '10m', think,
    options: { num_ctx: ctx, temperature: 0, seed: 42, num_predict: numPredict } };
  if (tools) body.tools = tools;
  if (format) body.format = format;
  const t0 = performance.now();
  const r = await post(host, '/api/chat', body, timeoutMs);
  let ttft = null, content = '', thinking = '', toolCalls = [], final = null, buf = '';
  const dec = new TextDecoder();
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line) continue;
      const j = JSON.parse(line);
      if (j.error) throw new Error(j.error);
      const m = j.message ?? {};
      if (ttft === null && (m.content || m.thinking || m.tool_calls?.length)) ttft = performance.now() - t0;
      content += m.content ?? '';
      thinking += m.thinking ?? '';
      if (m.tool_calls?.length) toolCalls.push(...m.tool_calls);
      if (j.done) final = j;
    }
  }
  if (!final) throw new Error('stream ended without a final chunk');
  const ns = v => (typeof v === 'number' ? v / 1e9 : null);
  return {
    content, thinking, toolCalls, wallS: (performance.now() - t0) / 1000, ttftS: ttft === null ? null : ttft / 1000,
    loadS: ns(final.load_duration), totalS: ns(final.total_duration),
    promptTokens: final.prompt_eval_count ?? null, promptS: ns(final.prompt_eval_duration),
    genTokens: final.eval_count ?? null, genS: ns(final.eval_duration),
  };
}

const rate = (n, s) => (n && s ? n / s : null);

// A case with a tool turn: the model's call is answered with the case's canned tool result, then it answers.
async function runCase(a, model, c, ctx, think) {
  const base = { model, ctx, think, numPredict: c.num_predict ?? a.numPredict, timeoutMs: a.timeoutMs,
    tools: c.tools, format: c.format };
  const messages = messagesFor(c);
  const first = await chat(a.host, { ...base, messages });
  let turns = [first], answer = first.content;
  if (c.tool_results && first.toolCalls.length) {
    const call = first.toolCalls[0].function;
    const result = c.tool_results[call.name] ?? { ok: false, error: `unknown tool ${call.name}` };
    const followUp = [...messages, { role: 'assistant', content: first.content, tool_calls: first.toolCalls },
      { role: 'tool', tool_name: call.name, content: JSON.stringify(result) }];
    const second = await chat(a.host, { ...base, messages: followUp });
    turns.push(second); answer = second.content;
  }
  const sum = k => turns.reduce((s, t) => s + (t[k] ?? 0), 0);
  return { turns, answer, toolCalls: first.toolCalls, thinking: first.thinking,
    wallS: sum('wallS'), ttftS: first.ttftS, loadS: first.loadS, promptTokens: first.promptTokens,
    promptTps: rate(first.promptTokens, first.promptS), genTokens: sum('genTokens'),
    genTps: rate(sum('genTokens'), sum('genS')) };
}

// The PC's resources, one line a second: unix ms, GPU MiB used, GPU %, CPU %, free RAM MiB, page file %, Ollama
// working set MiB. Sample times are the Mac's receive times, so clocks never need to agree.
// The loop runs only while a heartbeat file on the PC is fresh: the Mac touches it every 30 s and deletes it on
// stop(); the loop ends when it is gone or 90 s old, and after 6 hours regardless. Killing ssh on the Mac does not
// stop a remote PowerShell loop, and orphans kept sampling the PC every 2 s (2 Dec, 10 left). The parent process
// (OpenSSH leaves the cmd.exe wrapper running), a failed write (the pipe buffers) and stdin (EOF at once with -n,
// a hang without) were all unreliable signals.
export function startSampler(host) {
  const hb = `$env:TEMP\\bench-sampler-${process.pid}-${Date.now()}`;
  const remote = cmd => spawn('ssh', ['-n', '-o', 'ConnectTimeout=10', host,
    `powershell -NoProfile -EncodedCommand ${Buffer.from(cmd, 'utf16le').toString('base64')}`], { stdio: 'ignore' });
  const ps = `$ErrorActionPreference='SilentlyContinue';
  $hb = "${hb}"; New-Item -ItemType File -Force -Path $hb | Out-Null;
  $until = (Get-Date).AddHours(6);
  while ((Get-Date) -lt $until -and (Test-Path $hb) -and ((Get-Date) - (Get-Item $hb).LastWriteTime).TotalSeconds -lt 90) {
  $g = (& nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv,noheader,nounits) -replace ' ','';
  $c = (Get-Counter '\\Processor(_Total)\\% Processor Time','\\Memory\\Available MBytes','\\Paging File(_Total)\\% Usage' -SampleInterval 1 -MaxSamples 1).CounterSamples.CookedValue;
  $o = [math]::Round(((Get-Process -Name 'ollama*','llama-server*' | Measure-Object WorkingSet64 -Sum).Sum)/1MB);
  try { [Console]::Out.WriteLine("S,$g,$([math]::Round($c[0])),$([math]::Round($c[1])),$([math]::Round($c[2],1)),$o"); [Console]::Out.Flush() } catch { break } }
  Remove-Item -Force $hb`;
  const enc = Buffer.from(ps, 'utf16le').toString('base64');
  const child = spawn('ssh', ['-n', '-o', 'ServerAliveInterval=15', host, `powershell -NoProfile -EncodedCommand ${enc}`],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  const beat = setInterval(() => remote(`(Get-Item "${hb}").LastWriteTime = Get-Date`), 30000);
  beat.unref();
  const samples = [];
  let buf = '';
  child.stdout.on('data', d => {
    buf += d.toString();
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const f = buf.slice(0, nl).trim().split(','); buf = buf.slice(nl + 1);
      if (f[0] !== 'S' || f.length < 7) continue;
      const n = f.slice(1).map(Number);
      samples.push({ t: Date.now(), gpuMiB: n[0], gpuPct: n[1], cpuPct: n[2], freeMiB: n[3], pagePct: n[4], ollamaMiB: n[5] });
    }
  });
  return {
    samples,
    window(t0, t1) {
      const w = samples.filter(s => s.t >= t0 && s.t <= t1 + 1500);
      if (!w.length) return null;
      const max = k => Math.max(...w.map(s => s[k]).filter(Number.isFinite));
      const min = k => Math.min(...w.map(s => s[k]).filter(Number.isFinite));
      return { n: w.length, peakGpuMiB: max('gpuMiB'), peakGpuPct: max('gpuPct'), peakCpuPct: max('cpuPct'),
        minFreeMiB: min('freeMiB'), peakPagePct: max('pagePct'), peakOllamaMiB: max('ollamaMiB') };
    },
    last() { return samples[samples.length - 1] ?? null; },
    // Deleting the heartbeat ends the remote loop within one sample; if that ssh fails, it ends 90 s later.
    stop() { clearInterval(beat); child.kill(); remote(`Remove-Item -Force "${hb}"`); },
  };
}

function write(out, rec) {
  const line = JSON.stringify(rec);
  if (out) fs.appendFileSync(out, line + '\n'); else console.log(line);
}

// Placement after a run: how much of the loaded model is on the GPU.
async function placement(host, model) {
  try {
    const m = (await loaded(host)).find(x => x.name === model || x.model === model);
    if (!m) return { loaded: false };
    return { loaded: true, sizeMiB: Math.round(m.size / 2 ** 20), vramMiB: Math.round(m.size_vram / 2 ** 20),
      gpuShare: m.size ? Math.round((m.size_vram / m.size) * 100) / 100 : null, ctxLoaded: m.context_length ?? null,
      others: (await loaded(host)).filter(x => x.name !== model).map(x => x.name) };
  } catch (e) { return { error: String(e.message || e) }; }
}

const SWEEP = { id: 'sweep', suite: 'sweep', messages: [{ role: 'user', content:
  'Summarise in three sentences why a household dashboard should show stale data as stale rather than hiding it.' }],
  num_predict: 200, checks: [] };

export async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  const all = loadCases();
  const sampler = a.sampler ? startSampler(a.sampler) : null;
  if (sampler) await new Promise(r => setTimeout(r, 4000));
  try {
    for (const model of a.models) {
      let info;
      try { info = { ...(await showModel(a.host, model)), digest: await digestOf(a.host, model) }; }
      catch (e) { write(a.out, { model, error: `not available: ${e.message}` }); continue; }
      const vision = info.capabilities.includes('vision');
      const cases = a.sweep ? [SWEEP] : all.filter(c => (!a.suites || a.suites.includes(c.suite)) && (!a.cases || a.cases.includes(c.id))
        && (c.suite !== 'vision' || vision) && (!c.tools || info.capabilities.includes('tools')));
      for (const ctx of a.ctx) {
        await unloadAll(a.host);
        for (const c of cases) {
          for (let run = 1; run <= a.runs; run++) {
            const rec = { at: new Date().toISOString(), model, ...info, ctx, case: c.id, suite: c.suite, run };
            const t0 = Date.now();
            // RAM guard: if the PC's free memory falls below --min-free-mib mid-run, unload the model so Windows never
            // pages heavily; the run is recorded as stopped, not as a result.
            let guardHit = null;
            const guard = sampler && setInterval(async () => {
              const s = sampler.last();
              if (!guardHit && s && s.t >= t0 && s.freeMiB < a.minFreeMiB) {
                guardHit = s.freeMiB;
                try { await post(a.host, '/api/generate', { model, keep_alive: 0 }, 30000); } catch {}
              }
            }, 1000);
            try {
              const r = await runCase(a, model, c, ctx, info.capabilities.includes('thinking') ? a.think : undefined);
              rec.cold = (r.loadS ?? 0) > 0.5;
              Object.assign(rec, { wallS: r.wallS, ttftS: r.ttftS, loadS: r.loadS, promptTokens: r.promptTokens,
                promptTps: r.promptTps, genTokens: r.genTokens, genTps: r.genTps });
              rec.check = checkCase(c, r);
              rec.answer = r.answer.slice(0, 4000);
              // Kept so a corrected check can re-score stored answers, tool checks included, without a rerun.
              rec.toolCalls = r.toolCalls.map(t => t.function ?? t);
              if (r.toolCalls.length) rec.toolCalls = r.toolCalls.map(t => t.function);
            } catch (e) {
              rec.error = String(e.name === 'AbortError' ? `timed out after ${a.timeoutMs / 1000} s` : e.message || e);
              rec.check = { pass: null, reasons: ['request failed'] };
            } finally {
              if (guard) clearInterval(guard);
            }
            if (guardHit !== null) {
              rec.error = `stopped: free RAM fell to ${guardHit} MiB (guard ${a.minFreeMiB} MiB)`;
              rec.check = { pass: null, reasons: ['stopped by the RAM guard'] };
            }
            rec.placement = await placement(a.host, model);
            if (sampler) rec.resources = sampler.window(t0, Date.now());
            write(a.out, rec);
            // Answers are deterministic: a failed quality case isn't repeated just for timing.
            if (!a.sweep && run === 1 && rec.error) break;
          }
        }
      }
    }
  } finally {
    sampler?.stop();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error(e.message || e); process.exit(2); });
}
