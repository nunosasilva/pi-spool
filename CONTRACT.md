# Module contracts (v0.1)

Shared types live in `./types.ts`. All modules are ESM TypeScript, loaded by Pi via jiti.
Node >= 22.19; `node:sqlite` (`DatabaseSync`) is used directly (no external deps).

## config.ts
`export function loadConfig(opts?: { agentDir?: string; cwd?: string; env?: NodeJS.ProcessEnv }): ToolCallsConfig`
- Precedence: `PI_SPOOL_*` env > project `<cwd>/.pi/pi-spool.json` > global `<agentDir>/pi-spool.json` > defaults.
- Defaults: `dbPath = <agentDir>/pi-spool/calls.sqlite` (agentDir default `~/.pi/agent`),
  `timeoutMs = 120000`, `maxBytesPerStream = 5 * 1024 * 1024`, `maxLinesPerStream = 50000`,
  `previewLines = 5`, `inlineLineThreshold = 1000`, `inlineByteThreshold = 8192`
  (the inline thresholds are retained for config compatibility; `spool-execute` now always returns a
  short tail by default unless `output_lines: "all"` is passed, so they no longer govern default output),
  `maxContextChars = 10 * 1024` (10 KiB; `index.ts` clamps the effective cap to at least 2048 chars),
  `maxQueryLines = 200`, `llmInputLines = 160`, `llmInputChars = 16000`
  (small-model-safe defaults; `queryLlm` further caps effective input from `ctx.model.contextWindow` — see below),
  `ephemeralModel = undefined` (use active `ctx.model`),
  `ephemeralHeader = { "x-session-ephemeral": "1" }`, `ephemeralMaxTokens = 2048`,
  `deleteEnabled = true`, `replaceBash = true`.
- Env overrides: `PI_SPOOL_DB_PATH`, `PI_SPOOL_TIMEOUT_MS`, `PI_SPOOL_MAX_BYTES`,
  `PI_SPOOL_MAX_LINES`, `PI_SPOOL_INLINE_LINES`, `PI_SPOOL_INLINE_BYTES`,
  `PI_SPOOL_MAX_CONTEXT_CHARS`, `PI_SPOOL_MODEL`,
  `PI_SPOOL_EPHEMERAL_HEADER` (JSON object),
  `PI_SPOOL_DELETE_ENABLED`, `PI_SPOOL_REPLACE_BASH`.
- Config file may set any of the same keys (camelCase).

## db.ts
`export const MAX_PATTERN_CHARS = 500`,
`export const REGEX_SCAN_BUDGET_MS = 300`, `export const LIST_REGEX_SCAN_BUDGET_MS = 500`,
`export const REGEX_BUDGET_ERROR = "Regex scan time budget exceeded; simplify pattern or use regex: false"`.
`export interface RegexBudget { deadlineMs: number; calls: number }`,
`export function createRegexBudget(timeoutMs: number): RegexBudget`.
`export function makePatternMatcher(filter?: Pick<LineFilter, "pattern" | "regex">, budget?: RegexBudget): ((text: string) => boolean) | undefined`
- Shared case-insensitive hybrid regex/substring matcher; throws if `pattern.length > MAX_PATTERN_CHARS`.
  Regex modes test **full lines** (no per-line regex input cap). `regex: false` forces native
  `String.includes` literal substring matching over full lines with **no regex deadline** (still
  bounded by line-scan caps: 5000 per call for `findFirstMatch`/`listCallsWithMatches`, 100000 for
  `getLines` and global `listCallsWithMatches`).
- Hybrid regex: native `RegExp` is used for screened-safe patterns (fast path); risky patterns
  (nested/overlapping quantifiers such as `(a+)+b`, `.*.*.*b`, `(a|aa)+`) are compiled by
  `compileSafeRegex` (`./safe-regex.ts`) into a Thompson NFA and simulated with active-state sets
  plus epsilon-closure per position: O(text.length × states) with no V8 backtracking, so they are
  evaluated safely and never rejected as "catastrophic". Invalid or unsupported syntax
  (backreferences, lookaround, named groups, invalid escapes/syntax, nesting depth > 32, or more
  than 4000 compiled states) falls back to case-insensitive literal substring matching and sets
  `regexFallback: true` on `LineQueryResult`/`CallListResult`. Compiled NFAs are cached in a
  bounded Map (max 32 patterns); NFAs with more than 500 states are not cached to bound memory use.
- Wall-clock safety: regex modes share a `RegexBudget.deadlineMs` checked on every `matcher(text)`
  call and inside long NFA simulations (before starting and every 256 characters). Defaults: 300ms
  for a single `getLines`/`findFirstMatch`/around scan, 500ms shared across an entire `spool-list`
  operation (`listCallsWithMatches` scan + all `findFirstMatch` snippets via one `regex_budget`,
  also accepted by `listCallsWithMatches` as `opts.regex_budget`), and 1000ms cumulative regex
  scan time (excluding model latency) across all `read_lines` calls of a `spool-investigate`
  invocation. `regex: false` literal mode has
  no regex deadline. Budget expiry is **not** a hard error: `getLines` and `listCallsWithMatches`
  stop scanning and return partial results with `budgetExceeded: true`, whereas `findFirstMatch`
  returns `LineRecord | undefined` and reports `budgetExceeded` (and `regexFallback`) through its
  optional 4th `out` argument when a regex matcher threw `REGEX_BUDGET_ERROR`. `index.ts` relies
  solely on that `out` argument for snippet-phase budget disclosure.
- `LineQueryResult` and `CallListResult` gain optional `regexFallback?: boolean`,
  `budgetExceeded?: boolean`, `inputTruncated?: boolean` so `index.ts` can loudly disclose
  degradation in tool text, `details`, and `structuredContent`. `inputTruncated` is vestigial and
  always `false` now that the 2048-char regex input cap is gone (kept for schema and backward
  compatibility).
- Used by `ToolCallsDB.getLines`, `ToolCallsDB.findFirstMatch`, `ToolCallsDB.listCallsWithMatches`,
  and `index.ts` around mode so limits and semantics stay identical.

`export class ToolCallsDB` with constructor `(dbPath: string)`.
- Creates parent dir, opens SQLite with WAL + `foreign_keys = ON` + `busy_timeout = 5000`. WAL mode keeps committed calls durable across crashes, so stored output remains recoverable for post-crash forensics.
- Tables: `calls` (PK `id`, columns per `CallRecord`), `lines` (autoincrement `id`, `call_id` FK ON DELETE CASCADE,
  `seq`, `stream`, `line_no`, `text`), `ephemeral_queries` (columns per `EphemeralQueryRecord`).
