#!/usr/bin/env node
// Dry run for pi-hub amendment A42 D7: for each feed, how many entries have too little text to read ("thin"), how
// many of those robots.txt lets us fetch, and how much text their pages hold. It stores nothing and reads no store:
// the only I/O is the research fetcher (the same network rules as intake) and what it prints.
//
//   node scripts/research-page-dry-run.mjs <feed-url> [<feed-url> ...] [--max-pages N] [--json]
//
// Per feed: one feed fetch, one robots.txt read per host, and at most N page fetches (default 5), each the link of a
// thin entry on the feed's own host that robots.txt allows. No link found inside a page is ever requested, and a
// redirect is followed only to a path robots.txt allows. Between page fetches to a host it waits the host's
// Crawl-delay, or 1 s when the host gives none. A Crawl-delay longer than 10 s is not waited out and not shortened:
// that host gets one page fetch in the whole run (A42 D3: a longer delay means one page per tick).
//
// A feed that could not be fetched and a robots.txt that could not be read are reported as that, never as zero.

import { pathToFileURL } from 'node:url';
import fetcherModule from '../app/research/fetcher.js';
import feedModule from '../app/research/feed.js';
import robotsModule from '../app/research/robots.js';
import pageTextModule from '../app/research/page-text.js';
import readerJobModule from '../app/research/reader-job.js';

const { createFetcher } = fetcherModule;
const { parseFeed, FeedError } = feedModule;
const { readRobots, isAllowed, TOKEN } = robotsModule;
const { pageText } = pageTextModule;
const { MIN_TEXT_CHARS } = readerJobModule;

export const DEFAULT_MAX_PAGES = 5;
export const MAX_WAIT_MS = 10000;
export const DEFAULT_WAIT_MS = 1000;

const realSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function lengthsOf(list) {
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => a - b), mid = sorted.length >> 1;
  return { min: sorted[0], median: sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2), max: sorted[sorted.length - 1] };
}

