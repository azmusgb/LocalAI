'use strict';

// One bounded HTTPS GET for research intake. Every hop (the first URL and each redirect) is checked by the guard,
// its host is resolved and vetted, and the connection is pinned to the vetted address so a second DNS answer cannot
// swap it. https only, port 443, at most a few redirects, capped body, one timeout for the whole call, no cookies
// and no credentials. fetchText never rejects: a failure is { ok: false, reason, code }.
//
// The caller names what it is fetching with `kind` (pi-hub amendment A42 D1 and D3): 'feed' (the default), 'page' (the
// page a feed entry links to) or 'robots' (a host's robots.txt). The kind decides the media types that are accepted
// and nothing else: every rule above holds for all three. For 'page' and 'robots' a refused status is on the failure
// as `status`, so a robots.txt that is not there (404) can be told from one that could not be read.
//
// `checkHop(url)` is the caller's say on a redirect: it is asked about every redirect target, after the guard has
// accepted it and before anything is resolved or sent, and only the answer `true` lets the hop go ahead. An answer
// { code, reason } is the failure; anything else, or a throw, is `hop_refused`. The first URL is the caller's own and
// is not asked about. Page fetches use it to apply robots.txt to where a redirect leads (A42 D3).

const https = require('node:https');
const { GuardError, checkUrl, vetHost } = require('./net-guard');

const USER_AGENT = 'LocalAI-feed-reader/1';
const KINDS = {
  feed: { types: ['application/atom+xml', 'application/rss+xml', 'application/xml', 'text/xml'], wrong: 'not an Atom or RSS content type' },
  page: { types: ['text/html'], wrong: 'not an HTML content type' },
  robots: { types: ['text/plain'], wrong: 'not a plain text content type' },
};
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

