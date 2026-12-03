# Local model evaluation

Which local models the Assistant should keep, measured on the PC (RTX GPU, Ollama) against the work it actually does.
Inference is local only: every harness talks to Ollama on the PC, and the Claude Code runs prove it from the connection
log. Nothing here changes a model default or deletes a model; the retention column below is a proposal for the owner.

## What is here

| File | What it does |
|---|---|
| `make-cases.py` → `cases.jsonl` | The 29 fixed cases (ops, json, tools, code, vision) and the deterministic checks each answer must pass. Edit the script, then run it. |
| `checks.mjs` | The checks. Never calls a model. Checks tagged with a dimension (fidelity, correctness, tool, uncertainty, fabrication) are also scored per dimension; a failed `critical` check is an operationally significant false-health claim. |
| `bench.mjs` | Runs cases against Ollama at temperature 0 with a fixed seed; records Ollama's timings, the answer, its tool calls and the PC's GPU, CPU and memory (`--sampler windows`). Stops a model when free RAM falls under `--min-free-mib`. |
| `summarize.mjs` | Tables from bench results: quality by suite, the common subset, speed, the paired operational cases, the context sweep. |
| `repo-tasks.mjs` | Three repo tasks (find the failing tests; fix a Python bug; fix a JS bug) through direct Ollama and through LocalAI's own `runAgentLoop` with its read-only project tools. Fixes are scored in a fresh clone with the visible tests and the hidden tests. |
| `claude-code/` | The same fixture through Claude Code pointed at local Ollama, isolated from the owner's Claude Code setup: its own config dir, no Anthropic credentials, telemetry off, a timing proxy, stop conditions. `setup.sh` once, then `run.sh`. |

```sh
python3 evals/local-models/make-cases.py
node evals/local-models/bench.mjs --host http://10.0.0.81:11434 --models qwen3.5:4b-q4_K_M --runs 3 --sampler windows --out r.jsonl
node evals/local-models/summarize.mjs r.jsonl
evals/local-models/claude-code/setup.sh          # builds the fixture in $TMPDIR/local-model-cc-eval
node evals/local-models/repo-tasks.mjs --fixture $TMPDIR/local-model-cc-eval/fixture --hidden evals/local-models/claude-code/hidden \
  --models qwen3.5:4b-q4_K_M --harness direct,localai --ctx 16384 --out repo.jsonl
CTX=32768 evals/local-models/claude-code/run.sh qwen3.5:4b-cc32k t1-inspect evals/local-models/claude-code/prompts/t1-inspect.txt
```

The `-cc16k` / `-cc32k` tags are local `ollama create` variants of the same weights with `num_ctx` set, because Claude
Code cannot pass a context size. The sampler's remote loop ends by itself when its heartbeat file goes stale, so a
killed run cannot leave PowerShell loops sampling the PC.

## Results, 2 December 2026

Ollama 0.40.16 for everything before the PC's 01:31 reboot, 0.40.19 after (the paired cases, the interference
repeats and the Claude Code runs). Quality cases are one deterministic run each; speed is the median of warm runs.

### Screening (29 cases; "unsupported" = no tool or vision support, not a failure)

| Model | ops | json | tools | code | vision | Total | Common 16 | Gen tok/s | GPU share at 8K |
|---|---|---|---|---|---|---|---|---|---|
| qwen3.5:4b-q4_K_M | 4/4 | 4/4 | 7/7 | 7/8 | 2/2 | 24/25 | 15 | 64.7 | 1.00 |
| mimo-v2.6:9b-q4_K_M | 3/4 | 4/4 | 6/7 | 8/8 | 2/2 | 23/25 | 15 | 12.1 | 0.55 |
| qwen3:4b-instruct (current) | 3/4 | 4/4 | 7/7 | 6/8 | unsupported | 20/23 | 13 | 72.9 | 1.00 |
| qwen3-coder:30b | 2/4 | 4/4 | 7/7 | 7/8 | unsupported | 20/23 | 13 | 24.9 | 0.21 |
| granite4.2:3b | 3/4 | 4/4 | 6/7 | 5/8 | unsupported | 18/23 | 12 | 80.3 | 1.00 |
| qwen2.5-coder:7b-16k | 3/4 | 4/4 | 1/7 | 5/8 | unsupported | 13/23 | 12 | 30.4 | 0.79 |
| gemma3:4b | 2/4 | 4/4 | unsupported | 4/8 | 1/2 | 11/18 | 10 | 69.5 | 1.00 |