- Indexes: `calls(started_at)`, `calls(pi_session_id)`, `lines(call_id, stream, line_no)`.
- Methods:
  - `createCall(rec: NewCallRecord): void`
  - `finishCall(id: string, patch: CallPatch): void` (throws if the call row is missing, e.g. deleted mid-run)
  - `appendLines(id: string, lines: LineInput[]): void` (transaction)
  - `getCall(idOrPrefix: string): CallRecord | undefined` (exact match first; else unique prefix; throws on ambiguous prefix)
  - `listCalls(opts: ListOptions): CallRecord[]` (newest first, case-insensitive literal substring `filter` matches purpose OR command OR id via LIKE; `current_session_only` takes precedence over `session_id` in `index.ts`; delegates to `listCallsWithMatches`)
  - `listCallsWithMatches(opts: ListOptions = {}): CallListResult` where
    `CallListResult = { calls: CallRecord[]; scanCapped: boolean; scannedCalls: number; scannedLines: number; regexFallback?: boolean; budgetExceeded?: boolean; inputTruncated?: boolean }`.
    `ListOptions` also accepts `output_pattern`, `output_regex`, `output_max_lines`,
    `output_max_lines_per_call`, and `regex_budget` (optional shared `RegexBudget`; defaults to a
    fresh 500ms budget when `output_pattern` is set).
    When `output_pattern` is non-empty, scans stored `lines.text` newest-call-first using the shared
    hybrid matcher (same regex/substring semantics as `getLines`; throws if `output_pattern.length > 500`)
    and returns calls with at least one matching line under bounded line budgets (defaults: 100000 lines
    globally, 5000 lines per call; overridable via `output_max_lines` / `output_max_lines_per_call`).
    Budget expiry returns partial results with `budgetExceeded: true` rather than throwing, and
    literal-substring fallback sets `regexFallback: true`.
    `scanCapped` is true when a budget stopped the scan before satisfying `limit` or exhausting candidates;
    `scannedCalls` / `scannedLines` report the work done. Without `output_pattern` there is no line scan
    (`scanCapped: false`, `scannedLines: 0`). FTS5 is deliberately not used: output is arbitrary ANSI/UTF-8
    escaped log text with regex patterns and per-call bounded scanning, and the shared JS matcher keeps
    `spool-list`, `spool-query`, and around-mode semantics identical without a second index to maintain or migrate.
  - `findFirstMatch(idOrPrefix: string, filter?: LineFilter, budget?: RegexBudget, out?: { regexFallback?: boolean; budgetExceeded?: boolean }): LineRecord | undefined`
    - Streams lines via `stmt.iterate` pushed down by call/stream/line_no and returns on the FIRST match,
      scanning at most 5000 lines per call (`DEFAULT_OUTPUT_MAX_LINES_PER_CALL`); returns `undefined` when
      there is no pattern, no match within the cap, or the shared regex budget expired (never throws on
      budget expiry). Honors `stream`, `start_line`, `end_line`, `pattern`, and `regex`; ignores `limit`,
      `offset`, and `tail`. Uses `budget ?? filter?.regex_budget` when supplied (otherwise a fresh 300ms budget). Optional `out`
      receives `regexFallback` (matcher degradation) and `budgetExceeded` (true when the regex budget
      aborted the scan), initialized to `false` at entry. Used for `spool-list` snippets so each returned call
      costs O(1) lines in the common case.
  - `getLines(id: string, filter?: LineFilter): LineQueryResult` (`LineFilter.regex_budget?: RegexBudget` optionally injects a shared/override regex budget instead of the default 300ms one; `findFirstMatch` honors `budget ?? filter?.regex_budget`)
    - Resolves `idOrPrefix` too; filters by stream, regex/substring `pattern`, `start_line`/`end_line` (per-stream line_no),
      `tail`, `limit`, `offset`; returns total matched count before limit and `truncated` boolean.
    - Regex uses the hybrid matcher over full lines (native screened-safe RegExp or linear-time Thompson
      NFA; invalid/unsupported regex falls back to literal substring with `regexFallback: true`); the
      matcher branch stops after `offset + limit + 1` matches when `tail === undefined` and caps its scan
      at 100000 lines.
    - Exceeding the regex scan budget (default 300ms, or an injected `RegexBudget`) returns partial results
      with `budgetExceeded: true` instead of throwing `REGEX_BUDGET_ERROR`.
  - `getStreamRanges(callIdOrPrefix: string, maxRanges = 10): StreamRangeSummary` and `formatRangeSummary(summary): string` — contiguous global 1-based `[start, end]` arrival (`seq`) position ranges per stream (so stderr interleaving is visible), with `omittedRanges` + `firstLine`/`lastLine` global anchors when capped; formatted as `lines: N total (arrival positions: stdout A [...], stderr B [...])` with `positionBasis: "global_arrival_position"` on the summary (≤240 chars, truthful `+N more ranges (first=..., last=...)` disclosure when space permits within the 240-char cap). Note: these are global arrival positions, whereas `query` result labels `[stream:line_no]` use per-stream line numbers.
  - `previewDelete(opts: Omit<DeleteOptions, "confirm">): DeleteResult` (dry-run using the same selection logic, no mutation)
  - `deleteCalls(opts: DeleteOptions): DeleteResult`
    - Requires `opts.confirm === true`, else throws.
    - If `opts.id` given: takes precedence over `older_than_days`/`before`; deletes that single call (prefix allowed)
      regardless of age, unless it belongs to `current_session_id` and `!include_current` (throw with clear message).
    - Else deletes calls matching `older_than_days` (compare `started_at` to now) and/or `before` (compare `id`/started_at prefix/ISO date),
      excluding current session unless `include_current`. `before` date/timestamp cutoffs are interpreted as UTC (`Z`)
      when no explicit timezone offset is supplied (e.g. `2026-01-05` → `2026-01-05T00:00:00.000Z`).
  - `recordEphemeralQuery(row: EphemeralQueryRecord): void`
  - `stats(): { calls: number; lines: number; ephemeral_queries: number; dbPath: string }`
  - `close(): void`

## safe-regex.ts
`export const REGEX_BUDGET_ERROR = "Regex scan time budget exceeded; simplify pattern or use regex: false"`
`export interface SafeRegex { test(text: string, deadlineMs?: number): boolean }`
`export function compileSafeRegex(pattern: string): SafeRegex`
- Case-insensitive boolean-only matcher for a JS regex subset: literals and escaped metachars, `.`,
  `[...]`/`[^...]` classes (ranges, shorthand escapes, control escapes), `\d\D\w\W\s\S`, `\n\r\t\0`,
  `^`/`$`, `\b`/`\B`, `(...)`/`(?:...)`, `|`, concatenation, and `*`/`+`/`?`/`{n}`/`{n,}`/`{n,m}`
  (optional lazy `?` ignored; `MAX_REPEAT = 1000` caps explicit `{n}`/`{n,}`/`{n,m}` bounds).
  Compiled to a Thompson NFA with epsilon/zero-width-assertion
  transitions and simulated via epsilon-closure over active-state sets (visited set prevents epsilon
  cycles from looping); O(text.length × states), no recursion over text, cached in a bounded Map
  (max 32 patterns; NFAs with > 500 states are not cached to bound memory).