class FetchError extends Error {
  constructor(code, message, status) {
    super(message || code);
    this.name = 'FetchError';
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

const fail = (code, reason) => ({ ok: false, reason, code });
const header = (res, name) => {
  const v = res.headers && res.headers[name];
  return Array.isArray(v) ? v[0] : (typeof v === 'string' ? v : '');
};

function createFetcher({ lookup, transport = https.request } = {}) {
  const vetOptions = lookup ? { lookup } : undefined;

  // One request pinned to the vetted addresses `pinned` (a non-empty list); resolves { redirect } or a final result, rejects with FetchError or a network error.
  function request(url, pinned, headers, maxBytes, kind, track) {
    return new Promise((resolve, reject) => {
      const pin = (_host, options, cb) => {
        if (typeof options === 'function') { cb = options; options = {}; }
        if (options && options.all) return cb(null, pinned.map(({ address, family }) => ({ address, family })));
        return cb(null, pinned[0].address, pinned[0].family);
      };
      const options = { method: 'GET', host: url.hostname, servername: url.hostname, port: 443, path: url.pathname + url.search,
        lookup: pin, agent: false, headers };
      const req = transport(options, res => {
        const status = res.statusCode;
        res.on('error', reject);
        if (REDIRECTS.has(status)) {
          // Close this connection now: a redirect body is never read, and a drained socket would outlive the call.
          req.destroy();
          if (!header(res, 'location')) return reject(new GuardError('bad_url', 'redirect without a Location'));
          return resolve({ redirect: header(res, 'location') });
        }
        if (status === 304) { req.destroy(); return resolve({ notModified: true }); }
        if (status !== 200) { req.destroy(); return reject(new FetchError('http_status', `server answered ${status}`, status)); }
        const encoding = header(res, 'content-encoding').trim().toLowerCase();
        if (encoding && encoding !== 'identity') { req.destroy(); return reject(new FetchError('bad_content_type', `unexpected content-encoding: ${encoding}`)); }
        const type = header(res, 'content-type').split(';')[0].trim().toLowerCase();
        if (!kind.types.includes(type)) { req.destroy(); return reject(new FetchError('bad_content_type', kind.wrong)); }
        const declared = Number(header(res, 'content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) { req.destroy(); return reject(new FetchError('too_large', 'response is larger than the limit')); }
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxBytes) { req.destroy(); return reject(new FetchError('too_large', 'response is larger than the limit')); }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({
          body: Buffer.concat(chunks).toString('utf8'), bytes, etag: header(res, 'etag'), lastModified: header(res, 'last-modified'),
        }));
      });
      track(req);
      req.on('error', reject);
      req.end();
    });
  }

  async function run(startUrl, o, kind, state) {
    const { allowHosts, etag, lastModified, checkHop } = o;
    const maxBytes = Number.isFinite(o.maxBytes) && o.maxBytes > 0 ? o.maxBytes : 2097152;
    const maxRedirects = Number.isFinite(o.maxRedirects) || o.maxRedirects === Infinity ? Math.min(3, Math.max(0, Math.trunc(o.maxRedirects))) : 3;
    let target = startUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const url = checkUrl(target, { allowHosts });
      if (hop > 0 && checkHop) {
        let verdict;
        try { verdict = await checkHop(new URL(url.href)); } catch { verdict = null; }
        if (state.finished) return null;
        if (verdict !== true) {
          const named = !!verdict && typeof verdict === 'object' && typeof verdict.code === 'string' && verdict.code !== '';
          throw new FetchError(named ? verdict.code : 'hop_refused', named && typeof verdict.reason === 'string' && verdict.reason ? verdict.reason : 'the redirect target was refused');
        }
      }
      const vetted = await vetHost(url.hostname, vetOptions);
      if (state.finished) return null;
      const headers = { 'Accept-Encoding': 'identity', 'User-Agent': USER_AGENT, Accept: kind.types.join(', ') };
      if (hop === 0 && etag) headers['If-None-Match'] = etag;
      if (hop === 0 && lastModified) headers['If-Modified-Since'] = lastModified;
      const r = await request(url, vetted, headers, maxBytes, kind, req => { state.req = req; });
      if (r.notModified) return { ok: true, status: 304, notModified: true, finalUrl: url.href };
      if (r.redirect === undefined) {
        return { ok: true, status: 200, body: r.body, etag: r.etag, lastModified: r.lastModified, finalUrl: url.href, bytes: r.bytes };
      }
      try { target = new URL(r.redirect, url.href).href; } catch { throw new GuardError('bad_url', 'redirect to an invalid URL'); }
    }
    throw new FetchError('too_many_redirects', 'too many redirects');
  }

  function fetchText(url, o = {}) {
    const timeoutMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 20000;
    const kindName = o.kind === undefined ? 'feed' : o.kind;
    // A kind this fetcher does not know is refused before anything is resolved or sent; it never falls back to another kind's types.
    if (typeof kindName !== 'string' || !Object.hasOwn(KINDS, kindName)) return Promise.resolve(fail('bad_kind', 'unknown fetch kind'));
    const kind = KINDS[kindName];
    if (o.checkHop !== undefined && typeof o.checkHop !== 'function') return Promise.resolve(fail('bad_option', 'checkHop must be a function'));
    return new Promise(resolve => {
      const state = { finished: false, req: null };
      let timer = null;
      const finish = result => {
        if (state.finished) return;
        state.finished = true;
        clearTimeout(timer);
        if (state.req && typeof state.req.destroy === 'function') state.req.destroy();
        resolve(result);
      };
      timer = setTimeout(() => finish(fail('timeout', `no complete answer within ${timeoutMs} ms`)), timeoutMs);
      run(url, o, kind, state).then(result => { if (result) finish(result); }, err => {
        const known = err instanceof GuardError || err instanceof FetchError;
        const failure = fail(known ? err.code : 'network', known ? err.message : `request failed: ${err && err.message ? err.message : 'unknown error'}`);
        // The feed kind's failure is unchanged; the two new kinds also say which status was refused.
        if (kindName !== 'feed' && err instanceof FetchError && err.status !== undefined) failure.status = err.status;
        finish(failure);
      });
    });
  }

  return { fetchText };
}

module.exports = { createFetcher, USER_AGENT };
