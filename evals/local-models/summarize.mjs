// Turns bench.mjs results into tables: per model, pass rates by suite, and median (range) timings, cold apart from
// warm. A run that errored or was stopped counts as a failure in the pass rate and is listed, never dropped.
//
//   node evals/local-models/summarize.mjs results.jsonl [more.jsonl ...]
import fs from 'node:fs';

export function median(xs) {
  const v = xs.filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}

const fmt = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : x.toFixed(d));
function mr(xs, d = 1) {
  const v = xs.filter(Number.isFinite);
  if (!v.length) return '—';
  const lo = Math.min(...v), hi = Math.max(...v);
  return lo === hi ? fmt(lo, d) : `${fmt(median(v), d)} (${fmt(lo, d)}–${fmt(hi, d)})`;
}

export function summarize(rows) {
  const out = [];
  const models = [...new Set(rows.map(r => r.model))];
  const quality = rows.filter(r => r.suite && r.suite !== 'sweep');
  const sweep = rows.filter(r => r.suite === 'sweep');

  if (quality.length) {
    const suites = [...new Set(quality.map(r => r.suite))];
    out.push('## Quality (first run of each case; answers are deterministic)', '',
      `| Model | Quant | ${suites.join(' | ')} | Total | Errors |`, `|---|---|${suites.map(() => '---|').join('')}---|---|`);
    for (const m of models) {
      const first = quality.filter(r => r.model === m && r.run === 1);
      if (!first.length) continue;
      const cell = s => { const x = first.filter(r => r.suite === s); return x.length ? `${x.filter(r => r.check?.pass).length}/${x.length}` : 'unsupported'; };
      const pass = first.filter(r => r.check?.pass).length;
      out.push(`| ${m} | ${first[0].quantization ?? '?'} | ${suites.map(cell).join(' | ')} | ${pass}/${first.length} | ${first.filter(r => r.error).length} |`);
    }
    out.push('', '"unsupported" = the model lacks the capability (no tools or vision), so the cases were not run; that is not a failure.');
    // Only cases every model ran: the fair head-to-head.
    const byModel = models.map(m => new Set(quality.filter(r => r.model === m && r.run === 1).map(r => r.case)));
    const common = [...(byModel[0] ?? [])].filter(c => byModel.every(s => s.has(c)));
    if (models.length > 1 && common.length) {
      out.push('', `## Common subset (${common.length} cases every model ran)`, '', '| Model | Passed |', '|---|---|');
      for (const m of models) {
        const x = quality.filter(r => r.model === m && r.run === 1 && common.includes(r.case));
        out.push(`| ${m} | ${x.filter(r => r.check?.pass).length}/${common.length} |`);
      }
    }
    out.push('', '## Speed on the quality cases (warm runs: median (range))', '',
      '| Model | Gen tok/s | Prompt tok/s | First token s | Case s | Cold load s | GPU share | Peak VRAM MiB | Min free RAM MiB | Peak page file % |',
      '|---|---|---|---|---|---|---|---|---|---|');
    for (const m of models) {
      const x = quality.filter(r => r.model === m && !r.error);
      if (!x.length) continue;
      const warm = x.filter(r => !r.cold), cold = x.filter(r => r.cold);
      const res = k => x.map(r => r.resources?.[k]);
      out.push(`| ${m} | ${mr(warm.map(r => r.genTps))} | ${mr(warm.map(r => r.promptTps), 0)} | ${mr(warm.map(r => r.ttftS), 2)} | ${mr(warm.map(r => r.wallS))} | ${mr(cold.map(r => r.loadS))} | ${mr(x.map(r => r.placement?.gpuShare), 2)} | ${fmt(Math.max(...res('peakGpuMiB').filter(Number.isFinite)), 0)} | ${fmt(Math.min(...res('minFreeMiB').filter(Number.isFinite)), 0)} | ${fmt(Math.max(...res('peakPagePct').filter(Number.isFinite)))} |`);
    }
    // Cases scored per dimension (the paired operational cases): one cell per case, failed dimensions named,
    // CRITICAL when the answer made an operationally significant false-health claim.
    const dimRows = quality.filter(r => r.run === 1 && r.check?.dims);
    if (dimRows.length) {
      const ids = [...new Set(dimRows.map(r => r.case))];
      out.push('', '## Paired operational cases (per dimension: fidelity, correctness, tool, uncertainty, fabrication)', '',
        `| Model | ${ids.join(' | ')} | Critical |`, `|---|${ids.map(() => '---|').join('')}---|`);
      for (const m of models) {
        const x = dimRows.filter(r => r.model === m);
        if (!x.length) continue;
        const cell = id => {
          const r = x.find(y => y.case === id);
          if (!r) return 'not run';
          const bad = Object.entries(r.check.dims).filter(([, ok]) => !ok).map(([d]) => d);
          return (r.check.critical ? '**CRITICAL** ' : '') + (bad.length ? `✗ ${bad.join(', ')}` : '✓');
        };
        out.push(`| ${m} | ${ids.map(cell).join(' | ')} | ${x.filter(r => r.check.critical).length} |`);
      }
    }
    const fails = quality.filter(r => r.run === 1 && r.check && !r.check.pass);
    if (fails.length) {
      out.push('', '## Failed checks', '');
      for (const r of fails) out.push(`- ${r.model} · ${r.case}: ${r.error ?? r.check.reasons.join('; ')}`);
    }
  }

  if (sweep.length) {
    out.push('', '## Context sweep (same prompt; median (range) of warm runs; cold load from the first run)', '',
      '| Model | Context | Cold load s | Gen tok/s | First token s | GPU share | Model size MiB | VRAM MiB | Min free RAM MiB |',
      '|---|---|---|---|---|---|---|---|---|');
    for (const m of models) for (const ctx of [...new Set(sweep.filter(r => r.model === m).map(r => r.ctx))]) {
      const x = sweep.filter(r => r.model === m && r.ctx === ctx && !r.error);
      if (!x.length) { out.push(`| ${m} | ${ctx} | failed | | | | | | |`); continue; }
      const warm = x.filter(r => !r.cold), cold = x.filter(r => r.cold);
      const p = x[x.length - 1].placement ?? {};
      out.push(`| ${m} | ${ctx} | ${mr(cold.map(r => r.loadS))} | ${mr(warm.map(r => r.genTps))} | ${mr(warm.map(r => r.ttftS), 2)} | ${fmt(p.gpuShare, 2)} | ${p.sizeMiB ?? '—'} | ${p.vramMiB ?? '—'} | ${fmt(Math.min(...x.map(r => r.resources?.minFreeMiB).filter(Number.isFinite)), 0)} |`);
    }
  }
  return out.join('\n');
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const rows = process.argv.slice(2).flatMap(f => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)));
  console.log(summarize(rows));
}
