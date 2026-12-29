# pi-tool-calls-db

SQLite-backed tool output buffer for Pi. Replaces built-in `bash` with four tools:

| Tool | Purpose |
|---|---|
| `execute` | Run a shell command with `command` **or** `script_path` (a script file run with `sh`, ideal with `write` for multi-line scripts without quoting gymnastics), plus `expected_ec`, `purpose`, optional `cwd`/`timeout_ms`; store every stdout/stderr line in SQLite and return the full output inline for small results (≤8 KiB / 1000 lines) or a compact stub with a call ID for larger ones |
| `query` | Inspect a stored call's output — deterministic modes (`lines`, `errors`, `head`, `tail`, `around`, `summary`) with filters (`pattern`, `regex`, `stream`, `start_line`, `end_line`, `limit`, `offset`) **or** `question` for an ephemeral LLM over a small bounded window; also returns typed `structuredContent` (`outputSchema`) with matched/rendered line numbers for codemode scripts |
| `list` | Find call IDs by purpose, command, date, session, or exit-code mismatch, **or** search stored stdout/stderr output text with `output_pattern` (+ `output_regex`) to get a matching snippet per call — turning the DB into a searchable memory |
| `delete` | Guarded maintenance (requires `confirm: true`, age cutoffs, never deletes current session by default); also `/toolcalls prune [days] [--yes]` (previews affected calls first; `--yes` confirms) |

The ephemeral LLM call uses the **exact active model** with a short, fixed system prompt and only
a small bounded window of output (defaults: 160 lines / 16000 chars, further capped using the
active model's `contextWindow` when available), with `x-session-ephemeral: 1` in the HTTP headers
so the local AI server can treat it as a cheap ephemeral session. It does not touch the main session
context. Use `pattern`/`stream` to prefilter LLM input, or deterministic modes for exact line slices.

`list` with `output_pattern` scans stored lines under bounded per-call and global line budgets (5000/100000
lines by default, rejecting patterns over 500 chars and marking `[scan capped]` when a budget stops the scan)
rather than maintaining an FTS5 index: stored output is arbitrary escaped log text searched with the same
case-insensitive regex/substring matcher as `query`, so `list`, `query`, and around-mode share semantics
without a second index to keep in sync.

Regex matching uses a linear-time Thompson NFA simulation (no backtracking, so nested or overlapping
quantifiers like `(a+)+b` or `.*.*.*b` evaluate quickly instead of being blacklisted). There is no
nested-quantifier rejection list: patterns are bounded by a 500-char pattern cap and a 2048-char
per-line regex input cap, plus a cumulative wall-clock scan budget (300ms for a query/around scan,
500ms for a `list` output scan). Unsupported syntax (backreferences, lookaround, named groups, or
compilation limits) falls back to literal substring matching, and `regex: false` forces literal
substring matching over full lines.

`query` declares `outputSchema` and returns `structuredContent` with `matched_line_nos` / `shown_line_nos`,
`matched`, `total`, `truncated`, and `ephemeral` so codemode scripts can consume exact line numbers directly.

Install: `pi install ./pi-tool-calls-db` (or load with `pi -e ./pi-tool-calls-db`). Run `/reload`
in an existing Pi session.

Configuration: env > `<cwd>/.pi/tool-calls-db.json` > `~/.pi/agent/tool-calls-db.json` > defaults.
See `CONTRACT.md` for all keys. `PI_TOOL_CALLS_MODEL` selects an alternative model for ephemeral
queries if desired.
