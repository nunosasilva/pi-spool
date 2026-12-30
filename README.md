# pi-spool

SQLite-backed tool output store for Pi. Replaces built-in `bash` with five tools:

| Tool | Purpose |
|---|---|
| `spool-execute` | Run a shell command with `command` **or** `script_path` (a script file run with `sh`, ideal with `write` for multi-line scripts without quoting gymnastics; must resolve inside `cwd` after symlinks and be ≤1 MiB), plus `expected_ec` (`0`, `"any"`, or a list like `[0,1]` for grep pipelines), `purpose`, optional `cwd`/`timeout_ms`/`output_lines`; store every stdout/stderr line in SQLite and return the full output inline for small results (≤8 KiB / 1000 lines) or a compact stub with a call ID and a `next:` pointer for larger ones; `output_lines` (`0`, positive `N`, or `"all"`) controls inline line text while full output always stays in SQLite |
| `spool-query` | Inspect a stored call's output — deterministic modes (`lines`, `errors`, `head`, `tail`, `around`, `summary`) with filters (`pattern`, `regex`, `stream`, `start_line`, `end_line`, `limit`, `offset`) **or** `question` for an ephemeral LLM over a small bounded window; clipped sequential results include `; next: ...` paging metadata (`next_offset`, `remaining`, optional `next_start_line` / `next_end_line`); also returns typed `structuredContent` (`outputSchema`) with matched/rendered line numbers, line ranges, paging fields, and the LLM `answer` text for codemode scripts |
| `spool-investigate` | Bounded, tool-using ephemeral LLM for large/unfamiliar output: its only tool is a read-only `read_lines` over this call's stored lines (no shell, no files, no main-session context), capped turns (default 6, max 16) and a per-turn cumulative `maxLinesPerTurn` budget (default 300, max 1000), initial `stream`/`pattern`/`regex` are defaults that `read_lines` may override to follow multi-hop clues, `x-session-ephemeral: 1` on every request; returns the answer plus disclosed line ranges seen |
| `spool-list` | Find call IDs by purpose, command, date, session, or exit-code mismatch (`ec` rows show `exp any`, `exp 0|1`, etc.), **or** search stored stdout/stderr output text with `output_pattern` (+ `output_regex`) to get a matching snippet per call — turning the DB into a searchable memory; also returns typed `structuredContent` (`outputSchema`) with `rows`, snippet fields, counts, and degradation flags for codemode scripts |
| `spool-delete` | Guarded maintenance (requires `confirm: true`, age cutoffs, never deletes current session by default); also `/spool prune [days|days=N] [--yes]` (default 7 days, `days > 0`; previews affected calls first; `--yes` confirms) |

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
(per-stream line numbers), `matched`, `total`, `truncated`, optional paging fields (`next_offset`, `remaining`,
`next_start_line`, `next_end_line`), `ephemeral`, `answer` (the ephemeral LLM answer text in `llm` mode), and
optional degradation flags so codemode scripts can consume exact line numbers, answers, range summaries, and
matcher status directly. Paging pointers are emitted only for sequential head-to-tail selections (`mode: lines` /
`head` and `tail`), never for the non-contiguous `around`, `errors`, or `summary` modes (which keep only their
honest `; truncated` / omission disclosures) and never for text-only line clipping. For `lines` / `head`, clipped
results append `; next: offset=<next_offset> (<remaining> more matched)`, plus optional `; start_line=<lastShownLine + 1>`
(single-stream contiguous, no pattern); `start_line`/`end_line` filters prefer `next_start_line` and omit `next_offset`.
When a regex or scan cap stopped the scan, the header appends `; more lines may remain (scan capped/budget exceeded)`
without numeric paging fields. `mode: "tail"` emits only `; next: end_line=<firstShownLine - 1> (use mode lines)` for
a follow-up `mode: lines` query (no `next_offset`/`remaining`). Compact `spool-execute` stubs include
`next: spool-query id <id> mode=errors, or start_line=<lastShownLine + 1>` for large outputs, deriving
`lastShownLine` from the last `[stdout:N]` / `[stderr:N]` line actually rendered after context bounding.
Small inline results use only a short hint (`Hint: full output above (also in SQLite); call spool-query for filters/question.`), while compact stubs and deterministic `spool-query` results keep the full query menu.
When stderr contains a shell parse error, `spool-execute` adds
`Note: shell syntax error; use script_path with write for multi-line or complex commands.`

`expected_ec` defaults to `0` and also accepts `"any"` (accept any exit code) or a non-empty array of allowed
codes such as `[0,1]` for grep/rg pipelines where `1` means no match; headers and `spool-list` rows display the
specifier (`any`, `0|1`, `0`).

`output_lines` on `spool-execute` lets you cap the line text returned to main context without losing data:
omit it for the default (full inline for small outputs, compact stub with previews for large ones), pass `0`
for zero line text (ID, EC, range summary, duration, notes, `Hint`, and `next:` pointer only), pass a positive
integer `N` for at most the last `N` stored lines in arrival order (`showing last <shown> of <total> lines
(output_lines=<N>); full output in SQLite`, with a `next:` pointer to earlier lines (`end_line=<earliestShown - 1>` for one stream, or `spool-investigate` for mixed streams)
remain), or pass `"all"` to force full inline output (bounded by `maxContextChars`, with truthful clipping
disclosure). Full output always remains in SQLite and can be retrieved with `spool-query`; `details.outputLines`
and `details.outputLinesLimited` report the delivered line count and whether lines were omitted.

`spool-list` likewise declares `outputSchema` and returns `structuredContent` with `rows` (`id`, `ec`,
`expected_ec`, `purpose`, `stdout_lines`, `stderr_lines`, and optional `snippet`, `snippet_stream`,
`snippet_line_no`), `count`, `scannedCalls`, `scanCapped`, `scannedLines`, and optional degradation flags so
codemode scripts can consume list results without parsing the bounded text.

The database uses SQLite WAL mode, so committed calls survive a Pi crash and remain available for post-crash
forensics (`/spool path` shows the file location).

Install: `pi install ./pi-spool` (or load with `pi -e ./pi-spool`). Run `/reload`
in an existing Pi session. Use `/spool stats`, `/spool prune [days|days=N] [--yes]` (default 7 days, must be > 0;
use `days=1 --yes` for broad cleanup; previews before deleting and protects the current session), `/spool path`,
or `/spool help` to inspect and maintain the database.

## Configuration

Precedence: `PI_SPOOL_*` env > `<cwd>/.pi/pi-spool.json` > `~/.pi/agent/pi-spool.json` > defaults.
Config keys stay camelCase (see `CONTRACT.md` for all keys); env keys are `PI_SPOOL_DB_PATH`,
`PI_SPOOL_TIMEOUT_MS`, `PI_SPOOL_MAX_BYTES`, `PI_SPOOL_MAX_LINES`, `PI_SPOOL_INLINE_LINES`,
`PI_SPOOL_INLINE_BYTES`, `PI_SPOOL_MAX_CONTEXT_CHARS`, `PI_SPOOL_MODEL`,
`PI_SPOOL_EPHEMERAL_HEADER`, `PI_SPOOL_DELETE_ENABLED`, and `PI_SPOOL_REPLACE_BASH`.
The default DB path is `<agentDir>/pi-spool/calls.sqlite` (`~/.pi/agent/pi-spool/calls.sqlite`).
`PI_SPOOL_MODEL` selects an alternative model for ephemeral queries if desired.
