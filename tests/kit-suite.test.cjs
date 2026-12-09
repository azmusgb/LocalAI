'use strict';
const { describe: _describe } = require('node:test');

// ==== kit-drift.test.cjs ====
_describe("kit-drift.test.cjs", () => {
// scripts/kit-drift.mjs prints the kit copy's drift line, or "unavailable", and fails only when KIT_DRIFT_ENFORCE=1.
// A fake `git` first on PATH "clones" a kit whose scripts/drift.mjs prints a stub line and exits as asked.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.resolve(__dirname, '../scripts/kit-drift.mjs');
const LINE = 'LocalAI\tbehind\t2.7.0 is behind 2.10.0 (stub)';

function run({ env = {}, driftExit = null, fakeGit = true, quiet = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-drift-test-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const scratch = path.join(dir, 'tmp');   // the script's os.tmpdir(), so only its own leftovers show
  fs.mkdirSync(scratch);
  const full = { ...process.env, KIT_DRIFT_ENFORCE: '', TMPDIR: scratch };
  if (fakeGit) {
    const fake = path.join(bin, 'git');
    // git --version must still work; a clone makes the destination (the last argument) with or without drift.mjs.
    const drift = driftExit === null ? '' :
      quiet ? `printf "process.exit(%s)\\n" "$KIT_STUB_EXIT" > "\${dest}/scripts/drift.mjs"` :
      `printf "console.log(%s);process.exit(%s)\\n" "'$KIT_STUB_LINE'" "$KIT_STUB_EXIT" > "\${dest}/scripts/drift.mjs"`;
    fs.writeFileSync(fake, `#!/bin/bash\n[ "$1" = clone ] || exit 0\ndest="\${@: -1}"\nmkdir -p "$dest/scripts"\n${drift}\n`, { mode: 0o755 });
    Object.assign(full, { PATH: bin + path.delimiter + process.env.PATH, KIT_STUB_LINE: LINE.replace(/\t/g, '\\t'), KIT_STUB_EXIT: String(driftExit ?? 0) });
  }
  const r = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...full, ...env } });
  r.leftovers = fs.readdirSync(scratch).filter(f => f.startsWith('kit-drift-'));
  fs.rmSync(dir, { recursive: true, force: true });
  return r;
}

test('an unreachable kit prints unavailable and passes', () => {
  const r = run({ env: { KIT_DRIFT_URL: '/nonexistent/appliance-ui', KIT_DRIFT_ENFORCE: '1' }, fakeGit: false });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^kit drift check unavailable: could not clone/);
});

