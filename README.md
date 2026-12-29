# pi-tool-calls-db

SQLite-backed tool output buffer for Pi. Replaces built-in `bash` with four tools:

| Tool | Purpose |
|---|---|
| `execute` | Run a shell command with `command`, `expected_ec`, `purpose`, optional `cwd`/`timeout_ms`; store every stdout/stderr line in SQLite and return the full output inline for small results (≤8 KiB / 1000 lines) or a compact stub with a call ID for larger ones |
| `query` | Inspect a stored call's output — deterministic modes (`lines`, `errors`, `head`, `tail`, `around`, `summary`) with filters (`pattern`, `regex`, `stream`, `start_line`, `end_line`, `limit`, `offset`) **or** `question` for an ephemeral LLM over a small bounded window |
| `list` | Find call IDs by purpose, command, date, session, or exit-code mismatch |
| `delete` | Guarded maintenance (requires `confirm: true`, age cutoffs, never deletes current session by default); also `/toolcalls prune [days] [--yes]` (previews affected calls first; `--yes` confirms) |

The ephemeral LLM call uses the **exact active model** with a short, fixed system prompt and only
a small bounded window of output (defaults: 160 lines / 16000 chars, further capped using the
active model's `contextWindow` when available), with `x-session-ephemeral: 1` in the HTTP headers
so the local AI server can treat it as a cheap ephemeral session. It does not touch the main session
context. Use `pattern`/`stream` to prefilter LLM input, or deterministic modes for exact line slices.

Install: `pi install ./pi-tool-calls-db` (or load with `pi -e ./pi-tool-calls-db`). Run `/reload`
in an existing Pi session.

Configuration: env > `<cwd>/.pi/tool-calls-db.json` > `~/.pi/agent/tool-calls-db.json` > defaults.
See `CONTRACT.md` for all keys. `PI_TOOL_CALLS_MODEL` selects an alternative model for ephemeral
queries if desired.