// One feed. Never rejects for a network or feed failure: those are states in the report. Every number that was not
// measured is null, not 0. `robotsByHost` (a Map) lets several feeds on one host share one robots.txt read, and
// `pagedHosts` (a Set) remembers which hosts have had a page fetch in this run.
export async function dryRunSource(feedUrl, { fetcher, maxPages = DEFAULT_MAX_PAGES, floor = MIN_TEXT_CHARS, sleep = realSleep, robotsByHost = new Map(), pagedHosts = new Set() } = {}) {
  if (!fetcher || typeof fetcher.fetchText !== 'function') throw new TypeError('fetcher is required');
  const limit = Number.isInteger(maxPages) && maxPages >= 0 ? maxPages : DEFAULT_MAX_PAGES;
  const report = {
    feedUrl: String(feedUrl), host: null, feed: { state: 'failed', code: 'bad_url', reason: 'not an https URL' },
    entries: null, thin: null, thinOtherHost: null, thinNoLink: null, thinSameHost: null,
    robots: { state: 'not_read' }, allowedByRobots: null, disallowedByRobots: null,
    pagesFetched: 0, pagesFailed: { count: 0, codes: {} }, redirectDisallowed: 0, lengths: null, wouldGain: null, floor,
    crawlDelaySeconds: null, waitBetweenPagesMs: null, onePageOnly: false, notFetchedForCrawlDelay: 0,
  };
  let host;
  try { const u = new URL(feedUrl); if (u.protocol !== 'https:') return report; host = u.hostname.toLowerCase(); } catch { return report; }
  report.host = host;
  const allowHosts = [host];

  let result;
  try { result = await fetcher.fetchText(report.feedUrl, { allowHosts }); } catch { result = null; }
  if (!result || typeof result !== 'object') { report.feed = { state: 'failed', code: 'internal', reason: 'the fetcher returned no result' }; return report; }
  if (!result.ok) { report.feed = { state: 'failed', code: String(result.code || 'fetch_failed'), reason: String(result.reason || 'fetch failed') }; return report; }
  if (typeof result.body !== 'string') { report.feed = { state: 'failed', code: 'no_body', reason: 'the feed came back without a body' }; return report; }
  let feed;
  try { feed = parseFeed(result.body, { baseUrl: result.finalUrl || report.feedUrl }); }
  catch (error) {
    if (!(error instanceof FeedError)) throw error;
    report.feed = { state: 'failed', code: 'not_a_feed', reason: 'not a feed' };
    return report;
  }
  report.feed = { state: 'ok' };
  report.entries = feed.entries.length;

  // Thin entries, split by where their link points. Only an https link on the feed's own host may be fetched (D1).
  const sameHost = [], seen = new Set();
  let thin = 0, otherHost = 0, noLink = 0;
  for (const entry of feed.entries) {
    if (String(entry.text || '').trim().length >= floor) continue;
    thin++;
    let link = null;
    try { link = entry.url ? new URL(entry.url) : null; } catch { link = null; }
    if (!link || link.protocol !== 'https:') { noLink++; continue; }
    if (link.hostname.toLowerCase() !== host || (link.port && link.port !== '443') || link.username || link.password) { otherHost++; continue; }
    if (!seen.has(link.href)) { seen.add(link.href); sameHost.push(link); }
  }
  Object.assign(report, { thin, thinOtherHost: otherHost, thinNoLink: noLink, thinSameHost: sameHost.length });
  if (!sameHost.length) return report; // nothing could be page-fetched, so robots.txt is not read

  let robots = robotsByHost.get(host);
  if (!robots) { robots = await readRobots(fetcher, host); robotsByHost.set(host, robots); }
  if (robots.state === 'unreadable') { report.robots = { state: 'unreadable', code: robots.code, reason: robots.reason }; return report; }
  report.robots = { state: robots.state };
  const allowed = robots.state === 'none' ? sameHost : sameHost.filter(link => isAllowed(robots.rules, TOKEN, link.pathname + link.search));
  report.allowedByRobots = allowed.length;
  report.disallowedByRobots = sameHost.length - allowed.length;

  const delay = robots.state === 'rules' ? robots.crawlDelay : null;
  const wanted = delay === null ? DEFAULT_WAIT_MS : Math.round(delay * 1000);
  report.crawlDelaySeconds = delay;
  // A delay we will not wait out is not shortened: the host gets one page in the whole run, or none if it had it.
  report.onePageOnly = wanted > MAX_WAIT_MS;
  report.waitBetweenPagesMs = report.onePageOnly ? null : wanted;
  const toFetch = allowed.slice(0, report.onePageOnly ? Math.min(limit, pagedHosts.has(host) ? 0 : 1) : limit);
  if (report.onePageOnly) report.notFetchedForCrawlDelay = Math.min(limit, allowed.length) - toFetch.length;

  // robots.txt speaks for where a redirect leads too: the fetcher asks before it requests a redirect target.
  const checkHop = robots.state === 'none' ? undefined
    : url => (isAllowed(robots.rules, TOKEN, url.pathname + url.search) ? true : { code: 'robots_disallowed', reason: 'robots.txt does not allow the redirect target' });

  const lengths = [];
  let first = true;
  for (const link of toFetch) {
    if (!first) await sleep(report.waitBetweenPagesMs);
    first = false;
    pagedHosts.add(host);
    let page;
    try { page = await fetcher.fetchText(link.href, { kind: 'page', allowHosts, checkHop }); } catch { page = null; }
    if (page && typeof page === 'object' && !page.ok && page.code === 'robots_disallowed') { report.redirectDisallowed++; continue; }
    if (!page || typeof page !== 'object' || !page.ok || typeof page.body !== 'string') {
      const code = page && typeof page === 'object' && !page.ok ? String(page.code || 'fetch_failed') : (page ? 'no_body' : 'internal');
      report.pagesFailed.count++;
      report.pagesFailed.codes[code] = (report.pagesFailed.codes[code] || 0) + 1;
      continue;
    }
    report.pagesFetched++;
    lengths.push(pageText(page.body).length);
  }
  report.lengths = lengthsOf(lengths);
  // With allowed pages that were all left unfetched for the crawl-delay, nothing was measured: that is not "0 gain".
  report.wouldGain = allowed.length && !toFetch.length && report.notFetchedForCrawlDelay ? null : lengths.filter(n => n >= floor).length;
  return report;
}

