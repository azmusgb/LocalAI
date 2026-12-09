'use strict';
const { describe: _describe } = require('node:test');

// ==== server-ctx-contract.test.cjs ====
_describe("server-ctx-contract.test.cjs", () => {
// The area modules in app/server/*.js are built as createX(ctx) from app/server.js and destructure what they use from
// ctx. A name a module destructures that server.js does not pass is undefined until the code that uses it runs, so the
// server starts and one route fails later. This reads both sides as text and fails at once.
// The same check lists names a module is given but never uses, so the ctx objects can be narrowed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '../app');
const SERVER = fs.readFileSync(path.join(APP, 'server.js'), 'utf8');

// The top-level keys of the object literal whose '{' is at text[open]: `a`, `a: expr`, `'a': expr`, `[...]` and `...spread`
// entries, skipping nested brackets, strings and template literals.
function objectKeys(text, open) {
  const keys = [];
  let depth = 0;
  let entry = '';
  const flush = () => {
    const e = entry.trim();
    entry = '';
    if (!e) return;
    if (e.startsWith('...')) { keys.push({ spread: e }); return; }
    const m = /^(?:['"]([^'"]+)['"]|([A-Za-z_$][\w$]*))\s*(?::|$|\()/.exec(e);
    if (m) keys.push({ name: m[1] || m[2] });
    else keys.push({ unparsed: e.slice(0, 40) });
  };
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      if (depth > 1) { i = j; continue; }
      entry += text.slice(i, j + 1);
      i = j;
      continue;
    }
    if (c === '{' || c === '(' || c === '[') {
      depth++;
      if (depth === 1) continue;
    } else if (c === '}' || c === ')' || c === ']') {
      depth--;
      if (depth === 0) { flush(); return keys; }
    } else if (c === ',' && depth === 1) { flush(); continue; }
    if (depth >= 1) entry += c;
  }
  throw new Error('unterminated object literal in server.js');
}

// { module file, factory name, names passed } for every require('./server/x').createY({ ... }) call in server.js.
function wiredModules() {
  const re = /require\('\.\/server\/([a-z-]+)'\)\.(create[A-Za-z]+)\(\{/g;
  const out = [];
  for (let m; (m = re.exec(SERVER));) {
    const keys = objectKeys(SERVER, m.index + m[0].length - 1);
    out.push({ file: `${m[1]}.js`, factory: m[2], keys });
  }
  return out;
}

// The names a module destructures from ctx on one `const { ... } = ctx;` line, or null when it takes no ctx that way.
function destructured(source) {
  const m = /const \{([^}]*)\} = ctx;/.exec(source);
  if (!m) return null;
  return m[1].split(',').map(s => s.trim()).filter(Boolean).map(s => s.split(':').pop().trim());
}

const wired = wiredModules();
const unusedByModule = {};

test('server.js wires the area modules this test can see', () => {
  assert.ok(wired.length >= 15, `found only ${wired.length} createX(ctx) calls in app/server.js`);
});

for (const { file, factory, keys } of wired) {
  const source = fs.readFileSync(path.join(APP, 'server', file), 'utf8');
  const wanted = destructured(source);
  if (!wanted) continue;

  test(`server.js passes ${factory} every ctx name app/server/${file} destructures`, () => {
    const unparsed = keys.filter(k => k.unparsed);
    assert.deepEqual(unparsed, [], `${factory}: ctx entries this test cannot read`);
    if (keys.some(k => k.spread)) return; // a spread supplies names this test cannot list
    const given = new Set(keys.map(k => k.name));
    const missing = wanted.filter(n => !given.has(n));
    assert.deepEqual(missing, [], `${factory} destructures ${missing.join(', ')} from ctx but server.js does not pass it`);
  });
  unusedByModule[factory] = keys.filter(k => k.name && !new RegExp(`(?<![\\w$.])${k.name.replace(/\$/g, '\\$')}(?![\\w$])`).test(source.replace(/const \{[^}]*\} = ctx;/, ''))).map(k => k.name);
}

test('no createX(ctx) call is given a name its module never uses', { todo: 'narrow the ctx objects' }, () => {
  const unused = Object.fromEntries(Object.entries(unusedByModule).filter(([, names]) => names.length));
  assert.deepEqual(unused, {});
});
});

