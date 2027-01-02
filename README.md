# pi-spool

SQLite-backed tool output store for Pi. Replaces built-in `bash` with five tools:

| Tool | Purpose |
|---|---|
| `spool-execute` | Run a shell command in the working directory with `command` **or** `script_path` (script file confined inside `cwd` after symlinks, ≤1 MiB, ideal with `write` for multi-line scripts), honoring Pi's Bash settings (`shellPath`, `shellCommandPrefix`); usually pass only `command`: small outputs return directly, large ones return a short tail (last 2 lines / ≤256 chars, with a `next:` pointer to earlier lines and a call ID) while captured output stays in SQLite; `output_lines` (`0`, positive `N`, or `"all"`) overrides returned line text, `stdin_from` (call ID/prefix or `"last"`) + `stdin_stream` (`stdout` | `stderr` | `both`) pipe stored output into a new command without rerunning it or loading the output into context, and `expected_ec` defaults to `0` (`"any"` or `[0,1]` when multiple exit codes are acceptable) |
| `spool-query` | Inspect a stored call's output — deterministic modes (`lines`, `errors`, `head`, `tail`, `around`, `summary`, `count`, `exists`) with filters (`pattern`, `regex`, `stream`, `start_line`, `end_line`, `limit`, `offset`) for exact text/counts/slices, **or** `question="..."` (optionally with pattern/stream prefilter) for a clean bounded ephemeral-LLM answer from many/noisy lines without loading them into context; the question call uses the configured ephemeral model (the active model by default) in a separate clean context (short fixed system prompt, small metadata header with call id/command/purpose/selection policy, selected lines, and your question) and only the bounded answer returns; `count` / `exists` give cheap deterministic answers (`count: <N> matching lines (of <total> stored)` or `exists: true|false (<N> matching lines)`) without loading matching lines into context; clipped sequential results include `; next: ...` paging metadata (`next_offset`, `remaining`, optional `next_start_line` / `next_end_line`); also returns typed `structuredContent` (`outputSchema`) with matched/rendered line numbers, line ranges, paging fields, `count` / `exists`, and the LLM `answer` text for codemode scripts |
| `spool-investigate` | Tool-using ephemeral LLM in a separate clean bounded context for large/unfamiliar output where you don't know which lines matter: its only tool is a read-only `read_lines` over this call's stored lines (no shell, no files, no main-session context), capped turns (default 6, max 16) and a per-turn cumulative `maxLinesPerTurn` budget (default 300, max 1000), initial `stream`/`pattern`/`regex` are defaults that `read_lines` may override to follow multi-hop clues, repeated identical `read_lines` calls are deduplicated (canonical effective filter, `duplicateReads` disclosed), `x-session-ephemeral: 1` on every request; returns the answer plus disclosed line ranges seen |
| `spool-list` | Find call IDs by purpose, command, date, session, or exit-code mismatch (`ec` rows show `exp any`, `exp 0|1`, etc.), **or** search stored stdout/stderr output text with `output_pattern` (+ `output_regex`) to get a matching snippet per call — turning the DB into a searchable memory; also returns typed `structuredContent` (`outputSchema`) with `rows`, snippet fields, counts, and degradation flags for codemode scripts |
| `spool-delete` | Guarded maintenance (requires `confirm: true`, age cutoffs, never deletes current session by default; also removes stored output lines and `ephemeral_queries` audit rows for deleted calls); also `/spool prune [days|days=N] [--yes]` (default 7 days, `days > 0`; previews affected calls first; `--yes` confirms) |