export async function dryRun(feedUrls, options = {}) {
  const robotsByHost = options.robotsByHost || new Map(), pagedHosts = options.pagedHosts || new Set();
  const sources = [];
  for (const url of feedUrls) sources.push(await dryRunSource(url, { ...options, robotsByHost, pagedHosts }));
  return { floor: options.floor ?? MIN_TEXT_CHARS, maxPages: Number.isInteger(options.maxPages) && options.maxPages >= 0 ? options.maxPages : DEFAULT_MAX_PAGES, userAgentToken: TOKEN, sources };
}

const shown = v => (v === null || v === undefined ? 'not measured' : String(v));

export function formatReport(run) {
  const out = [`Research page dry run (A42 D7): floor ${run.floor} characters, at most ${run.maxPages} page fetches per source, robots.txt read as "${run.userAgentToken}".`,
    `Between page fetches it waits the host's Crawl-delay, or ${DEFAULT_WAIT_MS / 1000} s when there is none; a host that asks for more than ${MAX_WAIT_MS / 1000} s gets one page fetch in the whole run. Nothing is stored.`];
  for (const s of run.sources) {
    out.push('', s.feedUrl);
    if (s.feed.state !== 'ok') { out.push(`  feed                FAILED (${s.feed.code}): ${s.feed.reason}`, '  nothing else was measured for this source'); continue; }
    const robots = s.robots.state === 'unreadable' ? `COULD NOT BE READ (${s.robots.code}): ${s.robots.reason}; no page was fetched`
      : s.robots.state === 'none' ? 'none (404): everything allowed'
        : s.robots.state === 'rules' ? 'read' : 'not read (no thin entry links to this host)';
    const failed = s.pagesFailed.count ? `${s.pagesFailed.count} (${Object.entries(s.pagesFailed.codes).map(([code, n]) => `${code} x${n}`).join(', ')})` : '0';
    const delay = s.crawlDelaySeconds === null ? 'none given'
      : `${s.crawlDelaySeconds} s${s.onePageOnly ? `: longer than ${MAX_WAIT_MS / 1000} s, so one page only for this host in this run (${s.notFetchedForCrawlDelay} allowed pages not fetched)` : ''}`;
    out.push(`  feed                ok`,
      `  entries             ${s.entries}`,
      `  thin (< ${s.floor})        ${s.thin}`,
      `    link on this host ${s.thinSameHost}`,
      `    link elsewhere    ${s.thinOtherHost} (never fetched)`,
      `    no https link     ${s.thinNoLink}`,
      `  robots.txt          ${robots}`,
      `  allowed by robots   ${shown(s.allowedByRobots)}`,
      `  crawl-delay         ${s.robots.state === 'rules' ? delay : 'not measured'}`,
      `  pages fetched       ${s.pagesFetched}`,
      `  pages failed        ${failed}`,
      `  redirected to a path robots.txt does not allow   ${s.redirectDisallowed} (not fetched)`,
      `  text length         ${s.lengths ? `min ${s.lengths.min}, median ${s.lengths.median}, max ${s.lengths.max}` : 'not measured'}`,
      `  would gain (>= ${s.floor}) ${s.wouldGain === null ? 'not measured' : `${s.wouldGain} of ${s.pagesFetched} fetched`}`);
  }
  return out.join('\n');
}

export function parseArgs(argv) {
  const urls = [];
  let maxPages = DEFAULT_MAX_PAGES, json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') json = true;
    else if (a === '--max-pages') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 50) return { error: '--max-pages needs a whole number from 0 to 50' };
      maxPages = n;
    } else if (a.startsWith('--')) return { error: `unknown option ${a}` };
    else urls.push(a);
  }
  if (!urls.length) return { error: 'give at least one feed URL' };
  return { urls, maxPages, json };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`${args.error}\nusage: node scripts/research-page-dry-run.mjs <feed-url> [<feed-url> ...] [--max-pages N] [--json]`);
    process.exit(2);
  }
  const run = await dryRun(args.urls, { fetcher: createFetcher(), maxPages: args.maxPages });
  console.log(args.json ? JSON.stringify(run, null, 2) : formatReport(run));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
