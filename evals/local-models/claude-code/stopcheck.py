"""Prints a stop reason for a running Claude Code eval, or nothing. Conditions: 3 tool errors in a row, the same tool
call made 3 times (no progress), PC free RAM under 2048 MiB, page file over 60%."""
import json
import sys

out = sys.argv[1]
calls, results = [], []
try:
    lines = open(f"{out}/stream.jsonl").read().splitlines()
except OSError:
    lines = []
for line in lines:
    try:
        e = json.loads(line)
    except ValueError:
        continue
    content = (e.get("message") or {}).get("content")
    for c in content if isinstance(content, list) else []:
        if c.get("type") == "tool_use":
            calls.append(json.dumps([c.get("name"), c.get("input")], sort_keys=True))
        if c.get("type") == "tool_result":
            results.append(bool(c.get("is_error")))
if len(results) >= 3 and all(results[-3:]):
    print("3 tool errors in a row")
elif any(calls.count(c) >= 3 for c in set(calls)):
    print("same tool call 3 times (no progress)")
else:
    try:
        last = open(f"{out}/mem.txt").read().splitlines()[-1].split()
        if int(last[1]) < 2048:
            print(f"PC free RAM {last[1]} MiB")
        elif float(last[2]) > 60:
            print(f"PC page file {last[2]}%")
    except (IndexError, ValueError, OSError):
        pass  # no memory sample yet: the wall-time limit still applies
