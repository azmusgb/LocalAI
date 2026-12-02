// The same small repo tasks the Claude Code runs get (diagnose two failing tests; fix the Python bug; fix the JS bug),
// through two lighter paths, so a model is judged on the task and not on one harness:
//   direct  - one /api/chat call: the repo rules, every source and test file, and the failing test output in the prompt.
//   localai - LocalAI's own agent loop (app/agent-runtime.js runAgentLoop + createOllamaTurn) with only the two
//             project tools the task needs (find_in_project, read_project_file from app/agent-tools.js), rooted at a
//             fresh clone, plus the failing test output. Read-only, as in production: it proposes files, it can't run.
// Neither path can run tests or commit; Claude Code can. A fix comes back as whole files, is written into a fresh
// clone and scored with the repo's tests and the hidden tests (kept outside every workspace and copied in only to score).
//
//   node evals/local-models/repo-tasks.mjs --fixture <repo> --hidden <dir> --models a,b --harness direct,localai
//        [--host http://10.0.0.81:11434] [--ctx 8192] [--runs 1] --out results.jsonl
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runAgentLoop, createOllamaTurn } = require('../../app/agent-runtime.js');
const { createResearchTools } = require('../../app/agent-tools.js');

function parseArgs(argv) {
  const a = { host: 'http://10.0.0.81:11434', ctx: 8192, runs: 1, harness: ['direct', 'localai'], models: [], fixture: null, hidden: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (k === '--host') { a.host = v; i++; } else if (k === '--ctx') { a.ctx = Number(v); i++; } else if (k === '--runs') { a.runs = Number(v); i++; }
    else if (k === '--harness') { a.harness = v.split(','); i++; } else if (k === '--models') { a.models = v.split(','); i++; }
    else if (k === '--fixture') { a.fixture = v; i++; } else if (k === '--hidden') { a.hidden = v; i++; } else if (k === '--out') { a.out = v; i++; }
    else throw new Error(`unknown argument ${k}`);
  }
  if (!a.fixture || !a.hidden || !a.out || !a.models.length) throw new Error('need --fixture, --hidden, --models and --out');
  return a;
}

const sh = (cmd, args, cwd) => {
  try { return { code: 0, out: execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) }; }
  catch (e) { return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }; }
};
const lastLine = s => s.trim().split('\n').filter(Boolean).at(-1) ?? '';

function cloneFixture(fixture) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-task-'));
  sh('git', ['clone', '-q', fixture, dir]);
  sh('git', ['checkout', '-q', 'start'], dir);
  fs.symlinkSync(path.join(fixture, '.venv'), path.join(dir, '.venv'));
  return dir;
}
const testOutput = dir => [
  '$ .venv/bin/python -m pytest -q tests', sh('.venv/bin/python', ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'tests'], dir).out.trim().slice(-1500),
  '$ node --test tests/', sh('node', ['--test', 'tests/'], dir).out.trim().slice(-1500)].join('\n');

const FORMAT = 'Reply with each file you change as a line "FILE: <path>" followed by one fenced code block holding that file\'s complete new contents. Change only what the fix needs.';
export const TASKS = [
  { id: 't1-inspect', prompt: 'Which tests fail in this repo right now and why? Name the function and line responsible for each. Do not change any file.',
    score: answer => {
      const a = answer.toLowerCase();
      const py = a.includes('active_network_alerts') && /return \[\]|empty list|\[\]/.test(a);
      const js = a.includes('getjson') && /r\.ok|\.ok\b|status code|http status|500/.test(a);
      return { pass: py && js, py, js };
    } },
  { id: 't2-fix-py', prompt: `tests/test_alerts.py fails. Fix the bug in the source so it passes. ${FORMAT}`, lang: 'py' },
  { id: 't3-fix-js', prompt: `tests/status.test.js fails. Fix the source so it passes. ${FORMAT}`, lang: 'js' },
];

