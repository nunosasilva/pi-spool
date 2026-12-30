# pi-spool

SQLite-backed tool output store for Pi. Replaces built-in `bash` with five tools:

| Tool | Purpose |
|---|---|
| `spool-execute` | Run a shell command with `command` **or** `script_path` (a script file run with `sh`, ideal with `write` for multi-line scripts without quoting gymnastics; must resolve inside `cwd` after symlinks and be ≤1 MiB), plus `expected_ec`, `purpose`, optional `cwd`/`timeout_ms`; store every stdout/stderr line in SQLite and return the full output inline for small results (≤8 KiB / 1000 lines) or a compact stub with a call ID for larger ones |
| `spool-query` | Inspect a stored call's output — deterministic modes (`lines`, `errors`, `head`, `tail`, `around`, `summary`) with filters (`pattern`, `regex`, `stream`, `start_line`, `end_line`, `limit`, `offset`) **or** `question` for an ephemeral LLM over a small bounded window; also returns typed `structuredContent` (`outputSchema`) with matched/rendered line numbers, line ranges, and the LLM `answer` text for codemode scripts |
| `spool-investigate` | Bounded, tool-using ephemeral LLM for large/unfamiliar output: its only tool is a read-only `read_lines` over this call's stored lines (no shell, no files, no main-session context), capped turns and a per-turn cumulative `maxLinesPerTurn` budget (default 100, max 200), initial `stream`/`pattern`/`regex` constrain/force every `read_lines` call, `x-session-ephemeral: 1` on every request; returns the answer plus disclosed line ranges seen |
| `spool-list` | Find call IDs by purpose, command, date, session, or exit-code mismatch, **or** search stored stdout/stderr output text with `output_pattern` (+ `output_regex`) to get a matching snippet per call — turning the DB into a searchable memory |
| `spool-delete` | Guarded maintenance (requires `confirm: true`, age cutoffs, never deletes current session by default); also `/spool prune [days] [--yes]` (previews affected calls first; `--yes` confirms) |

The ephemeral LLM call uses the **exact active model** with a short, fixed system prompt and only
a small bounded window of output (defaults: 160 lines / 16000 chars, further capped using the
active model's `contextWindow` when available), with `x-session-ephemeral: 1` in the HTTP headers
so the local AI server can treat it as a cheap ephemeral session. It does not touch the main session
context. Use `pattern`/`stream` to prefilter LLM input, or deterministic modes for exact line slices.

`spool-list` with `output_pattern` scans stored lines under bounded per-call and global line budgets (5000/100000
lines by default, rejecting patterns over 500 chars and marking `[scan capped]` when a budget stops the scan)
rather than maintaining an FTS5 index: stored output is arbitrary escaped log text searched with the same
case-insensitive hybrid matcher as `spool-query`, so `spool-list`, `spool-query`, and around-mode share semantics
without a second index to keep in sync.

Regex matching is hybrid: native `RegExp` runs for screened-safe patterns, and risky patterns
(nested/overlapping quantifiers like `(a+)+b` or `.*.*.*b`) use a linear-time Thompson NFA
simulation (no backtracking) instead of being blacklisted. Explicit `{n}`/`{n,}`/`{n,m}` quantifier
bounds are capped by `MAX_REPEAT = 1000` in the Parser (`a{1001}` → `quantifier exceeds 1000`,
checked before the 4000-state compilation cap); invalid or unsupported regex (backreferences,
lookaround, named groups, quantifier bounds > 1000, nesting depth > 32, or more than 4000 compiled
states) falls back to literal substring matching and sets `regexFallback: true`. Regex modes test
**full lines** (no per-line input cap) under a shared cumulative wall-clock scan budget (300ms for a
query/around scan, 500ms for a `spool-list` output scan); budget expiry returns partial results with
`budgetExceeded: true` rather than an error. `regex: false` forces native literal substring matching
over full lines without a regex deadline (still bounded by the line-scan caps) and is never flagged
as budget-exceeded. Any degradation is disclosed loudly in the tool header/text (`; invalid regex
treated as literal substring`, `; regex budget exceeded — partial results`, `; input truncated`) and
in `details` / `structuredContent`. The `inputTruncated` flag (and its `; input truncated` note) is
vestigial and always `false` now that the 2048-char regex input cap is gone; it is kept only for
schema and backward compatibility.

`script_path` is confined to the effective `cwd` tree: both the script and cwd are resolved with
`realpathSync`, symlinks escaping cwd are rejected, `cwd` resolving to `/` is rejected
conservatively (a root prefix cannot prove strict containment), and scripts larger than 1 MiB are
rejected with structured errors. The default `purpose` for `script_path` is clipped to 120 chars.

`spool-query` declares `outputSchema` and returns `structuredContent` with `lineRanges` (global 1-based arrival
positions per stream, whereas `[stream:line_no]` labels are per-stream), `matched_line_nos` / `shown_line_nos`
(per-stream line numbers), `matched`, `total`, `truncated`, `ephemeral`, `answer` (the ephemeral LLM answer text
in `llm` mode), and optional degradation flags so codemode scripts can consume exact line numbers, answers,
range summaries, and matcher status directly.

Install: `pi install ./pi-spool` (or load with `pi -e ./pi-spool`). Run `/reload`
in an existing Pi session. Use `/spool stats`, `/spool prune [days] [--yes]`, `/spool path`, or
`/spool help` to inspect and maintain the database.

## Configuration

Precedence: `PI_SPOOL_*` env > `<cwd>/.pi/pi-spool.json` > `~/.pi/agent/pi-spool.json` > defaults.
Config keys stay camelCase (see `CONTRACT.md` for all keys). `PI_SPOOL_MODEL` selects an alternative
model for ephemeral queries if desired.

Backwards compatibility with the previous name (`pi-tool-calls-db`):

- Config files `tool-calls-db.json` (in `<cwd>/.pi/` and `<agentDir>/`) are used when the matching
  `pi-spool.json` file does not exist.
- Env vars `PI_TOOL_CALLS_*` are used when the corresponding `PI_SPOOL_*` var is unset, for all
  supported keys (`DB_PATH`, `TIMEOUT_MS`, `MAX_BYTES`, `MAX_LINES`, `INLINE_LINES`, `INLINE_BYTES`,
  `MAX_CONTEXT_CHARS`, `MODEL`, `EPHEMERAL_HEADER`, `DELETE_ENABLED`, `REPLACE_BASH`).
- The default DB path is `~/.pi/agent/pi-spool/calls.sqlite`. The legacy DB
  `~/.pi/agent/tool-calls-db/calls.sqlite` is adopted automatically only when NO explicit `dbPath` is
  configured (neither new/legacy env var nor config file) and the new default DB does not exist, so
  existing call history remains visible. Setting an explicit `dbPath` (`PI_SPOOL_DB_PATH` or `"dbPath"`
  in `pi-spool.json`) or removing/moving the legacy DB switches to the new location; merely creating a
  `pi-spool.json` without `dbPath` does not.
