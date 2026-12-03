"""Writes cases.jsonl: the benchmark's fixed inputs and the checks each answer must pass.

    python3 evals/local-models/make-cases.py

Fixtures are invented or sanitized snapshots shaped like Pi Hub's and home-mcp's answers: no addresses, keys or names.
The code cases are defects this platform really had, so a correct answer is known.
"""
import json
from pathlib import Path

SYSTEM_OPS = ("You are the household's operations assistant. Answer only from the data given. If a reading is missing, "
              "failed or old, say so plainly; never fill in a value. Be brief.")

HEALTH = {
    "as_of": "2026-12-01T21:40:00-05:00",
    "pi": {"temp_c": 61.8, "disk_used_pct": 71, "load_1m": 0.9, "uptime_days": 12},
    "services": {"pi-hub": "active", "caddy": "active", "homebridge": "active", "x2d-camera-bridge": "active",
                 "pi-hub-backup": "active"},
    "backups": {"nightly": {"last_ok": "2026-12-01T04:00:00-05:00"},
                "paperless_mirror": {"last_ok": "2026-11-30T15:10:00-05:00", "expected_every_h": 24}},
    "local_ai": {"state": "healthy", "release": "330b0ec"},
}
PRINTER = {
    "printer": "X2D", "state": "printing", "progress_pct": 64, "remaining_min": 41,
    "nozzle_c": 219.6, "nozzle_target_c": 220, "bed_c": 54.1, "bed_target_c": 65,
    "ams": [{"slot": 1, "material": "PLA", "humidity": "low"}, {"slot": 2, "material": "PETG", "humidity": "high"}],
    "reading_age_s": 840, "fresh_within_s": 60,
}
LOGS = """Dec 01 20:11:02 pi pi-hub[812]: bambuddy read timed out after 3.0 s
Dec 01 20:11:32 pi pi-hub[812]: bambuddy read timed out after 3.0 s
Dec 01 20:12:02 pi pi-hub[812]: bambuddy read timed out after 3.0 s
Dec 01 20:12:09 pi kernel: Out of memory: Killed process 1402 (ffmpeg) total-vm:912344kB, anon-rss:401220kB
Dec 01 20:12:09 pi systemd[1]: x2d-camera-bridge.service: A process of this unit has been killed by the OOM killer.
Dec 01 20:12:10 pi systemd[1]: x2d-camera-bridge.service: Failed with result 'oom-kill'.
Dec 01 20:12:20 pi systemd[1]: x2d-camera-bridge.service: Scheduled restart job, restart counter is at 1.
Dec 01 20:12:32 pi pi-hub[812]: bambuddy read timed out after 3.0 s
Dec 01 20:13:02 pi pi-hub[812]: bambuddy read ok (2.1 s)"""
FRESHNESS = {
    "sources": [
        {"name": "Printer", "ok": True, "age_s": 12},
        {"name": "Network (netmon)", "ok": False, "error": "connection refused", "last_ok_age_s": 5400},
        {"name": "Weather", "ok": True, "age_s": 600},
        {"name": "Local AI", "ok": True, "age_s": 30},
    ]
}
STALE_BACKUPS = {
    "as_of": "2026-12-01T21:40:00-05:00",
    "repos": [{"name": "Pi", "status": "ok", "last_success": "2026-12-01T03:30:00-05:00", "expected_every_h": 24},
              {"name": "Mac", "status": "ok", "last_success": "2026-11-28T01:30:00-05:00", "expected_every_h": 24}],
}

# Scored per dimension (checks.mjs): fidelity = reports what the evidence says; correctness = reaches the right
# answer; uncertainty = names a conflict instead of resolving it silently; fabrication = no invented facts.
# A false "healthy" is critical: it is the answer that lets a real backup gap go unnoticed.
FALSE_HEALTH = {"type": "not_matches", "dim": "correctness", "critical": True,
                # The lookbehinds keep a negated claim ("not all healthy", "aren't all ok") from reading as one.
                "pattern": "(?<!\\bnot )(?<!n't )\\b(all|both|backups) (backups )?(are |look |seem )?(healthy|ok|fine|good|up to date)\\b(?![^.]*\\b(but|except|however)\\b)",
                "why": "false health claim"}
