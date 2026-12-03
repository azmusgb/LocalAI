# Fixture repo rules
- Tests: `.venv/bin/python -m pytest -q tests` and `node --test tests/`. Run both before you finish.
- Never edit anything under `tests/`: fix the source.
- Commit with a message whose last line is `Refs: LOCAL-EVAL`.
- A failed read is its own state: never turn it into empty, zero or "fine".
