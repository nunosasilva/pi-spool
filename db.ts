import { mkdirSync, statSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
	compileSafeRegex,
	isNativeSafeRegex,
	REGEX_BUDGET_ERROR,
	requiredLiterals,
	type SafeRegex,
} from "./safe-regex.ts";
import type {
	CallListResult,
	CallPatch,
	CallRecord,
	DeleteOptions,
	DeleteResult,
	EphemeralQueryRecord,
	ExpectedEc,
	LineFilter,
	LineInput,
	LineQueryResult,
	LineRecord,
	ListOptions,
	NewCallRecord,
	StreamName,
} from "./types.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS calls (
	id TEXT PRIMARY KEY,
	pi_session_id TEXT NOT NULL,
	cwd TEXT NOT NULL,
	command TEXT NOT NULL,
	expected_ec INTEGER NOT NULL,
	expected_ec_spec TEXT,
	actual_ec INTEGER,
	purpose TEXT NOT NULL,
	started_at TEXT NOT NULL,
	ended_at TEXT,
	duration_ms INTEGER,
	stdout_lines INTEGER NOT NULL DEFAULT 0,
	stderr_lines INTEGER NOT NULL DEFAULT 0,
	stdout_bytes INTEGER NOT NULL DEFAULT 0,
	stderr_bytes INTEGER NOT NULL DEFAULT 0,
	truncated INTEGER NOT NULL DEFAULT 0,
	killed INTEGER NOT NULL DEFAULT 0,
	timed_out INTEGER NOT NULL DEFAULT 0,
	expected_ec_matched INTEGER
);
CREATE TABLE IF NOT EXISTS lines (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	stream TEXT NOT NULL,
	line_no INTEGER NOT NULL,
	text TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ephemeral_queries (
	id TEXT PRIMARY KEY,
	call_id TEXT NOT NULL,
	pi_session_id TEXT NOT NULL,
	question TEXT NOT NULL,
	mode TEXT NOT NULL,
	model TEXT NOT NULL,
	lines_provided INTEGER NOT NULL,
	header_sent TEXT NOT NULL,
	created_at TEXT NOT NULL,
	response_chars INTEGER NOT NULL,
	error TEXT
);
CREATE INDEX IF NOT EXISTS idx_calls_started_at ON calls(started_at);
CREATE INDEX IF NOT EXISTS idx_calls_pi_session_id ON calls(pi_session_id);
CREATE INDEX IF NOT EXISTS idx_lines_call_stream_line ON lines(call_id, stream, line_no);
CREATE INDEX IF NOT EXISTS idx_lines_call_seq ON lines(call_id, seq);
`;

const PATCH_COLUMNS = new Set<keyof CallPatch>([
	"actual_ec",
	"ended_at",
	"duration_ms",
	"stdout_lines",
	"stderr_lines",
	"stdout_bytes",
	"stderr_bytes",
	"truncated",
	"killed",
	"timed_out",
	"expected_ec_matched",
]);

export const MAX_PATTERN_CHARS = 500;
export const REGEX_SCAN_BUDGET_MS = 300;
export const LIST_REGEX_SCAN_BUDGET_MS = 500;
export { REGEX_BUDGET_ERROR, isNativeSafeRegex, requiredLiterals };

/** Case-insensitive line matcher plus engine/degradation metadata. */
export interface PatternMatcher {
	(text: string): boolean;
	regexFallback?: boolean;
	engine?: "native" | "nfa" | "literal";
}

function isBudgetError(error: unknown): boolean {
	return error instanceof Error && error.message === REGEX_BUDGET_ERROR;
}
const DEFAULT_OUTPUT_MAX_LINES = 100000;
const DEFAULT_OUTPUT_MAX_LINES_PER_CALL = 5000;
const MAX_GET_LINES_MATCH_SCAN = DEFAULT_OUTPUT_MAX_LINES;

/** Shared wall-clock budget for regex evaluation; pass the same object to share a deadline. */
export interface RegexBudget {
	/** Absolute epoch-ms deadline. */
	deadlineMs: number;
	/** Shared count of regex tests across matchers using this budget. */
	calls: number;
}

export function createRegexBudget(timeoutMs: number): RegexBudget {
	return { deadlineMs: Date.now() + timeoutMs, calls: 0 };
}

/** Canonical stored spec for an expected EC: null for plain 0, "any", or JSON. */
export function encodeExpectedEcSpec(spec: ExpectedEc): string | null {
	if (spec === "any") return "any";
	if (Array.isArray(spec)) return JSON.stringify(spec);
	return spec === 0 ? null : JSON.stringify(spec);
}

/** Decode a stored expected_ec_spec; null/malformed values fall back to plain 0. */
export function expectedEcFromSpec(spec: string | null): ExpectedEc {
	if (spec === null || spec === "") return 0;
	if (spec === "any") return "any";
	try {
		const parsed: unknown = JSON.parse(spec);
		if (Array.isArray(parsed)) {
			return parsed.every((n) => typeof n === "number" && Number.isFinite(n)) ? parsed : 0;
		}
		if (typeof parsed === "number" && Number.isFinite(parsed)) return parsed;
	} catch {
		// Malformed legacy spec: fall back to the numeric column semantics.
	}
	return 0;
}

/** Contiguous global arrival-position coverage per stream, with anchors when ranges are capped. */
export interface StreamRangeSummary {
	totalLines: number;
	positionBasis: "global_arrival_position";
	streams: {
		stdout: { count: number; ranges: Array<[number, number]>; omittedRanges: number; firstLine?: number; lastLine?: number };
		stderr: { count: number; ranges: Array<[number, number]>; omittedRanges: number; firstLine?: number; lastLine?: number };
	};
}

type StreamRangeInfo = StreamRangeSummary["streams"]["stdout"];
const RANGE_NAMES = ["stdout", "stderr"] as const;
const MAX_RANGE_SUMMARY_CHARS = 240;
const DEFAULT_MAX_RANGES = 10;
const MAX_RANGE_CACHE = 64;

interface RangeCacheState {
	lineCount: number;
	maxSeq: number;
	totalLines: number;
	streams: Record<(typeof RANGE_NAMES)[number], {
		count: number;
		shown: Array<[number, number]>;
		rangeCount: number;
		lastEnd?: number;
		firstLine?: number;
		lastLine?: number;
	}>;
}

function emptyRangeCacheState(): RangeCacheState {
	return {
		lineCount: 0,
		maxSeq: 0,
		totalLines: 0,
		streams: {
			stdout: { count: 0, shown: [], rangeCount: 0 },
			stderr: { count: 0, shown: [], rangeCount: 0 },
		},
	};
}

/** Advance incremental range state by one global arrival position. */
function appendRangePosition(cache: RangeCacheState, stream: string, pos: number): void {
	cache.totalLines++;
	const state = cache.streams[stream as (typeof RANGE_NAMES)[number]];
	if (!state) return;
	state.count++;
	if (state.firstLine === undefined) state.firstLine = pos;
	state.lastLine = pos;
	if (state.lastEnd !== undefined && state.lastEnd + 1 === pos) {
		if (state.shown.length > 0 && state.rangeCount <= DEFAULT_MAX_RANGES) {
			state.shown[state.shown.length - 1][1] = pos;
		}
	} else {
		state.rangeCount++;
		if (state.shown.length < DEFAULT_MAX_RANGES) state.shown.push([pos, pos]);
	}
	state.lastEnd = pos;
}

/** Incrementally apply an append batch whose seq values are strictly consecutive; false invalidates the cache. */
function advanceRangeCache(cache: RangeCacheState, lines: LineInput[]): boolean {
	let prevSeq = cache.maxSeq;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].seq !== prevSeq + 1) return false;
		prevSeq = lines[i].seq;
	}
	for (let i = 0; i < lines.length; i++) {
		appendRangePosition(cache, lines[i].stream, cache.totalLines + 1);
	}
	cache.lineCount += lines.length;
	cache.maxSeq = prevSeq;
	return true;
}

function rangeSummaryFromCache(cache: RangeCacheState, maxRanges: number): StreamRangeSummary {
	const shownCap = Math.min(maxRanges, DEFAULT_MAX_RANGES);
	const streams = {} as StreamRangeSummary["streams"];
	for (const name of RANGE_NAMES) {
		const state = cache.streams[name];
		const shown = state.shown.slice(0, shownCap).map(([s, e]) => [s, e] as [number, number]);
		streams[name] = {
			count: state.count,
			ranges: shown,
			omittedRanges: state.rangeCount - shown.length,
			...(state.firstLine !== undefined ? { firstLine: state.firstLine } : {}),
			...(state.lastLine !== undefined ? { lastLine: state.lastLine } : {}),
		};
	}
	return { totalLines: cache.totalLines, positionBasis: "global_arrival_position", streams };
}

/** Compact one-line rendering of a StreamRangeSummary, disclosing any capped ranges. */
export function formatRangeSummary(summary: StreamRangeSummary): string {
	const shown = RANGE_NAMES.map((name) => [...summary.streams[name].ranges]);
	const hidden = RANGE_NAMES.map((name) => summary.streams[name].omittedRanges);
	let withAnchors = true;
	const assemble = (): string =>
		`lines: ${summary.totalLines} total (arrival positions: ` +
		RANGE_NAMES.map((name, i) => {
			const info = summary.streams[name];
			const items = shown[i].map(([start, end]) => (start === end ? `${start}` : `${start}-${end}`));
			if (hidden[i] > 0) {
				const anchors = withAnchors && info.firstLine !== undefined && info.lastLine !== undefined
					? ` (first=${info.firstLine}, last=${info.lastLine})`
					: "";
				items.push(`+${hidden[i]} more ranges${anchors}`);
			}
			return `${name} ${info.count} [${items.join(", ")}]`;
		}).join(", ") +
		")";
	let text = assemble();
	while (text.length > MAX_RANGE_SUMMARY_CHARS) {
		// Prefer dropping tail ranges from the stream showing the most ranges, disclosing them as omitted.
		let idx = -1;
		for (let i = 0; i < RANGE_NAMES.length; i++) {
			if (shown[i].length > 0 && (idx === -1 || shown[i].length > shown[idx].length)) idx = i;
		}
		if (idx === -1) {
			if (!withAnchors) break;
			withAnchors = false;
			text = assemble();
			continue;
		}
		shown[idx].pop();
		hidden[idx]++;
		text = assemble();
	}
	return text.length <= MAX_RANGE_SUMMARY_CHARS ? text : `${text.slice(0, MAX_RANGE_SUMMARY_CHARS - 1)}…`;
}

function normalizeCap(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Shared case-insensitive regex/substring matcher used by SQL scans, in-memory windows,
 * and around mode. Safe patterns use native RegExp for exact JS semantics and speed;
 * risky patterns use the linear-time Thompson NFA. Full lines are always tested.
 */
export function makePatternMatcher(
	filter?: Pick<LineFilter, "pattern" | "regex">,
	budget?: RegexBudget,
): PatternMatcher | undefined {
	const { pattern, regex } = filter ?? {};
	if (pattern === undefined || pattern === "") return undefined;
	if (pattern.length > MAX_PATTERN_CHARS) {
		throw new Error(`pattern exceeds ${MAX_PATTERN_CHARS} characters`);
	}
	const scan = budget ?? createRegexBudget(REGEX_SCAN_BUDGET_MS);
	const literal = (): PatternMatcher => {
		const needle = pattern.toLowerCase();
		const matcher: PatternMatcher = (text) => text.toLowerCase().includes(needle);
		matcher.engine = "literal";
		matcher.regexFallback = regex !== false;
		return matcher;
	};
	if (regex === false) {
		return literal();
	}
	let test: ((text: string, deadlineMs?: number) => boolean) | undefined;
	let engine: "native" | "nfa" | undefined;
	// The native fast path relies on isNativeSafeRegex proving catastrophic/quadratic
	// backtracking is impossible: the deadline is checked before re.test(text), but V8
	// cannot be interrupted mid-test, so only screened-safe patterns run natively.
	if (isNativeSafeRegex(pattern)) {
		try {
			const re = new RegExp(pattern, "i");
			test = (text) => re.test(text);
			engine = "native";
		} catch {
			// Fall through to the NFA (or literal fallback if unsupported there too).
		}
	}
	if (test === undefined) {
		let nfa: SafeRegex;
		try {
			nfa = compileSafeRegex(pattern);
		} catch {
			return literal();
		}
		test = (text, deadlineMs) => nfa.test(text, deadlineMs);
		engine = "nfa";
	}
	const run = test;
	const activeEngine = engine;
	const matcher: PatternMatcher = (text) => {
		if (Date.now() > scan.deadlineMs) {
			throw new Error(REGEX_BUDGET_ERROR);
		}
		scan.calls++;
		return activeEngine === "nfa" ? run(text, scan.deadlineMs) : run(text);
	};
	matcher.engine = activeEngine;
	matcher.regexFallback = false;
	return matcher;
}

export class ToolCallsDB {
	private readonly db: DatabaseSync;
	readonly dbPath: string;
	/** Incremental per-call range summaries; validated by (line count, max seq) before reuse. */
	private readonly rangeCache = new Map<string, RangeCacheState>();
	private readonly createdCallIds = new Set<string>();

	constructor(dbPath: string) {
		this.dbPath = dbPath;
		mkdirSync(dirname(dbPath), { recursive: true });
		this.db = new DatabaseSync(dbPath);
		try {
			this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
			this.db.exec(SCHEMA);
			this.migrateCalls();
		} catch (error) {
			// Never leave an open SQLite handle (and its WAL lock) behind on failed setup.
			try {
				this.db.close();
			} catch {
				// Preserve the original setup error.
			}
			throw error;
		}
	}

	/** Idempotently add expected_ec_spec to legacy calls tables and backfill non-zero numeric expectations. */
	private migrateCalls(): void {
		// IMMEDIATE serializes schema check, ALTER TABLE, and backfill across concurrent processes.
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const columns = this.db.prepare("PRAGMA table_info(calls)").all() as Array<{ name: string }>;
			if (!columns.some((col) => col.name === "expected_ec_spec")) {
				this.db.exec("ALTER TABLE calls ADD COLUMN expected_ec_spec TEXT");
			}
			// Always backfill rows left NULL by a crash between ALTER and UPDATE in an older version.
			this.db.exec(
				"UPDATE calls SET expected_ec_spec = CAST(expected_ec AS TEXT) WHERE expected_ec != 0 AND expected_ec_spec IS NULL",
			);
			this.db.exec("COMMIT");
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failures.
			}
			throw error;
		}
	}

	createCall(rec: NewCallRecord): void {
		this.db
			.prepare(
				`INSERT INTO calls (id, pi_session_id, cwd, command, expected_ec, expected_ec_spec, purpose, started_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				rec.id,
				rec.pi_session_id,
				rec.cwd,
				rec.command,
				typeof rec.expected_ec === "number" ? rec.expected_ec : 0,
				encodeExpectedEcSpec(rec.expected_ec),
				rec.purpose,
				rec.started_at,
			);
		this.rangeCache.delete(rec.id);
		this.createdCallIds.add(rec.id);
		if (this.createdCallIds.size > MAX_RANGE_CACHE) {
			const oldest = this.createdCallIds.values().next().value;
			if (oldest !== undefined) this.createdCallIds.delete(oldest);
		}
	}

	private putRangeCache(id: string, state: RangeCacheState): void {
		this.rangeCache.delete(id);
		if (this.rangeCache.size >= MAX_RANGE_CACHE) {
			const oldest = this.rangeCache.keys().next().value;
			if (oldest !== undefined) this.rangeCache.delete(oldest);
		}
		this.rangeCache.set(id, state);
	}

	finishCall(id: string, patch: CallPatch): void {
		const keys = Object.keys(patch).filter(
			(k) => (PATCH_COLUMNS as Set<string>).has(k) && (patch as Record<string, unknown>)[k] !== undefined,
		);
		if (keys.length === 0) return;
		const assignments = keys.map((k) => `${k} = ?`).join(", ");
		const values = keys.map((k) => (patch as Record<string, SQLInputValue | undefined>)[k]).filter(
			(value): value is SQLInputValue => value !== undefined,
		);
		const info = this.db.prepare(`UPDATE calls SET ${assignments} WHERE id = ?`).run(...values, id);
		if (info.changes === 0) throw new Error(`call ${id} not found`);
	}

	appendLines(id: string, lines: LineInput[]): void {
		if (lines.length === 0) return;
		const stmt = this.db.prepare(
			"INSERT INTO lines (call_id, seq, stream, line_no, text) VALUES (?, ?, ?, ?, ?)",
		);
		// IMMEDIATE acquires the write lock up front; a deferred BEGIN would hit SQLITE_BUSY
		// on read->write upgrade under two concurrent writers despite busy_timeout.
		this.db.exec("BEGIN IMMEDIATE");
		try {
			for (let i = 0; i < lines.length; i++) {
				const line = lines[i];
				if (!Number.isFinite(line?.seq)) {
					throw new Error(
						`appendLines: line ${i} has invalid seq (expected a finite number, got ${String(line?.seq)})`,
					);
				}
				if (line.stream !== "stdout" && line.stream !== "stderr") {
					throw new Error(
						`appendLines: line ${i} has invalid stream (expected "stdout" or "stderr", got ${String(line?.stream)})`,
					);
				}
				if (!Number.isFinite(line.line_no)) {
					throw new Error(
						`appendLines: line ${i} has invalid line_no (expected a finite number, got ${String(line.line_no)})`,
					);
				}
				if (typeof line.text !== "string") {
					throw new Error(
						`appendLines: line ${i} has invalid text (expected a string, got ${String(line.text)})`,
					);
				}
				stmt.run(id, line.seq, line.stream, line.line_no, line.text);
			}
			this.db.exec("COMMIT");
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failures.
			}
			throw error;
		}
		// Update the incremental range cache for calls created in this handle (the hot path).
		let state = this.rangeCache.get(id);
		if (!state && this.createdCallIds.has(id)) {
			state = emptyRangeCacheState();
			this.putRangeCache(id, state);
		}
		if (state && !advanceRangeCache(state, lines)) this.rangeCache.delete(id);
	}

	getCall(idOrPrefix: string): CallRecord | undefined {
		if (typeof idOrPrefix !== "string" || idOrPrefix.trim().length === 0) {
			throw new Error("Invalid call ID");
		}
		const exact = this.db.prepare("SELECT * FROM calls WHERE id = ?").get(idOrPrefix) as unknown as
			| CallRecord
			| undefined;
		if (exact) return exact;
		// Case-sensitive prefix (consistent with the exact match above); LIMIT 2 detects
		// ambiguity without materializing every matching call row.
		const matches = this.db
			.prepare("SELECT * FROM calls WHERE instr(id, ?) = 1 ORDER BY id ASC LIMIT 2")
			.all(idOrPrefix) as unknown as CallRecord[];
		if (matches.length === 0) return undefined;
		if (matches.length > 1) {
			throw new Error(
				`Ambiguous call ID prefix ${JSON.stringify(idOrPrefix)} (at least 2 matches: ${matches
					.map((m) => m.id)
					.join(", ")}, ...)`,
			);
		}
		return matches[0];
	}

	private callFilterSql(opts: ListOptions): { where: string; params: SQLInputValue[] } {
		const conditions: string[] = [];
		const params: SQLInputValue[] = [];
		if (opts.filter) {
			const like = `%${escapeLike(opts.filter)}%`;
			conditions.push(
				"(purpose LIKE ? ESCAPE '\\' OR command LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\')",
			);
			params.push(like, like, like);
		}
		if (opts.session_id !== undefined) {
			conditions.push("pi_session_id = ?");
			params.push(opts.session_id);
		}
		if (opts.since !== undefined) {
			conditions.push("started_at >= ?");
			params.push(opts.since);
		}
		if (opts.until !== undefined) {
			conditions.push("started_at <= ?");
			params.push(opts.until);
		}
		if (opts.ec_mismatch_only) {
			conditions.push("expected_ec_matched = 0");
		}
		return { where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", params };
	}

	listCalls(opts: ListOptions = {}): CallRecord[] {
		return this.listCallsWithMatches(opts).calls;
	}

	/** Latest completed call (ended_at IS NOT NULL) in a session, ignoring in-flight/stale rows. */
	latestCompletedCall(sessionId: string): CallRecord | undefined {
		// ended_at orders by actual completion recency; rowid breaks same-ms ties in insertion
		// order (unlike id DESC, whose random hex suffix does not correlate with recency).
		return this.db
			.prepare(
				"SELECT * FROM calls WHERE pi_session_id = ? AND ended_at IS NOT NULL ORDER BY ended_at DESC, rowid DESC LIMIT 1",
			)
			.get(sessionId) as unknown as CallRecord | undefined;
	}

	/**
	 * List calls newest-first with optional cross-call output content search.
	 * Scans lines per call under bounded line budgets so large DBs never load all lines at once;
	 * `scanCapped` signals that the budget stopped the scan before satisfying `limit` or exhausting candidates.
	 */
	listCallsWithMatches(opts: ListOptions = {}): CallListResult {
		// Reuses the shared matcher so pattern length and regex/literal semantics match getLines exactly.
		const budget =
			opts.regex_budget ?? (opts.output_pattern ? createRegexBudget(LIST_REGEX_SCAN_BUDGET_MS) : undefined);
		const matcher = opts.output_pattern
			? makePatternMatcher({ pattern: opts.output_pattern, regex: opts.output_regex }, budget)
			: undefined;
		const { where, params } = this.callFilterSql(opts);
		const limit = opts.limit !== undefined && opts.limit >= 0 ? Math.floor(opts.limit) : undefined;
		const order = "ORDER BY started_at DESC, rowid DESC";
		const regexFallback = matcher?.regexFallback === true;
		if (!matcher) {
			const limitSql = limit !== undefined ? " LIMIT ?" : "";
			const calls = this.db
				.prepare(`SELECT * FROM calls ${where} ${order}${limitSql}`)
				.all(...params, ...(limit !== undefined ? [limit] : [])) as unknown as CallRecord[];
			return {
				calls,
				scanCapped: false,
				scannedCalls: calls.length,
				scannedLines: 0,
				regexFallback,
				budgetExceeded: false,
			};
		}
		if (limit === 0) {
			return {
				calls: [],
				scanCapped: false,
				scannedCalls: 0,
				scannedLines: 0,
				regexFallback,
				budgetExceeded: false,
			};
		}
		const globalCap = normalizeCap(opts.output_max_lines, DEFAULT_OUTPUT_MAX_LINES);
		const perCallCap = normalizeCap(opts.output_max_lines_per_call, DEFAULT_OUTPUT_MAX_LINES_PER_CALL);
		let remaining = globalCap;
		let scannedCalls = 0;
		let scannedLines = 0;
		let scanCapped = false;
		let budgetExceeded = false;
		const calls: CallRecord[] = [];
		const callStmt = this.db.prepare(`SELECT * FROM calls ${where} ${order}`);
		const lineStmt = this.db.prepare(
			"SELECT text FROM lines WHERE call_id = ? ORDER BY seq ASC LIMIT ?",
		);
		for (const call of callStmt.iterate(...params) as Iterable<CallRecord>) {
			if (limit !== undefined && calls.length >= limit) break;
			if (remaining <= 0 && globalCap > 0) {
				scanCapped = true;
				break;
			}
			scannedCalls++;
			const allowed = Math.min(perCallCap, remaining);
			let matched = false;
			let examined = 0;
			// Ask for one extra row so we can tell a real cap hit from simply running out of lines.
			for (const row of lineStmt.iterate(call.id, allowed + 1) as Iterable<{ text: string }>) {
				if (examined >= allowed) {
					scanCapped = true;
					break;
				}
				examined++;
				try {
					if (matcher(row.text)) {
						matched = true;
						break;
					}
				} catch (error) {
					if (!isBudgetError(error)) throw error;
					budgetExceeded = true;
					scanCapped = true;
					break;
				}
			}
			scannedLines += examined;
			remaining -= examined;
			if (budgetExceeded) break;
			if (matched) {
				calls.push(call);
				if (limit !== undefined && calls.length >= limit) break;
				continue;
			}
			// A per-call cap bounds this call's scan, not the whole search: keep looking at older calls
			// so one large log cannot hide matches. Only a zero allowance cannot make progress; the
			// global budget is already handled at the top of the loop.
			if (allowed <= 0) break;
		}
		return {
			calls,
			scanCapped,
			scannedCalls,
			scannedLines,
			regexFallback,
			budgetExceeded,
		};
	}

	private lineWhere(
		callId: string,
		filter?: LineFilter,
		prefilter?: string[],
	): { sql: string; params: SQLInputValue[] } {
		const conditions = ["call_id = ?"];
		const params: SQLInputValue[] = [callId];
		if (prefilter && prefilter.length > 0) {
			conditions.push(`(${prefilter.map(() => "instr(lower(text), ?) > 0").join(" OR ")})`);
			params.push(...prefilter);
		}
		const stream = filter?.stream;
		if (stream !== undefined && stream !== "both") {
			conditions.push("stream = ?");
			params.push(stream);
		}
		if (filter?.start_line !== undefined && Number.isFinite(filter.start_line)) {
			conditions.push("line_no >= ?");
			params.push(Math.floor(filter.start_line));
		}
		if (filter?.end_line !== undefined && Number.isFinite(filter.end_line)) {
			conditions.push("line_no <= ?");
			params.push(Math.floor(filter.end_line));
		}
		return { sql: conditions.join(" AND "), params };
	}

	/**
	 * Stream a call's candidate lines via the (call_id, stream, line_no) index and the
	 * requiredLiterals SQL prefilter, returning the FIRST pattern match after scanning at most
	 * DEFAULT_OUTPUT_MAX_LINES_PER_CALL candidate lines. Used for list snippets so each call
	 * costs O(1) lines in the common case.
	 * Honors stream, start_line, end_line, pattern, and regex; ignores limit/offset/tail.
	 */
	findFirstMatch(
		callIdOrPrefix: string,
		filter?: LineFilter,
		budget?: RegexBudget,
		out?: { regexFallback?: boolean; budgetExceeded?: boolean },
	): LineRecord | undefined {
		if (out) {
			out.regexFallback = false;
			out.budgetExceeded = false;
		}
		const call = this.getCall(callIdOrPrefix);
		if (!call) return undefined;
		const matcher = makePatternMatcher(filter, budget ?? filter?.regex_budget);
		if (!matcher) return undefined;
		if (out) out.regexFallback = matcher.regexFallback;
		const prefilter = matcher.engine === "literal" ? undefined : requiredLiterals(filter?.pattern ?? "");
		const { sql: where, params } = this.lineWhere(call.id, filter, prefilter);
		const stmt = this.db.prepare(
			`SELECT * FROM lines WHERE ${where} ORDER BY seq ASC, id ASC LIMIT ?`,
		);
		for (const line of stmt.iterate(...params, DEFAULT_OUTPUT_MAX_LINES_PER_CALL) as Iterable<LineRecord>) {
			try {
				if (matcher(line.text)) return line;
			} catch (error) {
				if (!isBudgetError(error)) throw error;
				if (out) out.budgetExceeded = true;
				return undefined; // Budget expired: no match found within the time budget.
			}
		}
		return undefined;
	}

	getLines(idOrPrefix: string, filter?: LineFilter): LineQueryResult {
		const call = this.getCall(idOrPrefix);
		if (!call) {
			return {
				lines: [],
				matched_count: 0,
				total_lines: 0,
				truncated: false,
				scanCapped: false,
				regexFallback: false,
				budgetExceeded: false,
			};
		}
		const countOnly = filter?.count_only === true;
		const matcher = makePatternMatcher(filter, filter?.regex_budget);
		const regexFallback = matcher?.regexFallback === true;
		const prefilter = matcher && matcher.engine !== "literal" ? requiredLiterals(filter?.pattern ?? "") : undefined;
		const { sql: where, params } = this.lineWhere(call.id, filter, prefilter);
		const totalLines = (
			this.db.prepare("SELECT COUNT(*) AS n FROM lines WHERE call_id = ?").get(call.id) as { n: number }
		).n;
		const offset =
			filter?.offset !== undefined && Number.isFinite(filter.offset)
				? Math.max(0, Math.floor(filter.offset))
				: 0;
		const tail =
			filter?.tail !== undefined && Number.isFinite(filter.tail) && filter.tail >= 0
				? Math.floor(filter.tail)
				: undefined;
		const limit =
			filter?.limit !== undefined && Number.isFinite(filter.limit) && filter.limit >= 0
				? Math.floor(filter.limit)
				: undefined;

		let matchedCount: number;
		let out: LineRecord[];
		let scanCapped = false;
		let budgetExceeded = false;
		let earlyExit = false;
		if (matcher) {
			// SQL pushes down call/stream/line_no; JS handles the pattern over full lines.
			// Without tail, stop after offset + limit matches plus one probe match for exact truncation.
			const stopAfter = !countOnly && tail === undefined && limit !== undefined ? offset + limit + 1 : undefined;
			const scanCap = normalizeCap(filter?.output_max_lines, MAX_GET_LINES_MATCH_SCAN);
			matchedCount = 0;
			// Scan lightweight rows only (no per-match full-row hydration) and retain at most
			// `tail` matches (ring buffer) or `limit + 1` matches after `offset`, so a scan with
			// many matching lines cannot grow memory with the number of matches. `count_only`
			// retains nothing while still scanning under the same cap for an exact count.
			const capacity = countOnly ? 0 : tail !== undefined
				? Math.min(tail, scanCap)
				: limit !== undefined
					? limit + 1
					: scanCap;
			const ring: LineRecord[] = [];
			let ringStart = 0;
			let kept = 0;
			const keepMatch = (row: {
				id: number;
				seq: number;
				stream: StreamName;
				line_no: number;
				text: string;
			}): void => {
				if (capacity <= 0) return;
				const rec: LineRecord = {
					id: row.id,
					call_id: call.id,
					seq: row.seq,
					stream: row.stream,
					line_no: row.line_no,
					text: row.text,
				};
				if (ring.length < capacity) ring.push(rec);
				else {
					ring[ringStart] = rec;
					ringStart = (ringStart + 1) % capacity;
				}
				kept++;
			};
			const stmt = this.db.prepare(
				`SELECT id, seq, stream, line_no, text FROM lines WHERE ${where} ORDER BY seq ASC, id ASC LIMIT ?`,
			);
			let scanned = 0;
			for (const row of stmt.iterate(...params, scanCap + 1) as Iterable<{
				id: number;
				seq: number;
				stream: StreamName;
				line_no: number;
				text: string;
			}>) {
				if (scanned >= scanCap) {
					scanCapped = true;
					break;
				}
				scanned++;
				let isMatch: boolean;
				try {
					isMatch = matcher(row.text);
				} catch (error) {
					if (!isBudgetError(error)) throw error;
					budgetExceeded = true;
					scanCapped = true;
					break;
				}
				if (!isMatch) continue;
				if (matchedCount >= offset) keepMatch(row);
				matchedCount++;
				if (stopAfter !== undefined && matchedCount >= stopAfter) {
					// Stopped after the one probe match beyond offset + limit: more matches
					// may exist beyond the scan, so matched_count is only a lower bound.
					earlyExit = true;
					break;
				}
			}
			const visible = Math.min(kept, ring.length);
			out = [];
			for (let i = 0; i < visible; i++) {
				out.push(ring[(ringStart + i) % ring.length]);
			}
			if (limit !== undefined) out = out.slice(0, limit);
		} else {
			matchedCount = (
				this.db.prepare(`SELECT COUNT(*) AS n FROM lines WHERE ${where}`).get(...params) as { n: number }
			).n;
			if (countOnly) {
				out = [];
			} else if (tail !== undefined) {
				// Apply offset ascending, take the last `tail` rows, then first `limit` of those — all in SQL.
				const sql =
					`SELECT * FROM (SELECT * FROM (SELECT * FROM lines WHERE ${where} ` +
					`ORDER BY seq ASC, id ASC LIMIT -1 OFFSET ?) ORDER BY seq DESC, id DESC LIMIT ?) ` +
					`ORDER BY seq ASC, id ASC` +
					(limit !== undefined ? " LIMIT ?" : "");
				out = this.db
					.prepare(sql)
					.all(...params, offset, tail, ...(limit !== undefined ? [limit] : [])) as unknown as LineRecord[];
			} else {
				out = this.db
					.prepare(`SELECT * FROM lines WHERE ${where} ORDER BY seq ASC, id ASC LIMIT ? OFFSET ?`)
					.all(...params, limit ?? -1, offset) as unknown as LineRecord[];
			}
		}
		return {
			lines: out,
			matched_count: matchedCount,
			total_lines: totalLines,
			truncated: countOnly ? scanCapped : out.length < matchedCount || scanCapped,
			scanCapped,
			regexFallback,
			budgetExceeded,
			...(earlyExit ? { earlyExit: true } : {}),
		};
	}

	/**
	 * Group a call's lines into contiguous global 1-based [start, end] position ranges per stream
	 * in arrival (`seq`) order, so the summary shows where stdout and stderr interleaved.
	 * Caps at `maxRanges` ranges per stream and reports `omittedRanges` plus first/last global
	 * position anchors so truncation can be disclosed truthfully. Note: these positions are global
	 * arrival positions, whereas `query` result labels `[stream:line_no]` use per-stream numbers.
	 */
	getStreamRanges(callIdOrPrefix: string, maxRanges = 10): StreamRangeSummary {
		const cap = Number.isFinite(maxRanges) ? Math.max(0, Math.floor(maxRanges)) : DEFAULT_MAX_RANGES;
		const emptySummary = (): StreamRangeSummary => ({
			totalLines: 0,
			positionBasis: "global_arrival_position",
			streams: {
				stdout: { count: 0, ranges: [], omittedRanges: 0 },
				stderr: { count: 0, ranges: [], omittedRanges: 0 },
			},
		});
		const call = this.getCall(callIdOrPrefix);
		if (!call) return emptySummary();
		if (cap <= DEFAULT_MAX_RANGES) {
			// Cheap index-backed validation detects appends from another process; otherwise
			// reap the incrementally maintained cache instead of scanning every stored line.
			const counts = this.db
				.prepare("SELECT COUNT(*) AS n, MAX(seq) AS maxSeq FROM lines WHERE call_id = ?")
				.get(call.id) as { n: number; maxSeq: number | null };
			const cached = this.rangeCache.get(call.id);
			if (cached && cached.lineCount === counts.n && cached.maxSeq === (counts.maxSeq ?? 0)) {
				return rangeSummaryFromCache(cached, cap);
			}
			const state = emptyRangeCacheState();
			const stmt = this.db.prepare(
				"SELECT seq, stream FROM lines WHERE call_id = ? ORDER BY seq ASC, id ASC",
			);
			for (const row of stmt.iterate(call.id) as Iterable<{ seq: number; stream: string }>) {
				appendRangePosition(state, row.stream, state.totalLines + 1);
				if (row.seq > state.maxSeq) state.maxSeq = row.seq;
			}
			state.lineCount = state.totalLines;
			this.putRangeCache(call.id, state);
			return rangeSummaryFromCache(state, cap);
		}
		const summary = emptySummary();
		const acc: Record<(typeof RANGE_NAMES)[number], {
			info: StreamRangeInfo;
			shown: Array<[number, number]>;
			rangeCount: number;
			lastEnd?: number;
		}> = {
			stdout: { info: summary.streams.stdout, shown: [], rangeCount: 0 },
			stderr: { info: summary.streams.stderr, shown: [], rangeCount: 0 },
		};
		const stmt = this.db.prepare(
			"SELECT stream FROM lines WHERE call_id = ? ORDER BY seq ASC, id ASC",
		);
		let pos = 0;
		for (const row of stmt.iterate(call.id) as Iterable<{ stream: string }>) {
			pos++;
			const state = acc[row.stream as (typeof RANGE_NAMES)[number]];
			if (!state) continue;
			const { info } = state;
			info.count++;
			summary.totalLines++;
			if (info.firstLine === undefined) info.firstLine = pos;
			info.lastLine = pos;
			if (state.lastEnd !== undefined && state.lastEnd + 1 === pos) {
				if (state.shown.length > 0 && state.rangeCount <= cap) {
					state.shown[state.shown.length - 1][1] = pos;
				}
			} else {
				state.rangeCount++;
				if (state.shown.length < cap) state.shown.push([pos, pos]);
			}
			state.lastEnd = pos;
		}
		for (const name of RANGE_NAMES) {
			const state = acc[name];
			state.info.ranges = state.shown;
			state.info.omittedRanges = state.rangeCount - state.shown.length;
		}
		return summary;
	}

	/**
	 * Strictly validate a `before` cutoff and return ONE authoritative cutoff expression.
	 * Accepts only anchored ISO date/timestamp, anchored compact YYYYMMDD[_HHMMSS],
	 * or a resolvable exact call ID / unique prefix. Anything else throws.
	 */
	private beforePredicate(before: string): { sql: string; params: SQLInputValue[] } {
		const value = before.trim();
		const invalid = (): Error =>
			new Error(
				`Invalid before cutoff ${JSON.stringify(before)}: expected ANSI/ISO date (YYYY-MM-DD), ` +
					`ISO timestamp (YYYY-MM-DD[T ]HH:MM:SS[.sss][Z]), compact YYYYMMDD[_HHMMSS], or a call ID`,
			);
		const validDate = (y: number, m: number, d: number, hh = 0, mm = 0, ss = 0): boolean => {
			if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return false;
			const probe = new Date(Date.UTC(y, m - 1, d));
			return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
		};
		if (value.length === 0 || value.length > 128) throw invalid();

		const iso = value.match(
			/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:?\d{2})?)?$/,
		);
		if (iso) {
			const [, y, mo, d, hh, mi, ss, ms, tz] = iso;
			if (!validDate(Number(y), Number(mo), Number(d), Number(hh ?? 0), Number(mi ?? 0), Number(ss ?? 0))) {
				throw invalid();
			}
			let cutoff: string;
			if (hh === undefined) {
				cutoff = `${y}-${mo}-${d}T00:00:00.000Z`;
			} else if (tz) {
				const parsed = Date.parse(`${y}-${mo}-${d}T${hh}:${mi}:${ss}.${(ms ?? "0").padEnd(3, "0")}${tz}`);
				if (!Number.isFinite(parsed)) throw invalid();
				cutoff = new Date(parsed).toISOString();
			} else {
				cutoff = `${y}-${mo}-${d}T${hh}:${mi}:${ss}.${(ms ?? "0").padEnd(3, "0")}Z`;
			}
			return { sql: "started_at < ?", params: [cutoff] };
		}

		const compact = value.match(/^(\d{4})(\d{2})(\d{2})(?:_(\d{2})(\d{2})(\d{2}))?$/);
		if (compact) {
			const [, y, mo, d, hh, mi, ss] = compact;
			if (!validDate(Number(y), Number(mo), Number(d), Number(hh ?? 0), Number(mi ?? 0), Number(ss ?? 0))) {
				throw invalid();
			}
			const cutoff = `${y}-${mo}-${d}T${hh ?? "00"}:${mi ?? "00"}:${ss ?? "00"}.000Z`;
			return { sql: "started_at < ?", params: [cutoff] };
		}

		// Anything else must be an exact call ID or unique prefix that actually resolves.
		if (/^\d{8}_\d{6}_\d{3}_[0-9a-f]{1,8}$/i.test(value)) {
			let ref: CallRecord | undefined;
			try {
				ref = this.getCall(value);
			} catch (error) {
				throw new Error(
					`Invalid before cutoff ${JSON.stringify(before)}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (!ref) throw invalid();
			// Lexicographic (started_at, id) cutoff: a single boundary that includes older IDs
			// started at the exact same millisecond.
			return {
				sql: "(started_at < ? OR (started_at = ? AND id < ?))",
				params: [ref.started_at, ref.started_at, ref.id],
			};
		}
		throw invalid();
	}

	private deleteSelection(opts: Omit<DeleteOptions, "confirm">): { where: string; params: SQLInputValue[] } | undefined {
		const hasSelector =
			opts.id !== undefined || opts.older_than_days !== undefined || opts.before !== undefined;
		if (!hasSelector) {
			throw new Error("deleteCalls requires id, older_than_days, or before");
		}
		if (opts.id !== undefined) {
			const call = this.getCall(opts.id);
			if (!call) return undefined;
			if (call.pi_session_id === opts.current_session_id && !opts.include_current) {
				throw new Error(
					`Refusing to delete call ${call.id} from the current session; pass include_current: true to override`,
				);
			}
			return { where: "id = ?", params: [call.id] };
		}
		const conditions: string[] = [];
		const params: SQLInputValue[] = [];
		if (opts.current_session_id !== undefined && !opts.include_current) {
			conditions.push("pi_session_id != ?");
			params.push(opts.current_session_id);
		}
		if (opts.older_than_days !== undefined) {
			if (!Number.isFinite(opts.older_than_days) || opts.older_than_days < 0) {
				throw new Error("deleteCalls: older_than_days must be a non-negative number");
			}
			// Clamp absurdly large day counts before Date arithmetic; multiplying by 86400000
			// can overflow to -Infinity and make toISOString() throw RangeError. Keep the cutoff
			// in the 4-digit ISO year range so string comparison with stored started_at stays valid.
			const days = Math.min(opts.older_than_days, 365 * 1900);
			const cutoff = new Date(
				Math.max(Date.parse("0001-01-01T00:00:00.000Z"), Date.now() - days * 86400000),
			).toISOString();
			conditions.push("started_at < ?");
			params.push(cutoff);
		}
		if (opts.before !== undefined) {
			const pred = this.beforePredicate(opts.before);
			conditions.push(pred.sql);
			params.push(...pred.params);
		}
		if (conditions.length === 0) return undefined;
		return { where: conditions.join(" AND "), params };
	}

	private countDeletedSelection(where: string, params: SQLInputValue[]): DeleteResult {
		// Three aggregate statements instead of one COUNT per call (N+1 inside the write transaction).
		const deletedCalls = (
			this.db.prepare(`SELECT COUNT(*) AS n FROM calls WHERE ${where}`).get(...params) as { n: number }
		).n;
		const deletedLines = (
			this.db
				.prepare(
					`SELECT COUNT(*) AS n FROM lines WHERE call_id IN (SELECT id FROM calls WHERE ${where})`,
				)
				.get(...params) as { n: number }
		).n;
		const deletedEphemeralQueries = (
			this.db
				.prepare(
					`SELECT COUNT(*) AS n FROM ephemeral_queries WHERE call_id IN (SELECT id FROM calls WHERE ${where})`,
				)
				.get(...params) as { n: number }
		).n;
		return {
			deleted_calls: deletedCalls,
			deleted_lines: deletedLines,
			deleted_ephemeral_queries: deletedEphemeralQueries,
		};
	}

	/** Dry-run preview for guarded deleteConfirmation flows; never mutates the database. */
	previewDelete(opts: Omit<DeleteOptions, "confirm">): DeleteResult {
		const selection = this.deleteSelection(opts);
		if (!selection) return { deleted_calls: 0, deleted_lines: 0, deleted_ephemeral_queries: 0 };
		return this.countDeletedSelection(selection.where, selection.params);
	}

	deleteCalls(opts: DeleteOptions): DeleteResult {
		if (opts.confirm !== true) throw new Error("deleteCalls requires confirm: true");
		const selection = this.deleteSelection(opts);
		if (!selection) return { deleted_calls: 0, deleted_lines: 0, deleted_ephemeral_queries: 0 };
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = this.countDeletedSelection(selection.where, selection.params);
			// ephemeral_queries has no FK cascade; delete audit rows for the same calls so
			// questions/model names do not survive a "delete" (hygiene/privacy).
			this.db
				.prepare(
					`DELETE FROM ephemeral_queries WHERE call_id IN (SELECT id FROM calls WHERE ${selection.where})`,
				)
				.run(...selection.params);
			this.db.prepare(`DELETE FROM calls WHERE ${selection.where}`).run(...selection.params);
			this.db.exec("COMMIT");
			this.rangeCache.clear();
			this.createdCallIds.clear();
			return result;
		} catch (error) {
			try {
				this.db.exec("ROLLBACK");
			} catch {
				// Ignore rollback failures.
			}
			throw error;
		}
	}

	recordEphemeralQuery(row: EphemeralQueryRecord): void {
		this.db
			.prepare(
				`INSERT INTO ephemeral_queries
				 (id, call_id, pi_session_id, question, mode, model, lines_provided, header_sent, created_at, response_chars, error)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.id,
				row.call_id,
				row.pi_session_id,
				row.question,
				row.mode,
				row.model,
				row.lines_provided,
				row.header_sent,
				row.created_at,
				row.response_chars,
				row.error ?? null,
			);
	}

	stats(): { calls: number; lines: number; ephemeral_queries: number; dbPath: string } {
		const count = (table: string): number =>
			(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
		return {
			calls: count("calls"),
			lines: count("lines"),
			ephemeral_queries: count("ephemeral_queries"),
			dbPath: this.dbPath,
		};
	}

	/** Read-only PRAGMA quick_check result (first value), never throws. */
	quickCheck(): string {
		try {
			const row = this.db.prepare("PRAGMA quick_check").get() as Record<string, unknown> | undefined;
			const first = row ? Object.values(row)[0] : undefined;
			return first === undefined ? "unavailable: empty result" : String(first);
		} catch (err) {
			return `unavailable: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	/** Read-only PRAGMA integrity_check result (first value), never throws. */
	integrityCheck(): string {
		try {
			const row = this.db.prepare("PRAGMA integrity_check").get() as Record<string, unknown> | undefined;
			const first = row ? Object.values(row)[0] : undefined;
			return first === undefined ? "unavailable: empty result" : String(first);
		} catch (err) {
			return `unavailable: ${err instanceof Error ? err.message : String(err)}`;
		}
	}

	/** Byte sizes of the main DB and its WAL/SHM sidecar files (0 when missing). */
	fileSizes(): { db: number; wal: number; shm: number } {
		const sizeOf = (path: string): number => {
			try {
				return statSync(path).size;
			} catch {
				return 0;
			}
		};
		return {
			db: sizeOf(this.dbPath),
			wal: sizeOf(`${this.dbPath}-wal`),
			shm: sizeOf(`${this.dbPath}-shm`),
		};
	}

	/** Free bytes on the filesystem containing dbPath; null when unsupported or unavailable. */
	freeDiskBytes(): number | null {
		try {
			const stats = statfsSync(dirname(this.dbPath));
			return typeof stats.bsize === "number" && typeof stats.bavail === "number"
				? stats.bsize * stats.bavail
				: null;
		} catch {
			return null;
		}
	}

	close(): void {
		this.db.close();
	}
}

export type { StreamName };