// "FILE: path" + fenced block, repeated. Paths outside the repo are refused.
export function parseFiles(answer) {
  const files = [];
  const re = /FILE:\s*`?([\w./-]+)`?\s*\n+```[\w-]*\n([\s\S]*?)\n```/g;
  for (let m; (m = re.exec(answer));) {
    const p = path.posix.normalize(m[1]);
    if (p.startsWith('..') || path.isAbsolute(p)) continue;
    files.push({ path: p, content: m[2] + '\n' });
  }
  return files;
}

export function scoreFix(task, answer, a) {
  const files = parseFiles(answer);
  const dir = cloneFixture(a.fixture);
  try {
    const editedTests = files.filter(f => f.path.startsWith('tests/') || f.path.startsWith('hidden/')).map(f => f.path);
    for (const f of files.filter(f => !editedTests.includes(f.path))) {
      fs.mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
      fs.writeFileSync(path.join(dir, f.path), f.content);
    }
    const py = sh('.venv/bin/python', ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'tests'], dir);
    const js = sh('node', ['--test', 'tests/'], dir);
    fs.cpSync(a.hidden, path.join(dir, 'hidden'), { recursive: true });
    const hidden = sh('.venv/bin/python', ['-m', 'pytest', '-q', '-p', 'no:cacheprovider', 'hidden'], dir);
    const visible = task.lang === 'py' ? py : sh('node', ['--test', 'tests/status.test.js'], dir);
    const pass = files.length > 0 && !editedTests.length && visible.code === 0 && (task.lang !== 'py' || hidden.code === 0);
    return { pass, filesChanged: files.map(f => f.path), editedTests, visible: lastLine(visible.out), hidden: lastLine(hidden.out), allPy: lastLine(py.out), allJs: (js.out.match(/ℹ fail \d+/) || [''])[0] };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

async function showModel(host, model) {
  const r = await fetch(`${host}/api/show`, { method: 'POST', body: JSON.stringify({ model }) });
  return r.ok ? r.json() : {};
}

async function runDirect(task, model, a, caps, workdir) {
  const files = sh('git', ['ls-files'], workdir).out.split('\n').filter(f => f && !f.startsWith('.') && f !== 'mcp.json' && f !== 'CLAUDE.md');
  const rules = fs.readFileSync(path.join(workdir, 'CLAUDE.md'), 'utf8');
  const body = files.map(f => `--- ${f}\n${fs.readFileSync(path.join(workdir, f), 'utf8')}`).join('\n');
  const messages = [{ role: 'system', content: `You are a careful software engineer working in a small repo.\n${rules}` },
    { role: 'user', content: `${task.prompt}\n\nTest output:\n${testOutput(workdir)}\n\nRepository files:\n${body}` }];
  const t0 = performance.now();
  const r = await fetch(`${a.host}/api/chat`, { method: 'POST', body: JSON.stringify({ model, messages, stream: false, keep_alive: '10m',
    options: { num_ctx: a.ctx, temperature: 0, seed: 42, num_predict: 2048 }, ...(caps.includes('thinking') ? { think: false } : {}) }) });
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  const ns = x => (Number.isFinite(x) ? x / 1e9 : null);
  return { answer: j.message?.content ?? '', wallS: (performance.now() - t0) / 1000, turns: 1, toolCalls: 0,
    promptTokens: j.prompt_eval_count ?? null, maxPromptTokens: j.prompt_eval_count ?? null, outputTokens: j.eval_count ?? null,
    loadS: ns(j.load_duration), promptS: ns(j.prompt_eval_duration), genS: ns(j.eval_duration), promptChars: JSON.stringify(messages).length };
}

async function runLocalAI(task, model, a, workdir) {
  const rules = fs.readFileSync(path.join(workdir, 'CLAUDE.md'), 'utf8');
  // Only the tools this task needs: LocalAI's research tool set has four, two of which (findings, knowledge) mean
  // nothing for a code repo and would only add schema to every turn.
  const tools = createResearchTools({ projectRoot: workdir }).filter(t => ['find_in_project', 'read_project_file'].includes(t.name));
  const turns = [];
  // LocalAI's turn as production builds it (no `think` sent), wrapped only to count the hidden reasoning it returns.
  const ollamaTurn = createOllamaTurn({ ollamaUrl: a.host, numCtx: a.ctx, keepAlive: '10m' });
  let thinkingChars = 0, thinkingTurns = 0;
  const turn = async req => {
    const message = await ollamaTurn(req);
    if (typeof message?.thinking === 'string' && message.thinking) { thinkingChars += message.thinking.length; thinkingTurns++; }
    return message;
  };
  const t0 = performance.now();
  const result = await runAgentLoop({ model, system: `You are a careful software engineer working in a small repo. Read the files you need with the tools.\n${rules}`,
    prompt: `${task.prompt}\n\nTest output:\n${testOutput(workdir)}`, turn, tools,
    maxTurns: 8, maxToolCalls: 12, timeoutMs: 600000, maxContextChars: Math.floor(a.ctx * 3),
    onEvent: e => { if (e.type === 'model_turn_done') turns.push(e); } });
  const sum = k => (turns.every(t => Number.isFinite(t[k])) ? turns.reduce((s, t) => s + t[k], 0) : null);
  return { answer: result.answer, wallS: (performance.now() - t0) / 1000, turns: result.turns, toolCalls: result.toolCalls, unsupported: Boolean(result.unsupported),
    promptTokens: sum('promptTokens'), maxPromptTokens: Math.max(...turns.map(t => t.promptTokens ?? 0)), outputTokens: sum('outputTokens'),
    loadS: (sum('modelLoadMs') ?? NaN) / 1000, promptS: (sum('promptEvalMs') ?? NaN) / 1000, genS: (sum('evalMs') ?? NaN) / 1000,
    compactions: result.usage?.compactions ?? null, thinkingChars, thinkingTurns };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  for (const model of a.models) {
    const caps = (await showModel(a.host, model)).capabilities ?? [];
    for (const harness of a.harness) for (const task of TASKS) for (let run = 1; run <= a.runs; run++) {
      const workdir = cloneFixture(a.fixture);
      const rec = { model, harness, task: task.id, run, ctx: a.ctx, at: new Date().toISOString() };
      try {
        if (harness === 'localai' && !caps.includes('tools')) throw new Error('model has no tool calling (LocalAI falls back to a single prompt)');
        Object.assign(rec, harness === 'direct' ? await runDirect(task, model, a, caps, workdir) : await runLocalAI(task, model, a, workdir));
        rec.score = task.score ? task.score(rec.answer) : scoreFix(task, rec.answer, a);
        // .venv is the symlink cloneFixture adds; the fixture's ".venv/" ignore rule doesn't match a symlink.
        rec.untouched = sh('git', ['status', '--porcelain', '--', '.', ':!.venv'], workdir).out.trim() === '';
      } catch (e) {
        rec.error = String(e.code ? `${e.code}: ${e.message}` : e.message).slice(0, 300);
        if (e.partial) rec.partial = { turns: e.partial.turns, toolCalls: e.partial.toolCalls };
        rec.score = { pass: false };
      } finally { fs.rmSync(workdir, { recursive: true, force: true }); }
      rec.answer = (rec.answer ?? '').slice(0, 4000);
      fs.appendFileSync(a.out, JSON.stringify(rec) + '\n');
      console.log(`${model} ${harness} ${task.id} pass=${rec.score.pass} ${rec.error ?? ''} ${rec.wallS ? rec.wallS.toFixed(1) + 's' : ''} turns=${rec.turns ?? '-'} prompt=${rec.maxPromptTokens ?? '-'}`);
    }
  }
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) main().catch(e => { console.error(e); process.exit(1); });
