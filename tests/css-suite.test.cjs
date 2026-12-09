'use strict';
const { describe: _describe } = require('node:test');

// ==== css-review.test.cjs ====
_describe("css-review.test.cjs", () => {
// CSS review, 4 Nov 2026: what app.css and ui.js must keep. hidden always hides, focus is the app's one ring, every
// disclosure shows whether it is open, Home's clear button is a 44 px target, smooth scrolling honours reduced motion,
// and the phone keeps room for the tab bar once, not twice.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pub = path.join(__dirname, '..', 'app', 'public');
const css = fs.readFileSync(path.join(pub, 'app.css'), 'utf8');
const ui = fs.readFileSync(path.join(pub, 'ui.js'), 'utf8');
const rule = (sel) => {
  const i = css.indexOf(`${sel}{`);
  return i < 0 ? '' : css.slice(i, css.indexOf('}', i) + 1);
};

test('[hidden] always hides, whatever display a class sets (Missions › specialists, the Systems list)', () => {
  assert.match(css, /(^|[}\s])\[hidden\]\{display:none!important\}/m);
});

test('focus is the app ring, not the 28% glow or a fill a shade off the menu', () => {
  // Both rules sit in cleaned sections (Home in L9, Agent World's menu in L9's remainder), so they write the same ring
  // with the kit's name: a 2px accent-text outline.
  assert.match(rule('.home-context__clear:focus-visible'), /outline:2px solid var\(--ui-accent-text\)/);
  assert.match(css, /\.aw-menu button:focus-visible\{[^}]*outline:2px solid var\(--ui-accent-text\)/);
  assert.doesNotMatch(css, /\.aw-menu button:is\(:hover,:focus-visible\)\{[^}]*outline:none/);
});

test('every disclosure that drops the browser triangle draws its own open and closed chevron', () => {
  for (const sel of ['.img-advanced summary', '.inbox-resolved>summary', '.whatsnew-release summary', '.secure-setup>summary',
    '.aw-worker__out summary', '.aw-results__dev summary']) {
    const chevron = css.match(/:is\(([^)]*)\)::after\{content:"";[^}]*border-right:2px solid currentColor/);
    assert.ok(chevron && chevron[1].split(',').includes(sel), `${sel} has a chevron`);
  }
  assert.match(rule('.img-advanced summary'), /min-height:var\(--ui-target\)/);  // the kit's 44 px touch target
});

test("Home's context clear button is a 44 px target", () => {
  assert.match(rule('.home-context__clear'), /min-width:var\(--ui-target\);min-height:var\(--ui-target\)/);
});

test('smooth scrolling asks prefers-reduced-motion first', () => {
  assert.doesNotMatch(ui, /behavior:\s*'smooth'/);
});

test("the phone reserves the tab bar's height once (main), not again on body", () => {
  // Phone navigation adapts via --shell-nav on main rather than duplicating padding on body (#689).
  assert.doesNotMatch(css, /body\{padding-bottom: ?calc\((var\(--mobile-nav-height\)|78px)/);
  assert.match(css, /body\.ux-v3 main\{padding:0 max\(var\(--ui-s-3\),env\(safe-area-inset-right\)\) var\(--shell-nav,env\(safe-area-inset-bottom\)\) max\(var\(--ui-s-3\),env\(safe-area-inset-left\)\)\}/);
});
});

