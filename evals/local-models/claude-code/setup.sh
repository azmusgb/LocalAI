#!/bin/bash
# Builds the Claude Code eval's fixture repo once: a git repo at tag `start` (two seeded bugs, their visible tests and
# the repo rules) with a .venv holding pytest. Hidden scoring tests stay in ./hidden and are copied in only to score.
# Fixture files are stored renamed (CLAUDE.fixture.md, dot-claude/, gitignore) so they never act on this repo.
#   CC_EVAL_DIR=<dir> HOME_MCP_PYTHON=<python with home_mcp> setup.sh
set -eu
B=$(cd "$(dirname "$0")" && pwd)
D=${CC_EVAL_DIR:-${TMPDIR:-/tmp}/local-model-cc-eval}
F="$D/fixture"
[ -e "$F" ] && { echo "$F exists; remove it to rebuild" >&2; exit 1; }
mkdir -p "$F/tests" "$F/.claude"
cp "$B/fixture-src/alerts.py" "$B/fixture-src/status.js" "$F/"
cp "$B/fixture-src/tests/"* "$F/tests/"
cp "$B/fixture-src/CLAUDE.fixture.md" "$F/CLAUDE.md"
cp "$B/fixture-src/gitignore" "$F/.gitignore"
cp -R "$B/fixture-src/dot-claude/skills" "$F/.claude/"
PY=${HOME_MCP_PYTHON:-$HOME/dev/pi-hub/tools/home-mcp/.venv/bin/python}
printf '{"mcpServers":{"home":{"type":"stdio","command":"%s","args":["-m","home_mcp"]}}}\n' "$PY" > "$F/mcp.json"
git -C "$F" init -q && git -C "$F" add -A && git -C "$F" -c user.name=eval -c user.email=eval@localhost commit -qm fixture && git -C "$F" tag start
python3 -m venv "$F/.venv" && "$F/.venv/bin/pip" install -q --disable-pip-version-check pytest==9.2.0
echo "fixture ready: $F"