The ephemeral LLM call uses the configured ephemeral model (**the active model by default**) in a
**separate clean context**: only a short fixed system prompt, a small metadata header (call id,
command, purpose, selection policy), the selected output lines, and your question are in that
context (defaults: 160 lines / 16000 chars, further capped using the resolved
model's `contextWindow` when available), with `x-session-ephemeral: 1` in the HTTP headers so the
local AI server can treat it as a clean ephemeral session. It does not touch the main session
context, and only the bounded answer returns. Use `question="..."` when you want an answer from
many/noisy lines instead of loading them; use deterministic modes for exact line slices/counts, or
`spool-investigate` for paged exploration of large/unfamiliar output.

`spool-investigate` deduplicates repeated `read_lines` calls: a canonical signature of the effective
filter (stream, pattern, regex, start_line, end_line, and `min(effectiveRequestedLimit, maxLinesPerTurn)`
independent of the remaining line budget — normalizing default-equivalent args while keeping pattern case,
so distinct raw limits that clamp identically cannot double-deliver lines or drift within a turn) maps to the
first turn that executed a **complete read** (everything requested was delivered: no clipping, omission, scan/budget cap, or truncation beyond the requested limit). A repeat skips `db.getLines` and the regex budget, delivers `Already read these exact lines in turn <N>;
choose a different range/pattern or answer now.` instead of duplicating lines in the transcript, and
reports `duplicateReads` in `details`/`structuredContent` plus `; N duplicate reads skipped` in the
answer when positive; only fully delivered reads are deduplicated, so a char-clipped read remains retryable
to page through omitted lines.

`spool-query` LLM mode and `spool-investigate` disclose `; stopped at token limit` and propagate optional
`tokenLimitHit: true` in `structuredContent` (`tokenLimitHit` is declared in `spool-query`'s `outputSchema`),
so codemode callers can detect a cut-off ephemeral answer. `queryLlm` bounds its input using the resolved
ephemeral model's `contextWindow` (including a configured `PI_SPOOL_MODEL` / `ephemeralModel`).

`spool-investigate` also hardens its ephemeral tool loop: malformed JSON `read_lines` arguments return an
`isError` toolResult (`Invalid read_lines JSON arguments; expected a JSON object`), empty or duplicate
`toolCallId`s are synthesized into unique ids (with assistant toolCall parts rewritten to match), and an
aborted signal stops cleanly with `; aborted` plus `aborted: true` in `details`/`structuredContent`.
Per-call `db.getLines` errors are caught as `isError` `read_lines failed: ...` toolResults so the loop
continues, while storage-classified errors are forwarded via `onStorageError` to the `recentStorageErrors`
ring for `/spool doctor`. Each tool call produces one non-empty `toolResult` even under a tight char budget
(16-char reserved minimum per later toolResult, whole-word prefix or readable fallback stub), and
success telemetry (`appendUsage` / `record`) is guarded so it never breaks a completed answer.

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
as budget-exceeded. Line scans are also bounded by a 100000-line match-scan cap (`LineFilter.output_max_lines`
overrides it); `db.getLines` declares `LineQueryResult.scanCapped` (in `types.ts`) and sets it when
that cap stopped the scan before exhausting candidates, in which case `matched_count` is a lower bound
and `spool-query` discloses `; matched count approximate` (`matchedApproximate: true`). `getLines` and
`findFirstMatch` share a sound SQL literal prefilter (`requiredLiterals`) — including alternations such
as `ERROR|WARN|FAIL` and `NEEDLE|NOPE` — so only candidate rows reach the JS matcher; patterns without
any mandatory literal (e.g. `\d+`) still scan up to the cap to preserve exact match counts. Stream arrival
ranges (`formatRangeSummary`) are maintained incrementally during capture and validated cheaply before
reuse, keeping the `spool-execute` and `spool-query` hot paths free of full line-table JS scans. Any degradation
is disclosed loudly in the tool header/text (`; invalid regex treated as literal substring`,
`; regex budget exceeded — partial results`, `; more lines may remain (scan capped/budget exceeded)`)
and in `details` / `structuredContent`. `spool-query` `count`/`exists` modes use `LineFilter.count_only`
so counting matches never hydrates `LineRecord` objects; storage classification, degradation notes,
metadata clipping, and forced `x-session-ephemeral: 1` headers live in one shared module (`shared.ts`).

`script_path` is confined to the effective `cwd` tree: both the script and cwd are resolved with
`realpathSync`, symlinks escaping cwd are rejected, `cwd` resolving to `/` is rejected
conservatively (a root prefix cannot prove strict containment), and scripts larger than 1 MiB are
rejected with structured errors. The default `purpose` for `script_path` is clipped to 120 chars.

`spool-query` declares `outputSchema` and returns `structuredContent` with `lineRanges` (global 1-based arrival
positions per stream, whereas `[stream:line_no]` labels are per-stream), `matched_line_nos` / `shown_line_nos`
(per-stream line numbers), `matched`, `total`, `truncated`, optional paging fields (`next_offset`, `remaining`,
`next_start_line`, `next_end_line`), `ephemeral`, `answer` (the ephemeral LLM answer text in `llm` mode), `tokenLimitHit?` (true when the
ephemeral LLM stopped at its token limit),
`count?: number` and `exists?: boolean` (for `count` / `exists` modes), and optional degradation flags (including `matchedApproximate`
when a scan cap, regex budget, or pattern `limit` early-exit makes `matched` only a lower bound, disclosed as `; matched count approximate` in
the header) so codemode scripts can consume exact line numbers, answers, range summaries, and matcher status directly.
`mode: "count"` and `mode: "exists"` reject `limit`, `offset`, `around`, and `question`, accept
`stream` / `pattern` / `regex` / `start_line` / `end_line`, and return compact two-line text plus
`{ id, mode, matched_line_nos: [], shown_line_nos: [], matched: N, total, truncated: false, count: N, exists: N > 0, ...degradationFlags, matchedApproximate? }`
without dumping matching lines into context. Paging pointers are emitted only for sequential head-to-tail selections (`mode: lines` /
`head` and `tail`), never for the non-contiguous `around`, `errors`, or `summary` modes (which keep only their
honest `; truncated` / omission disclosures) and never for text-only line clipping. For `lines` / `head`, clipped
results append `; next: offset=<next_offset> (<remaining> more matched)`, plus optional `; start_line=<lastShownLine + 1>`
(single-stream contiguous, no pattern); `start_line`/`end_line` filters prefer `next_start_line` and omit `next_offset`.
When a pattern query stopped at `offset + limit + 1` probe matches, `matched`/`remaining` are lower bounds:
the clause says `(at least <remaining> more matched; count approximate)` and `matchedApproximate: true` is set,
so the model is never told an exact count that hides later matches.
When a regex or scan cap stopped the scan, the header appends `; more lines may remain (scan capped/budget exceeded)`
without numeric paging fields. `mode: "tail"` emits only `; next: end_line=<firstShownLine - 1> (use mode lines)` for
a follow-up `mode: lines` query (no `next_offset`/`remaining`). Default `spool-execute` results show
`showing last <shown> of <total> lines (default tail); full output in SQLite` (or
`captured output in SQLite (capture was capped during recording)` when capture hit a byte/line cap; plus
`; tail text clipped to 256 chars` when the 256-char cap clips), render at most the last 2 stored lines
within that cap, and emit an accurate `next:` pointer to EARLIER lines
(`start_line=<max(1, earliestShown - tailN)> end_line=<earliestShown - 1> (earlier lines, mode lines)`
for a single shown stream, so following it returns the immediately preceding block of up to `tailN` lines, or
`mode=errors, or spool-investigate for earlier lines` for mixed streams). This `next:` pointer is a **one-step**
backward pointer to the immediately preceding block, **not** an endless backward chain; `spool-query` supports
explicit `start_line`/`end_line` (plus `offset`/`limit`, `mode: "tail"`, `mode: "errors"`, or
`spool-investigate`) to page further back. Near the context cap, whole earlier
numbered body lines are dropped with `… [result clipped]` until the pointer and every
`Hint:`/`Note:`/`dbError:`/`stderr: (empty)` trailing disclosure survive; the pointer is then recomputed from the numbered lines
actually shown (falling back to `mode=errors, or start_line=1` when no numbered line survives), so dropped lines
are never skipped. Clipped `output_lines: "all"` results use the same disclosure-preserving body shrink
(without a preview pointer) so the clip note, `Hint:`, and diagnostic notes survive, and use the truthful hint
`Hint: output was clipped; call spool-query with this id for exact lines or question="..." (clean bounded LLM).` instead of claiming full output above.
Hints are conditional to save context: default-tail results use a concise bounded hint (`Hint: full output in SQLite as <id>; call spool-query for exact lines or question="..." (clean bounded LLM).`, or `Hint: captured output in SQLite as <id> (capture was capped during recording); call spool-query for exact lines or question="..." (clean bounded LLM).` when capture was capped), small `output_lines: N` / `0` stubs use a compact hint (`Hint: stored as <id>; spool-query for output.`) rather than spending ~400 chars on the query menu, and `output_lines: "all"` uses a short inline hint (`Hint: full output above (also in SQLite); call spool-query for exact lines or question="..." (clean bounded LLM).` when complete, or the clipped/captured hints above). The full `QUERY_MENU` is reserved for results where meaningful output was omitted/truncated (>20 stored lines omitted, or capture capped), plus truncated or degraded deterministic `spool-query` results; complete `spool-query` results use a short hint (`Hint: on id "<id>", spool-query can filter exact lines or answer question="..." in a clean bounded LLM call.`). Passing `around=<N>` to `spool-query` with `mode` omitted implies `mode: "around"` (just as `question` implies LLM mode).
When stderr contains a shell parse error, `spool-execute` adds
`Note: shell syntax error; use script_path with write for multi-line or complex commands.`

`expected_ec` defaults to `0` and also accepts `"any"` (accept any exit code) or a non-empty array of allowed
codes such as `[0,1]` for grep/rg pipelines where `1` means no match; headers and `spool-list` rows display the
specifier (`any`, `0|1`, `0`).

`stdin_from` pipes stored output from an earlier `spool-execute` call straight into a new command's stdin,
without rerunning the original command or loading its output into context:

```
spool-execute { command: "grep '\\.ts$' | cut -d/ -f1 | sort | uniq -c", stdin_from: "<id>" }
```

`stdin_from` takes a call ID, unique prefix, or `"last"` (latest completed call in the current session);
`stdin_stream` selects `"stdout"` (default), `"stderr"`, or `"both"` (arrival order). Input is reconstructed
from the **sanitized stored lines** — ANSI/OSC sequences were stripped and NUL/invalid UTF-8 bytes escaped
during capture — so the piped text is not byte-identical to the original process output when such bytes
occurred. Reconstruction is capped at 5 MiB (with a disclosure if clipped), and if the source call's own
capture was capped (`truncated`), the result explicitly warns `Note: stdin source capture was capped; input
may be incomplete.` `details.stdinFrom` and `details.stdinStream` record the resolved source and stream.
`stdin_from` is incompatible with Pi's `stdin` `commandTransport` and returns a `isError: true` result in that case.

By default `spool-execute` puts only a short preview into main context — at most the last 2 stored lines
with line text capped at 256 chars total (`; tail text clipped to 256 chars` when clipped, with `… [clip]`
on a clipped line) — alongside ID, EC vs expected, `formatRangeSummary`, duration, diagnostic notes, an
accurate one-step backward `next:` pointer to earlier lines, and a concise bounded hint. Captured stdout/stderr remains
in SQLite and is queryable with `spool-query` (complete unless capture was capped during recording, which is disclosed). This is an intentional trade-off: LLMs follow defaults, so
only a small tail enters context and long sessions stay lean; **survey/read commands where every line
matters now need `output_lines: "all"`** to get full inline output (bounded by `maxContextChars` with
truthful clipping disclosure). The model-facing `description`, `promptSnippet`, `output_lines` parameter
description, and `promptGuidelines` make that choice explicit: before executing a command, decide whether
you need its output, its exit status, or both; use `output_lines: "all"` up front when every result of a
reasonably small command is needed (directory listings, git status, file searches, reading command output),
and omit `output_lines` for builds, tests, installations and other potentially verbose commands (short preview
by default). When output size is unpredictable, use `output_lines: 0` to inspect stored line and byte counts
first, then `spool-query` for only what you need. **Avoid piping through `head`, `tail` or `wc` merely to
control context consumption** — Spool then captures only the truncated pipe output, not the original command's
output; use `output_lines` (or `spool-query` on the stored call) instead. `output_lines` lets you override the
default without losing data:
`0` for zero line text (ID, EC, range summary, duration, notes, `Hint`, and `next:` pointer only), a
positive integer `N` for at most the last `N` stored lines in arrival order (`showing last <shown> of
<total> lines (output_lines=<N>); full output in SQLite` (or `captured output in SQLite (capture was capped during recording)` when capture was capped), with the same one-step backward `next:` pointer to
the immediately preceding block),
or `"all"` for full inline output. When capture itself was capped (`run.truncated`, e.g. `maxBytesPerStream` /
`maxLinesPerStream`), `"all"` never claims "full output included inline", "full output above", or "full output in SQLite": its header says
`(output_lines=all; captured output included inline; stored output was capped during capture; SQLite ID ...)`,
its hint mentions the capped SQLite copy, and `details.inline` is `false`. `details.outputLines` and
`details.outputLinesLimited` report the delivered line count and whether lines were omitted for all modes
(default tail N=2); `details.inline` is true only for `"all"` when neither display-clipped nor capture-truncated.

Commands honor Pi's Bash settings (`shellPath`, `shellCommandPrefix`) via `resolveShellConfig`, with Bash as
the default Unix shell; `shellPath` is normalized like Pi's `SettingsManager.getShellPath()` (`~` and `file://`),
and Pi's `commandTransport` (`env` for Windows Git Bash via `PI_BASH_COMMAND`, `stdin` for legacy WSL) is
honored in command mode; the `spool-execute` description stays concise (call ID, exit code, output line and
byte counts, short preview default, `output_lines`, `spool-query`, Bash settings, `stdin_from`), with SQLite,
`realpath`, and 1 MiB script details documented in the parameter descriptions and `CONTRACT.md`. Guideline
rules make the output-vs-exit-status decision explicit, discourage `head`/`tail`/`wc` context-control pipes, and
keep `expected_ec` and `purpose` optional for ordinary commands.

`spool-list` likewise declares `outputSchema` and returns `structuredContent` with `rows` (`id`, `ec`,
`expected_ec`, `purpose`, `stdout_lines`, `stderr_lines`, and optional `snippet`, `snippet_stream`,
`snippet_line_no`), `count`, `scannedCalls`, `scanCapped`, `scannedLines`, and optional degradation flags
(including `matchedApproximate` with a `; matched count approximate` header disclosure when a scan cap or
regex budget makes matches approximate) so codemode scripts can consume list results without parsing the
bounded text.

The database uses SQLite WAL mode, so committed calls survive a Pi crash and remain available for post-crash
forensics (`/spool path` shows the file location).

When SQLite reads or writes fail (`SQLITE_FULL`, `SQLITE_IOERR`, disk full, insert errors, `createCall` failures),
`spool-execute` returns a loud `SPOOL STORAGE ERROR — STOP AND REPORT TO USER` error with an embedded
`Doctor (auto):` diagnosis (DB/WAL sizes, free space, `quick_check`, call/line counts, recent storage errors), and
`details` carries `dbError` plus JSON-safe `doctor` fields. If the command already ran (`run.dbError` or a post-run
DB read failure), the banner includes the actual exit code and tells you `do NOT re-run side-effecting commands just
to recover output`; if storage failed before the command started (e.g. `createCall`), the banner says
`The command did NOT start; after fixing storage you may retry.` Near the context cap, the banner reserves room for all required lines
and strips redundant `[pi-spool] ... failed (...)` prefixes if needed so the SQLite error code/message (e.g.
`SQLITE_FULL: database or disk is full`) is preserved. Tool initialization failures include a `(try /spool doctor)`
hint. Recent storage errors (including DB initialization and read-path failures) are kept in a 10-entry ring; run `/spool doctor`
for the full readout (`quick_check` and `integrity_check`, db/wal/shm sizes, free space, counts, timestamped recent
errors, and recovery suggestions such as freeing space, checking permissions, or `/spool prune days=7 --yes`).
`/spool doctor` runs even when the DB cannot be initialized, reporting the path, file existence/sizes, free space,
the open/permissions error, recent errors, and `unavailable: DB could not open` for DB-backed checks. Diagnostics
are read-only and never throw or mask the original error: counts are always numbers and checks always strings, and
an empty `dbPath` reports `freeBytes: null` instead of statting CWD.

Read-path storage failures in `spool-query`, `spool-list`, or `spool-investigate` (e.g. `getLines`/`listCalls` throwing
`SQLITE_FULL` or `SQLITE_IOERR`) are also routed through `storageErrorResponse` and the `recentStorageErrors` ring: the
STOP banner with embedded doctor summary states `Stored output could not be read; no command was executed; fix storage
and retry the query.`, and `details` includes `readFailure: true`, `dbError`, and `doctor`.

`run.dbError` is strictly SQLite/filesystem storage errors and is classified with `isStorageError`:
storage-classified `dbError` gets the STOP banner and doctor, while a non-storage `dbError` (such as an
`appendLines` validation error) gets a bounded `isError: true` `Note: dbError: ...` with no-rerun guidance but no
disk/permissions advice, STOP banner, doctor, or ring entry. Piped stdout/stderr `error` events are
handled separately: the runner logs each error, stores a `[<stream> stream error] ...` stderr line,
and returns it in `RunCommandResultWithExtras.streamError` (never `dbError`). `spool-execute` discloses
`streamError` as a truthful `Note: <streamError> (stored output may be incomplete)` on the normal result,
without the STOP banner, doctor, or `recentStorageErrors` ring; if a real `dbError` also occurred, the
storage banner wins and the streamError note is included alongside it. The runner also guards against
hung pipes: `close` is primary, a 1s exit-drain backstop after the direct child exits kills the lingering
process group and destroys still-open stdio before settling, and a post-SIGKILL hard fallback (2.25s after
SIGKILL) destroys stdio if an escaped grandchild holds the write ends open (on Windows, `taskkill /t /f`
replaces `process.kill(-pid)`). Audit rows for ephemeral LLM calls record header names and the mandatory
`x-session-ephemeral: 1` marker but redact all other header values so configured auth headers never land in
plaintext in newly written SQLite rows (older pre-existing rows are not scrubbed).

Install: `pi install ./pi-spool` (or load with `pi -e ./pi-spool`). Run `/reload`
in an existing Pi session. Use `/spool stats`, `/spool doctor`, `/spool prune [days|days=N] [--yes]` (default 7 days,
must be > 0; use `days=1 --yes` for broad cleanup; previews before deleting and protects the current session),
`/spool path`, or `/spool help` to inspect and maintain the database.

## Configuration

Precedence: `PI_SPOOL_*` env > `<cwd>/.pi/pi-spool.json` > `~/.pi/agent/pi-spool.json` > defaults.
Config keys stay camelCase (see `CONTRACT.md` for all keys); env keys are `PI_SPOOL_DB_PATH`,
`PI_SPOOL_TIMEOUT_MS`, `PI_SPOOL_MAX_BYTES`, `PI_SPOOL_MAX_LINES`, `PI_SPOOL_INLINE_LINES`,
`PI_SPOOL_INLINE_BYTES`, `PI_SPOOL_MAX_CONTEXT_CHARS`, `PI_SPOOL_MODEL`,
`PI_SPOOL_EPHEMERAL_HEADER`, `PI_SPOOL_EPHEMERAL_INPUT_FRACTION`, `PI_SPOOL_EPHEMERAL_OUTPUT_FRACTION`,
`PI_SPOOL_EPHEMERAL_CHARS_PER_TOKEN`, `PI_SPOOL_DELETE_ENABLED`, and `PI_SPOOL_REPLACE_BASH`.
The default DB path is `<agentDir>/pi-spool/calls.sqlite` (`~/.pi/agent/pi-spool/calls.sqlite`).
`PI_SPOOL_MODEL` selects an alternative model for ephemeral queries if desired.
Ephemeral LLM input and answer sizes are bounded as fractions of the **resolved ephemeral model's**
`contextWindow` (falling back to the active model's `contextWindow` if the configured ephemeral model omits it) (default 40% input, hard cap 50%; 25% answer; conservative ~2 chars/token estimate,
with disclosed 320-char / 256-token readability floors for tiny contexts); `spool-investigate` bounds
cumulative all-turns tool-result text to ~18% of context (≤32 KiB) and cumulative answer tokens to
the answer fraction. Disclosures always report the **effective** share (e.g. config-capped at 200k
context) in `selectionNote` / prompt metadata and `ephemeralBudget` in `details` / `structuredContent`.
Non-positive `timeoutMs` (env or config file) is ignored and falls back to the 120000 ms default; the runner
clamps effective `setTimeout` delays to `[1, 2147483647]` ms to avoid `TimeoutOverflowWarning`. Internally,
`db.getLines` retains matches in a bounded ring buffer (no per-match full-row hydration), delete previews use
two aggregate count queries instead of N+1 per-call counts, and `getCall` reads at most 2 prefix matches to
detect ambiguity.
