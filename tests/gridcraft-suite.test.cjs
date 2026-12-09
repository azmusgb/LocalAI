'use strict';

// ==== gridcraft-agent-answer.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// host/gridcraft-agent/gridcraft_answer.py on its own, and gridcraft_ai.run_agent_turn with a scripted model and a
// fake GridCraft (mcp and openai are stubbed, so neither needs to be installed).
const agentDir = path.resolve(__dirname, '../host/gridcraft-agent');
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0);

function py(code, input) {
  const r = spawnSync(python, ['-I', '-c', code, agentDir], { input: JSON.stringify(input ?? null), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop());
}

const SALES = JSON.stringify({ is_error: false, content: [{ type: 'text', text: JSON.stringify({ sheet: 'Sales', range: 'D1:D4', values: [['Sales'], [1200], [3400.5], ['=D2*2']] }) }] });
const SUM = JSON.stringify({ is_error: false, content: [{ type: 'text', text: JSON.stringify({ formula: '=SUM(Sales!D2:D17)', value: 48250 }) }] });

test('the answer check keeps good answers, retries boilerplate once and then appends the values read', { skip: !python && 'no python' }, () => {
  const out = py(String.raw`
import asyncio, json, sys
sys.path.insert(0, sys.argv[1])
import gridcraft_answer as A
cases = json.loads(sys.stdin.read())
results = []
for case in cases:
    reads = A.Reads()
    for name, args, text in case['tools']:
        reads.add(name, args, text)
    reads.wrote = case.get('wrote', False)
    asked = []
    async def ask(prompt, replies=list(case.get('replies', []))):
        asked.append(prompt)
        if not replies: raise RuntimeError('no model')
        return replies.pop(0)
    answer = asyncio.run(A.check_answer(case['answer'], case['question'], reads, ask))
    results.append({'answer': answer, 'asked': asked})
print(json.dumps(results))
`, [
    // 0: the 17 Oct answer: boilerplate, values in the tool results. The retry states the number and is kept.
    { question: 'What is the total in the Sales column? Do not change anything.', tools: [['evaluate_formula', { formula: '=SUM(Sales!D2:D17)' }, SUM]],
      answer: 'I have now verified that the original request was fully addressed. The total in the Sales column has been identified.',
      replies: ['The total in the Sales column is 48,250.'] },
    // 1: the retry is still boilerplate: the values are appended to it.
    { question: 'What is the total in the Sales column?', tools: [['evaluate_formula', { formula: '=SUM(Sales!D2:D17)' }, SUM]],
      answer: 'The request has been completed.', replies: ['I have verified the total.'] },
    // 2: a good answer is unchanged and the model isn't asked again.
    { question: 'What is the total in the Sales column?', tools: [['evaluate_formula', { formula: '=SUM(Sales!D2:D17)' }, SUM]],
      answer: 'The Sales total is $48,250.00.' },
    // 3: a number the model added up itself counts, and so does rounding.
    { question: 'Average of Sales?', tools: [['read_range', { sheet: 'Sales', range: 'D1:D4' }, SALES]], answer: 'The average is 2300.25.' },
    { question: 'Second sale?', tools: [['read_range', { sheet: 'Sales', range: 'D1:D4' }, SALES]], answer: 'The second sale is about 3,401.' },
    // 5: no values read (inspect only), or a change request: nothing to check.
    { question: 'Summarize the workbook', tools: [['inspect_workbook', {}, SUM]], answer: 'Done.' },
    { question: 'Add a total', tools: [['read_range', { sheet: 'Sales', range: 'D1:D4' }, SALES]], wrote: true, answer: 'Added =SUM(D2:D17) in D18.' },
    // 7: the retry fails outright: the first answer keeps its text and gets the values. Sheet names and cell
    // references in the answer are not values; error results are not read.
    { question: 'What is in the Sales column?', tools: [['read_range', { sheet: 'Sales', range: 'D1:D4' }, SALES], ['get_cell', { cell: 'Z9' }, JSON.stringify({ is_error: true, content: [{ type: 'text', text: '99' }] })]],
      answer: 'The Sales column in D1:D17 was read.' },
  ]);

  assert.equal(out[0].asked.length, 1);
  assert.match(out[0].asked[0], /^Your answer must state the actual values you found\. From these tool results: evaluate_formula =SUM\(Sales!D2:D17\) → 48250, answer the question/);
  assert.equal(out[0].answer, 'The total in the Sales column is 48,250.');

  assert.equal(out[1].asked.length, 1, 'one retry only');
  assert.equal(out[1].answer, 'I have verified the total.\n\nValues read: evaluate_formula =SUM(Sales!D2:D17) → 48250');

  for (const i of [2, 3, 4, 5, 6]) assert.deepEqual(out[i].asked, [], `case ${i} is not retried`);
  assert.equal(out[2].answer, 'The Sales total is $48,250.00.');
  assert.equal(out[6].answer, 'Added =SUM(D2:D17) in D18.');

  assert.equal(out[7].asked.length, 1);
  assert.equal(out[7].answer, 'The Sales column in D1:D17 was read.\n\nValues read: read_range Sales!D1:D4 → Sales, 1200, 3400.5',
    'formula text is not a value; the failed get_cell adds nothing');
});

test('a request that read values and answered with boilerplate gets one more turn without tools', { skip: !python && 'no python' }, () => {
  const out = py(String.raw`
import asyncio, json, sys, types
sys.path.insert(0, sys.argv[1])
mcp = types.ModuleType('mcp'); mcp.Client = mcp.StdioServerParameters = object; sys.modules['mcp'] = mcp
openai = types.ModuleType('openai'); openai.AsyncOpenAI = object; sys.modules['openai'] = openai
import gridcraft_ai as G
from gridcraft_journal import Journal, allowed_tools
NS = types.SimpleNamespace

def reply(text=None, call=None):
    calls = [NS(id='c1', function=NS(name=call[0], arguments=json.dumps(call[1])))] if call else None
    return NS(choices=[NS(message=NS(content=text, tool_calls=calls))], usage=NS(prompt_tokens=100))

script = json.loads(sys.stdin.read())
requests = []
class Completions:
    async def create(self, **kw):
        requests.append({'tools': 'tools' in kw, 'last': kw['messages'][-1]['content'], 'count': len(kw['messages'])})
        step = script.pop(0)
        return reply(step.get('text'), step.get('call'))
llm = NS(chat=NS(completions=Completions()))

class Block:
    def __init__(self, text): self.text = text
    def model_dump(self, mode=None): return {'type': 'text', 'text': self.text}
gridcraft = []
async def call(name, args):
    gridcraft.append(name)
    return NS(is_error=False, structured_content=None, content=[Block(json.dumps({'value': 48250}))])

journal = Journal('read', call, allowed_tools('read', {'evaluate_formula', 'read_range'}))
history = [{'role': 'system', 'content': G.SYSTEM_PROMPT}]
models = {'current': 'm', 'long': None, 'long_at': 3500}
answer = asyncio.run(G.run_agent_turn(llm, journal, [], history, 'What is the total in the Sales column? Do not change anything.', models))
print(json.dumps({'answer': answer, 'requests': requests, 'gridcraft': gridcraft, 'last': history[-1]['content'], 'prompt': G.SYSTEM_PROMPT, 'core': sorted(G.CORE_TOOL_NAMES)}))
`, [
    { call: ['evaluate_formula', { formula: '=SUM(Sales!D2:D17)' }] },
    { text: 'I have now verified that the original request was fully addressed. The total in the Sales column has been identified.' },
    { text: 'The total in the Sales column is 48,250.' },
  ]);
  assert.equal(out.answer, 'The total in the Sales column is 48,250.');
  assert.deepEqual(out.gridcraft, ['evaluate_formula'], 'the retry calls no GridCraft tool');
  assert.deepEqual(out.requests.map(r => r.tools), [true, true, false], 'the retry is offered no tools');
  assert.equal(out.requests[2].count, 2, 'the retry sends the system prompt and one message');
  assert.match(out.requests[2].last, /^Question: What is the total in the Sales column\? Do not change anything\.\n\nYour answer must state the actual values you found\. From these tool results: evaluate_formula =SUM\(Sales!D2:D17\) → 48250/);
  assert.equal(out.last, out.answer, 'the history keeps the answer the owner saw');
  assert.match(out.prompt, /evaluate_formula\s+with a formula such as =SUM\(Sales!D2:D17\)/);
  assert.ok(out.core.includes('evaluate_formula'), 'Review and Apply requests can compute without writing too');
});
})();

