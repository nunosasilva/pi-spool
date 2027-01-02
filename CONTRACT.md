# Module contracts

Shared types live in `./types.ts`. All modules are ESM TypeScript, loaded by Pi via jiti.
Node >= 22.19; `node:sqlite` (`DatabaseSync`) is used directly (no external deps).

This file is the normative specification for module boundaries and observable behavior. It is not a changelog.

## Contents

- [config.ts](#configts)
- [shared.ts](#sharedts)
- [db.ts](#dbts)
- [doctor.ts](#doctorts)
- [safe-regex.ts](#safe-regexts)
- [runner.ts](#runnerts)
- [query.ts](#queryts)
- [investigate.ts](#investigatets)
- [index.ts](#indexts)

## config.ts

### Public API
`ToolCallsConfig` re-export; `loadConfig(opts?): ToolCallsConfig`; `redactHeadersForAudit(h)`.
### Behavior & invariants
- Precedence `PI_SPOOL_*` env > `<cwd>/.pi/pi-spool.json` > `<agentDir>/pi-spool.json` > defaults; agentDir `<homedir>/.pi/agent`, cwd `process.cwd()`, env `process.env`.
- Defaults: dbPath `<agentDir>/pi-spool/calls.sqlite`; timeoutMs 120000; maxBytesPerStream 5242880; maxLinesPerStream 50000; previewLines 5; inlineLineThreshold 1000; inlineByteThreshold 8192; maxContextChars 10240; maxQueryLines 200; llmInputLines 160; llmInputChars 16000; ephemeralModel undefined; ephemeralHeader `{"x-session-ephemeral":"1"}`; ephemeralMaxTokens 2048; ephemeralInputFraction .4/cap .5; ephemeralOutputFraction .25/cap .5; ephemeralCharsPerToken 2; deleteEnabled true; replaceBash true.
- Files: camelCase; env `PI_SPOOL_*`: DB_PATH,TIMEOUT_MS,MAX_BYTES,MAX_LINES,INLINE_LINES,INLINE_BYTES,MAX_CONTEXT_CHARS,MODEL,EPHEMERAL_HEADER(JSON),EPHEMERAL_INPUT_FRACTION,EPHEMERAL_OUTPUT_FRACTION,EPHEMERAL_CHARS_PER_TOKEN,DELETE_ENABLED,REPLACE_BASH; none for previewLines/maxQueryLines/llmInputLines/llmInputChars/ephemeralMaxTokens.
- Invalid input ignored, no throw; strings trimmed/empty ignored; timeoutMs via `parsePositiveNumber` >0 (else lower layer/120000); fractions >0 clamped <=.5 else .4/.25; charsPerToken finite >=1→min(8,floor) else 2; header forced `x-session-ephemeral:1` (case variants stripped).
- Inline thresholds don't govern default short-tail `spool-execute` (`output_lines:"all"` full). `redactHeadersForAudit` keeps `x-session-ephemeral`, others `"[redacted]"`; index clamps `maxContextChars`>=2048.

## shared.ts

### Public API
STORAGE_ERROR_RE; isStorageError; storageErrorMessage; DegradationFlags; onlyTrueFlags; degradationNote; CLIP_TEXT_SUFFIX="… [clipped]"; clipText; forceEphemeralHeader; MIN_EPHEMERAL_INPUT_CHARS=320; MIN_EPHEMERAL_ANSWER_TOKENS=256; EPHEMERAL_INPUT_FRACTION_CAP=.5; EPHEMERAL_OUTPUT_FRACTION_CAP=.5; INVESTIGATE_TOOL_RESULT_FRACTION=.18; DEFAULT_EPHEMERAL_CHARS_PER_TOKEN=2; normalizeCharsPerToken; EphemeralBudget; EphemeralBudgetConfig; ephemeralBudget; ephemeralBudgetNote.
### Behavior & invariants
- `STORAGE_ERROR_RE` word-bounded `/i`: `SQLITE_*`, `database`, `disk is full`, `disk I/O error`, `ENOENT/EACCES/ENOSPC/EEXIST`, `no such table`, `read failed`. `isStorageError(err)`: errcode low byte in `{3,8,10,11,13,14,26}` or regex message/`code`/`errstr`; never blanket `ERR_SQLITE_ERROR`.
- `storageErrorMessage(err)` prefixes matching `code` (`code: `) and suffixes `errstr` (` (errstr)`). `onlyTrueFlags` keeps true. `degradationNote`: `""` or `; `-joined `invalid regex treated as literal substring`, `regex budget exceeded — partial results`.
- `clipText(text,max)` caps length incl `… [clipped]`; max<=0→`""`. `forceEphemeralHeader` strips case-insensitive marker, sets `x-session-ephemeral:"1"`. `normalizeCharsPerToken`: finite >=1→min(8,floor) else 2.
- `ephemeralBudget`: fractions >0→min(cap,v) else .4/.25; inputLines=max(0,floor(min(llmInputLines,lineCap??MAX_SAFE_INTEGER))); inputChars=max(0,floor(llmInputChars)); maxTokens=max(1,floor(ephemeralMaxTokens)); finite cw>0: W=floor(cw*inF*cpt), boundedByContext=W<inputChars, inputChars=max(320,min(inputChars,W)), flooredInputByReadability=min<320, A=floor(cw*outF), flooredOutputByReadability=A<256, maxTokens=min(maxTokens,max(256,A)), include cw; else omit cw/floors.
- `ephemeralBudgetNote`: `""` absent cw; else `; ephemeral budget: <inputChars> chars (<round(inputChars/(cpt*cw)*100)>% of <cw>-token context, ~<cpt> chars/token<reason><answerFloor>)`; reason `, input readability floor`/`""`(context-bound)/`, config-capped`; answerFloor `, answer readability floor` if output floor.

## db.ts

Purpose: SQLite storage/query engine for calls, lines, audit, regex, ranges, deletion, diagnostics.

### Exports
`MAX_PATTERN_CHARS=500`, `REGEX_SCAN_BUDGET_MS=300`, `LIST_REGEX_SCAN_BUDGET_MS=500`, `REGEX_BUDGET_ERROR="Regex scan time budget exceeded; simplify pattern or use regex: false"`; re-exports `REGEX_BUDGET_ERROR`, `isNativeSafeRegex`, `requiredLiterals`; type `StreamName`.
`PatternMatcher`; `RegexBudget {deadlineMs;calls}`; `StreamRangeSummary`.
`createRegexBudget(ms):RegexBudget`; `encodeExpectedEcSpec(ExpectedEc):string|null`; `expectedEcFromSpec(string|null):ExpectedEc`; `formatRangeSummary(StreamRangeSummary):string`; `makePatternMatcher(Pick<LineFilter,"pattern"|"regex">?,RegexBudget?):PatternMatcher|undefined`.
`ToolCallsDB(dbPath)` (`readonly dbPath`): `createCall(NewCallRecord)`; `finishCall(string,CallPatch)`; `appendLines(string,LineInput[])`; `getCall(string):CallRecord|undefined`; `listCalls(ListOptions={}):CallRecord[]`; `latestCompletedCall(string):CallRecord|undefined`; `listCallsWithMatches(ListOptions={}):CallListResult`; `findFirstMatch(string,LineFilter?,RegexBudget?,out?:{regexFallback?;budgetExceeded?}):LineRecord|undefined`; `getLines(string,LineFilter?):LineQueryResult`; `getStreamRanges(string,maxRanges=10):StreamRangeSummary`; `previewDelete(Omit<DeleteOptions,"confirm">):DeleteResult`; `deleteCalls(DeleteOptions):DeleteResult`; `recordEphemeralQuery(EphemeralQueryRecord)`; `stats():{calls;lines;ephemeral_queries;dbPath}`; `quickCheck():string`; `integrityCheck():string`; `fileSizes():{db;wal;shm}`; `freeDiskBytes():number|null`; `close()` (void unless shown).

### Schema/migrations
- constructor mkdir parent; SQLite `WAL`, `foreign_keys=ON`, `busy_timeout=5000`; closes handle on setup failure.
- `calls` (PK `id`, nullable `expected_ec_spec`), `lines` (id autoincrement, `call_id` FK cascade, `seq`, `stream`, `line_no`, `text`), `ephemeral_queries` (PK `id`, nullable `error`, no cascade); indexes on calls and lines.
- Idempotent `migrateCalls` (`BEGIN IMMEDIATE`): add `expected_ec_spec TEXT` if missing; backfill non-zero spec; rollback/rethrow.

### Matching/regex
- `makePatternMatcher`: undefined empty; throws `pattern exceeds 500 characters` if `pattern.length>MAX_PATTERN_CHARS`; full-line tests; `regex:false` case-insensitive literal (`literal`, `regexFallback:false`, no deadline).
- Regex: native `RegExp` if `isNativeSafeRegex` (`native`), else NFA `compileSafeRegex` (`nfa`, no backtracking); invalid/unsupported syntax -> literal (`regexFallback:true`); NFA cache 32, >500 uncached; non-unicode `\xHH`/`\uHHHH`; limits `MAX_REPEAT=1000`, nesting 32, states 4000.
- Budget: checks deadline, throws `REGEX_BUDGET_ERROR`, increments `calls`; NFA also before start/every 256 chars. Defaults 300ms single/around, 500ms shared `spool-list`, 1000ms cumulative `spool-investigate` (model latency excluded); literal no deadline.
- Expiry: `getLines`/`listCallsWithMatches` partial `budgetExceeded:true`; `findFirstMatch` undefined + 4th `out`; `index.ts` uses `out`. `requiredLiterals` for SQL prefilter.

### Calls/lines/audit
- `encodeExpectedEcSpec`/`expectedEcFromSpec` handle `"any"`/arrays/numbers (`0`->null); `createCall` stores fallback+spec; `finishCall` allows `CallPatch` keys only, empty returns, throws `call ${id} not found` if missing.
- `appendLines`: no-op empty; `BEGIN IMMEDIATE` all-or-nothing; validates `seq`/`line_no` finite, stream `stdout`/`stderr`, string `text`; range cache advances on consecutive `seq`.
- `getCall`: whitespace/non-string throws `Invalid call ID`; case-sensitive exact then prefix (`instr(id, ?)=1`, `SELECT ... LIMIT 2`); >=2 ambiguous prefix. `latestCompletedCall` latest `ended_at`; `stats()` counts + `dbPath`.
- `listCalls`: newest `started_at DESC, rowid DESC`; case-insensitive literal `filter` on `purpose/command/id`; session/time/EC filters; `current_session_only`->`session_id` in `index.ts`.

### listCallsWithMatches
- Same filters/order; `limit` floored >=0 else unbounded; `regex_budget ?? (output_pattern ? createRegexBudget(500) : undefined)`; matcher for truthy `output_pattern` (>500 throws), same as `getLines`.
- With pattern: newest-first calls, lines `seq ASC`, no prefilter, >=1 match; caps global `output_max_lines` 100000, per-call `output_max_lines_per_call` 5000 (finite >=0 floored else default); per-call truncation `scanCapped:true` but continues; global/time cap stops partial `budgetExceeded:true`; `scannedCalls`/`scannedLines` count work; literal fallback `regexFallback:true`.

### getLines/findFirstMatch
- Pushdown call/stream (not `"both"`)/floored `start_line`/`end_line` + `requiredLiterals`; order `seq ASC, id ASC`; per-stream `line_no`.
- `findFirstMatch`: missing/no pattern undefined; `budget ?? filter?.regex_budget` else 300ms; honors stream/start_line/end_line/pattern/regex, ignores limit/offset/tail; FIRST match in 5000 candidates; budget -> undefined + `out.budgetExceeded=true`; sets `out.regexFallback`.
- `getLines`: missing zero; `offset`/`tail`/`limit` floored >=0; `total_lines` unfiltered; `regex_budget` overrides 300ms; `output_max_lines` overrides `MAX_GET_LINES_MATCH_SCAN=100000`.
- Matcher: stops after `offset+limit+1` matches when `!countOnly && tail===undefined && limit!==undefined` -> `earlyExit:true`, lower-bound `matched_count`; cap -> `scanCapped:true`; budget -> partial `budgetExceeded:true`. A bounded **ring buffer** retains at most `tail` matches (or `limit+1` after offset / `scanCap`), discarding older matches, while `matched_count` remains the total scanned.
- `truncated = countOnly ? scanCapped : lines.length < matched_count || scanCapped`; `count_only` avoids retention (`lines:[]`, truncated=`scanCapped`, bounded `matched_count`).

### Stream ranges
- `getStreamRanges`: contiguous global 1-based arrival (`seq`) `[start,end]` ranges per stream over `seq ASC, id ASC`, `positionBasis:"global_arrival_position"`, `maxRanges` finite >=0 floored else 10; missing empty; incremental for handle-created calls, on-demand populated, append-advanced; 64-entry cache cleared on `deleteCalls`; `maxRanges<=10` validated by `COUNT/MAX(seq)`.
- `formatRangeSummary` -> `lines: N total (arrival positions: stdout A [...], stderr B [...])`; hidden `+N more ranges (first=..., last=...)`; <=240 chars.

### Deletion/audit
- Needs `id`, `older_than_days`, or `before`; `id` precedence, missing zero, current-session requires `include_current`; others AND session exclusion unless `include_current`, `older_than_days` finite >=0 clamped 1900 years/cutoff year `0001` floor, `before` trimmed 1..128 (ISO/compact/call ID, UTC default); invalid invalid-cutoff error.
- `previewDelete`: dry-run selection, no mutation; empty zeros. `deleteCalls`: requires `confirm===true`; empty zeros no transaction; `BEGIN IMMEDIATE`; counts from three aggregate statements into `{deleted_calls,deleted_lines,deleted_ephemeral_queries}`; Also deletes `ephemeral_queries` rows for deleted calls (no FK cascade); calls cascade lines; commits clears cache; error rollback/rethrow.

### Diagnostics
- Read-only, never throw: `quickCheck`/`integrityCheck` first `PRAGMA` value or `unavailable: empty result`/`unavailable: <msg>` (integrity only `/spool doctor`); `fileSizes` statSync db/wal/shm (`0` missing/error); `freeDiskBytes` `statfsSync(dirname(dbPath)).bsize*bavail` or `null`; `close`.

### Errors/flags/cross-module
- Errors: `REGEX_BUDGET_ERROR`; `pattern exceeds 500 characters`; `Invalid call ID`; `Ambiguous call ID prefix ${JSON.stringify(idOrPrefix)} (at least 2 matches: ${ids}, ...)`; `call ${id} not found`; `deleteCalls requires confirm: true`; `deleteCalls requires id, older_than_days, or before`; `deleteCalls: older_than_days must be a non-negative number`; current-session refusal; invalid `before` cutoff; `unavailable: ...`.
- Flags: `LineQueryResult.scanCapped?`, `earlyExit?`, `regexFallback?`, `budgetExceeded?`; `CallListResult.regexFallback?`, `budgetExceeded?`; `LineFilter.output_max_lines?`, `regex_budget?`, `count_only?`; `index.ts` discloses degradation in tool text/`details`/`structuredContent`.
- Cross-module: `query.ts`/`investigate.ts` use `expectedEcFromSpec`; `investigate.ts` uses `MAX_PATTERN_CHARS` + 1000ms `LineFilter.regex_budget`; `index.ts` uses db list/query/range/delete methods; around mode shares `makePatternMatcher`; `spool-list` shares 500ms budget.

## doctor.ts

### Public API
StorageErrorEntry; StorageDiagnostics; formatBytes; diagnoseStorage(db,recentErrors,opts?); formatDoctorSummary; formatDoctorReport.
### Behavior & invariants
- Guarded calls never throw/mask errors; checks strings, counts finite (0 unavailable), `errors` ordered JSON-safe; `opts.full` adds `integrityCheck`, auto uses `quickCheck`; absent props omitted. `StorageDiagnostics` includes `freeBytes:number|null`, checks, counts, errors, optional `openError`.
- `db` undefined: filesystem-only from `opts.dbPath`/`opts.openError`; checks `unavailable: DB could not open`; `openError` one-line or that string. Live failures `unavailable: diagnostics failed`. Empty dbPath → `freeBytes` is `null`.
- `formatBytes`: null/non-finite/negative→`"unknown"`; <1024→floored B; else KiB/MiB/GiB/TiB, 1 decimal <10 else rounded.
- `formatDoctorSummary` (<=360): `Doctor (auto): db=<path> (<size>), wal=<size>, free=<size> on <dir>, quick_check=<check>, <calls> calls / <lines> lines, <N> recent storage errors.` dir=full dbPath dirname or `(unknown)`; path cap 120; overflow shrinks path,dir,quick_check.
- `formatDoctorReport`: full readout incl `recent storage errors (<N>):` rows/`  (none)`, suggestion `Run "/spool prune days=7 --yes" to remove old calls and reclaim space.`, no blind side-effect retry; `index.ts` STOP banner + `/spool doctor`.

## safe-regex.ts

### Public API
REGEX_BUDGET_ERROR="Regex scan time budget exceeded; simplify pattern or use regex: false"; SafeRegex; compileSafeRegex; isNativeSafeRegex; requiredLiterals; requiredLiteral.
### Behavior & invariants
- `SafeRegex.test(text,deadlineMs?)`. Subset: literals/escapes, `.`, classes, `\d\D\w\W\s\S`, control escapes, `^$`, `\b\B`, groups, `|`, concat, quantifiers (lazy ignored; `MAX_REPEAT=1000`), non-unicode hex. Invalid syntax throws `SyntaxError`.
- Thompson NFA closure, cycle guard, `O(text*states)`, no backtracking; LRU cache 32 patterns, hits refresh, >500-state NFAs uncached.
- `test` checks `Date.now()>deadlineMs` before start and every 256 chars, throws `Error(REGEX_BUDGET_ERROR)`.
- Limits: nesting >32, states >4000, repeat >1000 (`a{1001}`→`SyntaxError: quantifier exceeds 1000`).
- `isNativeSafeRegex`: empty true; validates RegExp `"i"`; native only if no catastrophic backtracking; rejects `(a+)+b`, `(?:a{2})+b`; symmetric 1000 bound.
- `requiredLiterals`: sound mandatory ASCII literal disjunction (>=3 chars, lowercase) for SQL prefilter; `undefined` if invalid regex, `\[xu]`, any top-level `|` branch lacks literal, or none; `requiredLiteral` rejects alternations.
- Invalid syntax→literal fallback `regexFallback: true`; `db.ts` imports/re-exports `REGEX_BUDGET_ERROR`, `isNativeSafeRegex`, `requiredLiterals`; expiry→`budgetExceeded`.

## runner.ts

### Public API
**Exports:** generateCallId(now?); ShellConfigLike{shell,args,commandPrefix?,commandTransport?}; resolveShellConfig(shellPath?,commandPrefix?); matchesExpectedEc(actualEc,expected); formatExpectedEc(expected); RunCommandOptions; RunCommandResultWithExtras = RunCommandResult & {dbError?,streamError?,binaryDetected?,ansiStripped?}; runCommand(opts: RunCommandOptions): Promise<RunCommandResultWithExtras>.

### Behavior & invariants
- IDs/EC: UTC `YYYYMMDD_HHMMSS_ms_<8hex>`; EC "any"/array/number; format "any", `0|1`, `none`.
- Shell: normalize `~`/`file://`; Pi getShellConfig else custom path (`Custom shell path not found: <path>`), Unix bash/sh -c, win32 sh -c; copy args/transport, truthy commandPrefix.
- Spawn: reject `stdinText cannot be combined with stdin commandTransport` before db.createCall; cwd/env/detached:true, stdout/stderr piped, stdin piped for stdin/stdinText; prefix commandPrefix+"\n"; transport argv default, env sets PI_BASH_COMMAND, stdin writes command; EPIPE ignored. scriptPath: argv [scriptPath], no prefix, readable file else `[spawn error] <msg>` EC -1.
- Stream: separate stdout/stderr, shared seq arrival, per-stream 1-based line_no; <=100 lines/100ms via db.appendLines.
- Sanitize: strip \r, CSI/OSC/2-byte ESC (incomplete <=4096, escaped at end) -> ansiStripped; NUL/U+FFFD -> \0/\uFFFD, binaryDetected; ESC/BEL -> \x1b/\x07; clipUtf8 valid.
- Caps: 5 MiB/50000 defaults; finite floored >=0, non-finite default; maxLineBytes=Math.max(1,Math.min(64 KiB,maxBytesPerStream)); after cap drain + truncated.
- Kill: finite timeoutMs clamp [1,2147483647] -> timedOut/killed/SIGTERM; abort killed/SIGTERM; Unix -pid, win32 taskkill /pid <pid> /t /f; SIGTERM->SIGKILL 2000ms; SIGKILL KILL_FALLBACK_MS = 2250 destroy/settle; EXIT_DRAIN_GRACE_MS = 1000 backstop sets truncated/killed, SIGKILL group, destroy, finish EC; close primary.
- Exit/DB: EC close/128+signal/-1; matched; always db.finishCall actual EC/duration/counts/flags/expected_ec_matched. `dbError` is strictly SQLite/filesystem appendLines/finishCall failures; createCall rejects. streamError is strictly pipe errors; store stderr `[<stream> stream error] <message>`; never storage.

### Cross-module coupling
- `index.ts` passes `resolveShellConfig(...)`; `streamError` -> `Note: ... (stored output may be incomplete)`, never `SPOOL STORAGE ERROR`.

## query.ts

### Public API
**Exports:** EPHEMERAL_SYSTEM_PROMPT; ModelLike, AssistantResponseLike, UsageRecordLike, ModelRegistryLike, QueryLlmContext, QueryLlmArgs, QueryLlmResult; effectiveEphemeralBudget(config,contextWindow?); effectiveLlmBudget(config,contextWindow?); buildSelectionNote(opts); formatLines(lines); selectLlmWindowDetailed(result,{llmInputLines,llmInputChars}); selectLlmWindow(...); queryLlm(ctx,db,args): Promise<QueryLlmResult>.

### Behavior & invariants
- Prompt: EPHEMERAL_SYSTEM_PROMPT = "You answer focused questions about captured shell command output. Use only the metadata and numbered output lines provided. Be concise and direct; cite relevant [stream:line_no] lines when useful. Do not speculate about lines you were not given."
- Selection: formatLines -> `[stream:line_no] text`; prefilter prioritizes stderr+error-like (incl. fail(?:ed|ure)?s?, uppercase FAIL/FAILURE), stderr, other error-like, stdout head/tail (max(1,floor(maxLines/4))); preserves seq; line/char caps; clipped on cut/skip/zero budget.
- Budgets: effectiveEphemeralBudget -> ephemeralBudget, line cap MAX_LLM_INPUT_LINES = 160; inputFraction .40/max .50, outputFraction .25/max .50, charsPerToken 2 [1,8]; llmInputChars <= floor(contextWindow*inputFraction*charsPerToken), floor 320; maxTokens = min(ephemeralMaxTokens,max(256,floor(contextWindow*outputFraction))). queryLlm uses model.contextWindow ?? ctx.model.contextWindow and effectiveEphemeralBudget(config, model.contextWindow).
- Selection note: `all N stored lines provided` else `ephemeral selection: X of N lines (stderr and error-like lines prioritized, plus stdout head/tail)`; suffixes `; pattern/stream filter matched M of N stored lines`, `; line text was clipped to fit the character budget`, `; stored output was capped during capture (incomplete)`, `; invalid regex treated as literal substring`, `; regex budget exceeded — partial results`, `; stopped at token limit`, `; ephemeral budget: <N> chars (<effective>% of <contextWindow>-token context, ~<charsPerToken> chars/token[+reason])`.
- queryLlm: config.ephemeralModel via find(provider,id) or active; unresolvable -> `Configured ephemeral model not found: <spec>`; no active -> `No active model available for ephemeral query`. Headers force config.ephemeralHeader + `"x-session-ephemeral": "1"` (drop case variants). db.getLines filter stream/pattern/regex; propagate regexFallback/budgetExceeded. complete(model,{systemPrompt,messages:[{role:"user",content}]},{headers,signal,maxTokens:budget.maxTokens}).
- Prompt data: metadata id/purpose/command/expected+actual EC/counts/lines/selection policy, optional pattern/stream/`output_capped: true`/`regex_fallback: true (invalid regex treated as literal substring)`/`regex_budget_exceeded: true (partial results)`; clipText caps 300/1000/1000/200; content metadata + `--- output ---` + lines + `--- end output ---` + `question: ...`.
- Stop: stopReason === "error"/"aborted" or errorMessage fails; detail errorMessage or `model stopped with aborted (partial answer discarded)` or `model stopped with <stopReason> without an answer`; throw `ephemeral LLM query failed: <detail>`. stopReason === "length" sets tokenLimitHit?: boolean, appends `; stopped at token limit` to selectionNote and text (empty -> `(empty answer); stopped at token limit`).

### Errors, degradation, and telemetry
- `regexFallback`/`budgetExceeded` propagate from `db.getLines` and appear in `QueryLlmResult`, `selectionNote`, and prompt metadata lines `regex_fallback` / `regex_budget_exceeded`.
- Telemetry: record() writes ephemeral_queries row (mode:"llm", model, lines, question, response chars, error?, header_sent preserves names + `"x-session-ephemeral": "1"`, others `[redacted]`). record() runs BEFORE appendUsage ({kind:"ephemeral",note:"pi-spool query"}, when usage exists); record() and appendUsage() exceptions are swallowed.

## investigate.ts

### Purpose
Ephemeral LLM over one call (`spool-investigate`), with `read_lines` over `db.getLines` as its only tool; no shell, files, main context, or recursion.

### Public API
- `INVESTIGATE_SYSTEM_PROMPT: string` — short fixed prompt (including no re-read rule).
- `investigateOutputSchema` — required `id, mode, answer, turns, lines_provided, ranges_shown, ephemeral`; optional `ephemeralBudget, regexFallback, budgetExceeded, linesOmittedByCharBudget, lineTextClipped, tokenLimitHit, answerBudgetExhausted, pendingToolCalls, stoppedAtMaxTurns, rangesOmitted, duplicateReads, aborted?`.
- Interfaces: `InvestigateModel{provider;id;contextWindow?}`; `InvestigateDeps{db;config;boundContext(text):string;model;modelRegistry{streamSimple(...);find?};appendUsage?;onStorageError?: (message: string) => void;signal?}`; `InvestigateArgs{call;question;stream?:"stdout"|"stderr"|"both";pattern?;regex?;maxTurns?;maxLinesPerTurn?;maxToolCallsPerTurn?}`; `InvestigateResult{text;details;structuredContent}`.
- Functions: `formatRanges(LineRecord[]): string[]`; `investigate(InvestigateDeps, InvestigateArgs): Promise<InvestigateResult>`.

### Budgets
- Limits: `maxTurns` default 6/cap 16; `maxLinesPerTurn` 300/1000; `maxToolCallsPerTurn` 6/12. Pattern >500 (`MAX_PATTERN_CHARS`) throws `pattern exceeds 500 characters`.
- Model: `config.ephemeralModel` via `modelRegistry.find`, else `deps.model`; unresolved configured model throws `Configured ephemeral model not found: <spec>`; missing active model throws `No active model available for ephemeral investigate`.
- Context window: `contextWindow = model.contextWindow ?? deps.model?.contextWindow` (resolved model first, active model fallback), shared by all budgets/disclosure.
- Tool-result chars: `max(320, min(32768, floor(contextWindow * 0.18 * charsPerToken)))`; per-turn `max(320, floor(budget / maxTurns)) <= remaining cumulative`. `charsPerToken` default 2 (clamped [1,8]).
- Answer cap: `min(ephemeralMaxTokens, max(256, floor(contextWindow * 0.25)))` (0.25, hard cap 0.5); per-turn `maxTokens` is remaining cap. Accounting prefers finite positive `usage.output`, else current-turn text + toolCall JSON `/ charsPerToken`; after the first turn, `<=16` remaining stops with `answerBudgetExhausted: true` and `; stopped at answer token budget`.
- Regex budget: cumulative `INVESTIGATE_REGEX_BUDGET_MS = 1000` excluding inference; regex reads (`pattern` non-empty and `regex !== false`) get `createRegexBudget` via `LineFilter.regex_budget`; literal/no-pattern reads are not charged.
- Metadata caps via `clipText` (`… [clipped]`): 300 purpose, 1000 command/question, 200 pattern. When `contextWindow` is known, prompt includes `ephemeral_budget: tool results <= <N> chars cumulative (<pct>% of <contextWindow>-token context[, 32 KiB cap|readability floor]), cumulative answer <= <maxTokens> tokens` using effective share.

### Protocol
- `read_lines` parameters: `start_line`/`end_line` >=1, `stream` `stdout|stderr|both`, `pattern`, `regex`, `limit <= maxLinesPerTurn`; initial `stream`/`pattern`/`regex` are defaults; description discloses `~<turnCharBudget> characters across all results`.
- Each turn forces `x-session-ephemeral: 1` and calls `streamSimple(model, {systemPrompt, messages, tools}, {headers, signal, maxTokens})`.
- Abort -> `aborted: true`, `; aborted`. `stopReason` `error`/`aborted` or `errorMessage` throws `ephemeral investigate failed: <detail>`; `stopReason === "length"` sets `tokenLimitHit` and `; stopped at token limit`.
- Tool calls above `maxToolCallsPerTurn` are dropped; empty/duplicate toolCallIds are synthesized as `read_lines_<turn>_<index>[_<suffix>]`; final-turn calls are not executed -> `pendingToolCalls`, `stoppedAtMaxTurns`, `stopped at max turns (<N>) with <K> pending tool calls`.
- Every executed tool call gets **exactly one non-empty `toolResult`**; later results reserve `MIN_TOOL_RESULT_CHARS = 16`. Over-budget calls get an `isError` `read_lines budget exhausted for this turn`. If clipping would produce empty or half-word text, fall back to a readable whole-word prefix or a short stub (`read_lines budget exhausted`, `budget exhausted`, `read_lines returned no lines`); slightly exceeding the per-turn char cap is preferable to leaving a `toolCallId` unmatched.
- Bad JSON arguments get `isError` `Invalid read_lines JSON arguments; expected a JSON object`; DB failures get `read_lines failed: <message>`, with storage-classified errors forwarded via `onStorageError` to `recentStorageErrors`.

### Dedup
- Signature is `[stream, pattern, regex, start_line, end_line, Math.min(effectiveRequestedLimit, maxLinesPerTurn)]`; defaults collapse (empty/`"both"`/regex true/`1`/`null`), pattern case-sensitive, stable clamp independent of mutable remaining lines.
- A repeat before DB does not query, charge regex budget, or change counts; it emits `isError: false` `Already read these exact lines in turn <firstTurn>; choose a different range/pattern or answer now.` and increments `duplicateReads`.
- Only genuinely complete reads are recorded (all requested lines delivered: no clipping/omission/`scanCapped`/`budgetExceeded`; `matched_count <= shown` or `shown >= min(effectiveRequestedLimit, maxLinesPerTurn)`). Small explicit limits count as complete even when `truncated`; reads cut short by remaining turn budget remain retryable.

### Clipping, degradation, and telemetry
- Ephemeral clipper (not `boundContext`): per-line cap 8192 with `… [clip]`, total `maxChars` with `… [result clipped]`, never exceeding `maxChars`; `boundContext` bounds only the final answer and telemetry text.
- `linesProvided`, `rangesShown`, `linesOmittedByCharBudget`, and `lineTextClipped` are computed from delivered text. Headers disclose `; line text clipped`, `; N lines omitted by char budget (more lines available)`, and `; more lines available`.
- `rangesShown` keeps at most 20 labels; `rangesOmitted` reflects dropped ranges and adds `; +N more ranges`. `regexFallback`/`budgetExceeded` propagate to headers, answer, details, and structuredContent.
- Final disclosure order: max-turns/pending, `stopped at token limit`, `stopped at answer token budget`, `aborted`, `+N more ranges`, `N duplicate reads skipped`; suffix disclosure survives bound clipping.
- **Telemetry is guarded**: per-turn `appendUsage({kind:"ephemeral",note:"pi-spool investigate"})` and the one `ephemeral_queries` row (`mode:"investigate"`, redacted `header_sent`) are wrapped so exceptions never break an answer; errors record and rethrow; a throwing bounder preserves answer/telemetry. Flags appear only when true/positive, plus `ephemeralBudget` when resolved.

### Cross-module coupling
- `index.ts` registers `outputSchema: investigateOutputSchema` and passes `onStorageError: (message) => recordStorageError(message)`; every ephemeral request carries `x-session-ephemeral: 1` and main-session history is untouched.

## index.ts

### Lifecycle/state

- Default export `function (pi: ExtensionAPI)`. Lazy `loadConfig` on `session_start`, non-doctor `/spool`, or first tool; one cached `{config,db,bounder}`. `ensureState`/`safeEnsureState` reject `pi-spool is shutting down` during drain.
- `safeEnsureState(toolName,cwd)` failure records `<tool>: <msg>` in `recentStorageErrors`, returns `<tool> failed: <msg> (try /spool doctor)`; tools return bounded `isError`.
- Bounder clips lines 8192 (`… [clip]`), totals at `max(2048,maxContextChars||0)` (default 10 KiB, `… [result clipped]`); init/shutdown fallback 10 KiB; `errorResult` is `isError` only.

### Registration/swap

- `registerSpoolTool` wraps `execute` for drain tracking; `applyToolSet` (replaceBash) removes `bash`, adds all five, keeps `read`/`edit`/`write`. Register `spool-execute`, `spool-query`, `spool-list`, `spool-delete`, `spool-investigate`; query/list/investigate declare `outputSchema` (`queryOutputSchema`, `listOutputSchema`, `investigateOutputSchema`).

### Storage errors

- `isStorageError`: storage SQLite errcodes or message/code/errstr matching `SQLITE_`, `database`, `disk is full`, `ENOENT`, `EACCES`, `ENOSPC`, `EEXIST`, `no such table`, `read failed`. `recentStorageErrors` is a 10-entry ring (`{at,message}`, capped at 10); `/spool doctor` reports `recent storage errors (N):`.
- STOP: `SPOOL STORAGE ERROR — STOP AND REPORT TO USER`, `dbError:` (clipped to 700, `… [result clipped]`), stream note, `ec:`/`id:`, stop, `Doctor (auto):` summary, fix; diagnostics never throw/mask. `details`: `dbError`, doctor (`freeBytes` is `null` when unknown), run details, `readFailure: true`, `streamError`.
- Ran: `The command ran (ec: <actual> above); do NOT re-run side-effecting commands just to recover output.` Not started (`createCall`): `The command did NOT start; after fixing storage you may retry.` Read failure in `spool-query`, `spool-list`, and `spool-investigate` catches: `Stored output could not be read; no command was executed; fix storage and retry the query.` with `dbError: <tool> failed: <msg>`, `readFailure: true`, `doctor`.
- `run.dbError` via `isStorageError(new Error(dbErrorMessage))`: non-storage → bounded `id/ec`, `Note: dbError: <msg>`, no-rerun warning, `{dbError}`, no doctor/ring. `run.streamError` is not storage: `Note: <error> (stored output may be incomplete)`; dbError banner wins with note. Ring: safeEnsureState, storage/read failures, `onStorageError`, session_start, doctor open.

### Session events/drain

- `session_start`: safeEnsureState; success applies tool swap; failure outside drain records ring, notifies level `"error"` with STOP banner + error + `formatDoctorSummary`, logs `console.error`; no half swap. Drain defers setup (no banner/ring), replay after `closeLoadedDb()`.
- `session_shutdown`: in-flight tools set `shutdownPending=true`, defer close until last drains; else close now. Drain rejects new calls/ensureState/safeEnsureState without ring entry. `closeLoadedDb` logs `pi-spool: close failed: <msg>`, clears cached state/`shutdownPending`, replays deferred starts.

### spool-execute

- executeParameters; no outputSchema/structuredContent. Metadata: output_lines, no head/tail/wc context piping, optional expected_ec/purpose, spool-query/next:, stdin_from, script_path+write.
- command? | script_path? exactly one (error "spool-execute requires exactly one of command or script_path"); expected_ec? integer default 0 | "any" | non-empty integer array (e.g. [0,1]); purpose? label truncated 120; cwd?; timeout_ms? integer >=1 max 600000; output_lines? 0 | integer >=0 | "all"; stdin_from? ID/unique prefix/"last"; stdin_stream? "stdout" default | "stderr" | "both"; honors Pi shellPath/shellCommandPrefix; signal.
- script_path: readable regular file <=1048576 bytes (1 MiB), realpathSync strictly inside cwd ("/" rejected; symlinks escaping cwd rejected); DB command [script:<path>]; failure reason realpath_failed/outside_cwd/too_large/unreadable.
- stdin_from: resolved pre-call; unknown/blank/ambiguous => errorResult, no call. "last" = latestCompletedCall(sessionIdOf(ctx)) (ended_at IS NOT NULL, order ended_at DESC, rowid DESC); none => "stdin_from: 'last' has no completed call in the current session" (no_completed_calls); other errors reason ambiguous/invalid_id/not_found.
- Stdin: lines join "\n" + trailing "\n" (empty => empty), UTF-8-safe clip 5*1024*1024 bytes; notes disclose sanitized reconstruction/5 MiB clip/source truncation; details stdinFrom, stdinStream, true-only stdinTruncated/stdinSourceTruncated; stdin-transport conflict fails.
- Base: "id: <id>"; "ec: <actual|?> (expected <formatExpectedEc>) OK|MISMATCH"; "<formatRangeSummary>; bytes: stdout <n>, stderr <n>"; "duration: <ms>ms[; truncated][; killed][; timed out]"; details.lineRanges.
- Default tail: last 2 lines <=256 chars. Header "showing last <shown> of <total> lines (default tail); full output in SQLite" / truncated "; captured output in SQLite (capture was capped during recording)" + "; tail text clipped to 256 chars" if clipped. Hints ("Hint: <prefix>; call spool-query for exact lines or question=\"...\" (clean bounded LLM)."): "full output in SQLite as <id>" / truncated "captured output in SQLite as <id> (capture was capped during recording)". Pointer if shown<total is a **one-step** backward pointer, not an endless backward chain: single stream => "next: spool-query id <id> start_line=<max(1, earliestShown - tailN)> end_line=<earliestShown - 1> (earlier lines, mode lines)"; else "next: spool-query id <id> mode=errors, or spool-investigate for earlier lines".
- output_lines 0: no body; header/notes/hint + if lines exist "next: spool-query id <id> mode=errors, or start_line=1".
- output_lines N>0: last N budgeted ("; line text clipped", "; display clipped"); header "showing last <shown> of <total> lines (output_lines=<N>); <sqlite copy label>"; same pointer; hint "Hint: stored as <id>; spool-query for output." if complete/small else "Hint: stored output is in SQLite as <id>; call spool-query with this id using: <QUERY_MENU>." Full menu iff run.truncated or total>20 && shown<total (QUERY_MENU: "mode=lines|errors|head|tail|around|summary|count|exists", "start_line|end_line|limit|offset").
- output_lines "all": full body. Notes "(output_lines=all; full output included inline; also stored in SQLite as ID <id>)", "(output_lines=all; output clipped to context cap; full output in SQLite as ID <id>)", truncated "(output_lines=all; captured output included inline; stored output was capped during capture; SQLite ID <id>)" / "...clipped to context cap...". Hint "Hint: full output above (also in SQLite); call spool-query for exact lines or question=\"...\" (clean bounded LLM)."; clipped/truncated truthful variants; no full claim if truncated.
- Near cap: drop earlier numbered body lines with "… [result clipped]", preserving pointer and "Hint:", "Note:", "dbError:", "stderr: (empty)", "SPOOL STORAGE ERROR"; recompute pointer (fallback "next: spool-query id <id> mode=errors, or start_line=1"); clipped "all" same shrink, no preview pointer.
- details: { id, actualEc, expectedEc, matched, stdoutLines, stderrLines, stdoutBytes, stderrBytes, lineRanges, truncated, killed, timedOut, inline, outputLines, outputLinesLimited, binaryDetected?, ansiStripped?, streamError?, stdinFrom?, stdinStream?, stdinTruncated?, stdinSourceTruncated? }; outputLines=numbered lines delivered; outputLinesLimited=outputLines<totalLines; inline true only untruncated unclipped "all".
- Notes after hint: unmatched + 0 stderr => "stderr: (empty)"; unmatched final stage grep|egrep|fgrep|rg|test|[ => "Note: final pipeline stage is <stage>; a nonzero EC can mean \"no match\" rather than an error." (suppressed timeout/kill, not capture truncation); shell syntax error => "Note: shell syntax error; use script_path with write for multi-line or complex commands."; other notes binary/ANSI/pipe (streamError "stored output may be incomplete", not storage failure).
- Errors: non-storage run.dbError => "id: ... ec: ...\nNote: dbError: <msg>\nThe command ran; do NOT re-run side-effecting commands just to recover output." (details.dbError); non-storage catch => "spool-execute failed: <msg>"; storage => shared STOP. Full-output survey/read commands pass output_lines "all".

### spool-query

- TypeBox `queryParameters`/`queryOutputSchema`; success text + details + structuredContent; errors text + optional details + `isError:true`; context-bounded (8192-char line clip).
#### Params/validation
- `id`; `mode?` (`lines|around|head|tail|errors|summary|count|exists|llm`); `pattern?`, `regex?`, `stream?` (`stdout|stderr|both`, default both); `start_line?`/`end_line?` (≥1 per-stream `line_no`); `around?` (≥0; implies `around` if mode omitted/no question); `limit?` (≥1); `offset?` (≥0; summary ignores; around/errors/llm/count/exists reject); `question?` (non-blank implies `llm`); default `lines`; `maxLines = max(1, min(limit ?? config.maxQueryLines, config.maxQueryLines))` (default 200).
- `count`/`exists` reject `limit, offset, around, question`: `<mode> mode does not support <keys>; use stream, pattern, regex, start_line, or end_line to filter`; `start_line must be <= end_line`. Question + non-`llm`: `question cannot be combined with deterministic mode "<mode>"; use mode "llm" or omit mode`. LLM rejects `start_line, end_line, limit, offset, around` (`llm mode does not support <keys>`). Deterministic: missing `Call not found: <id>`; around rejects start/end/offset (`cannot be combined with mode "around"`); non-around + around (`around is only valid with mode "around"`); head/tail/errors/summary + start/end (`start_line/end_line cannot be combined with mode "<mode>"`, e.g. `"errors"`); errors + offset (`offset cannot be combined with mode "errors"`).
#### Deterministic modes
- `lines`/`head`/`tail`: `[stream:line_no] text`; tail newest-first (final line survives clipping). Policy `showing <n> of <matched> matched lines (<total> total)` + `; truncated` + `; matched count approximate`; display clip `display clipped: showing first|last <shown> of <selected> selected lines; tail|head omitted (<omitted> lines); truncated`; per-line `; line text clipped to 8192 chars`.
- `errors`: stderr first/last halves within `maxLines - stdoutReserve` (`stdoutReserve = min(stdoutCandidates, floor(maxLines/2), 20)`), stdout first/last 10 deduped, seq order; policy `showing <n> lines (<shownStderr> of <stderrTotal> stderr[; <shownStdout> of <stdoutCandidates> stdout head/tail]) of <matched> matched (<total> total)` + cap/display caveats/`; truncated`; display adds `display clipped: showing <shown> of <selected> selected lines (head stderr <x>/<y>, tail stderr <x>/<y>)`.
- `summary`: `previewLimit = min(maxLines, max(config.previewLines*2, 10))`, `charBudget = min(config.llmInputChars, 8192)`; query.ts selection; policy `showing <selected> of <matched> matched lines (<total> total); summary selection: stderr/error-like lines prioritized plus stdout head/tail, bounded by <previewLimit> lines / <charBudget> chars` + `; line text clipped to <charBudget> chars` + `; truncated`; display `display clipped: showing first <shown> of <selected> selected lines; tail omitted (<omitted> lines)`.
- `around`: `context = max(0, min(around ?? 2, floor(maxLines/2)))`; all lines fetched once, hybrid match + stream filter, same-stream `line_no ± context`, cap `maxLines` matches/selected seq order; `matched_count` all matches; `truncated` on cap/match slice < matches; budget expiry keeps partials; policy `showing <shown> lines (<matchedShown> of <matchedTotal> matched + <contextShown> context lines; <shownStderr> stderr, <shownStdout> stdout displayed) of <total> total`.
- `mode: "count"`/`mode: "exists"`: count-only, no limit/hydration; no hint; `id: <id>  ec: <actual|?> (expected <expected>)`; `count: <N> matching lines (of <total> stored)` or `exists: true|false (<N> matching lines)` + notes. details = structuredContent: empty line arrays, matched:N, total, `truncated:false`, count:N, exists:N>0, true flags, matchedApproximate?; no lineRanges/paging.
- Notes: true regexFallback/budgetExceeded appends `; invalid regex treated as literal substring` and/or `; regex budget exceeded — partial results`, sets flag(s), returns partials; `scanCapped||budgetExceeded||earlyExit` adds `; matched count approximate` once + `matchedApproximate:true`.
#### Paging pointers
- Emitted only for sequential head-to-tail selections; never for non-contiguous `around`/`errors`/`summary` modes, text-only clipping that omits no lines, no shown lines, or no omission/truncation.
- lines/head: `scanCapped||budgetExceeded` → only `; more lines may remain (scan capped/budget exceeded)`; no numeric fields. With start_line/end_line, prefer `; next: start_line=<lastShown+1>` (no pattern, single explicit stream, contiguous), omit next_offset/remaining. Else `next_offset = (offset??0) + position after last shown`; `remaining = max(0, matched_count - next_offset)`; omit if `remaining<=0 && !earlyExit`; clause `; next: offset=<N> (<M> more matched)` or `earlyExit`: `; next: offset=<N> (at least <M> more matched; count approximate)`; add `; start_line=<lastShown+1>` when computed. Only computed paging fields enter details/structuredContent.
- tail: single-stream (explicit or one stored stream) + `firstShownLine>1` + omission/truncation → only `next_end_line = firstShownLine-1`, clause `; next: end_line=<N> (use mode lines)`; mixed-stream omits pointer.
#### Hints/header
- `QUERY_MENU`: `question="..." (optionally with pattern/stream)` for configured ephemeral model or `mode=lines|errors|head|tail|around|summary|count|exists (pattern|regex|stream|start_line|end_line|limit|offset; around=<N> implies around)`, ending `spool-investigate`. `shortQueryHint`: `Hint: on id "<id>", spool-query can filter exact lines or answer question="..." in a clean bounded LLM call.` `fullQueryHint`: `Hint: on id "<id>", spool-query can: <QUERY_MENU>.`
- Full hint when truncated, lines<matched, lines<total, scanCapped, budgetExceeded, earlyExit, or render omits lines; else short. Order: header `id: <id>  ec: <actual|?> (expected <expected>)  <formatRangeSummary(lineRanges)>`, policy, `Hint:`, body. count/exists/LLM omit `Hint:`. `lineRanges = db.getStreamRanges(id)` (maxRanges 10; global arrival positions vs per-stream labels) in deterministic/LLM details+structuredContent; only deterministic headers use `formatRangeSummary`.
#### LLM mode
- Question defaults `"Summarize the important output and any errors."`; query.ts owns model resolution, forced `x-session-ephemeral: 1`, context budget/selection/selection note, metadata, audit row, usage.
- Text: `id: <id>  ec: <actual|?> (expected <expected>)  model: <answer.model>  lines_provided: <answer.linesProvided> (ephemeral; main context unchanged)<notes>`; `<answer.selectionNote>`; `<answer.text || "(empty answer)">`. Notes include degradation and `; stopped at token limit` only if tokenLimitHit and neither selectionNote nor text already contains it.
- details: `{id, model, linesProvided, selectionNote, lineRanges, ephemeral:true, ...trueFlags, tokenLimitHit?, ephemeralBudget?}`; structuredContent: `{id, mode:"llm", matched_line_nos:[], shown_line_nos:[], matched:answer.linesProvided, total:stdout_lines+stderr_lines, truncated:linesProvided<total, lineRanges, ephemeral:true, answer:answer.text, ...trueFlags, tokenLimitHit?, ephemeralBudget?}`.
#### Output schema/shapes
- `queryOutputSchema`: required id, mode, matched_line_nos, shown_line_nos, matched, total, truncated; optional next_offset, remaining, next_start_line, next_end_line, lineRanges (totalLines, positionBasis?, streams.stdout/stderr: count, ranges, omittedRanges, firstLine?, lastLine?), ephemeral, answer, ephemeralBudget (contextWindow?, inputChars, inputLines, maxTokens, inputFraction, outputFraction, charsPerToken, boundedByContext, flooredInputByReadability?, flooredOutputByReadability?), tokenLimitHit, `count?: number`, `exists?: boolean`, regexFallback, budgetExceeded, matchedApproximate.
- Deterministic non-count/exists details: `{id, mode, showing, matched, total, truncated, displayClipped, lineRanges, ...pagingFields, ...trueFlags, matchedApproximate?}`; structuredContent: `{id, mode, matched_line_nos, shown_line_nos, matched, total, truncated, lineRanges, ...pagingFields, ...trueFlags, matchedApproximate?}`. matched_line_nos deduped cap 200 (around: matched slice); shown_line_nos deduped rendered cap 200; showing rendered lines; truncated result/rendered omission; displayClipped omitted lines or per-line clip.

### spool-list

- listParameters; outputSchema listOutputSchema. filter? case-insensitive literal substring over purpose/command/id; output_pattern? searches stored stdout/stderr text only, max 500 chars after trim (blank = no search; >500 => errorResult "output_pattern exceeds 500 characters"); output_regex? default true (invalid fallback literal loudly; expiry partial; false literal no deadline); session_id?; current_session_only? (takes precedence); since?; until?; ec_mismatch_only?; limit? default 50 max 200.
- Header "id | ec | lines (out/err) | purpose [scanned <scannedCalls> calls]" + disclosures. Row "<id> | <actual|?> (exp <formatExpectedEc(expectedEc)>) | <stdout_lines>/<stderr_lines> | <purpose>"; expectedEc=expectedEcFromSpec(expected_ec_spec) (null/malformed => 0, "any", number, array 0|1); purpose=truncate(purpose || command, 100).
- No blank output_pattern: listCalls, scannedCalls=calls.length; no snippets/scanCapped/scannedLines. With pattern: listCallsWithMatches; scannedCalls=bounded line-scan count; shared 500 ms budget covers scan and findFirstMatch snippets (per-call <=5000 candidate lines); expiry partial with budgetExceeded:true, never error.
- Snippet suffix " | match [<stream>:<line_no>] <snippet>" (first match, CR/LF=>spaces, 120-char clip). Snippet expiry only from findFirstMatch snippetFlags.budgetExceeded (REGEX_BUDGET_ERROR), setting budgetExceeded + "; partial snippets"; fallback sets regexFallback. Non-storage snippet throw contained (snippetErrors, header "; <N> snippet lookup(s) failed", rows kept); storage throw STOPs/doctor ring.
- Header disclosures order: " [scan capped]"; "; invalid regex treated as literal substring" and/or "; regex budget exceeded — partial results"; "; matched count approximate" when scan/total budget exceeded; "; partial snippets"; "; <N> snippet lookup(s) failed". All text bounded.
- details=meta: { count, scannedCalls, scanCapped?, scannedLines?, snippetErrors?, regexFallback?, budgetExceeded?, matchedApproximate? }; scannedCalls always; scanCapped/scannedLines whenever output_pattern scan ran; flags only true; snippetErrors only >0.
- structuredContent={ rows:[...], ...meta }; row { id, ec:number|null, expected_ec, purpose, stdout_lines, stderr_lines, snippet?, snippet_stream?, snippet_line_no? }. Rows follow text order and 100/120-char clipping; snippet fields only on match; unfinished calls ec:null (text "?"). listOutputSchema declares all fields; metadata documents structuredContent including snippetErrors.
- Errors: safeEnsureState failure => "spool-list failed: <msg> (try /spool doctor)"; non-storage catch => "spool-list failed: <msg>"; storage => shared STOP/read-failure (details.readFailure:true, details.dbError, details.doctor).

### `spool-investigate` wrapper

- Params `id`,`question`; optional `stream`/`pattern` (max 500)/`regex` defaults, `max_turns` 1..16 (default 6), `max_lines_per_turn` 1..1000 (default 300); `outputSchema: investigateOutputSchema`. Order: safeEnsureState → pattern >500 `pattern exceeds 500 characters` (`{reason:"pattern_too_long",maxChars:500}`) before DB/model → `db.getCall` → `investigate` with `boundContext`, model/registry, `appendUsage`, `signal ?? ctx.signal`, `onStorageError: (message) => recordStorageError(message)`.
- Result = bounded header (`id/ec`, `formatRangeSummary`, turns/lines) + answer; pass through `answer.details`/`answer.structuredContent`. Header discloses degradation, `; stopped at token limit`, `; aborted`, max-turn pending calls, char-budget omissions, line clipping, `+N` omitted ranges unless already in answer. Outer catch: storage → read failure; else `spool-investigate failed: <msg>`.

### `spool-delete`

- `confirm` required; optional `id` (precedence), `older_than_days` (>0), `before` (UTC `Z` date/ISO or id prefix), `include_current` (default false). Guard order: safeEnsureState, deleteEnabled, confirm:true, reject blank/whitespace id before DB, require one selector, reject invalid/≤0 days without id, then `db.deleteCalls`; current session protected unless `include_current:true`. Success `deleted <N> calls (<M> lines)`.

### `/spool` command

- Description `Inspect pi-spool: stats, doctor, prune [days|days=N] [--yes], path, help`; errors notify `/spool failed: <msg> (try /spool doctor)` level `"error"`. Other subcommands use `ensureState` inside catch.
- `doctor` before ensureState: loadConfig; reuse `loadedDb` or temporary `ToolCallsDB` closed in `finally` (never attached; open failure recorded `/spool doctor: <err>`); `diagnoseStorage(db|undefined, recentStorageErrors, {full:true,dbPath,openError})` (`integrity_check` when open, else `unavailable: DB could not open`); notify `formatDoctorReport` info. `stats` reports counts/db path; `path` notifies db path.
- `prune`: default 7 days; bare or `days=N` (positive decimals >0), one days token; `--yes`/`-y` confirms. Duplicate/bad rejected; ≤0 → `Invalid prune days: must be > 0; use days=1 --yes to delete everything older than 1 day` (error, no mutation). Preview `db.previewDelete`; needs `--yes`/`-y`; current session protected.

### Shared execute/list behavior

- textResult = bounded text + optional details/structuredContent; errorResult = bounded text + optional details + isError:true (never structuredContent).
- Bounder: 8192-char line cap ("… [clip]"), total maxContextChars default 10 KiB min 2048 ("… [result clipped]"); required disclosures survive near-cap shrink.
- Storage failures (isStorageError) append recentStorageErrors (cap 10) and return errorResult led by "SPOOL STORAGE ERROR — STOP AND REPORT TO USER", "dbError: <msg>", run "ec:"/"id:" if any, doctor summary, fix line. Warnings: ran => "The command ran (ec: <actual> above); do NOT re-run side-effecting commands just to recover output."; pre-command => "The command did NOT start; after fixing storage you may retry."; read-path list/query/investigate => "Stored output could not be read; no command was executed; fix storage and retry the query." details has dbError, JSON-safe doctor, readFailure:true on read paths.
- Shutdown: in-flight executes drain before DB close; calls during shutdown return "pi-spool is shutting down" without doctor-ring entries.

### Prompt surface

- All tools have description/parameters/promptSnippet/non-empty promptGuidelines. `spool-execute` guidelines warn short-tail default, when to request `output_lines: "all"`/query stored lines, prohibit `head`/`tail`/`wc` for context control; keep `expected_ec`/`purpose` optional. `spool-query` routes deterministic vs `question="..."`; `spool-list` documents `structuredContent`. Full menu only when output omitted/truncated or capture capped; complete inline output uses `Hint: full output above (also in SQLite); call spool-query for exact lines or question="..." (clean bounded LLM).`
