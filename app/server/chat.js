'use strict';

const { defuse } = require('../text-repair');
const { createChatReaders } = require('../chat-readers');

// Chat (/api/chat, /api/chat/stream), prompt construction and intent routing (/api/route).
// Moved from server.js unchanged (the server split: docs/superpowers/specs/2026-10-18-server-split-design.md). ctx holds
// what this code uses from the rest of the server.
const { secretish } = require('../model-coordinator');
const { stickyPrivate } = require('../model-router');
const { cleanId } = require('../run-ledger');
// Project Memory notes for a chat filed under a project (A28 D5: data in a marked block, no tools, this PC only).
const projectMemory = require('../project-memory');
// The owner's saved facts (owner facts §3): in the same block, only in what this PC's model is sent; they never route.
const ownerFacts = require('../owner-facts');
// Pi Hub's page facts, as ask-context.js appends them: they describe the household's pages, so the chat stays here.
const HUB_CONTEXT = /\n---\nContext \(page facts from a link/;
// The home hub's prompt (Pi Hub's House questions), as app/run-cards.js readableTitle knows it.
const HUB_PROMPT = /^you are the voice of a family's home hub\b/i;
function createChat(ctx) {
  const { ANSWER_RESERVE, CHAT_MODEL_TIMEOUT_MS, CHAT_TOTAL_TIMEOUT_MS, MODEL, OLLAMA_URL, REASONING_HEARTBEAT_MS, THINKING_SETTINGS, coordinator, TEXT_KEEP_ALIVE, TEXT_NUM_CTX, aboutApplianceBlock, accessAddresses, activeRunControllers, capabilityPrompt, createChatExecution, factSuggestions, fitMessages, getCapabilitiesSnapshot, isAboutLocalAi, json, keepLongAnswer, modelFetch, modelFetchWithTimeout, projectNotes, projectStore, readBody, recordActivity, recordTurnArtifact, runLedger, sanitizeMessages, searxSearch, selfChange, storageError, trackModelUsage, waitForGpu, voiceFacts, voiceTimeZone, piHub } = ctx;
  const chatReaders = piHub ? createChatReaders({ piHub }) : [];
  const totalLimitMs = Number.isFinite(Number(CHAT_TOTAL_TIMEOUT_MS)) && Number(CHAT_TOTAL_TIMEOUT_MS) > 0
    ? Number(CHAT_TOTAL_TIMEOUT_MS)
    : Math.max((Number(CHAT_MODEL_TIMEOUT_MS) || 180000) * 3, 600000);
  const reasoningHeartbeatMs = Number.isFinite(Number(REASONING_HEARTBEAT_MS)) && Number(REASONING_HEARTBEAT_MS) >= 50
    ? Number(REASONING_HEARTBEAT_MS)
    : 2000;

  // Per-request or model-specific thinking setting (boolean or Ollama level string like 'low'|'medium'|'high').
  // Never forces thinking off globally; honors explicit request setting first, then model-specific map.
  function resolveThinkOption(body, modelName) {
    if (typeof body?.think === 'boolean') return body.think;
    if (typeof body?.think === 'string' && /^(low|medium|high)$/i.test(body.think.trim())) return body.think.trim().toLowerCase();
    const map = THINKING_SETTINGS && typeof THINKING_SETTINGS === 'object' ? THINKING_SETTINGS : null;
    if (map && Object.prototype.hasOwnProperty.call(map, modelName)) return map[modelName];
    return undefined;
  }

  // Extract Ollama inference diagnostics safely (null when missing/invalid/zero duration; never NaN or Infinity).
  const safeCount = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  const safeNsToMs = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v / 1e6) : null);
  function extractOllamaMetrics(payload) {
    if (!payload || typeof payload !== 'object') return null;
    const loadMs = safeNsToMs(payload.load_duration);
    const promptTokens = safeCount(payload.prompt_eval_count);
    const promptEvalMs = safeNsToMs(payload.prompt_eval_duration);
    const outputTokens = safeCount(payload.eval_count);
    const evalMs = safeNsToMs(payload.eval_duration);
    const totalMs = safeNsToMs(payload.total_duration);
    const tokensPerSec = (outputTokens !== null && typeof payload.eval_duration === 'number' && Number.isFinite(payload.eval_duration) && payload.eval_duration > 0)
      ? Math.round((outputTokens / (payload.eval_duration / 1e9)) * 10) / 10
      : null;
    if ([loadMs, promptTokens, promptEvalMs, outputTokens, evalMs, totalMs].every(v => v === null)) return null;
    return { loadMs, promptTokens, promptEvalMs, outputTokens, evalMs, totalMs, tokensPerSec };
  }

  // What this turn can and did do, from the request the server holds, never from the model: a chat turn has no tools, so
  // it cannot have changed, run or tested anything, and it cannot see the appliance beyond the snapshot it is given.
  // Without this the model guesses in both directions: it reports work as done, or says the whole appliance can't do it.
  // turn: { search: 'used' | 'empty' | 'off', sources, snapshot: 'given' | 'failed' | 'withheld', model? (this PC's, when it answers) }.
  function conversationBlock(turn) {
    if (!turn) return '';
    const search = turn.search === 'used' ? `A web search ran for this turn and returned ${turn.sources} result${turn.sources === 1 ? '' : 's'}, given below; nothing else was fetched.`
      : turn.search === 'empty' ? 'A web search ran for this turn and returned no results; say so, and do not cite sources.'
      : 'No web search or other network request ran for this turn.';
    const snapshot = turn.snapshot === 'given' ? ''
      : turn.snapshot === 'failed' ? " The appliance's capability check failed for this turn: its models, services and state are unknown to you. Say you could not check; do not describe them."
      : " The appliance's details (models, services, files, state) were not shared with you for this turn: say you cannot see them from here; do not describe them or say what the appliance lacks.";
    // Short lines, each fact stated positively: a small model that reads "this conversation has no shell" beside "never
    // say the appliance has no shell" merges the two and says the appliance has none (18 of 24 answers, qwen3:4b).
    const answering = turn.model ? `\n- This answer is being written by ${turn.model} on this PC, so that model is loaded right now, whatever a snapshot taken earlier says.` : '';
    return 'THIS CONVERSATION (recorded by the appliance, authoritative):\n' +
      '- This is a text conversation with no tools. In this conversation you cannot read or write files, run commands or tests, use git, open a shell, or change the appliance, and you have done none of those.\n' +
      '- Never say you edited, wired, ran, tested, fixed, deployed or verified anything; describe what could be done, or give the text to use.\n' +
      '- The appliance itself is a full computer: it has a filesystem, repositories, a shell and a network, and other pages that act (Work starts a task, Improve prepares a change). Only this chat is limited.\n' +
      '- So the subject of a refusal is "I" or "this chat", never "the appliance": say "I can\'t do that from this chat; the Work page can", and never say the appliance has no files, repositories, shell or network.' +
      `${answering}\n` +
      `- ${search}${snapshot}\n` +
      '- When you lack the evidence for something, say it is unknown rather than guessing either way.';
  }

  function systemPrompt(researchContext = '', capabilityContext = '', brief = false, facts = '', sourceHost = '', turn = null) {
    const conversation = conversationBlock(turn);
    return {
      role: 'system',
      content:
        'You are the assistant inside a private local AI appliance. Be concise, technically precise, useful, and action-oriented. ' +
        'Do not expose infrastructure implementation details unless the user asks. Do not claim an action was executed unless it actually was. ' +
        'When discussing this appliance, use the supplied runtime capability snapshot as authoritative and do not invent installed models, versions, services, or completed actions.' +
        (conversation ? `\n\n${conversation}` : '') +
        (capabilityContext ? `\n\n${capabilityContext}` : '') +
        (facts ? `\n\n${facts}` : '') +
        (researchContext
          ? `\n\nCurrent metasearch results are below. Use them when relevant and cite source numbers like [1].\n\n${researchContext}`
          : '') +
        // Siri Shortcuts on a phone or watch read the answer aloud (docs/APPLE-WATCH.md).
        (brief ? '\n\nThis answer will be read aloud on a watch: reply in at most two short sentences of plain text, with no lists, markdown, links or source numbers.' : '') +
        (brief && sourceHost ? ` Start the answer with "According to ${sourceHost},".` : '')
    };
  }

  // The model name comes from the request, so only a plain model name is ever written into the system prompt;
  // anything else (a newline, a sentence) is left out rather than quoted to the model.
  const promptModelName = name => (typeof name === 'string' && /^[\w.:/-]{1,100}$/.test(name) ? name : '');

  // The turn's record for conversationBlock, from what prepareChat did. A cloud model is never given the snapshot.
  function turnRecord(prep, where) {
    const searched = prep.searched === true;
    return {
      search: !searched ? 'off' : prep.sources.length ? 'used' : 'empty',
      sources: prep.sources.length,
      snapshot: where === 'cloud' ? 'withheld' : prep.capabilityFailed ? 'failed' : 'given',
      // The snapshot is read before this PC's model is asked, so it can list no loaded model while that model answers.
      model: where === 'local' ? promptModelName(prep.model) : ''
    };
  }

  // The messages for this PC's model: system prompt, the owner's facts and the project's notes (one block), research
  // sources, then the conversation, fitted to the shared context (sources are trimmed first, then the oldest turns, then
  // the block). → {messages, notesSent, factsSent}: false when there were none, or fitting had to leave the block out.
  function chatMessages(prep) {
    const system = systemPrompt('', prep.capabilityContext, prep.brief, prep.voice ? voiceFacts({ now: new Date(), timeZone: voiceTimeZone(), includeZone: true }) : '', prep.sourceHost, turnRecord(prep, 'local'));
    const notes = prep.memory?.state === 'used' ? prep.memory.notes : [], facts = prep.facts?.state === 'used' ? prep.facts.facts : [];
    const memory = notes.length || facts.length ? projectMemory.memoryMessage({ project: prep.memory?.project, notes, facts }) : null;
    const sources = prep.researchContext
      ? [{ role: 'system', kind: 'sources', content: `Current metasearch results are below. Use them when relevant and cite source numbers like [1].\n\n${prep.researchContext}` }]
      : [];
    const messages = fitMessages([system, ...(memory ? [memory] : []), ...sources, ...prep.messages], { numCtx: TEXT_NUM_CTX, reserve: ANSWER_RESERVE });
    const sent = !!memory && messages.some(m => m.role === 'system' && m.content === memory.content);
    return { messages, notesSent: sent && notes.length > 0, factsSent: sent && facts.length > 0 };
  }

  // What a cloud model is sent: the conversation and its public sources, never the appliance's own snapshot or facts,
  // and never project notes (a turn with notes is private, so it doesn't get here; this keeps them out regardless) or the
  // owner's facts (D1: a turn going to a cloud model is answered without them, and its line says so).
  function cloudMessages(prep) {
    const system = systemPrompt('', '', prep.brief, '', prep.sourceHost, turnRecord(prep, 'cloud'));
    const sources = prep.researchContext
      ? [{ role: 'system', kind: 'sources', content: `Current metasearch results are below. Use them when relevant and cite source numbers like [1].\n\n${prep.researchContext}` }]
      : [];
    return fitMessages([system, ...sources, ...prep.messages], { numCtx: TEXT_NUM_CTX, reserve: ANSWER_RESERVE }).map(({ kind, ...m }) => m);
  }

  async function prepareChat(body, signal = null) {
    const throwIfAborted = () => {
      if (!signal?.aborted) return;
      const error = new Error('Run cancelled');
      error.name = 'AbortError';
      throw error;
    };
    throwIfAborted();
    const picked = typeof body.model === 'string' && body.model.trim() && body.model.trim() !== MODEL ? body.model.trim() : '';
    const model = picked || MODEL;
    const messages = sanitizeMessages(body.messages);
    if (!messages.length) throw new Error('messages[] is required');

    let sources = [];
    let researchContext = '';
    if (Array.isArray(body.presetSources) && body.presetSources.length) {
      // Voice "current facts": the sources were already fetched (and timed) by the caller.
      sources = body.presetSources.map(x => ({ title: String(x.title || ''), url: String(x.url || ''), content: String(x.content || '') }));
      const rawPreset = sources.map((x, i) => `[${i + 1}] ${x.title}\n${x.content}\n${x.url}`).join('\n\n');
      researchContext = `<<<UNTRUSTED_REQUEST\n${defuse(rawPreset)}\nUNTRUSTED_REQUEST>>>`;
    } else if (body.webSearch === true) {
      const lastUser = [...messages].reverse().find(m => m.role === 'user');
      if (lastUser) {
        sources = await searxSearch(lastUser.content, signal);
        throwIfAborted();
        const rawContext = sources.map((s, i) =>
          `[${i + 1}] ${s.title}\n${s.content}\n${s.url}`
        ).join('\n\n');
        researchContext = `<<<UNTRUSTED_REQUEST\n${defuse(rawContext)}\nUNTRUSTED_REQUEST>>>`;
      }
    }

    // A capability check that throws is its own state (capabilityFailed), told to the model as unknown; it is never the
    // same as a snapshot with nothing in it.
    let capabilityContext = '', capabilityFailed = false;
    try {
      capabilityContext = capabilityPrompt(await getCapabilitiesSnapshot(), { answering: promptModelName(model) });
      throwIfAborted();
    } catch (error) {
      if (signal?.aborted) throw error;
      capabilityFailed = true;
    }
    throwIfAborted();
    // Questions about Local AI itself also get the "About this appliance" facts (where things run and live, addresses, updates).
    const asked = [...messages].reverse().find(m => m.role === 'user');
    if (asked && isAboutLocalAi(asked.content)) capabilityContext = [capabilityContext, aboutApplianceBlock({ addresses: accessAddresses() })].filter(Boolean).join('\n\n');
    // The coordinator (app/model-router.js): which model answers. Private work, and everything while cloud is off, stays
    // here. The guard reads everything that would be sent: every turn of the conversation and the research sources.
    // A conversation that touches Local AI itself, in any turn, stays here too (it carries the appliance's own details).
    // House questions are known by the hub's prompt too (a caller may leave out the title); a request that brings its own
    // system message, or text that looks like a key or is about keys, passwords or setup, stays here (secretish).
    const raw = Array.isArray(body.messages) ? body.messages.filter(m => m && typeof m === 'object') : [];
    // Privacy belongs to the conversation: a follow-up or a retry resends the turns without their markers (voice, House,
    // files, "Keep on this PC", a system message), so an earlier turn that was private for a reason of its own keeps
    // every later turn of the thread here. Judged on the server from the runs it recorded; the client's flags don't count.
    // The lookup uses the ledger's own id rule (cleanId): a threadId it would not keep as it is can't find its earlier
    // runs, so it keeps the request here rather than failing open.
    const askedThread = body.threadId === undefined || body.threadId === null || body.threadId === '' ? '' : body.threadId;
    const threadId = askedThread ? cleanId(askedThread) : '';
    const threadRuns = threadId ? runLedger.list({ threadId, all: true }) : [];
    const keptBefore = (askedThread && threadId !== askedThread) || threadRuns.some(r => stickyPrivate(r.meta?.privacy) || stickyPrivate(r.meta?.route) || r.meta?.voice === true);
    // Project notes: the request's own projectId (D1: a first turn gets notes only so), else the project of the newest
    // run in this thread that is filed under one. A turn that carries them stays on this PC (A28 D5.3).
    const memory = projectMemory.notesForTurn({ projectId: projectFor(body, threadRuns), readProjects: projectStore, readNotes: projectNotes });
    const sent = [...messages.map(m => m.content), researchContext].join('\n');
    const route = coordinator.route({
      kind: body.webSearch === true ? 'research' : 'chat', text: sent, model: picked,
      voice: body.voice === true || body.brief === true || body.voiceRun === true,
      house: body.title === 'House question' || raw.some(m => HUB_PROMPT.test(String(m.content || '').trim()) || HUB_CONTEXT.test(String(m.content || ''))),
      attachments: (Array.isArray(body.images) && body.images.length) || raw.some(m => Array.isArray(m.images) && m.images.length),
      keepLocal: body.keepLocal === true || messages.some(m => isAboutLocalAi(m.content)),
      readers: chatReaders,
      stay: memory.state === 'used' ? projectMemory.STAY : keptBefore ? 'This conversation was kept on this PC' : raw.some(m => m.role === 'system') ? 'Requests with their own instructions stay on this PC' : secretish(sent) ? 'Keys, passwords and setup stay on this PC' : '',
      bigger: body.bigger === true, localModel: model
    });
    // Read after routing, so the facts never decide where the turn goes; read each turn, never cached.
    const facts = ownerFacts.forTurn(() => projectNotes(''));
    return { model, route, messages, sources, researchContext, capabilityContext, capabilityFailed, searched: sources.length > 0 || body.webSearch === true, memory, facts, brief: body.brief === true, voice: body.voice === true, sourceHost: typeof body.sourceHost === 'string' ? body.sourceHost : '' };
  }

  // Which project a turn's notes come from: a valid projectId on the request, else the newest filed run of the thread.
  function projectFor(body, threadRuns) {
    const asked = typeof body.projectId === 'string' ? cleanId(body.projectId) : null;
    if (asked) return asked;
    const filed = threadRuns.filter(r => r && typeof r.projectId === 'string' && r.projectId)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return filed[0]?.projectId || '';
  }

  // The cloud candidates in the route, in order; the first answer wins. null = none answered (or none allowed): the
  // caller goes on to this PC's model, so a request never fails only because the cloud did. What was tried goes in
  // prep.attempts, so the route this PC's answer records says the cloud was tried and why it isn't the answer.
  // signal: Stop or a caller that went away ends the cloud call at once (it throws), so nothing goes on to this PC.
  async function cloudAnswer(prep, signal) {
    prep.attempts = [];
    return coordinator.run(prep.route, cloudMessages(prep), { kind: prep.researchContext ? 'research' : 'chat', attempts: prep.attempts, ...(signal ? { signal } : {}) });
  }
  const cancelError = signal => Object.assign(new Error(String(signal?.reason?.message || 'Run cancelled')), { name: 'AbortError' });
  const usedLocal = prep => coordinator.local(prep.route, prep.model, prep.attempts);

  // After a chat turn is answered and sent: the owner-fact suggestion job (app/fact-suggestions.js), scheduled and left
  // to run on its own. Only the chat routes call this, never voice, missions, agents or Past work; the job itself skips
  // cloud-answered, research and private turns, and any turn not sent by the owner. access: what sign-in made of the
  // request (app/signin.js check()); only 'host' and 'signed-in' count as the owner. It can never delay or fail the answer.
  function suggestFact(body, out, access) {
    try {
      const asked = [...sanitizeMessages(body?.messages)].reverse().find(m => m.role === 'user');
      factSuggestions.afterChat({ caller: access, used: out.route, body, question: asked?.content || '', answer: out.content, runId: out.runId });
    } catch { /* a suggestion is never worth a failed answer */ }
  }

  // A caller that goes away before the answer (Pi Hub's House question gives up after 90 s) aborts the model calls and
  // the run is recorded as cancelled, not as an answer nobody reads.
  async function apiChat(req, res, access) {
    let body, out;
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableEnded && !gone.signal.aborted) gone.abort(new Error('Client disconnected')); });
    try { body = await readBody(req); out = await chatOnce(body, { signal: gone.signal }); json(res, 200, out); }
    catch (e) { if (gone.signal.aborted) return; return storageError(res,e,500); }
    suggestFact(body, { route: out.route, content: out.message.content, runId: out.runId }, access);
  }

  // One non-streaming chat turn as a run; shared by /api/chat and /api/glance/ask. signal (optional): the caller is done
  // with it; the model calls stop and the run is cancelled.
  async function chatOnce(body, { signal = null } = {}) {
    let execution = null;
    try {
      execution = createChatExecution(body, false);
      runLedger.start(execution.id, body.webSearch === true ? 'Research run started' : 'Chat run started');
      const prep = await prepareChat(body, signal);
      const local = chatMessages(prep);
      runLedger.update(execution.id, { meta: { privacy: { class: prep.route.class, why: prep.route.why }, ...projectMemory.runMeta(prep.memory, local.notesSent) } });
      const started = Date.now();
      const cloud = await cloudAnswer(prep, signal);
      let content, used, metrics = null;
      if (cloud) ({ content, used } = cloud);
      else {
        if (signal?.aborted) throw cancelError(signal);
        if (typeof waitForGpu === 'function') await waitForGpu({ signal, timeoutMs: CHAT_MODEL_TIMEOUT_MS });
        const think = resolveThinkOption(body, prep.model);
        const releaseUsage = typeof trackModelUsage === 'function' ? await trackModelUsage(prep.model, { signal, timeoutMs: CHAT_MODEL_TIMEOUT_MS }) : () => {};
        let raw, r;
        try {
          r = await modelFetchWithTimeout(`${OLLAMA_URL}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            ...(signal ? { signal } : {}),
            body: JSON.stringify({
              model: prep.model,
              messages: local.messages,
              stream: false,
              ...(think !== undefined ? { think } : {}),
              keep_alive: TEXT_KEEP_ALIVE,
              options: { num_ctx: TEXT_NUM_CTX }
            })
          }, CHAT_MODEL_TIMEOUT_MS);
          raw = await r.text();
        } finally {
          releaseUsage();
        }
        if (!r.ok) throw new Error(`Intelligence service HTTP ${r.status}: ${raw.slice(0, 500)}`);
        const j = JSON.parse(raw);
        content = j?.message?.content || '';
        metrics = extractOllamaMetrics(j);
        used = usedLocal(prep);
      }
      // An answer that arrived after the caller left is not recorded as one.
      if (signal?.aborted) throw cancelError(signal);
      const elapsedMs = Date.now() - started;
      const lastUser = [...prep.messages].reverse().find(m => m.role === 'user');

      recordActivity(
        body.webSearch === true ? 'research' : 'chat',
        body.webSearch === true ? 'Researched with AI' : 'Asked AI',
        (lastUser?.content || '').slice(0, 180),
        { model: used.model, provider: used.provider, elapsedMs, sources: prep.sources.length, runId: execution.id, ...(metrics ? { metrics } : {}) }
      );
      const artifact = recordTurnArtifact(
        content.slice(0, 420),
        { model: used.model, elapsedMs, sources: prep.sources.length, runId: execution.id },
        { prompt: lastUser?.content || '', response: content.slice(0, 40000), sources: prep.sources },
        execution
      );
      runLedger.complete(execution.id, {
        summary: content.slice(0, 420),
        output: { text: content.slice(0, 40000), model: used.model, elapsedMs, sources: prep.sources, ...(metrics ? { metrics } : {}) },
        artifactIds: artifact?.id ? [artifact.id] : [],
        meta: { model: used.model, route: used, elapsedMs, sources: prep.sources.length, ...(metrics ? { metrics } : {}), ...ownerFacts.runMeta(prep.facts, { sent: local.factsSent, cloud: !!cloud }), ...(body.voice === true || body.voiceRun === true ? { voice: true } : {}) }
      });
      keepLongAnswer(execution.id, content.slice(0, 40000));

      return {
        message: { role: 'assistant', content },
        model: used.model,
        route: used,
        elapsedMs,
        ...(metrics ? { metrics } : {}),
        sources: prep.sources,
        runId: execution.id
      };
    } catch (e) {
      if (execution) {
        if (signal?.aborted) runLedger.cancel(execution.id, String(signal.reason?.message || 'Run cancelled'));
        else runLedger.fail(execution.id, e);
        try { e.runId = execution.id; } catch {}
      }
      throw e;
    }
  }

  async function apiChatStream(req, res, access) {
    let execution = null;
    let controller = null;
    let full = ''; // what this PC's model sent so far: kept on the run if the turn stalls
    // No output for CHAT_MODEL_TIMEOUT_MS ends the turn: from the start (search, the cloud call) and between events
    // (Ollama loading a model, or stalling mid-stream). The browser waits a little longer than this before it says the
    // reply stalled (app/public/app.js streamChat), so the server's own error arrives first while it is alive.
    let idleTimer = null;
    let totalTimer = null;
    let stalled = false;
    let timedOut = false;
    let lastOut = Date.now(); // when the browser was last sent anything: the start, the headers, each event
    let releaseUsage = () => {};
    const armIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        stalled = true;
        controller?.abort(new Error(`No reply after ${Math.round(CHAT_MODEL_TIMEOUT_MS / 1000)} s`));
      }, CHAT_MODEL_TIMEOUT_MS);
    };
    const armTotal = () => {
      clearTimeout(totalTimer);
      totalTimer = setTimeout(() => {
        timedOut = true;
        controller?.abort(new Error(`Request exceeded total limit of ${Math.round(totalLimitMs / 1000)} s`));
      }, totalLimitMs);
    };
    try {
      const body = await readBody(req);
      execution = createChatExecution(body, true);
      runLedger.start(execution.id, body.webSearch === true ? 'Research run started' : 'Chat run started');
      controller = new AbortController();
      activeRunControllers.set(execution.id, controller);
      armIdle();
      armTotal();
      // The browser names the wait after which it gives up on a quiet stream (stallMs, app/public/app.js streamChat). A
      // close after the server has been quiet that long is that stall: recorded as one (failed, with what arrived), as
      // the server's own stall is. A Stop or a closed tab sooner, or from a caller that named no wait, is cancelled.
      const wait = Number(body.stallMs);
      res.on('close', () => {
        if (res.writableEnded || controller.signal.aborted) return;
        if (wait >= 100 && wait <= 36e5 && Date.now() - lastOut >= wait) {
          stalled = true;
          controller.abort(new Error(`No reply after ${Math.round(wait / 1000)} s`));
          return;
        }
        runLedger.cancel(execution.id, 'Client disconnected');
        controller.abort(new Error('Client disconnected'));
      });

      const prep = await prepareChat(body, controller.signal);
      const local = chatMessages(prep);
      runLedger.update(execution.id, { meta: { privacy: { class: prep.route.class, why: prep.route.why }, ...projectMemory.runMeta(prep.memory, local.notesSent) } });
      if (controller.signal.aborted || runLedger.get(execution.id)?.status === 'cancelled') {
        throw new Error('Run cancelled');
      }
      const started = Date.now();

      lastOut = Date.now();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no'
      });

      const send = (event, data) => {
        lastOut = Date.now();
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      };

      // A cloud answer (when the route allows one) arrives whole; this PC's model streams as before.
      const cloud = await cloudAnswer(prep, controller.signal);
      if (controller.signal.aborted) throw cancelError(controller.signal);
      const used = cloud ? cloud.used : usedLocal(prep);
      send('meta', { model: used.model, route: used, sources: prep.sources, runId: execution.id });
      let metrics = null;
      let reasoningChunks = 0;
      if (cloud) {
        full = cloud.content;
        send('token', { text: full });
      } else {
        if (typeof waitForGpu === 'function') {
          clearTimeout(idleTimer);
          await waitForGpu({ signal: controller.signal, timeoutMs: totalLimitMs });
        }
        const think = resolveThinkOption(body, prep.model);
        releaseUsage = typeof trackModelUsage === 'function' ? await trackModelUsage(prep.model, { signal: controller.signal, timeoutMs: totalLimitMs }) : () => {};
        armIdle();
        // modelFetch: no 300 s limit on Ollama's first byte while it reads a long prompt behind other work.
        const upstream = await modelFetch(`${OLLAMA_URL}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            model: prep.model,
            messages: local.messages,
            stream: true,
            ...(think !== undefined ? { think } : {}),
            keep_alive: TEXT_KEEP_ALIVE,
            options: { num_ctx: TEXT_NUM_CTX }
          })
        });

        if (!upstream.ok || !upstream.body) {
          const raw = await upstream.text();
          throw new Error(`Intelligence service HTTP ${upstream.status}: ${raw.slice(0, 500)}`);
        }

        runLedger.stream(execution.id, 'Streaming model output');
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentPhase = 'loading';
        let lastReasoningPing = 0;
        const processLine = (line) => {
          if (!line) return;
          let item;
          try { item = JSON.parse(line); } catch { return; }
          if (!item || typeof item !== 'object') return;
          if (item.error) throw new Error(`Intelligence service error: ${String(item.error).slice(0, 400)}`);
          const thinking = typeof item?.message?.thinking === 'string' ? item.message.thinking : '';
          const chunk = typeof item?.message?.content === 'string' ? item.message.content : '';
          const hasTools = Array.isArray(item?.message?.tool_calls) && item.message.tool_calls.length > 0;
          // Meaningful progress (reasoning, answer tokens, tool calls, or completion) resets the idle stall timer;
          // empty or malformed noise does not mask a genuinely stalled upstream.
          if (thinking) {
            armIdle();
            reasoningChunks++;
            const now = Date.now();
            if (currentPhase !== 'reasoning' || now - lastReasoningPing >= reasoningHeartbeatMs) {
              currentPhase = 'reasoning';
              lastReasoningPing = now;
              send('status', { phase: 'reasoning', runId: execution.id });
            }
          }
          if (hasTools) {
            armIdle();
            if (currentPhase !== 'tool_execution') {
              currentPhase = 'tool_execution';
              send('status', { phase: 'tool_execution', runId: execution.id });
            }
          }
          if (chunk) {
            armIdle();
            if (currentPhase === 'reasoning') {
              currentPhase = 'answering';
              send('status', { phase: 'answering', runId: execution.id });
            } else {
              currentPhase = 'answering';
            }
            full += chunk;
            send('token', { text: chunk });
          }
          if (item.done === true) {
            armIdle();
            metrics = extractOllamaMetrics(item);
          }
        };

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          while (true) {
            const nl = buffer.indexOf('\n');
            if (nl < 0) break;
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            processLine(line);
          }
        }
        const trailing = (buffer + decoder.decode()).trim();
        if (trailing) processLine(trailing);
      }

      const elapsedMs = Date.now() - started;
      const lastUser = [...prep.messages].reverse().find(m => m.role === 'user');
      recordActivity(
        body.webSearch === true ? 'research' : 'chat',
        body.webSearch === true ? 'Researched with AI' : 'Asked AI',
        (lastUser?.content || '').slice(0, 180),
        { model: used.model, provider: used.provider, elapsedMs, sources: prep.sources.length, runId: execution.id, ...(metrics ? { metrics } : {}) }
      );
      const artifact = recordTurnArtifact(
        full.slice(0, 420),
        { model: used.model, elapsedMs, sources: prep.sources.length, runId: execution.id },
        { prompt: lastUser?.content || '', response: full.slice(0, 40000), sources: prep.sources },
        execution
      );
      runLedger.complete(execution.id, {
        summary: full.slice(0, 420),
        output: { text: full.slice(0, 40000), model: used.model, elapsedMs, sources: prep.sources, ...(metrics ? { metrics } : {}) },
        artifactIds: artifact?.id ? [artifact.id] : [],
        meta: { model: used.model, route: used, elapsedMs, sources: prep.sources.length, ...(metrics ? { metrics } : {}), ...(reasoningChunks > 0 ? { reasoned: true } : {}), ...ownerFacts.runMeta(prep.facts, { sent: local.factsSent, cloud: !!cloud }) }
      });
      keepLongAnswer(execution.id, full.slice(0, 40000));

      send('done', { elapsedMs, model: used.model, route: used, sources: prep.sources, runId: execution.id, ...(metrics ? { metrics } : {}) });
      res.end();
      suggestFact(body, { route: used, content: full, runId: execution.id }, access);
    } catch (e) {
      const current = execution ? runLedger.get(execution.id) : null;
      const cancelled = !stalled && !timedOut && (current?.status === 'cancelled' || (controller?.signal.aborted && current?.status !== 'failed'));
      if (execution && !cancelled) runLedger.fail(execution.id, (stalled || timedOut) ? controller.signal.reason : e);
      // A stall or overall timeout keeps what had arrived, marked as stalled: the run view draws it cut off with Try again.
      if (execution && (stalled || timedOut)) runLedger.update(execution.id, { output: { text: full.slice(0, 40000), stalled: stalled || undefined, timedOut: timedOut || undefined } });
      if (!res.headersSent) {
        if (!res.destroyed) {
          if (cancelled) json(res, 409, { error: 'Run cancelled', runId: execution?.id || null });
          // Before the stream started (search, say): the run exists, so say which, and that it stalled or timed out.
          else if (stalled || timedOut) json(res, 504, { error: String(controller.signal.reason?.message || 'No reply'), runId: execution.id, ...(stalled ? { stalled: true } : {}), ...(timedOut ? { timedOut: true } : {}) });
          else storageError(res,e,500);
        }
      } else {
        try {
          res.write(`event: ${cancelled ? 'cancelled' : 'error'}\ndata: ${JSON.stringify(cancelled ? { runId: execution.id } : { error: String(((stalled || timedOut) ? controller.signal.reason : e)?.message || e), runId: execution?.id || null, ...(stalled ? { stalled: true } : {}), ...(timedOut ? { timedOut: true } : {}) })}\n\n`);
          res.end();
        } catch {}
      }
    } finally {
      clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      try { releaseUsage(); } catch {}
      if (execution) activeRunControllers.delete(execution.id);
    }
  }

  function recentEngineeringRequest(messages = []) {
    const list = Array.isArray(messages) ? messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || m.role !== 'user') continue;
      const text = String(m.content || '').trim();
      if (!text) continue;
      const r = routeIntent(text, 'auto', [], true);
      if (r.intent === 'engineering') return text;
    }
    return '';
  }

  function routeIntent(textValue, requestedMode = 'auto', messages = [], skipContinuation = false) {
    const text = String(textValue || '').trim();
    const mode = String(requestedMode || 'auto').toLowerCase();
    if (['ask', 'create', 'research', 'automate', 'engineering'].includes(mode)) {
      return { intent: mode, target: mode === 'engineering' ? 'self' : null, confidence: 1, reason: 'explicit-mode', effectiveRequest: text };
    }

    const t = text.toLowerCase();
    const continuation = !skipContinuation && /^(do it|implement it|apply that|apply it|make those changes|go ahead|use your recommendation|proceed|make it so)[.!\s]*$/i.test(text);
    if (continuation) {
      const previous = recentEngineeringRequest(messages);
      if (previous) return { intent: 'engineering', target: 'self', confidence: 0.98, reason: 'engineering-continuation', effectiveRequest: previous };
    }

    // Capability questions are informational even when they mention image/create features.
    if (/\b(what|which|show|list|tell me|are there|do i have)\b.*\b(models?|capabilit(?:y|ies)|services?|version|installed|running)\b/.test(t)) {
      return { intent: 'ask', target: null, confidence: 0.96, reason: 'capability-question', effectiveRequest: text };
    }

    const selfObject = /\b(local ai|this (?:site|app|application|ui|page|navigation|dashboard)|your (?:ui|navigation|site|app)|create page|home page|sidebar|menu|workbench|engineer|powershell|status page|ui|interface)\b/.test(t);
    const engineeringVerb = /\b(improve|fix|update|upgrade|refactor|patch|implement|modify|change|enhance|adjust|rewrite|redesign|rethink|add|remove|build|make)\b/.test(t);
    const codeArtifact = /\b(html|css|javascript|js|frontend|backend|endpoint|route|navigation|dashboard|component|layout|code|feature)\b/.test(t);
    const explicitEngineering = /\b(generate|create)\b.*\b(html|css|javascript|code|component|dashboard|page|navigation|endpoint)\b/.test(t);
    const informational = /^(how|what|why|which|where|when|explain|describe|tell me|show me how|can you explain|could you explain)\b/.test(t);
    // selfChange names Local AI's pages too ("polish Agent World"), the same check missions and Home's suggestion use.
    if (!informational && ((engineeringVerb && (selfObject || codeArtifact)) || explicitEngineering || selfChange.isSelfChange(text))) {
      return { intent: 'engineering', target: 'self', confidence: 0.97, reason: 'software-modification', effectiveRequest: text };
    }

    // Visual-content language is evaluated only after engineering intent.
    if (/\b(generate|create|render|draw|illustrate|make)\b.*\b(image|picture|photo|artwork|portrait|scene|logo|poster|visual)\b/.test(t) || /\b(image|picture|photo|artwork)\b.*\b(of|showing|depicting)\b/.test(t)) {
      return { intent: 'create', target: null, confidence: 0.94, reason: 'visual-content', effectiveRequest: text };
    }
    if (/\b(workflow|automation|automate|n8n|trigger|webhook|schedule|data table)\b/.test(t)) {
      return { intent: 'automate', target: null, confidence: 0.9, reason: 'automation-language', effectiveRequest: text };
    }
    if (/\b(latest|today|current|news|search the web|web search|research online|look up)\b/.test(t)) {
      return { intent: 'research', target: null, confidence: 0.86, reason: 'fresh-information-language', effectiveRequest: text };
    }
    return { intent: 'ask', target: null, confidence: 0.7, reason: 'default', effectiveRequest: text };
  }

  async function apiRoute(req, res) {
    try {
      const body = await readBody(req);
      const route = routeIntent(body.text, body.mode, sanitizeMessages(body.messages));
      json(res, 200, route);
    } catch (e) {
      storageError(res,e,400);
    }
  }

  return { apiChat, apiChatStream, apiRoute, chatOnce };
}

module.exports = { createChat };
