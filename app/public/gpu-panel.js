// GPU now: the section on the Models page that says what holds the one shared GPU, whether an image could start, and
// what to do when it could not (docs/superpowers/specs/2026-12-06-gpu-resources-design.md, phases 1 and 2). It reads
// GET /api/gpu and changes nothing. The words are made by pure functions (tests/gpu-panel.test.cjs), and the one that
// explains a refusal is shared with the Images page (app.js), so both say the same thing.
// Rules: a field that is null or missing is "not known", never 0, none or idle; a reading that is old or could not be
// refreshed is shown as old, never as current; a redraw keeps focus and any open Details.
(function (root) {
  'use strict';
  const POLL_MS = 5000; // no faster than this while the Models page is showing
  const READ_MS = 8000; // one read gives up after this, so a hung request cannot hold the next ones back
  const OLD_MS = 15000; // a reading older than this (the page was hidden, or reads keep failing) is drawn as out of date
  const REFUSALS = ['GPU_BUSY', 'GPU_OWNERSHIP_UNCERTAIN', 'GPU_UNLOAD_FAILED'];

  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const list = v => (Array.isArray(v) ? v : []);
  const names = v => list(v).filter(n => typeof n === 'string' && n);
  const count = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  function join(items) {
    if (items.length < 3) return items.join(' and ');
    return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
  }
  // A clock time in the reader's own format, or null when the value is not a time: nothing is printed for a time that
  // could not be read.
  function clock(value, seconds = false) {
    const ms = typeof value === 'number' ? value : Date.parse(value || '');
    if (!Number.isFinite(ms)) return null;
    return new Date(ms).toLocaleTimeString([], seconds ? { hour: '2-digit', minute: '2-digit', second: '2-digit' } : { hour: '2-digit', minute: '2-digit' });
  }
  function keepAliveWords(value) {
    if (value === -1) return 'Keep-alive: models stay loaded until something unloads them';
    if (value === 0) return 'Keep-alive off: a model unloads after each answer';
    return typeof value === 'string' && value ? `Keep-alive ${value}` : null;
  }
  const gigabytes = bytes => (bytes / 2 ** 30).toFixed(1);

  const SOURCE_NAMES = { ollama: 'Ollama', comfy: 'ComfyUI' };
  // The sources (Ollama, ComfyUI) that could not be read, by their names. A source the answer does not mention is not
  // known to be fine.
  function unread(gpu) {
    return Object.keys(SOURCE_NAMES).filter(k => gpu?.sources?.[k]?.state !== 'ok');
  }
  const clientIdOnly = job => job?.ownership === 'client_id_only' || (job?.ownership === undefined && job?.recognisedBy === 'client_id');

  // Why an image was (or would be) refused, and the safe next step. One function for the Models page and the Images
  // page. `refusal` is { code, reason, until }; `gpu` is the /api/gpu answer when the caller has one (the Images page
  // does not, and gets the general wording). `retry` ends the next step: "press Refresh" here, "try again" there.
  // Returns null for anything that is not a GPU refusal, so the caller keeps the server's own words.
  function explainRefusal(refusal, gpu = null, { retry = 'try again' } = {}) {
    const code = refusal?.code;
    if (!REFUSALS.includes(code)) return null;
    const details = [refusal.reason, `Code: ${code}`].filter(Boolean);
    const out = (text, action) => ({ text, action, details });
    const down = gpu ? unread(gpu).map(k => SOURCE_NAMES[k]) : [];
    if (code === 'GPU_BUSY') {
      const active = names(gpu?.text?.active);
      if (active.length) return out(`Local AI is answering with ${join(active)}.`, 'Wait for the answer to finish.');
      if (list(gpu?.image?.unresolved).length) return out('ComfyUI is still working on an earlier Local AI image.', 'Wait for that image to finish.');
      if (gpu?.image?.active === true || gpu?.image?.reserved === true) return out('Local AI is already drawing an image.', 'Wait for that image to finish.');
      const q = gpu?.image?.comfy;
      if (q && count(q.running?.other) + count(q.pending?.other) > 0) return out('ComfyUI is working on another client\'s image job.', 'Wait for that job to finish.');
      return out('The GPU is busy with other work.', `Wait for it to finish, then ${retry}.`);
    }
    if (code === 'GPU_UNLOAD_FAILED') return out('Local AI couldn\'t check what Ollama has loaded.', `Check that Ollama is running, then ${retry}.`);
    // GPU_OWNERSHIP_UNCERTAIN: a model nobody can prove idle, or a source that could not be read.
    const resident = list(gpu?.text?.resident);
    const until = clock(refusal.until);
    if (down.length) return out(`Local AI couldn't read ${join(down)}, so it can't tell whether the GPU is free.`, `Check that ${join(down)} ${down.length === 1 ? 'is' : 'are'} running, then ${retry}.`);
    if (resident.length || until) {
      const keep = typeof gpu?.policy?.keepAlive === 'string' && gpu.policy.keepAlive ? ` (keep-alive ${gpu.policy.keepAlive})` : '';
      const many = resident.length > 1;
      const text = `${many ? 'Text models are' : 'A text model is'} still loaded, and Local AI can't tell whether another client is using ${many ? 'them' : 'it'}.`;
      const plan = until ? ` Ollama plans to unload ${many ? 'the last of them' : 'it'} at ${until}; another request before then moves that time.` : '';
      return out(text, `Wait for the model${many ? 's' : ''} to unload${keep}.${plan}`);
    }
    return out('Local AI can\'t confirm the GPU is free: a text model may still be loaded, or Ollama or ComfyUI couldn\'t be read.', `Look at what's using the GPU, then ${retry}.`);
  }

  // The one sentence and lamp. tone: 'ok' (confirmed), 'live' (running and fine), 'queued' (waiting, needs nothing),
  // 'unknown' (can't tell), or null for a known state that is neither fine nor wrong (a model that is only loaded):
  // the kit has no "information" colour, so that one is plain words with no lamp.
  function nowLine(gpu) {
    const down = unread(gpu).map(k => SOURCE_NAMES[k]);
    const cannotTell = detail => ({ tone: 'unknown', word: 'Can\'t tell', text: 'Can\'t tell what is using the GPU', detail });
    if (gpu.state === 'unknown' || down.length) return cannotTell(down.length ? `${join(down)} couldn't be read.` : 'A source couldn\'t be read.');
    const active = names(gpu.text?.active), resident = list(gpu.text?.resident), q = gpu.image?.comfy;
    switch (gpu.state) {
      case 'idle':
        // Idle is a claim about both sources: it needs the list and the queue, not only the word.
        if (!Array.isArray(gpu.text?.resident) || !q) return cannotTell('What is loaded or queued wasn\'t reported.');
        return { tone: 'ok', word: 'Idle', text: 'Nothing is using the GPU', detail: 'No model is loaded and ComfyUI\'s queue is empty. Another client can start at any moment.' };
      case 'text_active':
        return { tone: 'live', word: 'Answering', text: active.length ? `Local AI is answering with ${join(active)}` : 'Local AI is answering', detail: '' };
      case 'text_resident': {
        const loaded = names(resident.map(m => m?.name));
        if (!loaded.length) return cannotTell('The loaded models weren\'t named.');
        return { tone: null, word: '', text: `${join(loaded)} ${loaded.length === 1 ? 'is' : 'are'} loaded but not answering`, detail: 'Local AI isn\'t using it. Whether another client is can\'t be known.' };
      }
      case 'image_active':
        return { tone: 'live', word: 'Drawing', text: 'Local AI is drawing an image', detail: '' };
      case 'image_unresolved': {
        const jobs = list(gpu.image?.unresolved), running = jobs.some(j => j?.inQueue === 'running');
        const byClient = jobs.length > 0 && jobs.every(clientIdOnly);
        return {
          tone: running ? 'live' : 'queued', word: running ? 'Running' : 'Waiting',
          text: 'ComfyUI is still working on an earlier Local AI image',
          detail: byClient ? 'Matched by client id only: Local AI has no record of starting it (it restarted since).' : 'Local AI stopped waiting for it; ComfyUI did not stop.'
        };
      }
      case 'external_image': {
        const running = count(q?.running?.other) > 0;
        return { tone: running ? 'live' : 'queued', word: running ? 'Running' : 'Waiting', text: 'ComfyUI is working on another client\'s image job', detail: 'Local AI didn\'t start it and won\'t interrupt it.' };
      }
      default:
        return cannotTell('Local AI sent a state this page doesn\'t know.');
    }
  }

  // Everything the section says, as plain data. `gpu` is the last good answer (or null); `failure` the latest read's
  // error ({ message }) when it failed; `receivedAt` when `gpu` arrived; `now` the clock. No DOM here.
  function describe({ gpu = null, failure = null, receivedAt = null, now = Date.now() } = {}) {
    if (!gpu) {
      if (!failure) return { loading: true, notices: [] };
      return { failed: true, notices: [{ tone: 'bad', text: `Couldn't read the GPU status (${failure.message}). Press Refresh to try again.` }] };
    }
    const asOf = clock(gpu.as_of, true) || clock(receivedAt, true);
    const ageMs = (Number.isFinite(gpu.age_ms) ? gpu.age_ms : 0) + (Number.isFinite(receivedAt) ? Math.max(0, now - receivedAt) : 0);
    const old = !!failure || gpu.stale === true || ageMs > OLD_MS;
    const down = unread(gpu);
    const src = k => gpu.sources?.[k] || {};

    const notices = [];
    if (failure) notices.push({ tone: 'bad', text: `Couldn't read the GPU status (${failure.message}). ${asOf ? `This is the last reading, from ${asOf}` : 'This is the last reading'}, and may no longer be true. Press Refresh to try again.` });
    else if (old) notices.push({ tone: 'warn', text: `This reading is about ${Math.max(1, Math.round(ageMs / 1000))} s old${asOf ? ` (from ${asOf})` : ''} and may no longer be true.` });
    if (down.length) {
      const what = down.map(k => (k === 'ollama' ? 'what Ollama has loaded' : 'ComfyUI\'s queue'));
      notices.push({ tone: 'warn', text: `${join(down.map(k => SOURCE_NAMES[k]))} couldn't be read, so ${join(what)} ${down.length === 1 ? 'is' : 'are'} not known.` });
    }

    // The notice above already names a source that couldn't be read; the row does not repeat it.
    const now_ = { ...nowLine(gpu), ...(down.length ? { detail: '' } : {}) };
    // An old reading is said in the past, with its time, and never keeps a lamp that says "fine".
    const nowRow = old
      ? { tone: 'unknown', word: 'Out of date', text: asOf ? `At ${asOf}: ${now_.text}` : `Earlier: ${now_.text}`, detail: now_.detail }
      : now_;

    // Text models: what Local AI itself runs (always known) and what Ollama holds (known only when it could be read).
    const active = names(gpu.text?.active), resident = gpu.text?.resident;
    const text = { lines: [], details: [] };
    if (Array.isArray(resident)) {
      for (const m of resident) {
        const name = typeof m?.name === 'string' && m.name ? m.name : 'A model with no name';
        const answering = m?.heldByLocalAI === true || active.includes(m?.name);
        const at = clock(m?.expiresAt);
        text.lines.push(`${name}: ${answering ? 'answering now' : 'loaded, not answering'}${!answering && at ? `. Ollama plans to unload it at ${at}` : ''}`);
      }
      const listed = new Set(resident.map(m => m?.name));
      const unlisted = active.filter(n => !listed.has(n));
      if (unlisted.length) text.lines.push(`Local AI is answering with ${join(unlisted)}`);
      if (!text.lines.length) text.lines.push(count(gpu.text?.activeCount) > 0 ? 'Local AI is answering' : 'No model loaded');
    } else {
      if (active.length) text.lines.push(`Local AI is answering with ${join(active)}`);
      text.lines.push('Couldn\'t read what Ollama has loaded');
      if (src('ollama').error) text.details.push(String(src('ollama').error));
    }
    if (gpu.missions && count(gpu.missions.active) !== null && count(gpu.missions.waiting) !== null && gpu.missions.active + gpu.missions.waiting > 0) {
      text.lines.push(`Missions: ${gpu.missions.active} running, ${gpu.missions.waiting} waiting`);
    }

    // Images: ComfyUI's queue, Local AI's work apart from other clients'.
    const q = gpu.image?.comfy, jobs = list(gpu.image?.unresolved);
    const images = { lines: [], details: [] };
    if (gpu.image?.active === true) images.lines.push('Local AI is drawing an image now');
    if (count(gpu.image?.waiters) > 0) images.lines.push(`${plural(gpu.image.waiters, 'Local AI request is', 'Local AI requests are')} waiting for the GPU`);
    const split = c => (c && count(c.localAI) !== null && count(c.other) !== null ? `Local AI ${c.localAI}, other clients ${c.other}` : null);
    if (q && split(q.running) && split(q.pending)) {
      if (count(q.running.total) === 0 && count(q.pending.total) === 0) images.lines.push('Nothing is running or waiting in ComfyUI');
      else images.lines.push(`Running: ${split(q.running)}`, `Waiting: ${split(q.pending)}`);
    } else {
      images.lines.push('Couldn\'t read ComfyUI\'s queue');
      if (src('comfy').error) images.details.push(String(src('comfy').error));
    }
    if (jobs.length) {
      const byClient = jobs.filter(clientIdOnly).length;
      images.lines.push(`${plural(jobs.length, 'earlier Local AI image is', 'earlier Local AI images are')} still in ComfyUI${byClient ? ` (${byClient === jobs.length ? '' : `${byClient} `}matched by client id only)` : ''}`);
      for (const j of jobs) {
        const since = clock(j?.since);
        images.details.push([`Prompt ${j?.promptId || 'with no id'}`, j?.inQueue ? `${j.inQueue} in ComfyUI` : 'not seen in ComfyUI\'s queue', j?.runId ? `run ${j.runId}` : null, since ? `since ${since}` : null].filter(Boolean).join(' · '));
      }
    }

    // Could an image start: what admission would answer, restated. Missing means not known, never "yes".
    const w = gpu.wouldRefuseImage;
    let admission;
    if (w?.refuse === false) admission = { title: old ? 'An image could have started then' : 'An image can start now', lines: [], details: [] };
    else if (w?.refuse === true) {
      const why = explainRefusal(w, gpu, { retry: 'press Refresh' });
      admission = {
        title: old ? 'An image would have been refused then' : 'An image would be refused now',
        lines: why ? [why.text, why.action] : [],
        details: why ? why.details : [w.reason, w.code ? `Code: ${w.code}` : null].filter(Boolean)
      };
    } else admission = { title: 'Can\'t tell whether an image could start', lines: ['Press Refresh to read it again.'], details: [] };

    const policy = [keepAliveWords(gpu.policy?.keepAlive)];
    if (gpu.policy?.exclusive === true) policy.push('Exclusive GPU');
    else if (gpu.policy?.exclusive === false) policy.push('Shared GPU (other clients may use it)');
    const v = gpu.vram;
    if (v && Number.isFinite(v.totalBytes) && Number.isFinite(v.freeBytes) && v.totalBytes > 0) policy.push(`${gigabytes(v.freeBytes)} of ${gigabytes(v.totalBytes)} GB free (ComfyUI's figure)`);

    const sources = Object.keys(SOURCE_NAMES).map(k => {
      const s = src(k), at = clock(s.checked_at, true);
      return { name: SOURCE_NAMES[k], ok: s.state === 'ok', word: s.state === 'ok' ? 'ok' : 'couldn\'t be read', at, error: s.state === 'ok' ? '' : String(s.error || '') };
    });
    return { notices, now: nowRow, text, images, admission, policy: policy.filter(Boolean).join(' · '), sources, old };
  }

  // ---- The page ---------------------------------------------------------------------------------------------------
  const CHIP = { ok: 'ui-chip ui-chip--ok', live: 'ui-chip ui-chip--ok ui-chip--live', queued: 'ui-chip ui-chip--unknown', unknown: 'ui-chip ui-chip--unknown' };
  const detailsHtml = (key, lines) => (lines.length
    ? `<details class="ui-disclosure" data-gpu-key="${key}"><summary class="ui-disclosure__summary">Details</summary><div class="ui-disclosure__body">${lines.map(l => `<p class="gpu-panel__mono">${esc(l)}</p>`).join('')}</div></details>`
    : '');
  const rowHtml = (key, title, row) => `<div><span class="ui-row__title">${esc(title)}</span>${row.lines.map(l => `<span class="ui-row__detail">${esc(l)}</span>`).join('')}${detailsHtml(key, row.details)}</div>`;

  let section = null, timer = null, inflight = null, attemptAt = 0;
  let gpu = null, receivedAt = null, failure = null;
  const el = id => section?.querySelector(`#${id}`);

  // Replace an element's content only when it changed, keeping any open Details open and focus where it was.
  const drawn = new WeakMap();
  function patch(node, html) {
    if (!node || drawn.get(node) === html) return;
    const open = [...node.querySelectorAll('details[open][data-gpu-key]')].map(d => d.dataset.gpuKey);
    const focused = node.contains(document.activeElement) ? document.activeElement.closest('[data-gpu-key]')?.dataset.gpuKey : null;
    node.innerHTML = html;
    drawn.set(node, html);
    for (const key of open) node.querySelector(`details[data-gpu-key="${key}"]`)?.setAttribute('open', '');
    if (focused) node.querySelector(`details[data-gpu-key="${focused}"] > summary`)?.focus({ preventScroll: true });
  }
  const setText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
  function show(node, on) { if (node && node.hidden === on) node.hidden = !on; }

  function draw() {
    if (!section) return;
    const d = describe({ gpu, failure, receivedAt });
    const rows = ['gpuText', 'gpuImages', 'gpuAdmission'].map(el);
    section.setAttribute('aria-busy', d.loading ? 'true' : 'false');
    patch(el('gpuNotice'), d.notices.map(n => `<p class="ui-notice ui-notice--${n.tone}">${esc(n.text)}</p>`).join(''));
    show(el('gpuNotice'), d.notices.length > 0);
    show(el('gpuWait'), !!d.loading);
    const lamp = el('gpuLamp');
    if (d.loading || d.failed) {
      // Nothing read yet: say so. Never an empty list, and never "idle".
      setText(el('gpuNow'), d.loading ? 'Reading the GPU status…' : 'Can\'t tell what is using the GPU');
      setText(el('gpuNowDetail'), '');
      if (lamp) { lamp.className = CHIP.unknown; setText(lamp, d.loading ? 'Not read yet' : 'Can\'t tell'); show(lamp, true); }
      rows.forEach(r => show(r, false));
      show(el('gpuPolicy'), false); show(el('gpuSources'), false);
      return;
    }
    setText(el('gpuNow'), d.now.text);
    setText(el('gpuNowDetail'), d.now.detail);
    show(el('gpuNowDetail'), !!d.now.detail);
    if (lamp) { show(lamp, !!d.now.tone); if (d.now.tone) { lamp.className = CHIP[d.now.tone]; setText(lamp, d.now.word); } }
    patch(el('gpuText'), rowHtml('text', 'Text models (Ollama)', d.text));
    patch(el('gpuImages'), rowHtml('images', 'Images (ComfyUI)', d.images));
    patch(el('gpuAdmission'), rowHtml('admission', d.admission.title, d.admission));
    rows.forEach(r => show(r, true));
    setText(el('gpuPolicy'), d.policy);
    show(el('gpuPolicy'), !!d.policy);
    patch(el('gpuSources'), `<span>Sources:</span>${d.sources.map(s => `<span>${esc(s.name)}: <span class="ui-chip ui-chip--${s.ok ? 'ok' : 'unknown'}">${esc(s.word)}</span>${s.at ? ` checked ${esc(s.at)}` : ''}${s.error ? ` (${esc(s.error)})` : ''}</span>`).join('')}`);
    show(el('gpuSources'), true);
  }

  // One request at a time. A failure keeps the last good reading (drawn as old) and the normal interval: no quick retries.
  function read() {
    if (inflight) return inflight;
    attemptAt = Date.now();
    inflight = (async () => {
      try {
        const r = await fetch('/api/gpu', { cache: 'no-store', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(READ_MS) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const body = await r.json();
        if (!body || typeof body !== 'object' || typeof body.state !== 'string' || !body.sources) throw new Error('the answer made no sense');
        gpu = body; receivedAt = Date.now(); failure = null;
      } catch (e) {
        failure = { message: e?.name === 'TimeoutError' ? 'no answer' : /^HTTP \d+$|made no sense/.test(e?.message || '') ? e.message : 'Local AI didn\'t answer' };
      } finally { inflight = null; }
      draw();
    })();
    return inflight;
  }
  const showing = () => !!section && section.isConnected && !document.hidden && !!section.closest('.view')?.classList.contains('active');
  function tick() {
    timer = null;
    if (!showing()) return;
    read().then(schedule);
  }
  function schedule() {
    if (timer || !showing()) return;
    timer = setTimeout(tick, Math.max(0, POLL_MS - (Date.now() - attemptAt)));
  }
  // The Models page came into view, or left it: start or stop, and redraw so an old reading is not shown as current.
  function sync() {
    if (showing()) { draw(); schedule(); } else if (timer) { clearTimeout(timer); timer = null; }
  }

  function mount(host) {
    if (!host || section === host) return;
    section = host;
    host.innerHTML = `<h2 id="gpuHeading">GPU now</h2>
      <p id="gpuPolicy" class="ui-section__note" hidden></p>
      <div id="gpuNotice" class="gpu-panel__notices" hidden></div>
      <ul class="ui-rows">
        <li class="ui-row ui-row--lamp"><div><span id="gpuNow" class="ui-row__title" aria-live="polite"></span><span id="gpuNowDetail" class="ui-row__detail"></span></div><span id="gpuLamp" class="ui-chip ui-chip--unknown"></span></li>
        <li id="gpuWait" class="ui-row" aria-hidden="true"><span class="ui-skeleton gpu-panel__wait"></span></li>
        <li id="gpuText" class="ui-row ui-row--lamp" hidden></li>
        <li id="gpuImages" class="ui-row ui-row--lamp" hidden></li>
        <li id="gpuAdmission" class="ui-row ui-row--lamp" hidden></li>
      </ul>
      <p id="gpuSources" class="ui-sources" hidden></p>`;
    draw();
    const view = host.closest('.view');
    if (view) new MutationObserver(sync).observe(view, { attributes: true, attributeFilter: ['class'] });
    document.addEventListener('visibilitychange', sync, { passive: true });
    sync();
  }
  // The page's Refresh button: read now (unless a read is already on its way), whatever the interval says.
  function refresh() {
    if (!section) return Promise.resolve();
    if (timer) { clearTimeout(timer); timer = null; }
    return read().then(schedule);
  }
  // From another page's "See what's using the GPU" link (<a href="#models" data-gpu-open>): once the Models page is
  // showing, bring this section into view.
  function onOpenLink(event) {
    if (!event.target.closest?.('a[data-gpu-open]')) return;
    const reveal = () => document.getElementById('gpuPanel')?.scrollIntoView({ block: 'start' });
    root.addEventListener('hashchange', () => setTimeout(reveal, 0), { once: true });
  }

  // The Images page's failed image (`box`, its .img-error) for a GPU refusal: why, what to do, the way to this section,
  // and the server's own words in Details. Anything else is left as it is. Nothing is retried and nothing counts down.
  function showRefusal(box, error) {
    const why = explainRefusal({ code: error?.code, reason: error?.message, until: error?.until });
    if (!why || !box?.isConnected) return;
    box.innerHTML = `<b>The image didn't start</b><span>${esc(why.text)} ${esc(why.action)}</span><a class="ui-btn" href="#models" data-gpu-open>See what's using the GPU</a>${detailsHtml('refusal', why.details)}`;
  }

  const api = { explainRefusal, describe, nowLine, clock, mount, refresh, showRefusal, POLL_MS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.LocalAIGpu = api;
    root.document?.addEventListener('click', onOpenLink);
  }
})(typeof window !== 'undefined' ? window : globalThis);
