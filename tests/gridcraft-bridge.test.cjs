'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { stopChild, removeTree } = require('./spawn-server.cjs');

const bridge = path.resolve(__dirname, '../host/gridcraft-bridge.py');
const python = ['python3', 'python'].find(cmd => spawnSync(cmd, ['--version']).status === 0);

// Loads the bridge as a module (its server only starts under __main__) and runs failure_reason on each case.
function reasons(cases) {
  const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([m.failure_reason(o, e) for o, e in json.loads(sys.stdin.read())]))`;
  const r = spawnSync(python, ['-I', '-c', code, bridge], { input: JSON.stringify(cases), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('a failed GridCraft run says why', { skip: !python && 'no python' }, () => {
  const traceback = 'Traceback (most recent call last):\n  File "gridcraft_ai.py", line 9\nhttpx.ConnectError: [WinError 10061] connection refused\n';
  assert.deepEqual(reasons([
    ['[agent] thinking\n', traceback],
    ['[agent] step 1\nModel returned no tool call\n', ''],
    ['', 'RuntimeError: ' + 'x'.repeat(500)],
    ['', ''],
  ]), [
    'httpx.ConnectError: [WinError 10061] connection refused',
    'Model returned no tool call',
    ('RuntimeError: ' + 'x'.repeat(500)).slice(0, 300),
    '',
  ]);
});

test('the journal line is read from stderr and is never the failure reason', { skip: !python && 'no python' }, () => {
  const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
err = 'RuntimeError: Stopped after 12 tool rounds\\n[journal] {"mode": "review", "undoSteps": 2}\\n'
print(json.dumps([m.parse_journal(err), m.failure_reason('', err), m.parse_journal('no journal'), m.without_journal(err)]))`;
  const r = spawnSync(python, ['-I', '-c', code, bridge], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), [{ mode: 'review', undoSteps: 2 }, 'RuntimeError: Stopped after 12 tool rounds', null, 'RuntimeError: Stopped after 12 tool rounds']);
});