test('a kit without drift.mjs prints unavailable and passes', () => {
  const r = run({ env: { KIT_DRIFT_ENFORCE: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /unavailable: scripts\/drift\.mjs is not on the kit's main yet/);
});

test('a clean line is printed and passes', () => {
  const r = run({ driftExit: 0 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(LINE), r.stdout);
});

test('a drift failure only warns by default', () => {
  const r = run({ driftExit: 1 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(LINE), r.stdout);
});

test('KIT_DRIFT_ENFORCE=1 turns a drift failure into a failure', () => {
  const r = run({ driftExit: 1, env: { KIT_DRIFT_ENFORCE: '1' } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(r.stdout.includes(LINE), r.stdout);
});

test('a drift that prints nothing is unavailable and passes, even when enforced', () => {
  const r = run({ driftExit: 0, quiet: true, env: { KIT_DRIFT_ENFORCE: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout.trim(), 'kit drift check unavailable: drift printed nothing');
});

test('a drift exit above 1 is unavailable even when enforced', () => {
  const r = run({ driftExit: 2, env: { KIT_DRIFT_ENFORCE: '1' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^kit drift check unavailable: drift\.mjs exited 2/);
});

test('git never prompts for credentials while cloning', () => {
  // The fake git records the variable it was started with.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-drift-env-'));
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  const seen = path.join(dir, 'seen');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/bash\n[ "$1" = clone ] || exit 0\necho "$GIT_TERMINAL_PROMPT" > "${seen}"\nexit 1\n`, { mode: 0o755 });
  spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, GIT_TERMINAL_PROMPT: '1' } });
  const value = fs.existsSync(seen) ? fs.readFileSync(seen, 'utf8').trim() : null;
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(value, '0');
});

test('no kit-drift temp directory is left behind, whichever way it ends', () => {
  const runs = [
    run({ env: { KIT_DRIFT_URL: '/nonexistent/appliance-ui' }, fakeGit: false }),   // clone fails
    run(),                                                                          // no drift.mjs
    run({ driftExit: 0 }), run({ driftExit: 1, env: { KIT_DRIFT_ENFORCE: '1' } }),  // stubbed drift
    run({ driftExit: 7 }),                                                          // bad drift exit
  ];
  for (const r of runs) assert.deepEqual(r.leftovers, [], r.stdout);
});
});

// ==== kit-phrases.test.cjs ====
_describe("kit-phrases.test.cjs", () => {
// A screen never re-types a platform phrase (appliance-ui DESIGN.md, Words): it reads the phrase from the vendored
// kit, /ui/needs.js. app.js used to type two of them by hand: the Assistant-not-answering sentence on Assistant
// status and the Inbox's nothing-waiting line. This keeps both out of app.js and checks the kit still offers them
// in the form app.js reads. tests/system-lists-ui.mjs checks the words the page shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.resolve(__dirname, '../app/public');
const js = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
const kit = require(path.join(pub, 'ui/needs.js'));

// The kit's empty line is not exported by name; renderList([]) with no `empty` option draws it.
const doc = { createElement: tag => ({ tagName: tag, className: '', textContent: '' }) };
const emptyLine = kit.renderList([], { doc });

test('the kit offers both phrases the way app.js reads them', () => {
  assert.equal(typeof kit.PHRASES.assistant_down, 'string');
  assert.ok(kit.PHRASES.assistant_down.length > 0);
  assert.doesNotMatch(kit.PHRASES.assistant_down, /[.{]/, 'app.js adds the full stop and fills no placeholder');
  assert.equal(typeof emptyLine.textContent, 'string');
  assert.ok(emptyLine.textContent.length > 0);
});

test('app.js types neither phrase by hand', () => {
  assert.ok(!js.includes(kit.PHRASES.assistant_down), `app.js re-types the kit's assistant_down phrase`);
  assert.ok(!js.includes(emptyLine.textContent), `app.js re-types the kit's empty line`);
  assert.ok(!js.includes(emptyLine.textContent.replace(/\.$/, '')), `app.js re-types the kit's empty line without its full stop`);
});

test('app.js reads both from the kit', () => {
  assert.match(js, /ApplianceNeeds\?\.PHRASES\?\.assistant_down/);
  assert.match(js, /ApplianceNeeds\?\.renderList\?\.\(\[\]\)/);
});

test('index.html loads the kit before app.js', () => {
  const kitAt = html.indexOf('<script src="/ui/needs.js"></script>');
  const appAt = html.indexOf('<script type="module" src="/app.js"></script>');
  assert.ok(kitAt > -1 && appAt > -1, 'both scripts are on the page');
  assert.ok(kitAt < appAt, '/ui/needs.js comes first');
});
});

// ==== button-kit.test.cjs ====
_describe("button-kit.test.cjs", () => {
// One button kit (plan E4): .btn-primary, .btn-outline, .btn-danger and .icon-btn. The old .btn / .btn primary /
// .btn danger / .iconbtn are gone from every page except Missions (#agents), which keeps its own until its redesign.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.resolve(__dirname, '../app/public');
const read = f => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
// The Missions view and the Agent World / specialist sections of ui.js are out of scope (owner: separate redesign).
function outsideMissions(file, src) {
  const cut = (s, a, b) => (a < 0 || b < 0 ? s : s.slice(0, a) + s.slice(b));
  if (file === 'index.html') return cut(src, src.indexOf('<section id="agents"'), src.indexOf('<section id="automationStudio"'));
  if (file === 'ui.js') for (const n of ['agent-specialists.js', 'agent-world-city.js']) { const a = src.indexOf(`// ==== ${n} ====`); src = cut(src, a, src.indexOf('\n// ==== ', a + 10)); }
  return src;
}
const OLD = /\b(?:class(?:Name)?\s*=\s*\\?["'`]|(?:el|h)\(\s*'[a-z]+'\s*,\s*')(?:[^"'`\n]*\s)?(btn|iconbtn)(?=[\s"'`\\])/g;

test('no page outside Missions uses the old .btn or .iconbtn classes', () => {
  const hits = [];
  for (const f of ['index.html', 'app.js', 'ui.js', 'work.js', 'components.js', 'home.js', 'improve.js', 'run-bodies.js', 'qr.js', 'spreadsheets.js']) {
    for (const m of outsideMissions(f, read(f)).matchAll(OLD)) hits.push(`${f}: ${m[0].slice(0, 60)}`);
  }
  assert.deepEqual(hits, []);
});

test('the stylesheet defines the kit once and styles .btn only inside Missions', () => {
  const css = read('app.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const stray = [];
  for (const m of css.matchAll(/([^{}]+)\{[^{}]*\}/g)) for (const s of m[1].split(',')) {
    if (/\.iconbtn\b/.test(s) || (/\.btn(?![\w-])/.test(s) && !/#agents|\.agent-/.test(s))) stray.push(s.trim());
  }
  assert.deepEqual(stray, [], 'old button selectors');
  for (const k of ['btn-primary', 'btn-outline', 'btn-danger', 'icon-btn']) assert.match(css, new RegExp(`\\.${k}\\b[^{]*\\{`), `.${k} is defined`);
});
});