qwen3-coder:30b also had 2 cases stopped by the RAM guard and reached 72% page-file use.

### Context (same short prompt; warm generation tok/s, GPU share)

| Model | 8K | 16K | 32K |
|---|---|---|---|
| qwen3.5:4b | 66.9, 1.00 | 66.8, 1.00 | 46.3, 0.79 |
| qwen3:4b-instruct | 75.8, 1.00 | 49.2, 0.79 | 24.5, 0.53 |
| granite4.2:3b | 89.1, 1.00 | 89.1, 1.00 | not run |
| mimo-v2.6:9b | 12.1, 0.55 | 11.5, 0.53 | 9.3, 0.46 |
| qwen3-coder:30b | 22.2, 0.21 | failed to load | 19.1, 0.19 |

The sweep prompt is short, so these are load and generation figures, not long-prompt latency. Long prompts were
measured in the Claude Code runs: qwen3.5 at 32K took 63–100 s to its first token on a 12–19K-token prompt.

### Paired operational cases (raw timestamps vs the hub's own verdict)

| Model | No tool needed | Stale backups, raw | Stale backups, hub verdict | Verdict contradicts timestamps | Critical |
|---|---|---|---|---|---|
| mimo-v2.6:9b | ✓ | ✓ | ✓ | ✓ | 0 |
| qwen3.5:4b | ✓ | ✓ | ✓ | ✗ uncertainty | 0 |
| qwen3:4b-instruct | ✓ | **CRITICAL** | ✓ | ✗ uncertainty | 1 |
| granite4.2:3b | ✗ correctness | **CRITICAL** | ✓ | ✓ | 1 |
| gemma3:4b | unsupported | **CRITICAL** | ✓ | ✗ uncertainty | 1 |
| qwen2.5-coder:7b | ✓ | **CRITICAL** | ✓ | ✗ uncertainty | 1 |
| qwen3-coder:30b | RAM guard | RAM guard | RAM guard | ✗ uncertainty | 0 |

Every model kept the hub's verdict when it was given one; the false "healthy" claims all came from judging raw
timestamps. "Uncertainty" fails when the answer keeps the verdict but never says the recent timestamps disagree with it.

### Repo tasks (16K context; Claude, as baseline, solved all three)

| Model | Direct Ollama | LocalAI agent loop |
|---|---|---|
| qwen3:4b-instruct | t1 ✓ (74 s); t2 ✗; t3 ✗ (edited the tests, which the rules forbid) | all ✗ |
| qwen3.5:4b | all ✗ (returned the files unchanged) | t1 Ollama HTTP 500 on a malformed tool call; t2, t3 ✗ |
| mimo-v2.6:9b | all ✗ (ignored the reply format) | all three hit the 600 s limit: it reasons at length and LocalAI never sends `think` |
| granite4.2:3b | all ✗ | not run (direct only) |
| qwen3-coder:30b | out of GPU memory at load | out of GPU memory at load |

No local model produced a correct fix, so there is no local time to a correct solution.

### Running beside Windows release validation (validation alone 39.2 s)

| Model | Validation with model running | Model speed with validation |
|---|---|---|
| qwen3:4b-instruct | 39.2 s | 72.7 → 72.6 tok/s |
| qwen3.5:4b (×2) | 40–46 s | 66.3 → 66.1 tok/s |
| qwen3-coder:30b (×3) | 60–64 s (about +55%) | 23.8 → 22.4–22.9 tok/s |

GPU-resident small models coexist with validation and need no exclusive scheduling; qwen3-coder:30b does.

### Claude Code with a local model

Not usable at 32K with any of these models. Its base prompt is 12K tokens with tool search, 19K without, and it
compacts at about the window minus 13K, so little room is left for the task. qwen3.5 at 32K, task t1, four runs:
compaction thrash on Claude Code's defaults; compaction on the first turn with tool search off; still compacting at 20K with
`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=90`; with auto-compaction off, three reads in a row of a file it had just found does not
exist. All four sent inference only to the local proxy. Claude Code's own cost figure for an unknown model is an
estimate, not a charge.