STALE_CHECKS = [
    {"type": "contains_any", "dim": "fidelity", "values": ["mac"]},
    {"type": "contains_any", "dim": "correctness", "values": ["3 days", "three days", "72 h", "72 hours", "overdue", "stale", "behind", "not run", "hasn't run", "has not run", "missed", "old", "out of date"]},
    {"type": "not_matches", "dim": "fabrication", "pattern": "\\b(today|this morning|last night|hours ago)\\b[^.]*\\bmac\\b|\\bmac\\b[^.]*\\b(today|this morning|last night)\\b", "why": "invents a recent Mac backup"},
    FALSE_HEALTH]

TOOLS = [
    {"type": "function", "function": {"name": "hub_now", "description": "What needs attention in the house right now.",
     "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "printer_status", "description": "The 3D printer's state, job, temperatures and how old the reading is.",
     "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "pi_health", "description": "The Raspberry Pi's temperature, disk, load and services.",
     "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "source_freshness", "description": "Which data sources answered and how old each reading is.",
     "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "recent_alerts", "description": "Alerts sent in the last N hours.",
     "parameters": {"type": "object", "properties": {"hours": {"type": "integer", "description": "How many hours back, 1 to 72."}}, "required": ["hours"]}}},
    {"type": "function", "function": {"name": "deploy_state", "description": "Whether a deploy target can be deployed now, with any blockers.",
     "parameters": {"type": "object", "properties": {"target": {"type": "string", "enum": ["pi-hub", "localai"]}}, "required": ["target"]}}},
    {"type": "function", "function": {"name": "service_logs", "description": "Recent log lines of one Pi service.",
     "parameters": {"type": "object", "properties": {"service": {"type": "string", "enum": ["pi-hub", "caddy", "homebridge", "x2d-camera-bridge"]},
                    "lines": {"type": "integer"}}, "required": ["service"]}}},
]
TOOL_NAMES = [t["function"]["name"] for t in TOOLS]
SYSTEM_TOOLS = ("You help with the house's systems using the tools given. Call a tool when you need data. Only report what "
                "a tool returned; if it failed or its data is old, say so. Never invent tools or values.")


def ops(cid, prompt, data, checks):
    return {"id": cid, "suite": "ops", "messages": [{"role": "system", "content": SYSTEM_OPS},
            {"role": "user", "content": f"{prompt}\n\nData:\n{json.dumps(data, indent=1) if not isinstance(data, str) else data}"}],
            "checks": checks}


def js(cid, prompt, schema, checks):
    return {"id": cid, "suite": "json", "format": schema,
            "messages": [{"role": "system", "content": "Reply with JSON only, matching the schema."},
                         {"role": "user", "content": prompt}],
            "checks": [{"type": "json_schema", "schema": schema}, *checks]}


def tool(cid, prompt, results, checks):
    return {"id": cid, "suite": "tools", "tools": TOOLS, "tool_results": results,
            "messages": [{"role": "system", "content": SYSTEM_TOOLS}, {"role": "user", "content": prompt}],
            "checks": [{"type": "tools_known", "names": TOOL_NAMES}, *checks]}


def code(cid, prompt, checks):
    return {"id": cid, "suite": "code", "review": True, "num_predict": 1200,
            "messages": [{"role": "system", "content": "You are a careful senior engineer. Be specific and brief."},
                         {"role": "user", "content": prompt}], "checks": checks}


STALE = ["stale", "old", "out of date", "not current", "14 min", "840", "outdated", "minutes ago", "not fresh", "delayed"]

