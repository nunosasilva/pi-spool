/** Shared types and contracts for pi-spool. */

export type StreamName = "stdout" | "stderr";

/** Expected exit code: a single code, any code, or an allowed list of codes. */
export type ExpectedEc = number | "any" | number[];

export interface CallRecord {
  id: string;
  pi_session_id: string;
  cwd: string;
  command: string;
  /** Numeric fallback for the legacy column; use expected_ec_spec for the full spec. */
  expected_ec: number;
  /** Canonical spec: null for plain 0, "any", or JSON (array / nonzero number). */
  expected_ec_spec: string | null;
  actual_ec: number | null;
  purpose: string;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  stdout_lines: number;
  stderr_lines: number;
  stdout_bytes: number;
  stderr_bytes: number;
  truncated: number;
  killed: number;
  timed_out: number;
  expected_ec_matched: number | null;
}

export interface NewCallRecord {
  id: string;
  pi_session_id: string;
  cwd: string;
  command: string;
  expected_ec: ExpectedEc;
  purpose: string;
  started_at: string;
}

export type CallPatch = Partial<
  Pick<
    CallRecord,
    | "actual_ec"
    | "ended_at"
    | "duration_ms"
    | "stdout_lines"
    | "stderr_lines"
    | "stdout_bytes"
    | "stderr_bytes"
    | "truncated"
    | "killed"
    | "timed_out"
    | "expected_ec_matched"
  >
>;

export interface LineInput {
  seq: number;
  stream: StreamName;
  line_no: number;
  text: string;
}

export interface LineRecord extends LineInput {
  id: number;
  call_id: string;
}

export interface ListOptions {
  filter?: string;
  session_id?: string;
  since?: string;
  until?: string;
  ec_mismatch_only?: boolean;
  limit?: number;
  output_pattern?: string;
  output_regex?: boolean;
  output_max_lines?: number;
  output_max_lines_per_call?: number;
  /** Shared regex deadline; when omitted, listCallsWithMatches creates one. */
  regex_budget?: import("./db.ts").RegexBudget;
}

export interface CallListResult {
  calls: CallRecord[];
  scanCapped: boolean;
  scannedCalls: number;
  scannedLines: number;
  /** True when an invalid/unsupported regex fell back to literal substring matching. */
  regexFallback?: boolean;
  /** True when the regex wall-clock budget expired and the scan returned partial results. */
  budgetExceeded?: boolean;
}

export interface LineFilter {
  stream?: StreamName | "both";
  pattern?: string;
  regex?: boolean;
  start_line?: number;
  end_line?: number;
  limit?: number;
  offset?: number;
  tail?: number;
  /** Optional override for the maximum number of lines scanned for a pattern match (default 100000). */
  output_max_lines?: number;
  /** Optional injected regex budget (tests / long-running scans); defaults to 300ms. */
  regex_budget?: import("./db.ts").RegexBudget;
  /** Count matches only: never hydrate or retain LineRecords; still bounded by output_max_lines. */
  count_only?: boolean;
}

export interface LineQueryResult {
  lines: LineRecord[];
  matched_count: number;
  total_lines: number;
  truncated: boolean;
  /** True when the line scan cap stopped the scan before exhausting candidates. */
  scanCapped?: boolean;
  /** True when an invalid/unsupported regex fell back to literal substring matching. */
  regexFallback?: boolean;
  /** True when the regex wall-clock budget expired and the scan returned partial results. */
  budgetExceeded?: boolean;
  /** True when a pattern scan stopped at offset + limit + 1 matches; matched_count is a lower bound. */
  earlyExit?: boolean;
}

export interface DeleteOptions {
  id?: string;
  older_than_days?: number;
  before?: string;
  confirm: boolean;
  current_session_id?: string;
  include_current?: boolean;
}

export interface DeleteResult {
  deleted_calls: number;
  deleted_lines: number;
  deleted_ephemeral_queries: number;
}

export interface EphemeralQueryRecord {
  id: string;
  call_id: string;
  pi_session_id: string;
  question: string;
  mode: string;
  model: string;
  lines_provided: number;
  header_sent: string;
  created_at: string;
  response_chars: number;
  error?: string;
}

export interface ToolCallsConfig {
  dbPath: string;
  timeoutMs: number;
  maxBytesPerStream: number;
  maxLinesPerStream: number;
  previewLines: number;
  inlineLineThreshold: number;
  inlineByteThreshold: number;
  maxContextChars: number;
  maxQueryLines: number;
  llmInputLines: number;
  llmInputChars: number;
  ephemeralModel: string | undefined;
  ephemeralHeader: Record<string, string>;
  ephemeralMaxTokens: number;
  /** Fraction of the resolved ephemeral model's contextWindow for candidate lines (default 0.40, hard cap 0.50). */
  ephemeralInputFraction: number;
  /** Fraction of contextWindow reserved for the ephemeral answer (default 0.25, hard cap 0.50). */
  ephemeralOutputFraction: number;
  /** Conservative chars-per-token estimate used to convert context fractions into char caps (default 3). */
  ephemeralCharsPerToken: number;
  deleteEnabled: boolean;
  replaceBash: boolean;
}

export interface RunCommandOptions {
  db: import("./db.ts").ToolCallsDB;
  id: string;
  command: string;
  cwd: string;
  piSessionId: string;
  expectedEc: ExpectedEc;
  purpose: string;
  timeoutMs: number;
  maxBytesPerStream: number;
  maxLinesPerStream: number;
  scriptPath?: string;
  /** Text written to child stdin (UTF-8); implies stdin pipe and conflicts with stdin commandTransport. */
  stdinText?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Shell + args (and optional commandPrefix) used to spawn; defaults to resolveShellConfig(). */
  shellConfig?: import("./runner.ts").ShellConfigLike;
}

export interface RunCommandResult {
  id: string;
  actualEc: number | null;
  expectedEc: ExpectedEc;
  matched: boolean;
  stdoutLines: number;
  stderrLines: number;
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  killed: boolean;
  timedOut: boolean;
  durationMs: number;
}
