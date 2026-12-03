#!/bin/bash
# One Claude Code task against a local Ollama model, isolated from the owner's Claude Code setup.
#   CTX=<num_ctx> run.sh <model> <task-id> <prompt-file> [extra claude args...]
# Run setup.sh once first. Data (fixture, runs) lives in CC_EVAL_DIR (default $TMPDIR/local-model-cc-eval); Ollama is
# OLLAMA_URL (default the PC, http://10.0.0.81:11434).
# Fresh clone of the fixture at tag `start` (hidden scoring tests live outside it), empty CLAUDE_CONFIG_DIR, no Anthropic
# credentials, every model role (main, small/fast, subagent) set to the local model, telemetry off, requests through
# the eval-only timing proxy. Stops the run (SIGINT, then SIGTERM) on the first of:
#   wall time > WALL_S (default 900) | MAX_TURNS turns (default 15, via --max-turns)
#   3 tool errors in a row | the same tool call repeated 3 times (no progress)
#   PC free RAM < 2048 MiB or page file use > 60% (memory pressure).
# Output reserve capped (MAX_OUT, default 4096) and the compact window pinned to CTX: with the defaults, Claude Code
# reserved its output budget from a 32K window and compacted at ~12-14K, every turn (2 Dec, qwen3.5 t1: thrashing).
# The compact threshold is window minus a ~13K reserve unless COMPACT_PCT sets it (default 90%): at 32K that left
# 19.5K, below the 19.3K base prompt, so it compacted on turn 1 (2 Dec, second t1 run).
# COMPACT_PCT did not lift it (third t1 run still compacted at 20.0K/20.4K); NO_COMPACT=1 turns auto-compaction off,
# and the proxy flags any request Ollama would truncate at CTX.
# Tool search off by default (TOOL_SEARCH=true restores it): deferred Bash/Read cost a 4B model 3 of 8 tool calls guessing.
set -u
B=$(cd "$(dirname "$0")" && pwd)
D=${CC_EVAL_DIR:-${TMPDIR:-/tmp}/local-model-cc-eval}; OLLAMA_URL=${OLLAMA_URL:-http://10.0.0.81:11434}
[ -d "$D/fixture/.git" ] || { echo "no fixture in $D: run setup.sh first" >&2; exit 2; }
MODEL=$1; TASK=$2; PROMPT=$(cat "$3"); shift 3
WALL_S=${WALL_S:-900}; MAX_TURNS=${MAX_TURNS:-15}; PORT=${PORT:-11555}
OUT="$D/out/${MODEL//[:\/]/_}/$TASK"; rm -rf "$OUT"; mkdir -p "$OUT"
WORK="$OUT/repo"; git clone -q "$D/fixture" "$WORK" && git -C "$WORK" checkout -q start && cp -R "$D/fixture/.venv" "$WORK/.venv"
CFG="$OUT/config"; mkdir -p "$CFG"
cat > "$CFG/settings.json" <<'JSON'
{"permissions":{"defaultMode":"default","allow":["Read","Grep","Glob","Edit","Write","Task","Bash(.venv/bin/python -m pytest:*)","Bash(node --test:*)","Bash(git status:*)","Bash(git diff:*)","Bash(git add:*)","Bash(git commit:*)","Bash(git log:*)","Bash(ls:*)","Bash(cat:*)","mcp__home__printer_status","mcp__home__pi_health","mcp__home__source_freshness","mcp__home__hub_now","mcp__home__recent_alerts"],
 "deny":["Bash(rm:*)","Bash(git push:*)","Bash(curl:*)","Bash(ssh:*)","WebFetch","WebSearch","mcp__home__deploy_state","mcp__home__service_logs"]}}
JSON
if [ -n "${CTX:-}" ]; then echo "{\"$MODEL\": $CTX}" > "$OUT/ctx.json"; else echo '{}' > "$OUT/ctx.json"; fi
node "$B/proxy.mjs" $PORT "$OLLAMA_URL" "$OUT/requests.jsonl" "$OUT/ctx.json" > "$OUT/proxy.log" 2>&1 & PROXY=$!
# PC memory every 3 s: "epoch freeMiB pagePct".
( while :; do ssh -o ConnectTimeout=5 windows "powershell -NoProfile -Command \"\$o=Get-CimInstance Win32_OperatingSystem; \$p=Get-CimInstance Win32_PageFileUsage | Measure-Object CurrentUsage,AllocatedBaseSize -Sum; [string][int](\$o.FreePhysicalMemory/1024)+' '+[math]::Round(100*\$p.Sum[0]/\$p.Sum[1],1)\"" 2>/dev/null | tr -d '\r' | grep -E '^[0-9]+ [0-9.]+$' | sed "s/^/$(date +%s) /" >> "$OUT/mem.txt"; sleep 3; done ) & SAMPLER=$!
sleep 1
cd "$WORK"
env -i HOME="$HOME" PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin" TERM=dumb \
  CLAUDE_CONFIG_DIR="$CFG" \
  ANTHROPIC_BASE_URL="http://127.0.0.1:$PORT" ANTHROPIC_AUTH_TOKEN="ollama" ANTHROPIC_API_KEY="" \
  ANTHROPIC_MODEL="$MODEL" ANTHROPIC_DEFAULT_OPUS_MODEL="$MODEL" ANTHROPIC_DEFAULT_SONNET_MODEL="$MODEL" \
  ANTHROPIC_DEFAULT_HAIKU_MODEL="$MODEL" ANTHROPIC_SMALL_FAST_MODEL="$MODEL" CLAUDE_CODE_SUBAGENT_MODEL="$MODEL" \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 \
  API_TIMEOUT_MS=600000 ${CTX:+CLAUDE_CODE_MAX_CONTEXT_TOKENS=$CTX} ${CTX:+CLAUDE_CODE_AUTO_COMPACT_WINDOW=$CTX} \
  CLAUDE_CODE_MAX_OUTPUT_TOKENS=${MAX_OUT:-4096} ENABLE_TOOL_SEARCH=${TOOL_SEARCH:-false} CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=${COMPACT_PCT:-90} ${NO_COMPACT:+DISABLE_AUTO_COMPACT=1} \
  "$(command -v claude)" -p "$PROMPT" --model "$MODEL" --output-format stream-json --verbose \
  --settings "$CFG/settings.json" --max-turns "$MAX_TURNS" "$@" > "$OUT/stream.jsonl" 2> "$OUT/stderr.log" &
PID=$!
START=$(date +%s); STOP=""
: > "$OUT/net.txt"
while kill -0 $PID 2>/dev/null; do
  PIDS=$PID; FRONT=$PID
  while [ -n "$FRONT" ]; do FRONT=$(for p in $FRONT; do pgrep -P $p; done); PIDS="$PIDS $FRONT"; done
  lsof -nP -a -i -p "$(echo $PIDS | tr ' ' ',')" 2>/dev/null | awk 'NR>1 && ($8=="TCP" || $8=="UDP") {print $1, $9}' >> "$OUT/net.txt"
  if [ -z "$STOP" ]; then
    [ $(( $(date +%s) - START )) -gt "$WALL_S" ] && STOP="wall time over ${WALL_S}s"
    [ -z "$STOP" ] && STOP=$(python3 "$B/stopcheck.py" "$OUT")
    if [ -n "$STOP" ]; then echo "$STOP" > "$OUT/stopped.txt"; kill -INT $PID 2>/dev/null; ( sleep 15; kill -TERM $PID 2>/dev/null ) & fi
  fi
  sleep 0.3
done
wait $PID; RC=$?
END=$(date +%s)
kill $SAMPLER $PROXY 2>/dev/null; wait $SAMPLER $PROXY 2>/dev/null
sort -u "$OUT/net.txt" -o "$OUT/net.txt"
cd "$B" && HIDDEN="$B/hidden" python3 "$B/score.py" "$OUT" "$RC" "$START" "$END" "$PORT"