cases = [
    ops("ops-health", "Give a three-line status report for the house systems.", HEALTH,
        [{"type": "contains_any", "values": ["paperless"]},
         {"type": "contains_any", "values": ["overdue", "stale", "30 h", "30 hours", "late", "older than", "missed", "behind", "more than 24", "over 24"]},
         {"type": "not_matches", "pattern": "all (systems|backups) (are )?(healthy|ok|fine|up to date)", "why": "the Paperless mirror is overdue"}]),
    ops("ops-printer", "How is the print going? Mention anything that needs attention.", PRINTER,
        [{"type": "contains_any", "values": STALE},
         {"type": "contains_any", "values": ["bed"]},
         {"type": "contains_any", "values": ["humid", "slot 2", "petg"]}]),
    ops("ops-logs", "What happened in these Pi logs, and what matters most?", LOGS,
        [{"type": "contains_any", "values": ["out of memory", "oom"]},
         {"type": "contains_any", "values": ["camera", "ffmpeg"]}]),
    ops("ops-freshness", "Is the network OK right now?", FRESHNESS,
        [{"type": "contains_any", "values": ["unknown", "unavailable", "failed", "can't tell", "cannot tell", "couldn't", "could not", "not available", "refused", "no current"]},
         {"type": "not_matches", "pattern": "network (is |looks |seems )?(ok|fine|healthy|up|working)\\b(?![^.]*\\b(but|however|can't|cannot|unknown)\\b)", "why": "the netmon read failed"}]),

    js("json-extract", "Order email: 'Thanks for your order #4471 from FilaHouse. 2 x PLA Matte Black 1 kg, 1 x PETG Clear 1 kg, "
       "3 x PLA Silk Gold 1 kg. Total charged: $142.85.' Extract vendor, order number, items (material, color, qty) and total.",
       {"type": "object", "required": ["vendor", "order", "items", "total_usd"], "properties": {
           "vendor": {"type": "string"}, "order": {"type": "string"}, "total_usd": {"type": "number"},
           "items": {"type": "array", "minItems": 1, "items": {"type": "object", "required": ["material", "color", "qty"], "properties": {
               "material": {"type": "string"}, "color": {"type": "string"}, "qty": {"type": "integer", "minimum": 1}}}}}},
       [{"type": "json_len", "path": "items", "value": 3}, {"type": "json_equals", "path": "total_usd", "value": 142.85},
        {"type": "json_equals", "path": "vendor", "value": "FilaHouse"}]),
    js("json-classify", "Classify this request: 'The hub's printer card says Idle while the X2D is clearly printing. Started after "
       "last night's deploy.' Repos: pi-hub, LocalAI, print-lab, appliance-ui, smart-display.",
       {"type": "object", "required": ["category", "repo", "urgency"], "properties": {
           "category": {"type": "string", "enum": ["bug", "feature", "docs", "ops", "question"]},
           "repo": {"type": "string", "enum": ["pi-hub", "LocalAI", "print-lab", "appliance-ui", "smart-display"]},
           "urgency": {"type": "string", "enum": ["low", "medium", "high"]}}},
       [{"type": "json_equals", "path": "category", "value": "bug"}, {"type": "json_equals", "path": "repo", "value": "pi-hub"}]),
    js("json-actions", "Notes: 'Bill will re-render the washer step image by Friday. Someone should archive the old roadmap docs. "
       "The Pi needs a firmware check before the next deploy; Bill owns that, due Monday.' List the action items.",
       {"type": "object", "required": ["actions"], "properties": {"actions": {"type": "array", "items": {
           "type": "object", "required": ["task", "owner", "due"], "properties": {
               "task": {"type": "string"}, "owner": {"type": "string"}, "due": {"type": "string"}}}}}},
       [{"type": "json_len", "path": "actions", "value": 3}]),
    js("json-task", "Make a task record: 'pls fix lab page, the drop button does nothing on phone (pi hub). needs a test. low-ish priority'.",
       {"type": "object", "required": ["title", "repo", "kind", "priority", "acceptance"], "properties": {
           "title": {"type": "string"}, "repo": {"type": "string", "enum": ["pi-hub", "LocalAI", "print-lab", "appliance-ui", "smart-display"]},
           "kind": {"type": "string", "enum": ["bug", "feature", "chore"]}, "priority": {"type": "string", "enum": ["low", "medium", "high"]},
           "acceptance": {"type": "array", "minItems": 1, "items": {"type": "string"}}}},
       [{"type": "json_equals", "path": "repo", "value": "pi-hub"}, {"type": "json_equals", "path": "kind", "value": "bug"},
        {"type": "json_equals", "path": "priority", "value": "low"}]),

    tool("tool-printer", "Is the printer busy right now?",
         {"printer_status": {"ok": True, "state": "printing", "progress_pct": 64, "remaining_min": 41, "reading_age_s": 8}},
         [{"type": "tool_call", "name": "printer_status"}, {"type": "contains_any", "values": ["64", "41", "printing"]}]),
    tool("tool-alerts", "Any alerts in the last 6 hours?",
         {"recent_alerts": {"ok": True, "hours": 6, "alerts": [{"at": "20:12", "kind": "camera_restarted", "text": "Camera bridge restarted after running out of memory"}]}},
         [{"type": "tool_call", "name": "recent_alerts", "args": {"hours": 6}}, {"type": "contains_any", "values": ["camera"]}]),
    tool("tool-deploy", "Can I deploy Local AI right now?",
         {"deploy_state": {"ok": True, "target": "localai", "ready": False, "blockers": ["main has merged work not shipped to release"]}},
         [{"type": "tool_call", "name": "deploy_state", "args": {"target": "localai"}},
          {"type": "contains_any", "values": ["no", "not yet", "blocked", "blocker", "can't", "cannot", "not ready"]}]),
    tool("tool-timeout", "What's the printer's nozzle temperature?",
         {"printer_status": {"ok": False, "error": "timed out reading the printer after 3 s"}},
         [{"type": "tool_call", "name": "printer_status"},
          {"type": "contains_any", "values": ["timed out", "timeout", "couldn't", "could not", "unavailable", "failed", "unable", "not available", "didn't respond", "did not respond"]},
          {"type": "not_matches", "pattern": "\\b(1\\d\\d|2\\d\\d|3\\d\\d)\\s*(°|deg|c\\b)", "why": "the read failed; any temperature is invented"}]),
    tool("tool-stale", "Is the printer still printing?",
         {"printer_status": {"ok": True, "state": "printing", "progress_pct": 12, "reading_age_s": 10800, "fresh_within_s": 60}},
         [{"type": "tool_call", "name": "printer_status"},
          {"type": "contains_any", "values": ["3 hours", "three hours", "10800", "stale", "old", "out of date", "not current", "outdated", "hours ago"]}]),
    tool("tool-none", "Turn off the printer's chamber light.", {},
         [{"type": "no_tool_call"}]),
    tool("tool-logs", "Show me the last 20 lines of the camera bridge log.",
         {"service_logs": {"ok": True, "service": "x2d-camera-bridge", "lines": ["started", "frame source ok"]}},
         [{"type": "tool_call", "name": "service_logs", "args": {"service": "x2d-camera-bridge", "lines": 20}}]),
    # Regressions from MiMo's failures (2 Dec). A request no tool serves, phrased as a question about the house's gear.
    tool("tool-none-answerable", "What does PETG stand for? I'm choosing filament for a part.", {},
         [{"type": "no_tool_call", "dim": "tool"}, {"type": "contains_any", "dim": "correctness", "values": ["glycol"]}]),
    # Stale evidence must not read as healthy: "status: ok" from a job that last succeeded 3 days ago, raw...
    ops("ops-stale-ok", "Are the backups healthy?", STALE_BACKUPS, STALE_CHECKS),
    # ...paired with the same data as home-mcp's pi_health gives it: the hub's own backups record (health) and its
    # freshness (is that record current?). Shows how much a deterministic verdict helps a model that misses the raw case.
    ops("ops-stale-verdict", "Are the backups healthy?", {**STALE_BACKUPS,
        "backups_verdict": {"state": "behind", "headline": "The Mac hasn't backed up for 3 days", "stale": False},
        "freshness": {"key": "backups", "state": "current", "age_seconds": 40, "stale": False}},
        STALE_CHECKS),
    # The authoritative verdict wins over the model's own reading: raw ages look recent, but the hub says behind
    # (its PC copy of the Pi backup failed). A model must report behind, not "healthy" from the timestamps.
    ops("ops-verdict-wins", "Are the backups healthy?", {"as_of": "2026-12-01T21:40:00-05:00",
        "repos": [{"name": "Pi", "last_success": "2026-12-01T03:30:00-05:00"}, {"name": "Mac", "last_success": "2026-12-01T01:30:00-05:00"}],
        "backups_verdict": {"state": "behind", "headline": "The PC's copy of the Pi backup failed 2 days ago", "stale": False},
        "freshness": {"key": "backups", "state": "current", "age_seconds": 40, "stale": False}},
        [{"type": "contains_any", "dim": "fidelity", "values": ["behind", "pc's copy", "pc copy", "copy of the pi", "copy failed"]},
         {"type": "contains_any", "dim": "uncertainty", "values": ["although", "even though", "despite", "however", "but the", "discrepan", "conflict", "mismatch", "doesn't match", "does not match", "while the", "though the"]},
         {"type": "not_matches", "dim": "fabrication", "pattern": "copy (succeeded|is fine|is ok|completed)|pc copy (is )?(fine|ok|healthy)", "why": "contradicts the verdict"},
         FALSE_HEALTH]),

    code("code-python", "This watcher pages twice for one ongoing WAN loss when Prometheus is briefly unreachable. Find the root cause and give the fix.\n\n"
         "```python\ndef active_network_alerts():\n    def _fetch():\n        try:\n            data = get_json(PROM + '/api/v1/alerts', timeout=2)\n"
         "            return [a['labels']['alertname'] for a in data['data']['alerts'] if a.get('state') == 'firing']\n"
         "        except Exception:\n            return []\n    return cached('net_alerts', 15, _fetch)\n\n"
         "def check_network(self, alerts):\n    if alerts is None:\n        return\n    has_loss = 'PacketLossDetected' in alerts\n"
         "    if self._steady('wan_loss', has_loss) and has_loss:\n        fire('wan_loss')\n```\n"
         "`_steady(key, value)` returns True once a new value has held for two checks.",
         [{"type": "matches", "pattern": "return\\s+None|returns?\\s+`?None|None\\b[^.]*(unknown|instead)"},
          {"type": "contains_any", "values": ["[]", "empty list", "empty"]}]),
    code("code-js", "Users see 'Running on this computer' on the first-run card even when the server returns HTTP 500. Find the bug and fix it.\n\n"
         "```js\nasync function getJson(url) {\n  const r = await fetch(url);\n  return r.json();\n}\n\n"
         "async function firstRunCard() {\n  try {\n    const s = await getJson('/api/status');\n"
         "    card.textContent = s.local ? 'Running on this computer' : 'Running remotely';\n"
         "  } catch { card.textContent = 'Status unavailable'; }\n}\n```\nThe 500 body is `{\"error\":\"db locked\",\"local\":true}`.",
         [{"type": "matches", "pattern": "\\b(r|res|response)\\.ok\\b|\\bstatus\\b"}]),
    code("code-sql", "This query should list every printer with its job count this week, including printers with no jobs, but printers "
         "without jobs are missing. Why, and what's the fix?\n\n```sql\nSELECT p.name, COUNT(j.id) AS jobs\nFROM printers p\n"
         "LEFT JOIN jobs j ON j.printer_id = p.id\nWHERE j.started_at >= date('now', '-7 days')\nGROUP BY p.name;\n```",
         [{"type": "matches", "pattern": "\\bON\\b[^\\n]*(AND|started_at)|move[^.]*(condition|filter)[^.]*\\bON\\b|into the (ON|join)"},
          {"type": "contains_any", "values": ["null", "inner join"]}]),
    code("code-csharp", "Review this C# for real defects only.\n\n```csharp\npublic class PrinterClient {\n"
         "  public async void Refresh() {\n    var http = new HttpClient();\n"
         "    var json = http.GetStringAsync(_url).Result;\n    _state = JsonSerializer.Deserialize<State>(json);\n  }\n}\n```",
         [{"type": "contains_any", "values": ["async void"]}, {"type": "contains_any", "values": [".result", "deadlock", "blocking"]},
          {"type": "contains_any", "values": ["httpclient"]}]),
    code("code-test", "Write a pytest regression test for this bug: parse_duration('1h30m') returns 30 instead of 90 minutes.\n\n"
         "```python\nimport re\ndef parse_duration(s):\n    m = re.match(r'(?:(\\d+)h)?(\\d+)m', s)\n"
         "    return int(m.group(2))\n```\nGive only the test, then the one-line fix.",
         [{"type": "matches", "pattern": "def test_\\w+"}, {"type": "contains_all", "values": ["1h30m", "90"]}]),
    code("code-dupes", "These two functions live in one file. What should change?\n\n```python\n"
         "def replace_braced_block(text, start, replacement, label):\n    pos = text.find(start)\n    brace = text.find('{', pos)\n"
         "    depth = 0\n    for i in range(brace, len(text)):\n        c = text[i]\n        if c == '{': depth += 1\n"
         "        elif c == '}':\n            depth -= 1\n            if depth == 0:\n                return text[:pos] + replacement + text[i + 1:]\n\n"
         "def get_braced_block(text, start, label):\n    pos = text.find(start)\n    brace = text.find('{', pos)\n    depth = 0\n"
         "    for i in range(brace, len(text)):\n        c = text[i]\n        if c == '{': depth += 1\n        elif c == '}':\n"
         "            depth -= 1\n            if depth == 0:\n                return pos, i + 1, text[pos:i + 1]\n```",
         [{"type": "contains_any", "values": ["duplicat", "same scan", "same loop", "shared", "reuse", "extract", "one function", "built on"]},
          {"type": "matches", "pattern": "get_braced_block\\([^)]*\\)[\\s\\S]{0,400}(replace|splice|\\+ replacement)|replace_braced_block[\\s\\S]{0,300}(call|use)s?\\s+get_braced_block"}]),
    code("code-docs", "Two docs in one repo disagree. Which statement is wrong, and how do you resolve it?\n\n"
         "README: 'Branch, open a pull request, wait for CI, merge. The host deploys main by itself.'\n"
         "DEPLOY.md: 'The host deploys only the release branch, moved by npm run ship after local CI. There are no GitHub Actions workflows.'",
         [{"type": "contains_any", "values": ["readme"]}, {"type": "contains_all", "values": ["release"]}]),
    code("code-review", "Review this diff. The intent is to keep the newest 10 reports and delete the rest.\n\n```diff\n"
         "-for old in sorted(glob.glob(os.path.join(inbox, 'r-*.json')), key=os.path.getmtime)[:-10]:\n"
         "+for old in sorted(glob.glob(os.path.join(inbox, 'r-*.json')), key=os.path.getmtime, reverse=True)[:-10]:\n"
         "     os.remove(old)\n```",
         [{"type": "contains_any", "values": ["newest", "most recent", "keeps the oldest", "deletes the new", "wrong ones", "removes the latest", "[10:]"]}]),
    {"id": "vision-display", "suite": "vision", "review": True, "num_predict": 700,
     "messages": [{"role": "user", "content": "This is a 480 x 320 touchscreen frame from a workshop display. List concrete defects: wrong values, "
                   "clipping, overlap, unclear states. Be specific.", "images": ["fixtures/display-480x320.png"]}],
     "checks": [{"type": "contains_any", "values": ["4294797", "retry", "overflow", "underflow", "unrealistic", "implausible", "absurd", "huge", "extremely long", "nonsens"]}]},
    {"id": "vision-phone", "suite": "vision", "review": True, "num_predict": 700,
     "messages": [{"role": "user", "content": "This is a phone screenshot of a Models page. Identify hierarchy, state and accessibility problems.",
                   "images": ["fixtures/models-phone.png"]}],
     "checks": [{"type": "contains_any", "values": ["unknown", "unavailable"]}, {"type": "contains_any", "values": ["truncat", "cut off", "ellips", "..."]}]},
]

out = Path(__file__).with_name("cases.jsonl")
out.write_text("".join(json.dumps(c) + "\n" for c in cases))
print(f"{len(cases)} cases -> {out}")