- When `deadlineMs` is provided, `test` checks `Date.now() > deadlineMs` before starting and every
  256 characters in the simulation loop, throwing `REGEX_BUDGET_ERROR` on expiry so a single heavy
  NFA cannot run past the caller's wall-clock budget.
- Throws `SyntaxError` for backreferences, lookaround, named groups, invalid syntax, nesting depth
  > 32, explicit quantifier bounds > `MAX_REPEAT = 1000` (`a{1001}` → `quantifier exceeds 1000`),
  or > 4000 compiled states. The Parser enforces the `MAX_REPEAT` bound before compilation, so
  `a{1001}` fails on the repeat bound before the 4000-state cap can fire.

## runner.ts
`export function generateCallId(now?: Date): string`
- Format `YYYYMMDD_HHMMSS_ms_<8-char hex>` where hex derives from time + pid + random bytes (collision-resistant).

`export interface ShellConfigLike { shell: string; args: string[]; commandPrefix?: string; commandTransport?: "env" | "stdin" }`
`export function resolveShellConfig(shellPath?: string, commandPrefix?: string): ShellConfigLike`
- Resolves Pi's shell configuration for Bash compatibility: normalizes `shellPath` the same way Pi's
  `SettingsManager.getShellPath()` does (expands `~` via `homedir()`, converts `file://` via `fileURLToPath`)
  before delegating to `getShellConfig(shellPath)` from `@earendil-works/pi-coding-agent` when available,
  otherwise falls back to `/bin/bash` (or `bash` on PATH) with `["-c"]` on Unix and `sh -c` elsewhere;
  a custom `shellPath` must exist. Copies `commandTransport` when present and appends `commandPrefix`
  when provided. `index.ts` passes `resolveShellConfig(ctx.getSettings?.().shellPath, ctx.getSettings?.().shellCommandPrefix)`
  into `runCommand` via `RunCommandOptions.shellConfig` (guard `ctx.getSettings?.()` for test mocks).

`export type RunCommandResultWithExtras = RunCommandResult & { dbError?: string; binaryDetected?: boolean; ansiStripped?: boolean }`
- Backwards-compatible extension of `RunCommandResult` (which stays unchanged in `types.ts`) carrying diagnostics.