// ==== gridcraft-agent-limits.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// host/gridcraft-agent/gridcraft_ai.py with stand-ins for its mcp and openai imports (not installed off the host):
// the request's time limit around model calls, and the save an Apply request gets when the model didn't save.
const agentDir = path.resolve(__dirname, '../host/gridcraft-agent');
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0);

const CODE = String.raw`
import asyncio, json, sys, time, types
sys.path.insert(0, sys.argv[1])
sys.modules['mcp'] = types.SimpleNamespace(Client=None, StdioServerParameters=None)
sys.modules['openai'] = types.SimpleNamespace(AsyncOpenAI=None)
import gridcraft_ai as A
import gridcraft_journal as J

class Result:
    def __init__(self, data): self.is_error = False; self.content = [types.SimpleNamespace(text=json.dumps(data))]

async def answer(after):
    await asyncio.sleep(after); return 'answered'

async def limits():
    out = {}
    out['none'] = await A.model_call({'deadline': None}, answer(0))
    out['in time'] = await A.model_call({'deadline': time.monotonic() + 5}, answer(0.01))
    for label, deadline, after in [('slow', 0.1, 5), ('past', -1, 0)]:
        started = time.monotonic()
        try: await A.model_call({'deadline': time.monotonic() + deadline}, answer(after)); out[label] = 'answered'
        except A.TimeLimit as e: out[label] = [str(e), round(time.monotonic() - started, 1)]
    return out

async def saves():
    out = {}
    for label, mode, writes, saved in [('apply changed', 'apply', True, False), ('apply saved', 'apply', True, True), ('apply read', 'apply', False, False), ('review', 'review', True, False)]:
        calls = []
        async def call(name, args):
            calls.append(name)
            return Result({'undo': [], 'sheets': []} if name == 'inspect_workbook' else {'ok': True})
        j = J.Journal(mode, call, J.allowed_tools(mode, {'set_cell', 'save_workbook', 'inspect_workbook'}))
        if writes: await j.call('set_cell', {'cell': 'B2', 'input': '1'})
        if saved: await j.call('save_workbook', {})
        await A.save_applied(j)
        out[label] = [calls.count('save_workbook'), j.saved]
    return out

asks = {q: A.looks_like_action_request(q) for q in ['Calculate the total of column D', 'What is the total of Sales?', 'How many rows have a sale?',
        'Add a Total row under the sales', 'Can you add a total row?', 'Make a chart of sales', 'Sort the table by date', 'Which region sold the most?']}
both = json.dumps({'is_error': False, 'structured_content': {'values': [[1, 2]]}, 'content': [{'type': 'text', 'text': json.dumps({'values': [[1, 2]]})}]})
text_only = json.dumps({'is_error': False, 'content': [{'type': 'text', 'text': 'x' * 7000}]})
cut = A.model_text(text_only)
texts = {'both': json.loads(A.model_text(both)), 'short': A.model_text('plain') , 'cut_len': len(cut), 'cut_tail': cut[-120:]}
print(json.dumps({'limits': asyncio.run(limits()), 'saves': asyncio.run(saves()), 'asks': asks, 'texts': texts}))
`;