test('the bridge passes the mode, returns the journal, and runs workbook, keep, discard, workbooks, open and set_cell', { skip: !python && 'no python', timeout: 30000 }, async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const net = require('node:net');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridcraft-bridge-'));
  // A stand-in agent and ops helper: they echo what they were given.
  fs.writeFileSync(path.join(dir, 'agent.py'), `import sys, json, time
mode = sys.argv[sys.argv.index('--mode') + 1]
if sys.argv[-1] == '--once=slow': time.sleep(1.5)
if sys.argv[-1] == '--once=limit':
    print('[agent] model returned final text.'); print('limit ' + sys.argv[sys.argv.index('--time-limit') + 1]); sys.exit(0)
if sys.argv[-1] == '--once=steps':
    for line in ['[agent] model turn 1 ...', '[agent] tool call: read_range {"range": "Sales!A1:D4"}', '[agent] tool result: read_range -> {}',
                 '[agent] tool call: set_cell {"cell": "B7", "sheet": "Sales", "input": "5"}', '[agent] tool result: set_cell -> ERROR no such sheet']:
        print(line, flush=True); time.sleep(0.2)
    time.sleep(1)
print('[agent] model returned final text.'); print('answer for ' + mode)
print('[journal] ' + json.dumps({'mode': mode, 'edits': [], 'undoSteps': 0}), file=sys.stderr)
`);
  fs.writeFileSync(path.join(dir, 'gridcraft_ops.py'), `import sys, json, os
req = json.loads(sys.stdin.read() or '{}')
if sys.argv[1] == 'workbooks':
    print(json.dumps({'ok': True, 'op': 'workbooks', 'dir': os.environ.get('GRIDCRAFT_WORKBOOKS_DIR')}))
elif sys.argv[1] == 'discard' and req.get('undoTop') != ['Enter Cell']:
    print(json.dumps({'ok': False, 'status': 409, 'error': 'The workbook changed'}))
else:
    print(json.dumps({'ok': True, 'op': sys.argv[1], 'req': req}))
`);
  const control = net.createServer(s => s.end()).listen(0, '127.0.0.1');
  await once(control, 'listening');
  const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const child = spawn(python, ['-I', bridge], { env: { ...process.env, GRIDCRAFT_BRIDGE_PORT: String(port), GRIDCRAFT_CONTROL_PORT: String(control.address().port), GRIDCRAFT_AGENT_PYTHON: spawnSync(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim(), GRIDCRAFT_AGENT_SCRIPT: path.join(dir, 'agent.py'), GRIDCRAFT_AGENT_DIR: dir, GRIDCRAFT_WORKBOOK: path.join(dir, 'Books', 'Q.xlsx'), GRIDCRAFT_WORKBOOKS_DIR: '' } });
  let log = ''; child.stderr.on('data', c => log += c); child.stdout.on('data', c => log += c);
  t.after(async () => { await stopChild(child); control.close(); removeTree(dir); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) { try { await fetch(base + '/health'); break; } catch { if (i > 100) throw new Error(log); await new Promise(r => setTimeout(r, 100)); } }
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  const review = await (await post('/run', { prompt: 'add a total', mode: 'review' })).json();
  assert.equal(review.answer, 'answer for review');
  assert.deepEqual(review.journal, { mode: 'review', edits: [], undoSteps: 0 });
  assert.equal((await (await post('/run', { prompt: 'x' })).json()).mode, 'apply', 'an older appliance that sends no mode gets the old behavior');
  assert.equal((await post('/run', { prompt: 'x', mode: 'admin' })).status, 400);
  assert.equal((await (await post('/run', { prompt: 'limit', mode: 'read' })).json()).answer, 'limit 270', 'the agent stops itself 30 s before the bridge would kill it');

  const wb = await (await fetch(base + '/workbook?sheet=Sales&range=A1:C3&path=C:/x')).json();
  assert.deepEqual(wb, { ok: true, op: 'workbook', req: { sheet: 'Sales', range: 'A1:C3' } }, 'only sheet and range are passed on');
  assert.deepEqual((await (await post('/keep', { anything: 1 })).json()).req, {});
  const ok = await post('/discard', { steps: 2, undoTop: ['Enter Cell'], extra: 1 });
  assert.deepEqual((await ok.json()).req, { steps: 2, undoTop: ['Enter Cell'], fingerprint: null });
  const conflict = await post('/discard', { steps: 2, undoTop: ['Bold'] });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { ok: false, error: 'The workbook changed' });

  const books = await (await fetch(base + '/workbooks')).json();
  assert.equal(books.op, 'workbooks');
  assert.equal(books.dir, path.join(dir, 'Books'), 'the folder is the one GRIDCRAFT_WORKBOOK is in');
  assert.deepEqual((await (await post('/open', { name: 'Budget.xlsx', path: 'C:/x' })).json()).req, { name: 'Budget.xlsx' }, 'only the name is passed on');
  assert.deepEqual((await (await post('/new', { name: 'Fresh.xlsx', path: 'C:/x' })).json()), { ok: true, op: 'new', req: { name: 'Fresh.xlsx' } });
  assert.deepEqual((await (await post('/upload', { name: 'Phone.xlsx', data: 'UEsDBAo=', path: 'C:/x' })).json()), { ok: true, op: 'upload', req: { name: 'Phone.xlsx', data: 'UEsDBAo=' } });
  assert.deepEqual((await (await fetch(base + '/download?name=Budget.xlsx&path=C:/x')).json()), { ok: true, op: 'download', req: { name: 'Budget.xlsx' } });
  const slow = post('/run', { prompt: 'slow', mode: 'read' });
  await new Promise(r => setTimeout(r, 400));
  const busy = await post('/open', { name: 'Budget.xlsx' });
  assert.equal(busy.status, 409);
  assert.equal((await busy.json()).error, 'GridCraft is busy with a request');
  assert.equal((await post('/new', { name: 'Fresh.xlsx' })).status, 409);
  assert.equal((await post('/upload', { name: 'Phone.xlsx', data: 'UEsDBAo=' })).status, 409);
  const busyCell = await post('/cell', { sheet: 'Sales', cell: 'B2', input: '5' });
  assert.equal(busyCell.status, 409, 'a cell edit waits for no request');
  assert.match((await busyCell.json()).error, /busy with a request\. Change the cell when it finishes/);
  assert.equal((await slow).status, 200);
  // Progress: the steps of the running request, from the agent's log lines as they arrive.
  const stepping = post('/run', { prompt: 'steps', mode: 'review' });
  let live;
  for (let i = 0; i < 50; i++) { live = await (await fetch(base + '/progress')).json(); if (live.steps[1]?.failed) break; await new Promise(r => setTimeout(r, 100)); }
  assert.equal(live.running, true);
  assert.equal(live.turn, 1);
  assert.deepEqual(live.steps.map(x => [x.tool, x.text, !!x.failed]), [['read_range', 'Reading Sales!A1:D4', false], ['set_cell', 'Changing Sales!B7', true]]);
  assert.equal((await stepping).status, 200);
  const after = await (await fetch(base + '/progress')).json();
  assert.equal(after.running, false, 'not running once the request finished');
  assert.equal(after.steps.length, 2, "the last request's steps stay until the next starts");
  const cell = await (await post('/cell', { sheet: 'Sales', cell: 'B2', input: '=A1', prompt: 'x', path: 'C:/x' })).json();
  assert.deepEqual([cell.op, cell.req], ['set_cell', { sheet: 'Sales', cell: 'B2', input: '=A1' }], '/cell runs the set_cell op with only the sheet, cell and input');
  assert.equal((await fetch(base + '/cell', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, body: '{}' })).status, 403);
});