// ==== server-modules.test.cjs ====
_describe("server-modules.test.cjs", () => {
// The server split (docs/superpowers/specs/2026-10-18-server-split-design.md): every module in app/server/ loads on
// its own and gives server.js each name it takes from it. A name server.js uses but a module stopped providing would
// otherwise only fail when that route runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const app = path.resolve(__dirname, '../app');
const server = fs.readFileSync(path.join(app, 'server.js'), 'utf8');

// `const { a, b } = require('./server/x')…` lines in server.js: what each module must provide.
function takenFrom(file) {
  const re = new RegExp(String.raw`const \{([^}]+)\} = require\('\./server/${file}'\)`, 'g');
  return [...server.matchAll(re)].flatMap(m => m[1].split(',').map(x => x.trim()).filter(Boolean));
}

test('app/server/http.js gives server.js every helper it takes', () => {
  const http = require('../app/server/http');
  for (const name of takenFrom('http')) assert.equal(typeof http[name], 'function', name);
  assert.ok(takenFrom('http').includes('json'));
});

test('app/server/stores.js reads, writes and caps collections through the storage it is given', () => {
  const calls = [];
  const storage = {
    readSetting: (k, f) => (calls.push(['readSetting', k]), f),
    list: c => (calls.push(['list', c]), []),
    writeSetting: k => calls.push(['writeSetting', k]),
    save: c => calls.push(['save', c]),
    prepend: (c, item, keep) => calls.push(['prepend', c, keep])
  };
  const stores = require('../app/server/stores').createStores({ storage, STATUS_STORE: 'status' });
  assert.ok(takenFrom('stores').includes('readState'));
  for (const name of takenFrom('stores')) assert.ok(name in stores, name);
  stores.readState('status', {}); stores.readState('library', []);
  stores.writeState('status', {}); stores.writeState('library', []);
  stores.prependRecord('activity', {}); stores.prependRecord('library', {});
  assert.deepEqual(calls, [['readSetting', 'status'], ['list', 'library'], ['writeSetting', 'status'], ['save', 'library'], ['prepend', 'activity', 2000], ['prepend', 'library', undefined]]);
});

// Every area module (create<Area>(ctx)): server.js passes exactly the names the module unpacks from ctx, and the factory
// returns every name server.js takes from it.
const calls = [...server.matchAll(/^const \{([^}]+)\} = require\('\.\/server\/([\w-]+)'\)\.(create\w+)\(\{([^}]*)\}\);$/gm)]
  .map(m => ({ file: m[2], factory: m[3], takes: m[1].split(',').map(x => x.trim()), gives: m[4].split(',').map(x => x.trim().split(':')[0].trim()).filter(Boolean) })); // `name: (...a) => name(...a)` is looked up when called
const list = xs => [...xs].sort();

test('server.js builds its area modules with create<Area>({...})', () => {
  assert.ok(calls.length >= 1, 'no area modules found');
});

for (const c of calls) {
  test(`app/server/${c.file}.js: ${c.factory} gets what it unpacks and returns what server.js takes`, () => {
    const mod = require(`../app/server/${c.file}`);
    const source = fs.readFileSync(path.join(app, 'server', `${c.file}.js`), 'utf8');
    const unpack = source.match(/^ {2}const \{([^}]*)\} = ctx;$/m);
    if (unpack) assert.deepEqual(list(c.gives), list(unpack[1].split(',').map(x => x.trim()).filter(Boolean)), 'ctx passed by server.js vs unpacked by the module');
    // Any input is a harmless stand-in: the factory only defines things; it must not call them while being built.
    const stub = new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => '' : stub), apply: () => stub });
    const ctx = Object.fromEntries(c.gives.map(n => [n, stub]));
    const out = mod[c.factory](ctx);
    for (const n of c.takes) assert.ok(n in out, `${c.factory} does not return ${n}`);
  });
}
});