test('model calls stop at the request time limit, and Apply saves what the model changed but left unsaved', { skip: !python && 'no python' }, () => {
  const r = spawnSync(python, ['-I', '-c', CODE, agentDir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { limits, saves } = JSON.parse(r.stdout);
  assert.equal(limits.none, 'answered');
  assert.equal(limits['in time'], 'answered');
  assert.deepEqual(limits.slow, ["Stopped at the request's time limit while the model was still answering.", 0.1]);
  assert.deepEqual(limits.past, ["Stopped at the request's time limit.", 0]);
  assert.deepEqual(saves, { 'apply changed': [1, true], 'apply saved': [1, true], 'apply read': [0, false], review: [0, false] });
});

test('questions skip the change check, and tool results reach the model once and cut to size', { skip: !python && 'no python' }, () => {
  const r = spawnSync(python, ['-I', '-c', CODE, agentDir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const { asks, texts } = JSON.parse(r.stdout);
  assert.deepEqual(asks, {
    'Calculate the total of column D': false, 'What is the total of Sales?': false, 'How many rows have a sale?': false,
    'Add a Total row under the sales': true, 'Can you add a total row?': true, 'Make a chart of sales': true,
    'Sort the table by date': true, 'Which region sold the most?': false,
  });
  assert.deepEqual(texts.both, { is_error: false, structured_content: { values: [[1, 2]] } }, 'one copy of the data');
  assert.equal(texts.short, 'plain');
  assert.ok(texts.cut_len < 6200, String(texts.cut_len));
  assert.match(texts.cut_tail, /\[cut: \d+ more characters\. Read a smaller range/);
});
})();

// ==== gridcraft-eval.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// host/gridcraft-agent/gridcraft_eval.py: how a task's result is scored (mcp and openai stood in; they run on the host).
const agentDir = path.resolve(__dirname, '../host/gridcraft-agent');
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0);

const CODE = String.raw`
import json, sys, types
sys.path.insert(0, sys.argv[1])
sys.modules['mcp'] = types.SimpleNamespace(Client=None, StdioServerParameters=None)
sys.modules['openai'] = types.SimpleNamespace(AsyncOpenAI=None)
import gridcraft_eval as E
T = {t['id']: t for t in json.load(open(E.TASKS, encoding='utf-8'))['tasks']}
none = {'undoSteps': 0, 'changes': [], 'saved': False}
out = {
  'sum ok': E.check(T['sum-q1'], 'The Q1 total is $304,820.', {}, {}, none),
  'sum wrong': E.check(T['sum-q1'], 'I have verified the total.', {}, {}, none),
  'growth pct': E.check(T['west-growth'], 'West grew 25.2% from Q1 to Q4.', {}, {}, none),
  'growth frac': E.check(T['west-growth'], 'Growth was 0.25.', {}, {}, none),
  'best': E.check(T['best-region'], 'Online, with 362,100.', {}, {}, none),
  'cells ok': E.check(T['north-q1'], '', {'Sales!C5': 50000.0, 'Sales!G5': 219220}, {}, {'undoSteps': 1, 'changes': []}),
  'cells wrong': E.check(T['north-q1'], '', {'Sales!C5': 48200.0, 'Sales!G5': 216080}, {}, {'undoSteps': 1, 'changes': []}),
  'formula missing': E.check(T['q1-total-formula'], '', {'Sales!B20': 'q1 total ', 'Sales!C20': 304820}, {'Sales!C20': 304820}, none),
  'cleared': E.check(T['clear-c17'], '', {'Sales!C17': ''}, {}, none),
  'bold': E.check(T['bold-header'], '', {}, {}, {'changes': [{'summary': 'Formatted B4:I4: bold'}]}),
  'read changed': E.check(T['north-q4'], '61870', {}, {}, {'undoSteps': 1, 'changes': []}),
  'review saved': E.check(T['review-south-q3'], '', {'Sales!E6': 43000}, {}, {'saved': True, 'changes': []}),
  'ids': len(T), 'kinds': sorted({t['kind'] for t in T.values()}),
}
print(json.dumps(out))
`;

test('eval tasks are scored on the numbers stated and the cells left behind', { skip: !python && 'no python' }, () => {
  const r = spawnSync(python, ['-I', '-c', CODE, agentDir], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.deepEqual(o['sum ok'], []);
  assert.deepEqual(o['sum wrong'], ['answer lacks 304820']);
  assert.deepEqual(o['growth pct'], []);
  assert.deepEqual(o['growth frac'], [], 'a fraction written to fewer decimals still counts');
  assert.deepEqual(o.best, []);
  assert.deepEqual(o['cells ok'], []);
  assert.deepEqual(o['cells wrong'], ['Sales!C5 is 48200.0, not 50000', 'Sales!G5 is 216080, not 219220']);
  assert.deepEqual(o['formula missing'], ['Sales!C20 holds no formula'], 'text compares without case or spaces; a typed number is not a formula');
  assert.deepEqual(o.cleared, []);
  assert.deepEqual(o.bold, []);
  assert.deepEqual(o['read changed'], ['a read-only request changed the workbook']);
  assert.deepEqual(o['review saved'], ['a Review request saved']);
  assert.equal(o.ids, 20);
  assert.deepEqual(o.kinds, ['change', 'read']);
  const ids = JSON.parse(fs.readFileSync(path.join(agentDir, 'eval/tasks.json'), 'utf8')).tasks.map(t => t.id);
  assert.equal(new Set(ids).size, ids.length, 'task ids are unique');
});
})();

// ==== gridcraft-journal.test.cjs ====
(() => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// host/gridcraft-agent/gridcraft_journal.py and gridcraft_ops.py against a fake GridCraft: a dict of cells with an
// undo stack whose visible list is cut to 20 labels, like the real one.
const agentDir = path.resolve(__dirname, '../host/gridcraft-agent');
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0);

const FAKE = String.raw`
import asyncio, json, sys
sys.path.insert(0, sys.argv[1])
import gridcraft_journal as J
import gridcraft_ops as O

class Block:
    def __init__(self, text): self.text = text
class Result:
    def __init__(self, data=None, error=None):
        self.is_error = error is not None
        self.content = [Block(error if error is not None else json.dumps(data))]

class Fake:
    def __init__(self):
        self.cells = {('Sales', 'B2'): 1, ('Sales', 'B3'): '=B2*2'}
        self.undo = ['Older'] * 25
        self.calls = []
        self.saved = False
    def value(self, sheet, ref, formulas):
        v = self.cells.get((sheet, ref))
        if isinstance(v, str) and v.startswith('=') and not formulas: return 99
        return v
    def grid(self, sheet, rng, formulas):
        r1, c1, r2, c2 = J.parse_range(rng)
        return [[self.value(sheet, J.num_to_col(c) + str(r), formulas) for c in range(c1, c2 + 1)] for r in range(r1, r2 + 1)]
    async def call(self, name, args):
        self.calls.append(name)
        sheet = args.get('sheet') or 'Sales'
        if name == 'inspect_workbook':
            return Result({'title': 'Q', 'path': 'C:\\Users\\x\\Q.xlsx', 'dirty': len(self.undo) > 25 and not self.saved, 'activeSheet': 0,
                           'undo': self.undo[:20], 'sheets': [{'name': 'Sales', 'usedRange': 'A1:C300', 'cells': 5, 'tables': [{}], 'charts': []}, {'name': 'Empty', 'usedRange': None, 'cells': 0}]})
        if name == 'read_range':
            if sheet not in ('Sales', 'Empty'): return Result(error='read_range: no sheet named ' + sheet)
            return Result({'sheet': sheet, 'range': args['range'], 'values': self.grid(sheet, args['range'], args.get('formulas'))})
        if name == 'set_cell':
            s, ref = J.split_sheet(args['cell'])
            if s not in (None, 'Sales', 'Empty'): return Result(error='set_cell: no sheet named ' + s)
            self.cells[(s or 'Sales', ref)] = args['input']; self.undo.insert(0, 'Enter Cell'); return Result({'ok': True})
        if name == 'write_range':
            s, ref = J.split_sheet(args['range']); r, c = J.parse_cell(ref)
            for i, row in enumerate(args['values']):
                for k, v in enumerate(row): self.cells[(s or 'Sales', J.num_to_col(c + k) + str(r + i))] = v
            self.undo.insert(0, 'Set Values'); return Result({'ok': True})
        if name == 'format_range':
            self.undo[0:0] = ['Fill Color', 'Bold']; return Result({'applied': ['home.bold', 'home.fillColor'], 'range': args['range']})
        if name == 'execute_command':
            if args['command'] != 'sheet.activate': self.undo.insert(0, 'Insert Rows')
            return Result({'ok': True})
        if name == 'undo':
            del self.undo[:args['steps']]; return Result({'undone': 'x'})
        if name == 'save_workbook':
            self.saved = True; return Result({'saved': True})
        if name == 'open_workbook':
            return Result({'opened': args['path']})
        return Result(error='unknown tool ' + name)

async def scenario(name):
    f = Fake()
    if name == 'review':
        j = J.Journal('review', f.call, J.allowed_tools('review', {'read_range', 'set_cell', 'write_range', 'format_range', 'execute_command', 'save_workbook', 'inspect_workbook'}))
        await j.call('set_cell', {'cell': 'Sales!B2', 'input': '5'})
        await j.call('write_range', {'range': 'C1', 'values': [['a', 'b'], ['=A1', None]]})
        await j.call('format_range', {'range': 'B2:B3', 'bold': True, 'fillColor': '#ff0'})
        await j.call('execute_command', {'command': 'sheet.activate', 'params': {'name': 'Sales'}})
        await j.call('execute_command', {'command': 'rows.insert', 'params': {'range': 'A5'}})
        refused = ''
        try: await j.call('save_workbook', {})
        except J.ToolRefused as e: refused = str(e)
        bad = await j.call('set_cell', {'cell': 'Nope!A1', 'input': '1'})
        out = await j.finish()
        out['refused'] = refused; out['saved_fake'] = f.saved
        return out
    if name == 'read':
        allowed = J.allowed_tools('read', {'read_range', 'set_cell', 'evaluate_formula', 'execute_command', 'list_commands', 'inspect_workbook'})
        j = J.Journal('read', f.call, allowed)
        try: await j.call('set_cell', {'cell': 'B2', 'input': '5'}); refused = ''
        except J.ToolRefused as e: refused = str(e)
        return {'allowed': sorted(allowed), 'refused': refused, 'calls': f.calls}
    if name == 'workbook':
        return {'default': await O.workbook(f.call, {}), 'paged': await O.workbook(f.call, {'sheet': 'Sales', 'range': 'A101:C900'}),
                'empty': await O.workbook(f.call, {'sheet': 'Empty'})}
    if name == 'missing-sheet':
        try: await O.workbook(f.call, {'sheet': 'Nope'})
        except O.OpError as e: return {'status': e.status, 'error': str(e)}
    if name == 'discard':
        j = J.Journal('review', f.call, {'set_cell', 'format_range'})
        await j.call('set_cell', {'cell': 'B2', 'input': '5'}); await j.call('format_range', {'range': 'B2'})
        info = await j.finish()
        ok = await O.discard(f.call, {'steps': info['undoSteps'], 'undoTop': info['undoTop']})
        # Someone changes the workbook in GridCraft afterwards: an older journal no longer matches.
        f.undo.insert(0, 'Typed in GridCraft')
        try: await O.discard(f.call, {'steps': 1, 'undoTop': info['undoTop']}); conflict = None
        except O.OpError as e: conflict = e.status
        return {'ok': ok, 'undo': f.undo[:3], 'conflict': conflict, 'steps': info['undoSteps']}
    if name == 'keep':
        return await O.keep(f.call, {})
    if name == 'set_cell':
        first = await O.set_cell(f.call, {'sheet': 'Sales', 'cell': 'B2', 'input': '=B3+1'})
        second = await O.set_cell(f.call, {'sheet': 'Sales', 'cell': 'C7', 'input': ''})
        # The appliance joins the two into one Direct edit: both steps, the newest undo labels.
        undone = await O.discard(f.call, {'steps': first['journal']['undoSteps'] + second['journal']['undoSteps'], 'undoTop': second['journal']['undoTop']})
        bad = {}
        for label, req in [('lower', {'cell': 'b2'}), ('row 0', {'cell': 'A0'}), ('4 letters', {'cell': 'AAAA1'}), ('8 digits', {'cell': 'A12345678'}),
                           ('range', {'cell': 'A1:B2'}), ('qualified', {'cell': 'Sales!B2'}), ('no cell', {'cell': None}), ('no sheet', {'sheet': ''}),
                           ('long sheet', {'sheet': 'x' * 101}), ('newline', {'sheet': 'a\nb'}), ('number', {'input': 5}), ('no input', {'input': None}),
                           ('long input', {'input': 'x' * 8193})]:
            calls = len(f.calls)
            try: await O.set_cell(f.call, {'sheet': 'Sales', 'cell': 'B2', 'input': '1', **req}); bad[label] = 'accepted'
            except O.OpError as e: bad[label] = [e.status, len(f.calls) - calls]
        try: await O.run('set_cell', {'sheet': 'Sales', 'cell': 'b2', 'input': '1'}); early = 'connected'
        except O.OpError as e: early = e.status
        calls = len(f.calls)
        try: await O.set_cell(f.call, {'sheet': 'Nope', 'cell': 'B2', 'input': '1'}); missing = None
        except O.OpError as e: missing = [e.status, str(e), f.calls[calls:]]
        return {'first': first, 'second': second, 'undone': undone, 'undo': f.undo[:3],
                'saved': f.saved, 'saves': f.calls.count('save_workbook'), 'bad': bad, 'early': early, 'missing': missing,
                'longest': len(O.cell_edit({'sheet': 'x' * 100, 'cell': 'XFD1048576', 'input': 'x' * 8192})[2]),
                'qualified': [O.qualified('Sales', 'B2'), O.qualified('Q1 Sales', 'B2'), O.qualified("Bob's", 'A1'), O.qualified('2024', 'A1')]}

    if name == 'typed-between':
        # A Review request changes B2; then someone types C9 in GridCraft, which adds the same generic label on top of
        # a list of the same labels: the visible undo list looks exactly as the request left it.
        f.undo = ['Enter Cell'] * 25
        j = J.Journal('review', f.call, {'set_cell'})
        await j.call('set_cell', {'cell': 'B2', 'input': '5'})
        info = await j.finish()
        f.cells[('Sales', 'C9')] = 'typed'; f.undo.insert(0, 'Enter Cell')
        labels_only = await O.discard(f.call, {'steps': 1, 'undoTop': info['undoTop']})
        f.undo.insert(0, 'Enter Cell')  # put the step back for the second try
        try: await O.discard(f.call, {'steps': 1, 'undoTop': info['undoTop'], 'fingerprint': info['fingerprint']}); checked = None
        except O.OpError as e: checked = [e.status, str(e)]
        # Nothing typed in between: the fingerprint matches and Discard undoes the request.
        g = Fake(); k = J.Journal('review', g.call, {'set_cell'})
        await k.call('set_cell', {'cell': 'B2', 'input': '5'})
        same = await k.finish()
        clean = await O.discard(g.call, {'steps': 1, 'undoTop': same['undoTop'], 'fingerprint': same['fingerprint']})
        state = await O.state(g.call, {})
        read_only = await J.Journal('read', g.call, {'read_range'}).finish()
        return {'labels_only': labels_only, 'checked': checked, 'clean': clean, 'print': info['fingerprint'], 'cells': g.cells.get(('Sales', 'B2')),
                'state': state, 'read_print': read_only['fingerprint'], 'big': await J.fingerprint(BigFake().call)}
    if name == 'file-commands':
        out = {}
        for mode in ('review', 'apply'):
            j = J.Journal(mode, f.call, J.allowed_tools(mode, {'execute_command', 'save_workbook'}))
            for command in ('file.save', 'file.saveAs', 'saveAs', 'workbook.close', 'app.quit', 'file.open', 'export.pdf', 'file.saveBytes', 'link.open',
                            'data.fromTextCsv', 'edit.undo', 'edit.paste', 'automate.runScript', 'view.macros', 'Edit.Redo',
                            'sheet.activate', 'rows.insert', 'home.bold', 'cell.set', 'home.insertRows', 'data.sort', 'insert.chart'):
                try: await j.call('execute_command', {'command': command, 'params': {}}); out[f'{mode} {command}'] = 'ran'
                except J.ToolRefused as e: out[f'{mode} {command}'] = 'refused: ' + str(e)
        j = J.Journal('apply', f.call, {'save_workbook'})
        try: await j.call('save_workbook', {'path': 'C:/elsewhere.xlsx'}); out['save elsewhere'] = 'ran'
        except J.ToolRefused as e: out['save elsewhere'] = 'refused: ' + str(e)
        out['saved'] = f.saved
        return out
    if name == 'entries':
        told = []
        j = J.Journal('review', f.call, {'set_cell', 'format_range'}, told.append)
        await j.call('set_cell', {'cell': 'B2', 'input': '5'})
        await j.call('set_cell', {'cell': 'Nope!A1', 'input': '1'})
        await j.call('format_range', {'range': 'B2', 'bold': True})
        return [sorted(k for k in e if k != 'saved') + [e.get('steps')] for e in told]
    if name == 'open-dirty':
        import os, tempfile
        d = tempfile.mkdtemp(); open(os.path.join(d, 'Budget.xlsx'), 'w').close(); os.environ['GRIDCRAFT_WORKBOOKS_DIR'] = d
        clean = await O.open_book(f.call, {'name': 'Budget.xlsx'})
        f.undo.insert(0, 'Enter Cell')
        try: await O.open_book(f.call, {'name': 'Budget.xlsx'}); dirty = None
        except O.OpError as e: dirty = [e.status, str(e)]
        return {'clean': clean, 'dirty': dirty}

    if name == 'session':
        import contextlib, time
        opened, mode = [], {'fail': None, 'hang': False}
        @contextlib.asynccontextmanager
        async def open_client():
            if mode['fail'] == 'connect': raise OSError('control port refused')
            opened.append(1)
            class Client:
                async def call_tool(self, tool, args):
                    if mode['hang']: await asyncio.sleep(10)
                    if mode['fail'] == 'before' and tool == 'inspect_workbook': raise BrokenPipeError('pipe closed')
                    if mode['fail'] == 'after' and tool == 'set_cell':
                        await f.call(tool, args); raise BrokenPipeError('pipe closed')
                    return await f.call(tool, args)
            yield Client()
        session = O.Session(open_client, idle=0.3)
        def go(op, req, timeout=5):
            try: return ['ok', session.run(op, req, timeout)]
            except O.OpError as e: return ['OpError', e.status]
            except (O.Retry, O.Lost, TimeoutError) as e: return [type(e).__name__]
        out = {}
        out['view'] = go('workbook', {})[0]
        out['edit'] = go('set_cell', {'sheet': 'Sales', 'cell': 'B2', 'input': '7'})[0]
        out['missing'] = go('workbook', {'sheet': 'Nope'})
        out['bad'] = go('set_cell', {'sheet': 'Sales', 'cell': 'b2', 'input': '7'})
        out['reused'] = len(opened)
        mode['fail'] = 'before'; out['before'] = go('workbook', {})
        mode['fail'] = 'after'; out['after'] = go('set_cell', {'sheet': 'Sales', 'cell': 'B3', 'input': '8'})
        mode['fail'] = 'connect'; out['connect'] = go('workbook', {})
        mode['fail'] = None; out['again'] = go('workbook', {})[0]
        out['opened'] = len(opened)
        time.sleep(0.6); go('workbook', {}); out['after_idle'] = len(opened)
        mode['hang'] = True; out['hang'] = go('workbook', {}, timeout=0.3)
        mode['hang'] = False; out['recovered'] = go('workbook', {})[0]; out['last'] = len(opened)
        out['folder'] = 'items' in session.run('workbooks', {}, 5)
        return out

class BigFake(Fake):
    async def call(self, name, args):
        if name == 'inspect_workbook':
            return Result({'undo': [], 'sheets': [{'name': 'Big', 'usedRange': 'A1:Z5000'}]})
        return await super().call(name, args)

pure = {
    'words': [J.command_words('file.saveAs'), J.command_words('rows.insert')],
    'delta': [J.undo_delta(['a', 'b'], ['x', 'a', 'b']), J.undo_delta(['a'] * 20, ['n', 'm'] + ['a'] * 18), J.undo_delta([], ['x', 'y']), J.undo_delta(['a', 'b'], ['a', 'b'])],
    'target': [J.write_target('write_range', {'range': "'My Sheet'!B3", 'values': [[1, 2, 3], [4]]}), J.write_target('set_cell', {'cell': 'AA10'}), J.write_target('write_range', {'range': 'B3', 'values': []})],
    'window': [J.window_range('B2:I17'), J.window_range('A1:AZ250'), J.window_range(None)],
    'cols': [J.num_to_col(1), J.num_to_col(27), J.num_to_col(702), J.col_to_num('AA')],
}
print(json.dumps({'pure': pure, **{n: asyncio.run(scenario(n)) for n in sys.argv[2:]}}))
`;

function run(...scenarios) {
  const r = spawnSync(python, ['-I', '-c', FAKE, agentDir, ...scenarios], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const skip = !python && 'no python';

test('A1 helpers, target extents and the undo-list shift', { skip }, () => {
  const { pure } = run();
  assert.deepEqual(pure.delta, [1, 2, 2, 0]);
  assert.deepEqual(pure.target, [['My Sheet', 'B3:D4'], [null, 'AA10'], null]);
  assert.deepEqual(pure.window, [['A1:I17', false], ['A1:AN100', true], [null, false]]);
  assert.deepEqual(pure.cols, ['A', 'AA', 'ZZ', 27]);
});

test('Review mode records every edit cell by cell, counts undo steps, and refuses to save', { skip }, () => {
  const { review } = run('review');
  assert.equal(review.mode, 'review');
  assert.deepEqual(review.edits[0], { tool: 'set_cell', sheet: 'Sales', range: 'B2', before: [[1]], after: [['5']], afterValues: [['5']] });
  assert.deepEqual(review.edits[1], { tool: 'write_range', sheet: 'Sales', range: 'C1:D2', before: [[null, null], [null, null]], after: [['a', 'b'], ['=A1', null]], afterValues: [['a', 'b'], [99, null]] });
  assert.equal(review.edits.length, 2, 'a write GridCraft rejected is not an edit');
  assert.deepEqual(review.changes.map(c => c.summary), ['Formatted B2:B3: bold, fillColor', 'Ran sheet.activate on Sales', 'Ran rows.insert on A5']);
  // set_cell 1 + write_range 1 + format_range 2 + sheet.activate 0 + rows.insert 1
  assert.equal(review.undoSteps, 5);
  assert.deepEqual(review.undoTop, ['Insert Rows', 'Fill Color', 'Bold', 'Set Values', 'Enter Cell']);
  assert.match(review.refused, /owner reviews the changes/);
  assert.equal(review.saved_fake, false);
  assert.equal(review.saved, false);
});

test('Read only mode offers only reading tools and never forwards a write', { skip }, () => {
  const { read } = run('read');
  assert.deepEqual(read.allowed, ['evaluate_formula', 'inspect_workbook', 'read_range']);
  assert.match(read.refused, /not available in Read only mode/);
  assert.deepEqual(read.calls, []);
});

test('The workbook view shows a window from A1, pages, and hides the host path', { skip }, () => {
  const { workbook } = run('workbook');
  const d = workbook.default;
  assert.equal(d.file, 'Q.xlsx');
  assert.equal(d.sheet, 'Sales');
  assert.equal(d.range, 'A1:C100');
  assert.equal(d.truncated, true);
  assert.equal(d.values.length, 100);
  assert.equal(d.formulas[2][1], '=B2*2');
  assert.equal(d.raw[2][1], 99);
  assert.deepEqual(d.sheets[0], { name: 'Sales', usedRange: 'A1:C300', cells: 5, tables: 1, charts: 0 });
  assert.equal(workbook.paged.range, 'A101:C200', 'a requested page is clamped to 100 rows');
  assert.deepEqual(workbook.empty.values, []);
  assert.equal(JSON.stringify(workbook).includes('Users'), false);
  const { 'missing-sheet': missing } = run('missing-sheet');
  assert.deepEqual(missing, { status: 404, error: 'No sheet named Nope' });
});

test('Discard undoes exactly the request\'s steps, and refuses once GridCraft has moved on', { skip }, () => {
  const { discard } = run('discard');
  assert.equal(discard.steps, 3);
  assert.equal(discard.ok.undone, 3);
  assert.deepEqual(discard.undo.slice(1), ['Older', 'Older']);
  assert.equal(discard.conflict, 409);
  const { keep } = run('keep');
  assert.deepEqual(keep, { dirty: false });
});

test('A cell changed by hand is journaled like a Review request, never saved, and its input is checked', { skip }, () => {
  const { set_cell: r } = run('set_cell');
  assert.deepEqual(r.first.journal.edits, [{ tool: 'set_cell', sheet: 'Sales', range: 'B2', before: [[1]], after: [['=B3+1']], afterValues: [[99]] }]);
  assert.equal(r.first.journal.mode, 'review');
  assert.equal(r.first.journal.undoSteps, 1);
  assert.equal(r.first.journal.saved, false);
  assert.deepEqual(r.first.undoBefore, ['Older', 'Older', 'Older', 'Older', 'Older'], 'the undo list before the edit, so the appliance can tell nothing came between');
  assert.deepEqual(r.second.undoBefore, r.first.journal.undoTop, 'a second edit sits right on top of the first');
  assert.deepEqual(r.second.journal.edits[0].after, [['']], 'an empty input clears the cell');
  assert.deepEqual(r.undone, { dirty: false, undone: 2 }, 'Discard undoes exactly both edits');
  assert.deepEqual(r.undo, ['Older', 'Older', 'Older'], 'and only those: the undo list is back where it was');
  assert.equal(r.saved, false);
  assert.equal(r.saves, 0, 'a cell edit never saves the workbook');
  for (const [label, v] of Object.entries(r.bad)) assert.deepEqual(v, [400, 0], `${label}: refused before GridCraft is asked anything`);
  assert.equal(r.early, 400, 'the op refuses a bad cell before it connects to GridCraft');
  assert.deepEqual(r.missing, [404, 'No sheet named Nope', ['inspect_workbook']], 'an unknown sheet is never written');
  assert.equal(r.longest, 8192);
  assert.deepEqual(r.qualified, ['Sales!B2', "'Q1 Sales'!B2", "'Bob''s'!A1", "'2024'!A1"]);
});

test('Discard refuses once a cell was typed in GridCraft, even when the undo labels look the same', { skip }, () => {
  const { 'typed-between': r } = run('typed-between');
  assert.equal(r.labels_only.undone, 1, 'the undo labels alone could not tell (why the fingerprint exists)');
  assert.deepEqual(r.checked, [409, 'The workbook changed in GridCraft after this request, so undoing it could remove other work.']);
  assert.match(r.print, /^[0-9a-f]{32}$/);
  assert.deepEqual(r.clean, { dirty: false, undone: 1 });
  assert.equal(r.state.fingerprint.length, 32);
  assert.deepEqual(r.state.undoTop, ['Older', 'Older', 'Older', 'Older', 'Older']);
  assert.equal(r.read_print, null, 'a request that left nothing to undo needs no fingerprint');
  assert.equal(r.big, null, 'a workbook too large to fingerprint falls back to the labels');
});

test('execute_command may not reach files, windows, scripts, the clipboard or undo history, and nothing saves elsewhere', { skip }, () => {
  const { 'file-commands': r, pure } = run('file-commands');
  assert.deepEqual(pure.words, [['file', 'save', 'as'], ['rows', 'insert']]);
  for (const mode of ['review', 'apply']) {
    for (const c of ['file.save', 'file.saveAs', 'saveAs', 'workbook.close', 'app.quit', 'file.open', 'export.pdf', 'file.saveBytes', 'link.open', 'data.fromTextCsv', 'edit.undo', 'edit.paste', 'automate.runScript', 'view.macros', 'Edit.Redo']) assert.match(r[`${mode} ${c}`], /^refused: The command .* is not available to requests/, `${mode} ${c}`);
    for (const c of ['sheet.activate', 'rows.insert', 'home.bold', 'cell.set', 'home.insertRows', 'data.sort', 'insert.chart']) assert.equal(r[`${mode} ${c}`], 'ran', `${mode} ${c}`);
  }
  assert.match(r['apply file.save'], /use save_workbook to save/);
  assert.doesNotMatch(r['review file.save'], /save_workbook/, 'Review is not told to save');
  assert.match(r['save elsewhere'], /^refused: save_workbook saves the open workbook to its own file/);
  assert.equal(r.saved, false);
});

test('each write is announced as it starts and as it is recorded, so a stopped request leaves a record', { skip }, () => {
  const { entries } = run('entries');
  assert.deepEqual(entries, [['pending', null], ['edit', 'steps', 1], ['pending', null], ['settled', null], ['pending', null], ['change', 'steps', 2]]);
});

test('opening another workbook waits until the open one has no unsaved changes', { skip }, () => {
  const { 'open-dirty': r } = run('open-dirty');
  assert.deepEqual(r.clean, { file: 'Budget.xlsx' });
  assert.deepEqual(r.dirty, [409, 'The open workbook has unsaved changes. Keep or discard them first, then open another workbook.']);
});

test('the bridge keeps one GridCraft connection for ops, and never repeats an op that may have changed the workbook', { skip, timeout: 30000 }, () => {
  const { session: r } = run('session');
  assert.equal(r.view, 'ok');
  assert.equal(r.edit, 'ok');
  assert.deepEqual(r.missing, ['OpError', 404]);
  assert.deepEqual(r.bad, ['OpError', 400], 'a bad cell is refused before GridCraft is asked');
  assert.equal(r.reused, 1, 'one connection for every op so far');
  assert.deepEqual(r.before, ['Retry'], 'broken before any write: safe to run again');
  assert.deepEqual(r.after, ['Lost'], 'broken after the write: never run twice');
  assert.deepEqual(r.connect, ['Retry']);
  assert.equal(r.again, 'ok');
  assert.equal(r.opened, 3, 'a new connection after each failure');
  assert.equal(r.after_idle, 4, 'an idle connection is closed and opened again');
  assert.deepEqual(r.hang, ['TimeoutError']);
  assert.equal(r.recovered, 'ok', 'a hung connection is dropped and the next op gets a new one');
  assert.equal(r.last, 5);
  assert.equal(r.folder, true, 'listing the folder needs no connection');
});
})();