test('the workbook menu lists the GridCraft folder and opens only a bare file name in it', { skip: !python && 'no python' }, () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridcraft-books-'));
  for (const f of ['Budget.xlsx', 'data.csv', 'Old.XLS', 'notes.txt', '~$Budget.xlsx']) fs.writeFileSync(path.join(dir, f), 'x');
  fs.mkdirSync(path.join(dir, 'Archive')); fs.writeFileSync(path.join(dir, 'Archive', 'Inner.xlsx'), 'x');
  fs.mkdirSync(path.join(dir, 'Folder.xlsx'));
  // Loads gridcraft_ops.py (it imports mcp only when it connects) and opens each name with a fake GridCraft.
  const code = `import asyncio, importlib.util, json, os, sys
sys.path.insert(0, os.path.dirname(sys.argv[1]))
spec = importlib.util.spec_from_file_location('ops', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
calls = []
class Clean:  # inspect_workbook of a workbook with nothing unsaved
    is_error = False
    content = [type('B', (), {'text': json.dumps({'dirty': False})})()]
async def call(name, args):
    if name == 'inspect_workbook': return Clean()
    calls.append([name, args])
    return {}
out = {'list': asyncio.run(m.workbooks(None, {})), 'names': {}}
for name in json.loads(sys.stdin.read()):
    try:
        out['names'][str(name)] = asyncio.run(m.open_book(call, {'name': name}))
    except m.OpError as e:
        out['names'][str(name)] = e.status
out['calls'] = calls
print(json.dumps(out))`;
  const names = ['Budget.xlsx', 'data.csv', 'Old.XLS', '../Budget.xlsx', '..\\Budget.xlsx', 'Archive/Inner.xlsx', 'Archive\\Inner.xlsx', 'C:Budget.xlsx', '..', 'a..b.xlsx', 'notes.txt', 'Budget', 'Missing.xlsx', 'Folder.xlsx', '~$Budget.xlsx', '', null];
  try {
    const r = spawnSync(python, ['-I', '-c', code, path.resolve(__dirname, '../host/gridcraft-agent/gridcraft_ops.py')], { input: JSON.stringify(names), encoding: 'utf8', env: { ...process.env, GRIDCRAFT_WORKBOOKS_DIR: dir } });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.list.items.map(x => x.name), ['Budget.xlsx', 'data.csv', 'Old.XLS'], 'workbooks directly in the folder: no subfolders, lock files or other files');
    assert.deepEqual(Object.keys(out.list.items[0]).sort(), ['modified', 'name', 'size']);
    assert.equal(JSON.stringify(out.list).includes(dir), false, 'no host paths');
    assert.deepEqual(out.names, {
      'Budget.xlsx': { file: 'Budget.xlsx' }, 'data.csv': { file: 'data.csv' }, 'Old.XLS': { file: 'Old.XLS' },
      '../Budget.xlsx': 400, '..\\Budget.xlsx': 400, 'Archive/Inner.xlsx': 400, 'Archive\\Inner.xlsx': 400, 'C:Budget.xlsx': 400,
      '..': 400, 'a..b.xlsx': 400, 'notes.txt': 400, Budget: 400, 'Missing.xlsx': 404, 'Folder.xlsx': 404, '~$Budget.xlsx': 400, '': 400, None: 400,
    });
    assert.deepEqual(out.calls, ['Budget.xlsx', 'data.csv', 'Old.XLS'].map(n => ['open_workbook', { path: path.join(dir, n) }]), 'GridCraft is asked to open the file in the folder, and only for a good name');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('new_book, upload_book and download_book validate names, content and dirty state in the GridCraft folder', { skip: !python && 'no python' }, () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridcraft-files-'));
  const xlsxBytes = Buffer.from('504b0304140000000000', 'hex');
  fs.writeFileSync(path.join(dir, 'Existing.xlsx'), xlsxBytes);
  const code = `import asyncio, base64, importlib.util, json, os, sys
sys.path.insert(0, os.path.dirname(sys.argv[1]))
spec = importlib.util.spec_from_file_location('ops', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
calls = []
dirty = False
fail_open = False
class Res:
    def __init__(self, d, err=False):
        self.is_error = err
        self.content = [type('B', (), {'text': d if isinstance(d, str) else json.dumps(d)})()]
async def call(name, args):
    if name == 'inspect_workbook':
        return Res({'dirty': dirty, 'path': os.path.join(os.environ['GRIDCRAFT_WORKBOOKS_DIR'], 'Existing.xlsx')})
    calls.append([name, args])
    if name == 'open_workbook' and fail_open:
        return Res('corrupt file', err=True)
    return Res({})
def try_op(fn, req, use_call=True):
    try: return asyncio.run(fn(call if use_call else None, req))
    except m.OpError as e: return {'status': e.status, 'error': str(e)}
good_b64 = base64.b64encode(b'PK\\x03\\x04workbook-bytes').decode('ascii')
bad_b64 = base64.b64encode(b'not-a-zip').decode('ascii')
out = {
    'new_ok': try_op(m.new_book, {'name': 'Fresh.xlsx'}),
    'new_exists': try_op(m.new_book, {'name': 'Existing.xlsx'}),
    'new_csv': try_op(m.new_book, {'name': 'Fresh.csv'}),
    'new_path': try_op(m.new_book, {'name': '../Fresh.xlsx'}),
    'upload_ok': try_op(m.upload_book, {'name': 'Uploaded.xlsx', 'data': good_b64}),
    'upload_exists': try_op(m.upload_book, {'name': 'Existing.xlsx', 'data': good_b64}),
    'upload_not_zip': try_op(m.upload_book, {'name': 'Bad.xlsx', 'data': bad_b64}),
    'upload_path': try_op(m.upload_book, {'name': 'sub/Bad.xlsx', 'data': good_b64}),
    'download_named': try_op(m.download_book, {'name': 'Uploaded.xlsx'}, use_call=False),
    'download_active': try_op(m.download_book, {}),
    'download_missing': try_op(m.download_book, {'name': 'Nope.xlsx'}, use_call=False),
    'download_path': try_op(m.download_book, {'name': '../Existing.xlsx'}, use_call=False),
}
dirty = True
out['new_dirty'] = try_op(m.new_book, {'name': 'Another.xlsx'})
out['upload_dirty'] = try_op(m.upload_book, {'name': 'Another.xlsx', 'data': good_b64})
dirty = False; fail_open = True
out['upload_failed_open'] = try_op(m.upload_book, {'name': 'Broken.xlsx', 'data': good_b64})
out['broken_exists'] = os.path.exists(os.path.join(os.environ['GRIDCRAFT_WORKBOOKS_DIR'], 'Broken.xlsx'))
out['calls'] = calls
print(json.dumps(out))`;
  try {
    const r = spawnSync(python, ['-I', '-c', code, path.resolve(__dirname, '../host/gridcraft-agent/gridcraft_ops.py')], { encoding: 'utf8', env: { ...process.env, GRIDCRAFT_WORKBOOKS_DIR: dir } });
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.deepEqual(out.new_ok, { file: 'Fresh.xlsx' });
    assert.equal(out.new_exists.status, 409);
    assert.equal(out.new_csv.status, 400);
    assert.equal(out.new_path.status, 400);
    assert.deepEqual(out.upload_ok, { file: 'Uploaded.xlsx', size: 18 });
    assert.equal(out.upload_exists.status, 409);
    assert.equal(out.upload_not_zip.status, 400);
    assert.equal(out.upload_path.status, 400);
    assert.equal(out.new_dirty.status, 409);
    assert.equal(out.upload_dirty.status, 409);
    assert.equal(out.upload_failed_open.status, 500);
    assert.equal(out.broken_exists, false, 'a file GridCraft could not open is removed from the folder');
    assert.equal(Buffer.from(out.download_named.data, 'base64').toString(), 'PK\x03\x04workbook-bytes');
    assert.equal(out.download_active.file, 'Existing.xlsx');
    assert.equal(out.download_missing.status, 404);
    assert.equal(out.download_path.status, 400);
    assert.deepEqual(out.calls, [
      ['new_workbook', {}],
      ['save_workbook', { path: path.join(dir, 'Fresh.xlsx') }],
      ['open_workbook', { path: path.join(dir, 'Uploaded.xlsx') }],
      ['open_workbook', { path: path.join(dir, 'Broken.xlsx') }],
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the bridge task runs with normal rights, not elevated', () => {
  const fs = require('node:fs');
  const installer = fs.readFileSync(path.resolve(__dirname, '../deploy/Install-GridCraft-Bridge.ps1'), 'utf8');
  assert.match(installer, /New-ScheduledTaskPrincipal [^\n]*-RunLevel Limited/);
  assert.doesNotMatch(installer, /-RunLevel Highest/);
});

test('a request the bridge has to kill still returns what it changed, and how the workbook stands', { skip: !python && 'no python', timeout: 30000 }, async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const net = require('node:net');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridcraft-kill-'));
  // An agent stuck in GridCraft: it records one edit, starts another write, and never returns.
  fs.writeFileSync(path.join(dir, 'agent.py'), `import sys, json, time
def entry(e): print('[journal-entry] ' + json.dumps(e), file=sys.stderr, flush=True)
entry({'pending': 'set_cell'})
entry({'edit': {'tool': 'set_cell', 'sheet': 'Sales', 'range': 'B2', 'before': [[1]], 'after': [['5']]}, 'steps': 1, 'saved': False})
entry({'pending': 'write_range'})
time.sleep(30)
`);
  fs.writeFileSync(path.join(dir, 'gridcraft_ops.py'), `import sys, json
print(json.dumps({'ok': True, 'undoTop': ['Set Values', 'Enter Cell'], 'dirty': True, 'fingerprint': 'f' * 32}))
`);
  const control = net.createServer(s => s.end()).listen(0, '127.0.0.1');
  await once(control, 'listening');
  const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const child = spawn(python, ['-I', bridge], { env: { ...process.env, GRIDCRAFT_RUN_TIMEOUT: '2', GRIDCRAFT_BRIDGE_PORT: String(port), GRIDCRAFT_CONTROL_PORT: String(control.address().port), GRIDCRAFT_AGENT_PYTHON: spawnSync(python, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim(), GRIDCRAFT_AGENT_SCRIPT: path.join(dir, 'agent.py'), GRIDCRAFT_AGENT_DIR: dir } });
  let log = ''; child.stderr.on('data', c => log += c); child.stdout.on('data', c => log += c);
  t.after(async () => { await stopChild(child); control.close(); removeTree(dir); });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) { try { await fetch(base + '/health'); break; } catch { if (i > 100) throw new Error(log); await new Promise(r => setTimeout(r, 100)); } }
  const r = await fetch(base + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'x', mode: 'review' }) });
  assert.equal(r.status, 504);
  const data = await r.json();
  assert.equal(data.error, 'GridCraft request exceeded 2s');
  assert.deepEqual(data.journal, {
    mode: 'review', edits: [{ tool: 'set_cell', sheet: 'Sales', range: 'B2', before: [[1]], after: [['5']] }], changes: [], undoSteps: 1,
    undoTop: ['Set Values', 'Enter Cell'], saved: false, partial: true, uncertain: true, dirty: true, fingerprint: 'f'.repeat(32)
  }, 'the recorded edit, the write left unfinished (uncertain), and where the workbook stands now');
});

