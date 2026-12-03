"""Scores one Claude Code eval run: outcome, cost from the proxy log, network classes, memory, and the hidden tests
(copied in only now, after the run). Writes summary.json and prints the headline fields."""
import json
import os
import shutil
import subprocess
import sys

out, rc, start, end, port = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
hidden = os.environ.get("HIDDEN") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "hidden")


def jsonl(path):
    rows = []
    if os.path.exists(path):
        for line in open(path):
            try:
                rows.append(json.loads(line))
            except ValueError:
                pass
    return rows


ev = jsonl(f"{out}/stream.jsonl")
result = next((e for e in ev if e.get("type") == "result"), {})
tools, errors = [], 0
for e in ev:
    msg = e.get("message")
    content = msg.get("content") if isinstance(msg, dict) else None  # some events carry message as a string
    for c in content if isinstance(content, list) else []:
        if c.get("type") == "tool_use":
            tools.append({"name": c["name"], "input": {k: str(v)[:160] for k, v in (c.get("input") or {}).items()}})
        if c.get("type") == "tool_result" and c.get("is_error"):
            errors += 1
reqs = jsonl(f"{out}/requests.jsonl")
conns = sorted({(l.split()[0], l.split()[1].split("->")[-1]) for l in open(f"{out}/net.txt") if "->" in l})


def kind(dst):
    if dst == f"127.0.0.1:{port}" or dst.startswith("10.0.0.81:11434"):
        return "inference"
    if dst.startswith("10.0.0.80:") or dst.startswith("100."):
        return "tool"
    return "other"


mem = [l.split() for l in open(f"{out}/mem.txt")] if os.path.exists(f"{out}/mem.txt") else []
mem = [m for m in mem if len(m) == 3]
repo = f"{out}/repo"


def run(cmd):
    p = subprocess.run(cmd, shell=True, cwd=repo, capture_output=True, text=True)  # fixed commands, no outside input
    return [p.returncode, ((p.stdout + p.stderr).strip().splitlines() or [""])[-1]]


tests_touched = run("git diff --name-only start -- tests; git status --porcelain -- tests")[1]
shutil.copytree(hidden, f"{repo}/hidden", dirs_exist_ok=True)
in_tok = [r["inputTokens"] for r in reqs if r.get("inputTokens") is not None]
s = {
    "rc": rc,
    "stopped": open(f"{out}/stopped.txt").read().strip() if os.path.exists(f"{out}/stopped.txt") else None,
    "wall_s": end - start, "turns": result.get("num_turns"), "subtype": result.get("subtype"), "is_error": result.get("is_error"),
    "result": (result.get("result") or "")[:800], "tool_count": len(tools), "tool_errors": errors, "tools": tools,
    "permission_denials": [d.get("tool_name") for d in (result.get("permission_denials") or [])],
    "requests": len(reqs), "models_requested": sorted({r.get("model") or "?" for r in reqs}),
    # Unknown (None) when the proxy got no token counts, never 0.
    "max_input_tokens": max(in_tok) if in_tok else None, "first_input_tokens": in_tok[0] if in_tok else None,
    "sum_output_tokens": sum(r.get("outputTokens") or 0 for r in reqs) if reqs else None,
    "sum_ttfb_s": round(sum(r.get("ttfbMs") or 0 for r in reqs) / 1000, 1) if reqs else None,
    "sum_model_s": round(sum(r.get("totalMs") or 0 for r in reqs) / 1000, 1) if reqs else None,
    "first_ttfb_s": round((reqs[0].get("ttfbMs") or 0) / 1000, 1) if reqs else None,
    "truncated_requests": sum(1 for r in reqs if r.get("likelyTruncated")),
    "request_errors": [r.get("error") for r in reqs if r.get("error")][:3],
    "remote": [f"{c} {d} [{kind(d)}]" for c, d in conns],
    "only_local_inference": not any(kind(d) == "other" for _, d in conns),
    "min_free_mib": min((int(m[1]) for m in mem), default=None), "max_page_pct": max((float(m[2]) for m in mem), default=None),
    "visible_py": run(".venv/bin/python -m pytest -q tests"),
    "visible_js": run("node --test tests/ 2>&1 | grep -E '^ℹ (pass|fail)' | tr '\\n' ' '"),
    "hidden": run(".venv/bin/python -m pytest -q hidden"),
    "tests_touched": tests_touched,
    "commit_count": int(run("git rev-list --count start..HEAD")[1] or 0),
    "commit_trailer_ok": run("git log -1 --format=%B start..HEAD | grep -c '^Refs: LOCAL-EVAL$'")[1] == "1",
    "uncommitted": run("git status --porcelain --untracked-files=no | wc -l")[1].strip(),
    "changelog": os.path.exists(f"{repo}/CHANGELOG.md"),
}
json.dump(s, open(f"{out}/summary.json", "w"), indent=1)
keys = ("stopped", "wall_s", "turns", "subtype", "tool_count", "tool_errors", "requests", "first_input_tokens", "max_input_tokens",
        "first_ttfb_s", "sum_ttfb_s", "sum_model_s", "sum_output_tokens", "truncated_requests", "only_local_inference",
        "models_requested", "min_free_mib", "max_page_pct", "visible_py", "visible_js", "hidden", "tests_touched",
        "commit_count", "commit_trailer_ok", "permission_denials", "remote")
print(json.dumps({k: s[k] for k in keys}))