// ==== css-structure.test.cjs ====
_describe("css-structure.test.cjs", () => {
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Browsers close an unterminated block at end of file, so a missing `}` renders fine until someone appends a rule,
// which then silently lands inside the open @media block.
test('every stylesheet closes all of its blocks', () => {
  const dir = path.join(__dirname, '..', 'app', 'public');
  for (const name of fs.readdirSync(dir).filter(f => f.endsWith('.css'))) {
    const css = fs.readFileSync(path.join(dir, name), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
    let depth = 0;
    for (const ch of css) {
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; assert.ok(depth >= 0, `${name}: a } closes nothing`); }
    }
    assert.equal(depth, 0, `${name}: ${depth} block(s) left open at end of file`);
  }
});

// A merge that keeps only one side of an app.css conflict drops rules without breaking anything a behaviour test
// sees (the run view's --run-vvh backdrop rule went that way once). So every class the newest markup creates must be
// styled somewhere: the shared components, the run bodies, Home, Work and the run view (ui.js's execution runtime).
// A class built by concatenation ('run-card__preview--'+type, `chat-turn--${kind}`) counts if any rule starts with that prefix.
const PUBLIC = path.join(__dirname, '..', 'app', 'public');
const SOURCES = {
  'components.js': src => src,
  'run-bodies.js': src => src,
  'home.js': src => src,
  'work.js': src => src,
  'ui.js': src => { const a = src.indexOf('// ==== execution-runtime.js'), b = src.indexOf('// ===== Long lists', a); assert.ok(a >= 0 && b > a, 'ui.js: the execution-runtime section moved; update this test'); return src.slice(a, b); }
};
// Hooks for scripts and tests, not for styling.
const UNSTYLED = new Set(['ask-sheet__cancel', 'chat-body__retry', 'home-sheet__done']);
const HOLE = '\u0000', LIT = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
// The classes a piece of JS creates: className = …, cls = …, class="…", h('tag', '…'), classList.add/toggle('…'). In a className
// expression, a class literal starts it or is a ternary branch ('a' + (x ? 'b' : 'c')); a literal glued to what follows
// ('badge--' + tone, `chat-turn--${kind}`) ends in a prefix, written 'badge--*'.
function classesIn(src) {
  const out = new Set();
  src = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const take = (text, glued = false) => {
    const toks = text.replace(/\$\{[^}]*\}/g, HOLE).split(/(\s+)/);
    toks.forEach((tok, i) => {
      if (!tok.trim() || tok.startsWith(HOLE)) return;
      const h = tok.indexOf(HOLE), name = h >= 0 ? tok.slice(0, h) + '*' : glued && i === toks.length - 1 ? tok + '*' : tok;
      if (/^[A-Za-z_][\w-]*\*?$/.test(name)) out.add(name);
    });
  };
  for (const m of src.matchAll(/\.className\s*=\s*([^;,\n]+)/g)) {
    const rhs = m[1];
    for (const l of rhs.matchAll(LIT)) {
      const before = rhs.slice(0, l.index).trimEnd(), after = rhs.slice(l.index + l[0].length).trimStart();
      if (before === '' || /[?:]$/.test(before) && !/[=!]==?$/.test(before)) take(l[2], after.startsWith('+'));
    }
  }
  for (const m of src.matchAll(/\bcls\s*=\s*(`(?:[^`$]|\$\{(?:[^{}]|\{[^{}]*\})*\})*`|'[^']*')/g)) take(m[1].slice(1, -1)); // const cls = `chat-turn chat-turn--${who}`
  for (const m of src.matchAll(/\bclass="([^"]*)"/g)) take(m[1]);
  for (const m of src.matchAll(/\bh\(\s*'[\w-]+'\s*,\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) take(m[2]);
  for (const m of src.matchAll(/classList\.(?:add|toggle)\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) take(m[2]);
  return out;
}
const styled = (defined, c) => c.endsWith('*') ? defined.some(d => d.startsWith(c.slice(0, -1))) : defined.includes(c);
// The kit's components.css styles its own ui-* classes (appliance-ui, synced); a class either file styles counts.
const definedClasses = () => [...new Set(['app.css', 'ui/components.css'].flatMap(f => [...fs.readFileSync(path.join(PUBLIC, f), 'utf8').matchAll(/\.([A-Za-z_][\w-]*)/g)].map(m => m[1])))];
test('every class the new markup creates has a rule in app.css', () => {
  const defined = definedClasses(), missing = [];
  for (const [file, part] of Object.entries(SOURCES)) {
    const used = classesIn(part(fs.readFileSync(path.join(PUBLIC, file), 'utf8')));
    assert.ok(used.size > 3, `${file}: found almost no classes; the matcher no longer fits this file`);
    for (const c of used) if (!UNSTYLED.has(c) && !styled(defined, c)) missing.push(`${file}: ${c}`);
  }
  assert.deepEqual(missing, [], `classes with no rule in app.css:\n${missing.join('\n')}`);
});
// The guard must actually catch a dropped rule, in each file it reads.
test('the class guard fails when a rule a file needs is missing', () => {
  const defined = definedClasses();
  for (const [file, part] of Object.entries(SOURCES)) {
    const used = [...classesIn(part(fs.readFileSync(path.join(PUBLIC, file), 'utf8')))].filter(c => !UNSTYLED.has(c) && !c.endsWith('*'));
    const victim = used.find(c => !['muted', 'btn-primary', 'btn-outline', 'card'].includes(c)) || used[0];
    assert.equal(styled(defined.filter(d => d !== victim), victim), false, `${file}: dropping .${victim} went unnoticed`);
  }
  assert.deepEqual([...classesIn("a.className = `chat-turn chat-turn--${who}`; b.className = x === 'Error' ? 'status-error' : 'muted'; d.className='ask-sheet ask-sheet--'+(o.tone||'default'); h('div', 'chat-body'); s.classList.add('run-body-image'); c.innerHTML = '<div class=\"work-group\">'; // h('div', 'cls')")].sort(),
    ['ask-sheet', 'ask-sheet--*', 'chat-body', 'chat-turn', 'chat-turn--*', 'muted', 'run-body-image', 'status-error', 'work-group'].sort());
  // the two load-bearing run-view rules, by name
  const css = fs.readFileSync(path.join(PUBLIC, 'app.css'), 'utf8');
  assert.match(css, /--run-vvh/, 'the run view backdrop sizes to the visual viewport (--run-vvh)');
  assert.match(css, /\.run-drawer\b/, '.run-drawer has rules');
});

// The design-system section owns how titles, cards, buttons and fields look. Older layers that prefix their
// selectors with body.ux-v3 out-rank it, so any paint they set there wins and the page shows two designs at once.
test('the old navigation layer does not repaint what the design system owns', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'app', 'public', 'app.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const owned = /^(h1|h2|\.sub|\.card|\.item-card|\.btn|\.btn\.primary|input|textarea|select)(:hover|:focus)?$/;
  const paint = /^(color|background|background-color|border-color|border-radius|font-size|font|letter-spacing|line-height|outline)$/;
  const found = [];
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sels = m[1].split(',').map(s => s.trim()).filter(s => s.startsWith('body.ux-v3 ') && owned.test(s.slice('body.ux-v3 '.length)));
    if (!sels.length) continue;
    const props = m[2].split(';').map(d => d.split(':')[0].trim()).filter(p => paint.test(p));
    if (props.length) found.push(`${sels.join(',')} { ${props.join(', ')} }`);
  }
  assert.deepEqual(found, []);
});
});

// ==== css-unused.test.cjs ====
_describe("css-unused.test.cjs", () => {
// Dead CSS guard: every class and id that app.css styles must be referenced somewhere in app/public's markup or
// scripts, so rules for removed markup don't pile up again. Needs no npm packages.
//
// A name counts as referenced when it appears as a whole word in any .html or .js file in app/public (class="…",
// id="…", getElementById('…'), querySelector('.…'), classList.add('…'), className = `… ${x}`, h('div', '…') all
// contain it literally), or when the scripts build it from a literal prefix: 'badge--' + tone or `chat-turn--${kind}`
// makes every badge--… and chat-turn--… name referenced.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'app', 'public');

// Names no file in app/public spells out or builds from a literal prefix. Each says where it comes from.
const ALLOWLIST = new Map([
  // Service states come from the server as data: '.state.' + s.status, 'dot ' + s.status.
  ['HEALTHY', 'service status from /api/status'],
  ['DEGRADED', 'service status from /api/status'],
  ['DOWN', 'service status from /api/status'],
  ['OPTIONAL_OFFLINE', 'service status from /api/status'],
  // Integrations' live check: element.className = `ux-int-live ${String(state).toLowerCase()}` (ui.js).
  ['degraded', 'lower-cased integration state']
]);

function sources() {
  const out = [];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(html|js|mjs)$/.test(e.name)) out.push(fs.readFileSync(p, 'utf8'));
    }
  };
  walk(PUBLIC);
  return out.join('\n');
}

// The class and id names in app.css's selectors (not in declarations, so colours like #fff are not ids).
function selectorNames(css) {
  css = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  const names = new Map();
  for (const m of css.matchAll(/(^|[{};])([^{};]*)\{/g)) {
    const prelude = m[2].trim();
    if (!prelude || prelude.startsWith('@')) continue;
    for (const n of prelude.replace(/\[[^\]]*\]/g, '').matchAll(/([.#])(-?[A-Za-z_][\w-]*)/g)) names.set(n[1] + n[2], n[2]);
  }
  return names;
}

function unreferenced(css, src) {
  const words = new Set(src.match(/[A-Za-z_][\w-]*/g));
  const builtFrom = name => {
    for (let i = name.length - 1; i > 0; i--) {
      if (name[i] !== '-' && name[i] !== '_') continue;
      const prefix = name.slice(0, i + 1);
      if (['\'', '"', '`', '${'].some(end => src.includes(prefix + end))) return true;
    }
    return false;
  };
  return [...selectorNames(css)].filter(([, n]) => !words.has(n) && !ALLOWLIST.has(n) && !builtFrom(n)).map(([k]) => k).sort();
}

test('every class and id app.css styles is used in app/public', () => {
  const dead = unreferenced(fs.readFileSync(path.join(PUBLIC, 'app.css'), 'utf8'), sources());
  assert.deepEqual(dead, [], `app.css styles names nothing in app/public uses; delete their rules (or, for a name built at run time, add it to ALLOWLIST with its source):\n${dead.join('\n')}`);
});

test('the dead-CSS check sees literal, prefixed and allowlisted names', () => {
  const css = '.used{} .gone{} #alsoGone>.used{} .badge--good{} .chip:not(.x){} .HEALTHY{} @media(max-width:9px){.inner{color:#abc}}';
  const src = '<div class="used inner chip x"></div> el.className = "badge--" + tone;';
  assert.deepEqual(unreferenced(css, src), ['#alsoGone', '.gone']);
});
});