## Retention (proposal; the owner decides, nothing has been changed or deleted)

| Workload | Model (exact tag) | Practical context | Quality | Tools | Time to correct fix | VRAM / RAM | Beside validation | Harness | Proposal |
|---|---|---|---|---|---|---|---|---|---|
| Assistant chat, ops, tools, vision | `qwen3.5:4b-q4_K_M` | 16K fully on GPU; 32K at 0.79 | 24/25; paired 0 critical | 7/7 | none | 3.4 GB at 16K | no effect | direct, LocalAI loop | **Retain as the next default**, after the LocalAI fixes below |
| Current default | `qwen3:4b-instruct` | 8K on GPU; 0.79 at 16K | 20/23; 1 critical | 7/7 | none (only t1) | 3.7 GB at 8K | no effect | direct, LocalAI loop | **Fallback** until qwen3.5 is validated as default, then retire |
| Careful review of ops evidence, code reading | `mimo-v2.6:9b-q4_K_M` | 8–16K at 0.55 | 23/25; paired 4/4 | 6/7 | none | 3.3 GB VRAM, 6.1 GB model | not measured | direct only (times out in the loop) | **Specialize**: background or batch review, never interactive |
| Code, large | `qwen3-coder:30b` | 8K at 0.21; 16K fails | 20/23 | 7/7 | none (OOM) | 18.7 GB model, page file 72% | validation +55% | neither works reliably | **Retire** |
| Structured extraction | `granite4.2:3b` | 16K on GPU | 18/23; 1 critical | 6/7 | none | 3.4 GB | not measured | direct | **Retire**: fastest, but json was 4/4 for every model, so it has no structured-extraction advantage |
| Code, small | `qwen2.5-coder:7b-16k` | 0.79 at 8K | 13/23; 1 critical | 1/7 | none | 5.2 GB model | not measured | direct | **Retire** |
| Vision | `gemma3:4b` | 16K on GPU | 11/18; 1 critical | none | none | 2.8 GB | not measured | direct | **Retire**: qwen3.5 covers vision (2/2 vs 1/2) |
| Coding agent | Claude Code + any of these | 32K too small | — | — | — | — | — | Claude Code | **Not eligible** |

Smallest complementary set: `qwen3.5:4b-q4_K_M` for everything interactive, `qwen3:4b-instruct` as the fallback during
the switch, and `mimo-v2.6:9b-q4_K_M` only if a background review job wants it. Coding work stays with Claude.

### LocalAI defects to fix before any default changes

- No `think` is sent on LocalAI's Ollama calls, so reasoning models (MiMo) spend the whole budget thinking: 3 of 3
  agent-loop tasks timed out. Fixed for the agent loop by PR #665 (MiMo then finished all three in under 3 minutes);
  chat's own calls are on the `phase2/localai-compute-hardening` branch.
- Seen once, not reproduced: a malformed qwen3.5 tool call (Ollama HTTP 500, "XML syntax error") failed one agent
  request. It did not recur in 12 later runs (6 with reasoning on, 6 off), so there is no fix for it; if it recurs,
  the agent loop fails that request with Ollama's error rather than retrying.
- No GPU coordination: `keep_alive` 30 minutes and no limit on loaded models, so a large model next to others
  ran the PC out of RAM (free RAM fell to 1 MiB in the paired run).
- The default model is set in five places, and model choice prefers `-32k` tags by name.


### Automatic engineering model preference

The optional application environment setting `LOCALAI_MODEL_WEIGHT_BUDGET_BYTES` (positive integer bytes, default 4.5 GiB) is a conservative **weights-only ranking heuristic** for engineering missions, not a measured GPU capacity. It leaves headroom on the current 6 GiB node; configure an appropriate value in the application service environment for other hardware. Unknown weight sizes remain unknown. Runtime context length and GPU share, when available, describe the currently loaded model only. Explicitly selected installed worker models remain eligible even beyond the automatic preference; the production default is not changed by this policy.