`export async function runCommand(opts: RunCommandOptions): Promise<RunCommandResultWithExtras>`
- `db.createCall` at start; spawn via `opts.shellConfig ?? resolveShellConfig()` with `cwd`, `env`,
  `detached: true` (own process group). In command mode, honor `commandTransport` (default `"argv"`):
  `"env"` sets `PI_BASH_COMMAND` to `commandPrefix ? commandPrefix + "\n" + command : command` in the child
  env and spawns `[shell, ...args]` (Pi's Git Bash wrapper unsets the var itself); `"stdin"` spawns
  `[shell, ...args]` with `stdio: ["pipe", "pipe", "pipe"]` and writes the command to stdin (EPIPE ignored);
  default `"argv"` spawns `[shell, ...args, commandPrefix ? commandPrefix + "\n" + command : command]`.
  When `RunCommandOptions.stdinText` is defined, spawn with `stdio: ["pipe", "pipe", "pipe"]` and
  write `stdinText` to `child.stdin` via `.end(text, "utf8")`, ignoring EPIPE/destroyed-stream errors
  (e.g. `head -1` closing stdin early); `stdinText` cannot be combined with
  `shellConfig.commandTransport === "stdin"` and `runCommand` rejects with
  `stdinText cannot be combined with stdin commandTransport` before creating a call row.
  When `RunCommandOptions.scriptPath` is set, spawn `[shell, scriptPath]` instead (relative to `cwd` or absolute;
  `commandPrefix` is not applied in script mode), still storing `opts.command` (e.g. `[script:<resolved path>]`)
  in `calls.command`; validates the script is an existing readable regular file before spawning and reports an
  EC -1 `[spawn error]` stderr line otherwise.
- Stream stdout and stderr separately, preserving shared `seq` arrival order; store lines with per-stream `line_no`
  (1-based) via batched `db.appendLines` (at most 100 lines or 100ms per batch).
- Output sanitization happens on decoded chunks BEFORE line splitting, byte/line cap accounting, and `clipUtf8`:
  - CRLF is normalized: a trailing `\r` on a `\n`-terminated line is stripped.
  - ANSI/OSC control sequences are stripped: CSI (`ESC [ ... @-~`), OSC (`ESC ] ... BEL` or `ESC \`), and
    2-byte `ESC @-Z\ -_` sequences, with incomplete escapes (including OSC split right after `ESC`) carried across
    chunk boundaries up to a 4096-char pending bound; pathological longer fragments are emitted literally as
    escaped control text. At stream end, any remaining incomplete escape plus `StringDecoder.end()` bytes is flushed
    as escaped control text so raw `ESC`/`BEL` never reach stored lines. `ansiStripped: true`
    is set on the result when any sequence was removed.
  - NUL (`\0`) and invalid UTF-8 (`U+FFFD` from `StringDecoder`, including trailing bytes at stream end) are escaped
    as `\\0` and `\\uFFFD` in stored lines; `binaryDetected: true` is set on the result when either occurred.
    Any surviving raw `ESC`/`BEL` control characters are escaped as `\\x1b`/`\\x07` without setting `binaryDetected`.
  - `clipUtf8` keeps stored lines valid UTF-8 at the 64 KiB per-line cap (no replacement character at the clip point).
- Enforce `maxBytesPerStream` and `maxLinesPerStream`: after cap, keep draining stream (discard data) and set `truncated`.
- Enforce `timeoutMs` and `opts.signal`: kill entire process group (SIGTERM, then SIGKILL after 2s); set `killed`, `timedOut`.
- Exit code: `code` from close, or `128 + signal` if signaled, or -1 on spawn error (write error text into stderr line).
- Always `db.finishCall` with actual EC, duration, counts, flags, `expected_ec_matched`; DB failures (including the call
  row being deleted mid-run) are logged and reported via `dbError` rather than rejected or silently ignored.
- Never rejects on nonzero exit code (that's a normal result to report).

## query.ts
`export function formatLines(lines: LineRecord[]): string` → `[stdout:12] text` per line.
`export function selectLlmWindow(result: LineQueryResult, opts: { llmInputLines: number; llmInputChars: number }): LineRecord[]`
`export function selectLlmWindowDetailed(result: LineQueryResult, opts: { llmInputLines: number; llmInputChars: number }): { lines: LineRecord[]; clipped: boolean }`
- Deterministic prefilter to bound LLM input: prioritize stderr lines + lines matching error/warning-ish patterns
  (including uppercase `FAIL` / `FAILURE`, via `fail(?:ed|ure)?s?`) + head/tail of stdout, preserving `seq`
  order; hard cap on lines and chars. `clipped` is true when a line was cut to the char budget or skipped
  because of it.
`export const EPHEMERAL_SYSTEM_PROMPT: string` — short, fixed system prompt (cache-friendly).
`export function effectiveLlmBudget(config: ToolCallsConfig, contextWindow?: number): { llmInputLines: number; llmInputChars: number }`
- Caps config values to `llmInputLines <= 160` and, when `ctx.model.contextWindow` is available,
  `llmInputChars <= floor(contextWindow * 0.5 * 2.5)`; smaller explicit config values are honored.

`export async function queryLlm(ctx, db, args: { call: CallRecord; question: string; pattern?: string; regex?: boolean; stream?: string; config: ToolCallsConfig; signal?: AbortSignal }): Promise<{ text: string; linesProvided: number; model: string; selectionNote: string; usage?: unknown }>`
- Uses `ctx.modelRegistry.complete(model, { systemPrompt: EPHEMERAL_SYSTEM_PROMPT, messages: [{ role: "user", content }] }, { headers, signal, maxTokens: config.ephemeralMaxTokens })`
  where `model` = config.ephemeralModel resolved via `ctx.modelRegistry.find(provider, id)` or `ctx.model`;
  if `config.ephemeralModel` is set but cannot be resolved, throws `Configured ephemeral model not found: <spec>`.
- `headers` always merges `config.ephemeralHeader` (dropping any case-variant `x-session-ephemeral` key) with `"x-session-ephemeral": "1"`.
- Bounds selected lines with `effectiveLlmBudget(config, ctx.model?.contextWindow)`; treats `stopReason === "error"` or `"aborted"` as a failure even when partial text exists.
- Formats user content with call metadata (id, purpose, command, EC expected/actual, selection policy) + formatted candidate lines with line numbers + the question.
- Returns `selectionNote` stating the exact selection policy and counts: `all N stored lines provided` when complete and unclipped, or `ephemeral selection: X of N lines (stderr and error-like lines prioritized, plus stdout head/tail)` plus pattern/stream filter, character-clipping, runner-cap, and degradation caveats (`; invalid regex treated as literal substring`, `; regex budget exceeded — partial results`, `; input truncated`) when applicable.
- Calls `pi.appendUsage({ kind: "ephemeral", provider, model, usage, note: "pi-spool query" })` when usage is available,
  and `db.recordEphemeralQuery(...)` including `header_sent`.
- Propagates `regexFallback`, `budgetExceeded`, and vestigial `inputTruncated` (always `false`) from `db.getLines` on its `QueryLlmResult`, appends them to `selectionNote`, and includes explicit metadata lines (`regex_fallback`, `regex_budget_exceeded`, `input_truncated`) in the ephemeral prompt so `index.ts` can consume the flags directly and disclose degradation in LLM mode.
- Does NOT mutate main session history/messages.

## investigate.ts
`export const INVESTIGATE_SYSTEM_PROMPT: string` — short fixed system prompt for the paged ephemeral agent (tells the model not to re-read the same range or pattern twice).
`export const investigateOutputSchema` — TypeBox schema: `{ id, mode, answer, turns, lines_provided, ranges_shown, ephemeral, regexFallback?, budgetExceeded?, inputTruncated?, linesOmittedByCharBudget?, lineTextClipped?, tokenLimitHit?, pendingToolCalls?, stoppedAtMaxTurns?, rangesOmitted?, duplicateReads? }`.
`export async function investigate(deps: InvestigateDeps, args: InvestigateArgs): Promise<InvestigateResult>`
- Bounded tool-using ephemeral LLM over ONE stored call (`spool-investigate`). Only tool exposed: `read_lines` (read-only over `db.getLines(call.id, ...)`, with `start_line`/`end_line`/`stream`/`pattern`/`regex`/`limit`; no shell, no files, no main-session context, no recursion). Initial `stream`/`pattern`/`regex` arguments are **defaults** for `read_lines` that the ephemeral model may override to follow multi-hop clues; patterns over `MAX_PATTERN_CHARS` (500) throw before the first model request.
- Per-turn cumulative line/char/tool-call budget: `maxLinesPerTurn` (default 300, max 1000), `maxToolCallsPerTurn` (default 6, max 12), and a cumulative all-turns ephemeral transcript char budget `totalCharBudget = deriveCharBudget(deps, model)` derived solely from the resolved ephemeral `model.contextWindow ?? deps.model.contextWindow` (capped at 32768, floor 320; independent of the main-session `maxContextChars` bounder). Cumulative regex scan time across the whole agent loop is capped at `INVESTIGATE_REGEX_BUDGET_MS = 1000` **excluding model inference latency**: `remainingRegexMs` starts at 1000, and only `read_lines` scans that actually run regex matching (effective pattern is a non-empty string and effective `regex !== false`) create a fresh `createRegexBudget(remainingRegexMs)` via `LineFilter.regex_budget` and subtract that scan's measured elapsed time; literal/no-pattern scans get no `regex_budget` and are not charged (they remain bounded by the 100k-line scan cap), so a slow model turn or slow non-regex read never expires the regex budget. Expiry returns partial results with `budgetExceeded: true`, disclosed loudly in tool headers, `details`, `structuredContent`, and the main-context stub. `read_lines` tool results are clipped by a dedicated ephemeral clipper (8192-char per-line cap + `turnCharBudget` total with `… [result clipped]`), NOT by the main-session `boundContext`; `deps.boundContext` bounds only the final answer returned to the main session and telemetry strings. `linesProvided`, `rangesShown`, `linesOmittedByCharBudget`, and `lineTextClipped` are computed from the actually delivered tool-result text. Each turn gets `currentTurnCharBudget = min(turnCharBudget, max(0, totalCharBudget - charsUsedAllTurns))` where `turnCharBudget = max(320, floor(totalCharBudget / maxTurns))`, so the per-turn floor cannot multiply past the cumulative ceiling; tool results (including error results) are bounded by `currentTurnCharBudget`. The declared `turnCharBudget` is stated in the `read_lines` tool description (`~<turnCharBudget> characters across all results`); exceeding the per-turn line, char, or tool-call budget appends an `isError` `read_lines budget exhausted for this turn` toolResult instead of calling `db.getLines`.
- Uses `ctx.modelRegistry.streamSimple(model, { systemPrompt, messages, tools }, { headers, signal, maxTokens })` for up to `maxTurns` (default 6, max 16); `headers` always forces `x-session-ephemeral: 1` (stripping case variants) on EVERY turn; model resolved from `config.ephemeralModel` or `deps.model`.
- Appends `{ role: "toolResult", toolCallId, toolName, content, isError, timestamp }` for each executed `read_lines` call, tracks `linesProvided` and `rangesShown` (`stdout:1-100` style, capped at 20 with `rangesOmitted` = count of dropped ranges and `; +N more ranges` disclosure), and propagates `regexFallback`/`budgetExceeded`/`inputTruncated`. Tool calls emitted on the final turn are NOT executed or counted in `linesProvided`/`rangesShown`; they are reported via `pendingToolCalls` and `stoppedAtMaxTurns` (`; stopped at max turns (N) with K pending tool calls`). Fails on `stopReason === "error" | "aborted"` or `errorMessage`; sets `tokenLimitHit` (`; stopped at token limit`) whenever `stopReason === "length"`, including turns with tool calls. Tool-result headers disclose `; line text clipped` and `; N lines omitted by char budget (more lines available)`; the final text preserves disclosures such as `; +N more ranges` even when `boundContext` clips a long answer (shrinking the answer body rather than the suffix).
- Repeated-read deduplication: executed `read_lines` calls are tracked in a `Map<string, number>` keyed by a canonical signature of the effective filter (stream, pattern, regex, start_line, end_line, and effective requested limit) → first turn number. Normalization collapses default-equivalent values (omitted/`""` pattern, omitted/`"both"` stream, omitted/`true` regex, omitted/`1` start_line, omitted/default `maxLinesPerTurn` limit; empty pattern ignores regex), preserves the pattern string case-sensitively, and normalizes booleans to `true`/`false`. Before calling `db.getLines`, a matching signature does NOT query the DB, charge the regex budget, or add to `linesProvided`/`rangesShown`/`linesOmittedByCharBudget`; instead it pushes an `isError: false` toolResult (`Already read these exact lines in turn <firstTurn>; choose a different range/pattern or answer now.`, bounded by the same ephemeral tool-result budget) and increments `duplicateReads`. `duplicateReads` appears in `details`/`structuredContent` and the final answer disclosure (`; N duplicate reads skipped`) only when positive.
- Appends usage per turn via `appendUsage({ kind: "ephemeral", note: "pi-spool investigate" })`, records one `ephemeral_queries` row (`mode: "investigate"`), and returns `{ text, details, structuredContent }` with `answer` so codemode callers receive the ephemeral answer. `details` and `structuredContent` include `linesOmittedByCharBudget`, `lineTextClipped`, `tokenLimitHit`, `pendingToolCalls`, `stoppedAtMaxTurns`, `rangesOmitted`, `duplicateReads`, and the degradation flags only when true/positive.

## index.ts
- Default export `function (pi: ExtensionAPI)`.
- `loadConfig({ agentDir: getAgentDir(), cwd: ctx.cwd ... })` lazily on `session_start` / first tool call; keep one DB handle per Pi process. `ensureState` returns `{ config, db, bounder }` where `bounder` is a `ContextBounder` built from `config.maxContextChars` (clamped to a minimum of 2048 chars). Every tool result and error/catch message goes through `bounder`: `boundContextDetailed` / `boundContext` clip individual formatted lines at `MAX_CONTEXT_LINE_CHARS = 8192` and the total assembled text at `bounder.maxChars` (`maxContextChars`, default 10 KiB); `boundFormattedLinesDetailed` applies that to `formatLines` output; `bodyBudgetFor(header, hint)` reserves header + hint + margin from the cap. 10 KiB (not 8 KiB) is the default to keep worst-case main-context output near ~2.5k tokens while leaving room for an 8 KiB single-line inline result under `output_lines: "all"`.
- Register tools: `spool-execute`, `spool-query`, `spool-investigate`, `spool-list`, `spool-delete` (TypeBox schemas).
- Line range map: `spool-execute` and deterministic `spool-query` headers use `formatRangeSummary(db.getStreamRanges(id))` — `lines: N total (arrival positions: stdout ..., stderr ...)` with at most 10 ranges per stream and truthful `+N more ranges (first=..., last=...)` disclosure when space permits (within the 240-char cap) — and expose `details.lineRanges`; `spool-query` `outputSchema`/`structuredContent` also include optional `lineRanges`, and LLM-mode `spool-query` exposes `lineRanges` in `details`/`structuredContent` (without `formatRangeSummary` in its header/text). Ranges are global 1-based arrival positions, while `query` result labels `[stream:line_no]` use per-stream line numbers.
- `spool-execute`: uses `resolveShellConfig(ctx.getSettings?.().shellPath, ctx.getSettings?.().shellCommandPrefix)` for Bash compatibility (Pi's `shellPath` / `shellCommandPrefix` settings; guarded `ctx.getSettings?.()` for test mocks), passing the resulting `shellConfig` into `runCommand`. Its model-facing `description` is concise (~3 sentences: execute a command in the working directory, usually pass only `command`, use `spool-query` with the returned ID, and `output_lines` overrides returned line text), with SQLite/repath/1 MiB details moved into parameter descriptions. Accepts exactly one of `command` or `script_path` (plus optional `expected_ec` (`ExpectedEc`: integer default 0, `"any"`, or a non-empty integer array such as `[0,1]` for grep pipelines), `purpose`, `cwd` (absolute or relative to session cwd), `timeout_ms`, and `output_lines` (`0`, positive integer, or `"all"`)); passes `expectedEc` to `runCommand` and displays `(expected ${formatExpectedEc(spec)})` in its header; `script_path` is resolved relative to the effective cwd, validated as an existing readable regular file <= 1 MiB (`1048576` bytes), and confinement-checked using `realpathSync` on both the script and `runCwd`: the resolved script realpath must be strictly inside the resolved cwd tree (`startsWith(realCwd + sep)`), with `realCwd === "/"` rejected conservatively (a root prefix cannot prove strict containment), so symlinks escaping cwd are rejected with a structured `errorResult` (`details.reason = "outside_cwd"`). The **canonical** paths (`realScript` as `scriptPath`, `realCwd` as `cwd`) are passed to `runCommand` (which runs `[shell, scriptPath]`) to prevent symlink rebinding (TOCTOU) between validation and spawn, while the DB stores the display command `[script:<resolved path>]`; `purpose` defaults to `truncate("script: " + params.script_path, 120)`. Composes with `write` for multi-line scripts without shell quoting gymnastics. **Default short tail** (when `output_lines` is omitted): `DEFAULT_TAIL_LINES = 2` and `DEFAULT_TAIL_CHARS = 256` — show at most the last 2 stored lines in arrival `seq` order as `[stream:line_no] ...`, with total rendered line text capped at 256 chars (`renderDefaultTail` keeps as many trailing lines as fit, clips an oversized line with `… [clip]` after the shared 8192-char per-line cap, and discloses `; tail text clipped to 256 chars`). The stub always includes ID, EC vs expected, `formatRangeSummary` + byte counts, duration, diagnostic notes, an accurate `next:` pointer to EARLIER lines when earlier lines remain (`start_line=<max(1, earliestShown - tailN)> end_line=<earliestShown - 1> (earlier lines, mode lines)` for a single shown stream, so following it returns the immediately preceding block of up to `tailN` lines, or `mode=errors, or spool-investigate for earlier lines` for mixed streams, since `start_line`/`end_line` are per-stream). This `next:` pointer is a **one-step** backward pointer to the immediately preceding block, **not** an endless backward chain; `spool-query` supports explicit `start_line`/`end_line` (as well as `offset`/`limit`, `mode: "tail"`, `mode: "errors"`, or `spool-investigate`) to page further back. Conditional hints keep context lean: the full `QUERY_MENU` (~280 chars) is used only when meaningful output was omitted/truncated (`shown < total` and `total > SMALL_OUTPUT_LINES = 20`, or `run.truncated`); complete results use short hints (`Hint: full output in SQLite as <id>; call spool-query for filters/question.` for default tail with complete capture, `Hint: captured output in SQLite as <id> (capture was capped during recording); call spool-query for filters/question.` when `run.truncated`, `Hint: stored as <id>; spool-query for output.` for small `output_lines: N`/`0`, `inlineHint()` for `"all"`), so `output_lines: 0` on a small command does not spend ~715 chars on the menu. Header clause: `showing last <shown> of <total> lines (default tail); full output in SQLite` (or `captured output in SQLite (capture was capped during recording)` when `run.truncated`) + `; tail text clipped to 256 chars` when clipped; the final assembled text goes through `bounder.boundContextDetailed`, and when near the cap it drops whole earlier numbered body lines (with `… [result clipped]`) until the pointer and every `/^(Hint:|Note:|dbError:|stderr: \(empty\)$)/` trailing disclosure survive, then recomputes the `next:` pointer from the numbered lines actually surviving in the final stub (falling back to `mode=errors, or start_line=1` when no numbered line survives), so dropped lines are never skipped and disclosures are never silently lost. Clipped `output_lines: "all"` output uses the same disclosure-preserving shrink (without adding a preview pointer) so the top clip note, `Hint:`, and diagnostic notes survive, and uses the truthful hint `Hint: output was clipped; call spool-query with this id for full stored output.` instead of claiming full output above. Stored output remains queryable in SQLite for `spool-query` (complete unless capture was capped during recording). **Intentional trade-off:** LLMs follow defaults, so only a short tail enters context to keep long sessions lean; survey/read commands that need every line inline must now explicitly pass `output_lines: "all"`. Diagnostic notes: `stderr: (empty)` when `run.stderrLines === 0`, plus a note when the final pipeline stage is a likely "no match" filter (`grep`, `egrep`, `fgrep`, `rg`, `test`, `[`), ignoring unquoted shell comments and respecting `;`/`&&`/`||` command boundaries; suppressed when `timedOut` or `killed` (capture truncation alone does not suppress it, since it does not change the exit code). When `run.binaryDetected` or `run.ansiStripped` is true, appends a concise `Note:` (`binary/invalid UTF-8 bytes detected; NUL and invalid sequences were escaped in stored lines.` and/or `ANSI escape sequences were stripped from stored lines.`) before the final `bounder.boundContext`; the same flags are exposed in `details` when true. When stored stderr contains a shell parse error (`Syntax error:`, `redirection unexpected`, `unexpected EOF`, `syntax error near`), appends `Note: shell syntax error; use script_path with write for multi-line or complex commands.` before the final bounding. `details.outputLines` (actually rendered line count) and `details.outputLinesLimited` (`outputLines < total stored lines`) are present for ALL modes including the default (default tail N=2); `details.inline` is `true` only for `output_lines: "all"` when neither the body nor the assembled stub was clipped. Optional `output_lines` overrides the default: `0` shows zero line text (keeps ID/EC/range summary/duration/`stderr: (empty)`/no-match/shell-syntax/binary/ANSI notes, a conditional `compactHint` / `stubHint`, and `next: spool-query id <id> mode=errors, or start_line=1` when lines exist); positive `N` renders at most the last `N` stored lines via `renderBudgetedBody` (8192-char per-line and `maxContextChars` total bounding, `; line text clipped` / `; display clipped` disclosures), with header `showing last <shown> of <total> lines (output_lines=<N>); full output in SQLite` (or `captured output in SQLite (capture was capped during recording)` when `run.truncated`), the same one-step backward `next:` pointer to the immediately preceding block, and a conditional `compactHint` / `stubHint`; `"all"` forces the full inline body (never a preview stub). When `run.truncated` (capture limit discarded data), it never claims "full output included inline", "full output above", or "full output in SQLite": the header says `(output_lines=all; captured output included inline; stored output was capped during capture; SQLite ID ...)` (or `captured output clipped to context cap` when also display-clipped), `details.inline` is `false`, and the hint is `Hint: captured output above (SQLite copy was capped); call spool-query for filters/question.`; otherwise `(output_lines=all; full output included inline; also stored in SQLite as ID ...)` or `(output_lines=all; output clipped to context cap; full output in SQLite as ID ...)` with short `Hint: full output above (also in SQLite); call spool-query for filters/question.` when complete or `Hint: output was clipped; call spool-query with this id for full stored output.` when display-clipped. `description`, `promptSnippet`, `output_lines` parameter description, and 4-5 crisp `promptGuidelines` teach context economy (short tail default, `output_lines: "all"` for survey/read commands whose full output is needed, `output_lines: 0` when only the exit code matters, and `spool-query` with the returned ID for detail); `promptGuidelines` advises omitting `expected_ec` for ordinary commands (defaults to 0) and adding `purpose` only when intent is unclear or worth remembering.
- `spool-execute` `stdin_from` / `stdin_stream` (Astra §5A): `stdin_from` accepts a call ID, unique
  prefix, or `"last"` (latest completed call in the current session via
  `db.listCalls({ session_id: sessionIdOf(ctx), limit: 1 })`); unknown IDs, blank IDs, and ambiguous
  prefixes return structured `errorResult` without creating a call. `stdin_stream` selects `"stdout"`
  (default), `"stderr"`, or `"both"` (arrival `seq` order). Stdin input is reconstructed from stored
  lines as `lines.map(l => l.text).join("\n") + "\n"` (empty when no lines), capped at 5 MiB with a
  UTF-8-safe clip and a truthful `Note:` / `details.stdinTruncated` disclosure. Because stored lines
  are already UTF-8-sanitized and ANSI-stripped during capture, a `Note:` discloses this; when
  `source.truncated === 1`, `Note: stdin source capture was capped; input may be incomplete.` is
  appended (and `details.stdinSourceTruncated` set). `details.stdinFrom` (resolved full ID) and
  `details.stdinStream` (effective stream) are always included when `stdin_from` is used, and the
  default `purpose` mentions `stdin from <source.id>`. Existing `output_lines`, `expected_ec`, Bash
  settings, hints, and disclosure logic are unchanged.
- `spool-query`: deterministic modes (`lines`, `around`, `head`, `tail`, `errors`, `summary`, `count`, `exists`) with exact `[stream:line_no]` lines in line-rendering modes; passing `around=<N>` with `mode` omitted implies `mode: "around"` (just as `question` implies LLM mode); `mode: "count"` and `mode: "exists"` are cheap deterministic answers that reject `limit`, `offset`, `around`, and `question` with a clear error, call `db.getLines(call.id, { stream, pattern, regex, start_line, end_line })` without a `limit` (so all matching lines are counted; scan caps still apply), and return only compact two-line text — `id: <id>  ec: <actual> (expected <expected>)\ncount: <N> matching lines (of <total> stored)` or `exists: true|false (<N> matching lines)` — plus `; matched count approximate` when `(result as any).scanCapped || result.budgetExceeded` and loud degradation notes, never dumping matched lines into context (bounded by `bounder.boundContext`); `errors` prioritizes stderr (first half / last half of the stderr cap when stderr overflows, reserving room for stdout head/tail where possible) plus head/tail of stdout, with a policy header built from the actual shown/total counts. `summary` uses `selectLlmWindowDetailed` with `llmInputLines = min(config.maxQueryLines, params.limit ?? config.maxQueryLines, max(config.previewLines * 2, 10))` and `llmInputChars = min(config.llmInputChars, 8192)`: stderr and error-like lines prioritized plus stdout head/tail, preserving `seq` order; its policy header states that selection and its line/char budgets, appends `; line text clipped to <charBudget> chars` when `clipped`, and `; truncated` when fewer lines were selected than matched (with display-clip disclosure added if rendering drops lines). LLM mode when `mode: "llm"` or `question` given. LLM mode rejects `start_line`, `end_line`, `limit`, `offset`, `around` (use deterministic mode for slices or `pattern`/`stream` to prefilter LLM input). Always bounded by `maxQueryLines` with "showing X of Y" note in deterministic modes, and `bounder.boundContext` on every result/error. Paging pointers are emitted **only for sequential head-to-tail selections**, never for the non-contiguous `around`, `errors`, or `summary` modes (`around`/`errors` reject `offset`, `summary` ignores it; all keep their honest `; truncated` / omission disclosures), and never for text-only per-line clipping (`rendered.lineClipped`) that omits no lines. `remaining` is an approximate lower bound when a pattern scan early-exits (`offset + limit + 1` matches). For `mode: "lines"` / `"head"`, when `rendered.omitted > 0 || (result.truncated && !result.scanCapped && !result.budgetExceeded)`, `spool-query` computes `next_offset = (params.offset ?? 0) + rendered.shown.length` and `remaining = Math.max(0, result.matched_count - next_offset)`, appending `; next: offset=<next_offset> (<remaining> more matched)` when `remaining > 0`, plus optional `; start_line=<lastShownLine + 1>` when no `pattern` was used and the shown single-stream lines are contiguous. When `start_line`/`end_line` filters were applied, it prefers `next_start_line` (`; next: start_line=<lastShownLine + 1>`) and omits `next_offset`/`remaining` because `offset` is relative to the filtered slice. If `result.scanCapped || result.budgetExceeded`, `matched_count` is only a lower bound, so it appends `; more lines may remain (scan capped/budget exceeded)` instead and omits numeric paging fields. In `mode: "tail"` it emits only `next_end_line = rendered.shown[0].line_no - 1` (when > 1 and lines were omitted/truncated, even if lines were also text-clipped), stated as `; next: end_line=<next_end_line> (use mode lines)` for the next `mode: lines` query (`end_line` is rejected with `mode: tail`); `next_offset`/`remaining` are omitted. It re-renders against the final header length and includes only the computed paging fields in `details` and `structuredContent`. In deterministic results the `Hint:` line is placed immediately after the header (before the body), using `fullQueryHint` (`Hint: on id "<id>", spool-query also supports: <QUERY_MENU>.`) when output was omitted/truncated or degraded and `shortQueryHint` (`Hint: on id "<id>", spool-query supports filters and questions.`) for complete results, upgrading to the full menu if display clipping omits lines; the body is rendered within `bounder.bodyBudgetFor(header, hint)` (`maxContextChars - header.length - hint.length - margin`) with 8192-char per-line clipping; `errors` splits the body budget between head and tail halves so recent tail stderr gets room. The header policy and `details.showing` / `details.truncated` / `details.displayClipped` reflect the actually rendered lines (with `display clipped` disclosure when rendering drops lines), never the DB-selected count alone. `details.displayClipped` covers both dropped lines and per-line char clipping, while `details.truncated` is true only when selected/displayed lines were omitted (DB capture truncation is disclosed separately by the `; truncated` flag in the `spool-execute` stub and call details).
- `spool-query` declares `outputSchema` (TypeBox) and always returns `structuredContent` on success for codemode scripts:
  `{ id: string, mode: string, matched_line_nos: number[], shown_line_nos: number[], matched: number, total: number, truncated: boolean, next_offset?: number, remaining?: number, next_start_line?: number, next_end_line?: number, ephemeral?: boolean, answer?: string, count?: number, exists?: boolean, regexFallback?: boolean, budgetExceeded?: boolean, inputTruncated?: boolean, matchedApproximate?: boolean }`.
  In `count`/`exists` modes, `details` and `structuredContent` share `{ id, mode, matched_line_nos: [], shown_line_nos: [], matched: N, total, truncated: false, count: N, exists: N > 0, ...degradationFlags, matchedApproximate? }`, so codemode scripts get exact counts without line text (and `outputSchema` declares optional `count` and `exists`).
  In other deterministic modes `matched_line_nos` are deduped per-stream line numbers of matched lines (using `result.lines`, or matched IDs from around mode), capped at 200; `shown_line_nos` are the deduped line numbers of actually rendered lines (`rendered.shown`), also capped at 200; `matched` = `result.matched_count`, `total` = `result.total_lines`, `truncated` = `details.truncated`; the optional paging fields mirror `details` and are present only when a `next:` pointer was computed. In LLM mode: `mode: "llm"`, empty line-number arrays, `matched` = `answer.linesProvided`, `total` = `stdout_lines + stderr_lines`, `truncated` = `answer.linesProvided < (stdout_lines + stderr_lines)`, `ephemeral: true`, `answer` = `answer.text` (so codemode scripts receive the ephemeral answer text). Text results remain bounded by `bounder.boundContext`.
  Loud degradation: whenever `regexFallback`, `budgetExceeded`, or `inputTruncated` is true (consumed directly from `QueryLlmResult` in LLM mode, or from `db.getLines` / around mode in deterministic mode), `spool-query` appends `; invalid regex treated as literal substring`, `; regex budget exceeded — partial results`, and/or `; input truncated` to the header/LLM stub and sets the matching boolean flags in `details` and `structuredContent`. Regex modes do not hard-fail on budget expiry; partial results are returned. When `result.scanCapped || result.budgetExceeded` (read via a cast on `LineQueryResult` since `types.ts` is owned by the Bash-compatibility track), `spool-query` appends `; matched count approximate` to the header and sets `matchedApproximate: true` in `details` and `structuredContent`.
- `spool-list`: compact rows of matching calls (`id | ec | lines (out/err) | purpose [scanned N calls]`, with `ec` shown as `<actual> (exp <formatExpectedEc(expectedEcFromSpec(call.expected_ec_spec))>)`; header always discloses how many calls were scanned, and `details.scannedCalls` always reports it; in the default case without `output_pattern`, `N` is the number of calls scanned up to `limit`, default 50 / max 200, and with `output_pattern` it is the bounded line-scan count); `current_session_only` takes precedence over `session_id`, and `filter` is a case-insensitive literal substring over purpose, command, or id. Optional non-blank `output_pattern` (with `output_regex`, default regex) searches stored stdout/stderr line text only — not purpose/command — via `db.listCallsWithMatches`, rejects patterns over 500 chars with a structured error, appends a bounded ` | match [stream:line_no] <first 120 chars>` snippet from `db.findFirstMatch(call.id, { pattern, regex }, regexBudget, snippetFlags)` (bounded 5000-line per-call scan), and adds a `[scan capped]` header marker plus `scanCapped`/`scannedCalls`/`scannedLines` in `details` when the DB scan hit its budget. A single 500ms `regexBudget` is created for the `spool-list` call and shared by the scan and every snippet lookup; budget expiry returns partial results with `budgetExceeded: true` rather than an error. `snippetFlags` (`out` 4th arg) from `db.findFirstMatch` is the sole signal for snippet-phase budget expiry, so `budgetExceeded` / `; partial snippets` are reported only when a regex matcher actually threw `REGEX_BUDGET_ERROR`; `output_regex: false` literal mode has no regex deadline and is never flagged as budget-exceeded. `budgetExceeded` discloses `; regex budget exceeded — partial results` and `; partial snippets` in the header and is set in `details` alongside `regexFallback`/`inputTruncated`. When `matchResult.scanCapped || matchResult.budgetExceeded`, `spool-list` also appends `; matched count approximate` to the header and sets `matchedApproximate: true` in `details` and `structuredContent`. Blank/empty `output_pattern` performs no output search and emits no snippets. All text output goes through `bounder.boundContext`.
- `spool-list` declares `listOutputSchema` (TypeBox) and `outputSchema` and returns matching `structuredContent` on success for codemode scripts:
  `{ rows: Array<{ id: string, ec: number|null, expected_ec: ExpectedEc, purpose: string, stdout_lines: number, stderr_lines: number, snippet?: string, snippet_stream?: string, snippet_line_no?: number }>, count: number, scannedCalls: number, scanCapped?: boolean, scannedLines?: number, regexFallback?: boolean, budgetExceeded?: boolean, inputTruncated?: boolean, matchedApproximate?: boolean }`.
  `rows` follow text row order with the same 100-char purpose and 120-char snippet clipping; `snippet`, `snippet_stream`, and `snippet_line_no` are present only when `output_pattern` found a matching line. The remaining fields mirror `details`. `description`, `promptSnippet`, and `promptGuidelines` document the typed `structuredContent`.
- `spool-investigate`: registers the `investigate.ts` tool (`outputSchema: investigateOutputSchema`), rejects `params.pattern.length > MAX_PATTERN_CHARS` (500) with a structured `errorResult`, resolves the call via `db.getCall(params.id)` and calls `investigate(...)` with `bounder.boundContext`, `ctx.model`, `ctx.modelRegistry`, `pi.appendUsage`, and `signal ?? ctx.signal` (initial `stream`/`pattern`/`regex` are defaults that `read_lines` may override; `maxLinesPerTurn` (default 300) and `maxToolCallsPerTurn` (default 6) are per-turn cumulative budgets; the per-turn char budget is the cumulative contextWindow-derived budget (≤32 KiB) divided by `maxTurns`; `rangesShown` is capped at 20 with `rangesOmitted`; final-turn pending tool calls are not executed or counted); returns the answer with a compact header (call ID/EC, `formatRangeSummary`, turns/lines provided) plus `details` and `structuredContent`. Main-context header/text loudly discloses `degradationNote(answer.details)` (`; invalid regex treated as literal substring`, `; regex budget exceeded — partial results`, `; input truncated`) as well as `; stopped at token limit` when `answer.details.tokenLimitHit`, `; stopped at max turns (N) with K pending tool calls` when `answer.details.pendingToolCalls`, `; N lines omitted by char budget` when `answer.details.linesOmittedByCharBudget`, `; line text clipped` when `answer.details.lineTextClipped`, and `; +N more ranges` when `answer.details.rangesOmitted`, so degradation is never hidden in `details`/`structuredContent` alone.
- `spool-delete`: requires `confirm: true`, guarded by `deleteEnabled`, `older_than_days` / `before` / `id` (`id` takes precedence over other selectors; blank/whitespace-only `id` is rejected with a structured `errorResult` before calling `db.deleteCalls`; `before` date cutoffs are UTC `Z`); never deletes current session's calls unless `include_current: true`.
- `on("session_start")`: if `config.replaceBash`, remove `bash` from `pi.getActiveTools()` and ensure our tools are active (keep `read`, `edit`, `write`).
- `on("session_shutdown")`: calls `loadedDb?.close()` inside `try/catch`, logs `pi-spool: close failed: ...` if `close()` throws, and clears cached `loadedDb`, `loadedConfig`, and `loadedBounder` in `finally` so the next call recovers with a fresh state.
- Tool and command handlers initialize state via `safeEnsureState` so an unwritable `dbPath` returns a structured error (`<tool> failed: ...`) or `/spool failed: ...` notification instead of throwing a raw exception; `session_start` logs initialization errors (`pi-spool: session_start failed: ...`) instead of throwing.
- Register `/spool` command with `stats`, `prune [days|days=N] [--yes]`, `path`, `help`. `prune` defaults to 7 days and accepts either a bare number or `days=N` (positive decimals > 0 allowed), but not both or duplicate days; `days <= 0` is rejected with `Invalid prune days: must be > 0; use days=1 --yes to delete everything older than 1 day` (closing the `prune 0 --yes` full-wipe footgun). It previews affected calls via `db.previewDelete` (`would delete N calls (M lines) outside the current session; run "/spool prune <days|days=N> --yes" to confirm`) and only deletes when `--yes`/`-y` is present; `description` and `/spool help` document the syntax, default, and `days > 0` requirement.
- `promptSnippet` and `promptGuidelines` on each tool to teach the model the compact protocol; `spool-execute`'s guidelines explicitly warn that only a short tail enters context by default and when to request full output or query stored lines.
