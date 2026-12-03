// Eval-only timing proxy between Claude Code and the PC's Ollama (/v1/messages). One JSON line per request:
// model, message count, request bytes, time to first byte (load + prompt processing), time to first text, total,
// input/output tokens as Ollama reports them, and whether the prompt was cut to fit num_ctx.
//   node proxy.mjs <port> <upstream> <log.jsonl> [numCtxByModel.json]
import http from 'node:http';
import fs from 'node:fs';

const [port, upstream, logFile, ctxFile] = process.argv.slice(2);
if (!port || !upstream || !logFile) { console.error('usage: proxy.mjs <port> <upstream> <log.jsonl> [ctx.json]'); process.exit(2); }
const ctxOf = ctxFile ? JSON.parse(fs.readFileSync(ctxFile, 'utf8')) : {};
const up = new URL(upstream);
let seq = 0;

http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks), t0 = performance.now(), id = ++seq;
    let parsed = {};
    try { parsed = JSON.parse(body.toString('utf8') || '{}'); } catch { /* non-JSON: logged as such */ }
    const rec = { id, at: new Date().toISOString(), method: req.method, path: req.url, model: parsed.model ?? null,
      messages: Array.isArray(parsed.messages) ? parsed.messages.length : null, tools: Array.isArray(parsed.tools) ? parsed.tools.length : 0,
      systemChars: typeof parsed.system === 'string' ? parsed.system.length : Array.isArray(parsed.system) ? JSON.stringify(parsed.system).length : 0,
      requestBytes: body.length, maxTokens: parsed.max_tokens ?? null, stream: Boolean(parsed.stream) };
    const p = http.request({ host: up.hostname, port: up.port, path: req.url, method: req.method,
      headers: { ...req.headers, host: up.host } }, pr => {
      rec.status = pr.statusCode;
      res.writeHead(pr.statusCode, pr.headers);
      let firstByte = null, firstText = null, tail = '', errText = '';
      pr.on('data', c => {
        const now = performance.now();
        firstByte ??= now;
        const s = c.toString('utf8');
        if (firstText === null && /"text_delta"|"type":"text"|"tool_use"/.test(s)) firstText = now;
        tail = (tail + s).slice(-200000);
        if (pr.statusCode >= 400) errText += s;
        res.write(c);
      });
      pr.on('end', () => {
        res.end();
        const end = performance.now();
        // Usage: streamed (message_start input_tokens, last message_delta output_tokens) or a plain JSON body.
        const inMatch = [...tail.matchAll(/"input_tokens"\s*:\s*(\d+)/g)].map(m => +m[1]);
        const outMatch = [...tail.matchAll(/"output_tokens"\s*:\s*(\d+)/g)].map(m => +m[1]);
        Object.assign(rec, { ttfbMs: firstByte && Math.round(firstByte - t0), firstTextMs: firstText && Math.round(firstText - t0),
          totalMs: Math.round(end - t0), inputTokens: inMatch.length ? Math.max(...inMatch) : null,
          outputTokens: outMatch.length ? outMatch.at(-1) : null, stopReason: (tail.match(/"stop_reason"\s*:\s*"([a-z_]+)"/g) || []).at(-1)?.split('"')[3] ?? null });
        const ctx = ctxOf[rec.model];
        // Ollama keeps the prompt within num_ctx by dropping older messages; a prompt that reports (near) num_ctx was cut.
        if (ctx && rec.inputTokens !== null) { rec.numCtx = ctx; rec.likelyTruncated = rec.inputTokens + (rec.outputTokens ?? 0) >= ctx - 64; }
        if (errText) rec.error = errText.slice(0, 400);
        fs.appendFileSync(logFile, JSON.stringify(rec) + '\n');
      });
    });
    p.on('error', e => {
      rec.error = String(e.message); rec.totalMs = Math.round(performance.now() - t0);
      fs.appendFileSync(logFile, JSON.stringify(rec) + '\n');
      if (!res.headersSent) res.writeHead(502); res.end();
    });
    // The client went away mid-answer (cancellation): stop the upstream request too, and log it as cancelled.
    res.on('close', () => { if (!res.writableFinished) { rec.cancelled = true; p.destroy(new Error('client cancelled')); } });
    p.end(body);
  });
}).listen(Number(port), '127.0.0.1', () => console.log(`proxy ${port} -> ${upstream}`));
