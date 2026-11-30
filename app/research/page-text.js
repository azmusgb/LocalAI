'use strict';

// HTML page to plain text for research intake (pi-hub amendment A42 D5). Pure: no I/O, and it never throws: anything
// that is not a string gives ''. The page comes from the internet, so like feed.js this is a tolerant scanner, not an
// HTML parser: positions are found with indexOf, every pass moves forward only, and a tag that never ends stops the
// pass instead of being searched for again. Input beyond 2 MiB (the fetcher's limit) is not read.
//
// Three steps: (1) elements that are never content go with everything inside them, and so do comments; (2) the
// largest <article> or <main> is taken if there is one, else the <body>; (3) feed.js's tag stripping, entity decoding
// and whitespace collapsing make the text. A dropped element that is never closed takes the rest of the page with it:
// losing text is the safe direction, showing a script is not.

const { decodeEntities, stripTags, noOpeners, collapse, BLOCK_TAGS } = require('./feed');

const MAX_CHARS = 2097152;
const DROP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'nav', 'header', 'footer', 'aside', 'form']);
// Their content is not markup: only their own closing tag ends them.
const RAW_CLOSE = { script: /<\/script(?![A-Za-z0-9])/gi, style: /<\/style(?![A-Za-z0-9])/gi };
const REGIONS = new Set(['article', 'main']);
const PAGE_BLOCK_TAGS = new Set([...BLOCK_TAGS, 'main', 'aside', 'nav', 'form', 'figure', 'figcaption', 'dl', 'dt', 'dd',
  'address', 'details', 'summary', 'caption', 'title', 'option', 'body', 'head']);
// The named references pages use most, beyond the five feed.js decodes. Anything else is left as written.
const NAMED = { nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', shy: '', zwnj: '', zwj: '', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D', laquo: '\u00AB', raquo: '\u00BB', bull: '\u2022', middot: '\u00B7',
  copy: '\u00A9', reg: '\u00AE', trade: '\u2122', deg: '\u00B0', times: '\u00D7', rarr: '\u2192', larr: '\u2190', euro: '\u20AC', pound: '\u00A3' };
const REFERENCE = /&(?:#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|([A-Za-z][A-Za-z0-9]{1,9}));/g;

const isLetter = c => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isNameChar = c => isLetter(c) || (c >= 48 && c <= 57) || c === 45 || c === 58; // letters, digits, - and :

// The tag that starts at `lt` (s[lt] is '<'), or null when it is text ("a < b"). gt is -1 when the tag never ends.
function readTag(s, lt) {
  let i = lt + 1;
  const close = s.charCodeAt(i) === 47;
  if (close) i++;
  if (!isLetter(s.charCodeAt(i))) return null;
  const start = i;
  while (i < s.length && isNameChar(s.charCodeAt(i))) i++;
  const gt = s.indexOf('>', i);
  return { name: s.slice(start, i).toLowerCase(), close, gt, selfClosing: gt > 0 && s.charCodeAt(gt - 1) === 47 };
}

// The index just after the closing tag of the element `name` whose content starts at `from`, or -1 when it is never
// closed. Elements of the same name inside it are counted, and script and style inside it are skipped whole, so a
// closing tag written inside a script does not end the element early.
function endOfElement(s, name, from) {
  if (RAW_CLOSE[name]) {
    const closer = RAW_CLOSE[name];
    closer.lastIndex = from;
    const m = closer.exec(s);
    if (!m) return -1;
    const gt = s.indexOf('>', m.index);
    return gt < 0 ? -1 : gt + 1;
  }
  let depth = 1, pos = from;
  for (;;) {
    const lt = s.indexOf('<', pos);
    if (lt < 0) return -1;
    if (s.startsWith('<!--', lt)) {
      const e = s.indexOf('-->', lt + 4);
      if (e < 0) return -1;
      pos = e + 3; continue;
    }
    const tag = readTag(s, lt);
    if (!tag) { pos = lt + 1; continue; }
    if (tag.gt < 0) return -1;
    pos = tag.gt + 1;
    if (!tag.close && RAW_CLOSE[tag.name]) {
      pos = endOfElement(s, tag.name, pos);
      if (pos < 0) return -1;
    } else if (tag.name === name) {
      if (tag.close) { if (--depth === 0) return pos; } else if (!(name === 'svg' && tag.selfClosing)) depth++;
    }
  }
}

// Step 1: the page without comments and without the DROP elements and what is inside them. Other tags stay as written.
function dropElements(s) {
  let out = '', pos = 0;
  for (;;) {
    const lt = s.indexOf('<', pos);
    if (lt < 0) return out + s.slice(pos);
    if (s.startsWith('<!--', lt)) {
      out += s.slice(pos, lt) + ' ';
      const e = s.indexOf('-->', lt + 4);
      if (e < 0) return out;
      pos = e + 3; continue;
    }
    const tag = readTag(s, lt);
    if (!tag) { out += s.slice(pos, lt + 1); pos = lt + 1; continue; }
    if (tag.gt < 0) return out + s.slice(pos, lt); // a tag that never ends: it and what follows are not text
    if (tag.close || !DROP.has(tag.name)) { out += s.slice(pos, tag.gt + 1); pos = tag.gt + 1; continue; }
    out += s.slice(pos, lt) + ' ';
    if (tag.name === 'svg' && tag.selfClosing) { pos = tag.gt + 1; continue; }
    const end = endOfElement(s, tag.name, tag.gt + 1);
    if (end < 0) return out;
    pos = end;
  }
}

function decodeReferences(s) {
  if (s.indexOf('&') < 0) return s;
  return s.replace(REFERENCE, (whole, name) => (name !== undefined && Object.hasOwn(NAMED, name) ? NAMED[name] : decodeEntities(whole)));
}

// Step 3. Entities are decoded once, as a browser would; what then looks like a tag is removed the way feed text's is,
// so no tag reaches stored text however the page escaped it.
const toText = html => collapse(noOpeners(decodeReferences(stripTags(html, PAGE_BLOCK_TAGS))));

// Step 2: the text of the largest outermost <article> or <main>; without one, of the <body>; without a <body> tag, of
// what follows </head>, else of everything.
function regionText(s) {
  let best = null, bodyAt = -1, headEnd = -1, pos = 0;
  for (;;) {
    const lt = s.indexOf('<', pos);
    if (lt < 0) break;
    const tag = readTag(s, lt);
    if (!tag) { pos = lt + 1; continue; }
    if (tag.gt < 0) break;
    pos = tag.gt + 1;
    if (tag.close) { if (tag.name === 'head' && headEnd < 0) headEnd = pos; continue; }
    if (tag.name === 'body' && bodyAt < 0) { bodyAt = pos; continue; }
    if (!REGIONS.has(tag.name)) continue;
    const end = endOfElement(s, tag.name, pos);
    const text = toText(end < 0 ? s.slice(pos) : s.slice(pos, end));
    if (best === null || text.length > best.length) best = text;
    if (end < 0) break;
    pos = end;
  }
  if (best !== null) return best;
  return toText(s.slice(bodyAt >= 0 ? bodyAt : Math.max(headEnd, 0)));
}

function pageText(html) {
  if (typeof html !== 'string' || !html) return '';
  return regionText(dropElements(html.length > MAX_CHARS ? html.slice(0, MAX_CHARS) : html));
}

module.exports = { pageText };