test('a partial journal is built from the entries the agent printed', { skip: !python && 'no python' }, () => {
  const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
E = lambda e: '[journal-entry] ' + json.dumps(e)
done = '\\n'.join([E({'pending': 'set_cell'}), E({'edit': {'range': 'B2'}, 'steps': 1, 'saved': False}), E({'pending': 'format_range'}), E({'change': {'summary': 'Bold'}, 'steps': 2, 'saved': False}), E({'pending': 'set_cell'}), E({'settled': 'set_cell'}), 'noise'])
print(json.dumps([m.partial_journal(done, 'review'), m.partial_journal('', 'review'), m.partial_journal(E({'pending': 'save_workbook'}), 'apply'), m.without_journal(done)]))`;
  const r = spawnSync(python, ['-I', '-c', code, bridge], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const [done, none, pending, rest] = JSON.parse(r.stdout);
  assert.deepEqual(done, { mode: 'review', edits: [{ range: 'B2' }], changes: [{ summary: 'Bold' }], undoSteps: 3, undoTop: [], saved: false, partial: true, uncertain: false });
  assert.equal(none, null, 'nothing written, nothing to review');
  assert.equal(pending.uncertain, true, 'a write that never got its record');
  assert.equal(rest, 'noise');
});

test('ops go through the kept connection, fall back to their own process only when nothing changed', { skip: !python && 'no python' }, () => {
  const code = `import importlib.util, json, sys, types, tempfile, os
spec = importlib.util.spec_from_file_location('bridge', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
d = tempfile.mkdtemp()
for f in ('python', 'gridcraft_ops.py'): open(os.path.join(d, f), 'w').close()
m.PYTHON = m.Path(d, 'python'); m.OPS = m.Path(d, 'gridcraft_ops.py'); m.ensure_gridcraft = lambda: True
class OpError(Exception):
    def __init__(self, msg, status): super().__init__(msg); self.status = status
class Retry(Exception): pass
class Lost(Exception): pass
mod = types.SimpleNamespace(OpError=OpError, Retry=Retry, Lost=Lost)
class Runner:
    def run(self, op, req, timeout):
        if op == 'ok': return {'op': op, 'req': req}
        raise {'missing': OpError('No sheet named X', 404), 'retry': Retry('pipe'), 'lost': Lost('pipe'), 'slow': TimeoutError('x')}[op]
m._session = (mod, Runner())
fallback = []
def proc(*a, **k):
    fallback.append(a[0][2]); return types.SimpleNamespace(stdout=json.dumps({'ok': True, 'via': 'process'}), stderr='')
m.subprocess.run = proc
out = {op: m.run_ops(op, {'a': 1}) for op in ('ok', 'missing', 'retry', 'lost', 'slow')}
out['fallback'] = fallback
print(json.dumps(out))`;
  const r = spawnSync(python, ['-I', '-c', code, bridge], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.ok, [200, { ok: true, op: 'ok', req: { a: 1 } }]);
  assert.deepEqual(out.missing, [404, { ok: false, error: 'No sheet named X' }]);
  assert.deepEqual(out.retry, [200, { ok: true, via: 'process' }], 'nothing changed yet: run again on its own');
  assert.equal(out.lost[0], 502);
  assert.match(out.lost[1].error, /broke during the change/);
  assert.equal(out.slow[0], 504);
  assert.deepEqual(out.fallback, ['retry'], 'only the op that changed nothing ran again');
});

test('the bridge starts its new version by itself once an update changed its code', { skip: !python && 'no python', timeout: 30000 }, async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const net = require('node:net');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gridcraft-reload-'));
  fs.writeFileSync(path.join(dir, 'agent.py'), 'print("x")\n');
  fs.writeFileSync(path.join(dir, 'gridcraft_ops.py'), '# stand-in\n');
  const port = await new Promise(res => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
  const child = spawn(python, ['-I', bridge], { env: { ...process.env, GRIDCRAFT_BRIDGE_RELOAD_EVERY: '0.3', GRIDCRAFT_BRIDGE_PORT: String(port), GRIDCRAFT_CONTROL_PORT: '9', GRIDCRAFT_AGENT_SCRIPT: path.join(dir, 'agent.py'), GRIDCRAFT_AGENT_DIR: dir }, stdio: 'ignore' });
  const pids = new Set();
  t.after(async () => { for (const pid of pids) { try { process.kill(pid); } catch { /* gone */ } } await stopChild(child); removeTree(dir); });
  const base = `http://127.0.0.1:${port}`;
  const health = async () => { for (let i = 0; i < 100; i++) { try { const h = await (await fetch(base + '/health')).json(); pids.add(h.pid); return h; } catch { await new Promise(r => setTimeout(r, 100)); } } throw new Error('no bridge'); };
  const first = await health();
  await new Promise(r => setTimeout(r, 700));
  assert.equal((await health()).pid, first.pid, 'unchanged code: the same bridge keeps running');
  fs.appendFileSync(path.join(dir, 'gridcraft_ops.py'), '# updated\n');
  let next = first;
  for (let i = 0; i < 60 && next.pid === first.pid; i++) { await new Promise(r => setTimeout(r, 200)); next = await health(); }
  assert.notEqual(next.pid, first.pid, 'a new bridge answers');
  assert.notEqual(next.code, first.code);
  assert.match(next.code, /^[0-9a-f]{16}$/);
});
