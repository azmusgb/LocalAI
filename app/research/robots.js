'use strict';

// robots.txt for research intake (pi-hub amendment A42 D3). parseRobots and isAllowed are pure; readRobots is one
// fetch through the research fetcher (the only network path) and answers one of three states that are never mixed:
//   { state: 'rules', rules, crawlDelay }      the file was read: ask isAllowed
//   { state: 'none' }                          the host has no robots.txt (404): everything is allowed
//   { state: 'unreadable', reason, code }      it failed, timed out or is not robots.txt text: nothing is allowed
// Nothing is cached here; the caller decides how long an answer is good for.
//
// Matching follows RFC 9309: the group for our product token (compared without case; a version after "/" on the
// User-agent line is not part of the token) is used, else the group for *;
// the longest matching rule decides and Allow wins a tie; * matches any run of characters and a final $ anchors the end.
// Matching is done with indexOf, not a regular expression built from the file, which comes from the internet.

const { USER_AGENT } = require('./fetcher');

const TOKEN = USER_AGENT.split('/')[0];
const MAX_CHARS = 512000; // the part of the file that is read, as crawlers do (RFC 9309 asks for at least 500 KiB)
const FIELD = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]*:(.*)$/;
const CORE = new Set(['user-agent', 'allow', 'disallow', 'crawl-delay', 'sitemap']);
const ACCESS = new Set(['user-agent', 'allow', 'disallow']);
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
// An escape as written, or one character that a URL does not carry as itself: anything but the unreserved characters
// and the reserved ones that have a meaning in a path or query (which stay as written, and stay distinct from their
// escapes: "/a%2Fb" is not "/a/b"). * and $ are among those kept, so a rule's wildcard and end anchor are untouched.
const ESCAPE_OR_RAW = /%[0-9a-fA-F]{2}|[^A-Za-z0-9\-._~/?#[\]@!$&'()*+,;=:%]/gu;

// A rule and a path written one way before they are compared (RFC 9309 2.2.2): what a URL would escape is escaped
// (non-ASCII as its UTF-8 bytes, and space, ", <, >, {, } and the like), escapes are upper case, and an escaped
// unreserved character is the character. So "/caf\u00E9" matches "/caf%C3%A9", "/a b" matches "/a%20b", and "%7Euser" is "~user".
function normalise(path) {
  return String(path).replace(ESCAPE_OR_RAW, found => {
    if (found.length === 3 && found[0] === '%') {
      const ch = String.fromCharCode(parseInt(found.slice(1), 16));
      return UNRESERVED.test(ch) ? ch : found.toUpperCase();
    }
    let out = '';
    for (const byte of Buffer.from(found, 'utf8')) out += '%' + byte.toString(16).toUpperCase().padStart(2, '0');
    return out;
  });
}

// The file as groups, or null when there is no text to parse (which isAllowed reads as "not allowed"). Never throws:
// text that is not robots.txt gives no groups and counts that say so. `lines` are the lines that are neither blank nor
// a comment, `fields` those shaped "name: value", `known` those whose name is one robots.txt defines, `access` the
// User-agent, Allow and Disallow lines.
function parseRobots(text) {
  if (typeof text !== 'string') return null;
  const rules = { groups: [], lines: 0, fields: 0, known: 0, access: 0 };
  let s = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text;
  if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
  let group = null, open = false; // open: the last line was a User-agent line, so the next one joins the same group
  for (const raw of s.split(/\r\n|\r|\n/)) {
    const hash = raw.indexOf('#');
    const line = (hash < 0 ? raw : raw.slice(0, hash)).trim();
    if (!line) continue;
    rules.lines++;
    const m = FIELD.exec(line);
    if (!m) continue;
    rules.fields++;
    const name = m[1].toLowerCase(), value = m[2].trim();
    if (CORE.has(name)) rules.known++;
    if (ACCESS.has(name)) rules.access++;
    if (name === 'user-agent') {
      if (!open) { group = { agents: [], rules: [], crawlDelay: null }; rules.groups.push(group); open = true; }
      // The product token only: "LocalAI-feed-reader/1" names the same crawler as "LocalAI-feed-reader".
      const agent = value.split('/')[0].trim().toLowerCase();
      if (agent) group.agents.push(agent);
    } else if (name === 'allow' || name === 'disallow') {
      open = false;
      // An empty value restricts nothing, and a pattern is a path: one that starts with neither / nor * is ignored.
      if (group && (value[0] === '/' || value[0] === '*')) group.rules.push({ allow: name === 'allow', pattern: normalise(value) });
    } else if (name === 'crawl-delay') {
      open = false;
      const seconds = /^\d{1,6}(?:\.\d{1,3})?$/.test(value) ? Number(value) : NaN;
      if (group && Number.isFinite(seconds) && (group.crawlDelay === null || seconds > group.crawlDelay)) group.crawlDelay = seconds;
    }
  }
  return rules;
}

// The groups that apply to this user agent: every group naming its product token, else every group naming *.
function groupsFor(rules, userAgentToken) {
  const groups = rules && Array.isArray(rules.groups) ? rules.groups : [];
  const token = String(userAgentToken || '').toLowerCase();
  const own = token ? groups.filter(g => g.agents.includes(token)) : [];
  return own.length ? own : groups.filter(g => g.agents.includes('*'));
}

// Does `pattern` match the start of `path`? Segments between * are found left to right; with a final $ the last one
// must end the path.
function matches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0])) return false;
  let at = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i];
    if (anchored && i === parts.length - 1) return path.length - part.length >= at && path.endsWith(part);
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return !anchored || at === path.length;
}

// May this user agent fetch this path? Only a rules object from parseRobots can say yes: with anything else (null,
// undefined, a readRobots answer passed by mistake) the answer is false, so a missing or unread robots.txt can never
// read as "allowed" here. A host with no robots.txt is the caller's own explicit case (readRobots' `none`).
function isAllowed(rules, userAgentToken, pathWithQuery) {
  if (!rules || typeof rules !== 'object' || !Array.isArray(rules.groups)) return false;
  let path = typeof pathWithQuery === 'string' ? pathWithQuery : '';
  if (path[0] !== '/') path = '/' + path;
  path = normalise(path);
  let best = -1, allow = true;
  for (const group of groupsFor(rules, userAgentToken)) {
    for (const rule of group.rules) {
      const length = rule.pattern.length;
      if (length < best || (length === best && !rule.allow)) continue;
      if (matches(rule.pattern, path)) { best = length; allow = rule.allow; }
    }
  }
  return allow;
}

// Seconds between requests asked of this user agent (the largest, when its group is written more than once), or null.
function crawlDelayFor(rules, userAgentToken) {
  let delay = null;
  for (const group of groupsFor(rules, userAgentToken)) if (group.crawlDelay !== null && (delay === null || group.crawlDelay > delay)) delay = group.crawlDelay;
  return delay;
}

const unreadable = (reason, code) => ({ state: 'unreadable', reason, code });

// Is this text a robots.txt? An empty file, or one with only comments, is (it restricts nothing). A file with content
// must have at least one robots.txt line, and most of its lines must be "name: value" lines; and a file with no
// User-agent, Allow or Disallow line may not have any line that is not "name: value" (a Sitemap line above an error
// message is not a robots.txt). Markup and binary are not.
function recognisable(text, rules) {
  if (text.indexOf('\u0000') >= 0 || text.indexOf('\uFFFD') >= 0) return false;
  if (/^\uFEFF?\s*</.test(text)) return false;
  if (!rules.lines) return true;
  if (!rules.access && rules.fields < rules.lines) return false;
  return rules.known > 0 && rules.fields * 2 >= rules.lines;
}

// Reads https://<host>/robots.txt with the fetcher's 'robots' kind, under the same network rules as any other fetch.
// Never rejects. Only a 404 means "no robots.txt"; every other failure is unreadable, which the caller must treat as
// "do not fetch", never as allowed.
async function readRobots(fetcher, host, { userAgentToken = TOKEN, timeoutMs } = {}) {
  if (!fetcher || typeof fetcher.fetchText !== 'function') throw new TypeError('fetcher is required');
  if (typeof host !== 'string' || !host) return unreadable('no host to read robots.txt from', 'bad_url');
  let result;
  try { result = await fetcher.fetchText(`https://${host}/robots.txt`, { kind: 'robots', allowHosts: [host], timeoutMs }); }
  catch { return unreadable('robots.txt could not be fetched', 'internal'); }
  if (!result || typeof result !== 'object') return unreadable('robots.txt could not be fetched', 'internal');
  if (!result.ok) {
    if (result.code === 'http_status' && result.status === 404) return { state: 'none' };
    return unreadable(String(result.reason || 'robots.txt could not be fetched'), String(result.code || 'fetch_failed'));
  }
  if (result.status !== 200 || typeof result.body !== 'string') return unreadable('robots.txt came back without a body', 'no_body');
  const rules = parseRobots(result.body);
  if (!recognisable(result.body, rules)) return unreadable('the answer is not robots.txt text', 'robots_unparsable');
  return { state: 'rules', rules, crawlDelay: crawlDelayFor(rules, userAgentToken) };
}

module.exports = { parseRobots, isAllowed, crawlDelayFor, readRobots, TOKEN };
