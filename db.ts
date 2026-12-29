import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
	CallListResult,
	CallPatch,
	CallRecord,
	DeleteOptions,
	DeleteResult,
	EphemeralQueryRecord,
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
export const MAX_REGEX_INPUT_CHARS = 2048;
export const REGEX_SCAN_BUDGET_MS = 300;
export const LIST_REGEX_SCAN_BUDGET_MS = 500;
export const REGEX_BUDGET_ERROR =
	"Regex scan time budget exceeded; simplify pattern or use regex: false";
const CLOCK_CHECK_CALLS = 100;
const MAX_HEAVY_QUANTIFIERS = 1;
const MAX_LIGHT_VARIABLE_QUANTIFIERS = 6;
const MAX_NESTED_OUTER_REPEAT = 4;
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

function normalizeCap(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Advance past a JS character class, including a leading `]` and escaped characters. */
function scanCharClass(s: string, open: number): number {
	let i = open + 1;
	if (s[i] === "^") i++;
	if (s[i] === "]") i++;
	while (i < s.length) {
		if (s[i] === "\\") i += 2;
		else if (s[i] === "]") return i + 1;
		else i++;
	}
	return s.length;
}

/** Length of the group prefix after `(`, so `?` in (?: (?= (?! (?< (?<= (?<! is not a quantifier. */
function groupPrefixLength(s: string, open: number): number {
	if (s[open + 1] !== "?") return 1;
	const rest = s.slice(open);
	if (/^\(\?<[=!]/.test(rest)) return 3;
	const named = /^\(\?<[A-Za-z_$][\w$]*>/.exec(rest);
	if (named) return named[0].length;
	if (/^\(\?[:=!]/.test(rest)) return 3;
	return 2;
}

interface Quantifier {
	length: number;
	heavy: boolean;
	variable: boolean;
	max: number;
}

function quantifierAt(s: string, start: number): Quantifier | undefined {
	const ch = s[start];
	if (ch === "*" || ch === "+") return { length: 1, heavy: true, variable: true, max: Infinity };
	if (ch === "?") return { length: 1, heavy: false, variable: true, max: 1 };
	if (ch === "{") {
		const m = /^\{(\d+)(?:,(\d*))?\}/.exec(s.slice(start));
		if (!m) return undefined;
		const min = Number(m[1]);
		const unbounded = m[2] !== undefined && m[2] === "";
		const max = unbounded ? Infinity : m[2] === undefined ? min : Number(m[2]);
		return { length: m[0].length, heavy: unbounded || max > 100, variable: min !== max, max };
	}
	return undefined;
}

/** Replace character classes and backslash escapes with inert atoms so their metachars are ignored. */
function stripRegexLiterals(input: string): string {
	let out = "";
	for (let i = 0; i < input.length; ) {
		const ch = input[i];
		if (ch === "\\") {
			out += "E";
			i += 2;
		} else if (ch === "[") {
			out += "C";
			i = scanCharClass(input, i);
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

function topLevelBranches(s: string): string[] {
	const branches: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch === "[") {
			i = scanCharClass(s, i) - 1;
			continue;
		}
		if (ch === "(") depth++;
		else if (ch === ")") depth--;
		else if (ch === "|" && depth === 0) {
			branches.push(s.slice(start, i));
			start = i + 1;
		}
	}
	branches.push(s.slice(start));
	return branches;
}

/** Conservative check for overlapping alternation branches under a quantifier (e.g. `(a|aa)+`). */
function hasAmbiguousAlternation(s: string): boolean {
	const branches = topLevelBranches(stripRegexLiterals(s)).map((b) =>
		b
			.replace(/^\?:/, "")
			.replace(/^\?(?:=|!|<=|<!)/, "")
			.replace(/^\?<[A-Za-z_$][\w$]*>/, "")
			.replace(/^\^+/, "")
			.trim(),
	);
	if (branches.length < 2) return false;
	if (branches.some((b) => b.length === 0)) return true;
	for (let i = 0; i < branches.length; i++) {
		for (let j = i + 1; j < branches.length; j++) {
			if (branches[i][0] === branches[j][0]) return true;
		}
	}
	return false;
}

interface GroupFrame {
	start: number;
	prefixLen: number;
	heavy: boolean;
	variable: boolean;
	ambiguous: boolean;
}

/**
 * Conservative syntactic rejection of patterns prone to catastrophic V8 backtracking:
 * - more than one heavy quantifier (`*`, `+`, `{n,}`, `{n,m}` with m > 100) anywhere,
 * - heavy quantifiers nested inside a repeated group,
 * - variable-length or ambiguous group bodies under heavy / large outer repetition,
 * - too many light variable quantifiers (`?`, `{n,m}` with n < m).
 * Run only on syntactically valid patterns; invalid ones fall back to literal substring matching.
 */
function hasCatastrophicQuantifiers(pattern: string): boolean {
	let heavyCount = 0;
	let lightVariableCount = 0;
	const stack: GroupFrame[] = [];
	const record = (q: Quantifier): boolean => {
		if (q.heavy) {
			heavyCount++;
			if (heavyCount > MAX_HEAVY_QUANTIFIERS) return true;
		} else if (q.variable) {
			lightVariableCount++;
			if (lightVariableCount > MAX_LIGHT_VARIABLE_QUANTIFIERS) return true;
		}
		for (const frame of stack) {
			if (q.heavy) frame.heavy = true;
			else if (q.variable) frame.variable = true;
		}
		return false;
	};
	const propagate = (frame: GroupFrame): void => {
		const parent = stack[stack.length - 1];
		if (!parent) return;
		if (frame.heavy) parent.heavy = true;
		if (frame.variable) parent.variable = true;
		if (frame.ambiguous) parent.ambiguous = true;
	};

	for (let i = 0; i < pattern.length; ) {
		const ch = pattern[i];
		if (ch === "(") {
			const prefixLen = groupPrefixLength(pattern, i);
			stack.push({ start: i, prefixLen, heavy: false, variable: false, ambiguous: false });
			i += prefixLen;
			continue;
		}
		if (ch === ")") {
			const frame = stack.pop();
			if (!frame) return false;
			const q = quantifierAt(pattern, i + 1);
			if (q) {
				const inner = pattern.slice(frame.start + frame.prefixLen, i);
				const ambiguous = frame.ambiguous || hasAmbiguousAlternation(inner);
				if (frame.heavy) return true;
				if ((frame.variable || ambiguous) && (q.heavy || q.max > MAX_NESTED_OUTER_REPEAT)) return true;
				if (record(q)) return true;
				if (ambiguous) frame.ambiguous = true;
				propagate(frame);
				i += 1 + q.length;
				if (pattern[i] === "?") i++; // lazy modifier, not another quantifier
				continue;
			}
			propagate(frame);
			i++;
			continue;
		}
		// Escaped chars and character classes are inert atoms; check for a quantifier right after them.
		const atomEnd = ch === "\\" ? Math.min(i + 2, pattern.length)
			: ch === "[" ? scanCharClass(pattern, i)
			: i + 1;
		const q = quantifierAt(pattern, atomEnd);
		if (q) {
			if (record(q)) return true;
			i = atomEnd + q.length;
			if (pattern[i] === "?") i++; // lazy modifier, not another quantifier
			continue;
		}
		i = atomEnd;
	}
	return false;
}

/** Shared case-insensitive regex/substring matcher with identical caps for SQL and in-memory windows. */
export function makePatternMatcher(
	filter?: Pick<LineFilter, "pattern" | "regex">,
	budget?: RegexBudget,
): ((text: string) => boolean) | undefined {
	const pattern = filter?.pattern;
	if (pattern === undefined || pattern === "") return undefined;
	if (pattern.length > MAX_PATTERN_CHARS) {
		throw new Error(`pattern exceeds ${MAX_PATTERN_CHARS} characters`);
	}
	if (filter.regex === false) {
		const needle = pattern.toLowerCase();
		return (text) => text.toLowerCase().includes(needle);
	}
	let re: RegExp;
	try {
		re = new RegExp(pattern, "i");
	} catch {
		const needle = pattern.toLowerCase();
		return (text) => text.toLowerCase().includes(needle);
	}
	if (hasCatastrophicQuantifiers(pattern)) {
		throw new Error(
			`Rejecting potentially catastrophic regex pattern: ${JSON.stringify(pattern)}; ` +
				`use regex: false for literal matching`,
		);
	}
	const scan = budget ?? createRegexBudget(REGEX_SCAN_BUDGET_MS);
	return (text) => {
		if (scan.calls % CLOCK_CHECK_CALLS === 0 && Date.now() > scan.deadlineMs) {
			throw new Error(REGEX_BUDGET_ERROR);
		}
		scan.calls++;
		return re.test(text.length > MAX_REGEX_INPUT_CHARS ? text.slice(0, MAX_REGEX_INPUT_CHARS) : text);
	};
}

export class ToolCallsDB {
	private readonly db: DatabaseSync;
	readonly dbPath: string;

	constructor(dbPath: string) {
		this.dbPath = dbPath;
		mkdirSync(dirname(dbPath), { recursive: true });
		this.db = new DatabaseSync(dbPath);
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
		this.db.exec(SCHEMA);
	}

	createCall(rec: NewCallRecord): void {
		this.db
			.prepare(
				`INSERT INTO calls (id, pi_session_id, cwd, command, expected_ec, purpose, started_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(rec.id, rec.pi_session_id, rec.cwd, rec.command, rec.expected_ec, rec.purpose, rec.started_at);
	}

	finishCall(id: string, patch: CallPatch): void {
		const keys = Object.keys(patch).filter(
			(k) => (PATCH_COLUMNS as Set<string>).has(k) && (patch as Record<string, unknown>)[k] !== undefined,
		);
		if (keys.length === 0) return;
		const assignments = keys.map((k) => `${k} = ?`).join(", ");
		const values = keys.map((k) => (patch as Record<string, unknown>)[k]);
		const info = this.db.prepare(`UPDATE calls SET ${assignments} WHERE id = ?`).run(...values, id);
		if (info.changes === 0) throw new Error(`call ${id} not found`);
	}

	appendLines(id: string, lines: LineInput[]): void {
		if (lines.length === 0) return;
		const stmt = this.db.prepare(
			"INSERT INTO lines (call_id, seq, stream, line_no, text) VALUES (?, ?, ?, ?, ?)",
		);
		this.db.exec("BEGIN");
		try {
			for (const line of lines) {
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
	}

	getCall(idOrPrefix: string): CallRecord | undefined {
		const exact = this.db.prepare("SELECT * FROM calls WHERE id = ?").get(idOrPrefix) as
			| CallRecord
			| undefined;
		if (exact) return exact;
		const matches = this.db
			.prepare("SELECT * FROM calls WHERE id LIKE ? ESCAPE '\\' ORDER BY id ASC")
			.all(`${escapeLike(idOrPrefix)}%`) as CallRecord[];
		if (matches.length === 0) return undefined;
		if (matches.length > 1) {
			throw new Error(
				`Ambiguous call ID prefix ${JSON.stringify(idOrPrefix)} (${matches.length} matches: ${matches
					.slice(0, 5)
					.map((m) => m.id)
					.join(", ")}${matches.length > 5 ? ", ..." : ""})`,
			);
		}
		return matches[0];
	}

	private callFilterSql(opts: ListOptions): { where: string; params: unknown[] } {
		const conditions: string[] = [];
		const params: unknown[] = [];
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

	/**
	 * List calls newest-first with optional cross-call output content search.
	 * Scans lines per call under bounded line budgets so large DBs never load all lines at once;
	 * `scanCapped` signals that the budget stopped the scan before satisfying `limit` or exhausting candidates.
	 */
	listCallsWithMatches(opts: ListOptions = {}): CallListResult {
		// Reuses the shared matcher so pattern length and regex/literal semantics match getLines exactly.
		const budget = opts.output_pattern ? createRegexBudget(LIST_REGEX_SCAN_BUDGET_MS) : undefined;
		const matcher = opts.output_pattern
			? makePatternMatcher({ pattern: opts.output_pattern, regex: opts.output_regex }, budget)
			: undefined;
		const { where, params } = this.callFilterSql(opts);
		const limit = opts.limit !== undefined && opts.limit >= 0 ? Math.floor(opts.limit) : undefined;
		const order = "ORDER BY started_at DESC, id DESC";
		if (!matcher) {
			const limitSql = limit !== undefined ? " LIMIT ?" : "";
			const calls = this.db
				.prepare(`SELECT * FROM calls ${where} ${order}${limitSql}`)
				.all(...params, ...(limit !== undefined ? [limit] : [])) as CallRecord[];
			return { calls, scanCapped: false, scannedCalls: calls.length, scannedLines: 0 };
		}
		if (limit === 0) {
			return { calls: [], scanCapped: false, scannedCalls: 0, scannedLines: 0 };
		}
		const globalCap = normalizeCap(opts.output_max_lines, DEFAULT_OUTPUT_MAX_LINES);
		const perCallCap = normalizeCap(opts.output_max_lines_per_call, DEFAULT_OUTPUT_MAX_LINES_PER_CALL);
		let remaining = globalCap;
		let scannedCalls = 0;
		let scannedLines = 0;
		let scanCapped = false;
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
				if (matcher(row.text)) {
					matched = true;
					break;
				}
			}
			scannedLines += examined;
			remaining -= examined;
			if (matched) {
				calls.push(call);
				if (limit !== undefined && calls.length >= limit) break;
				continue;
			}
			if (scanCapped) break;
		}
		return { calls, scanCapped, scannedCalls, scannedLines };
	}

	private lineWhere(callId: string, filter?: LineFilter): { sql: string; params: unknown[] } {
		const conditions = ["call_id = ?"];
		const params: unknown[] = [callId];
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
	 * Stream a call's lines via the (call_id, stream, line_no) index and return the FIRST
	 * pattern match, scanning at most DEFAULT_OUTPUT_MAX_LINES_PER_CALL lines. Used for
	 * list snippets so each call costs O(1) lines in the common case.
	 * Honors stream, start_line, end_line, pattern, and regex; ignores limit/offset/tail.
	 */
	findFirstMatch(callIdOrPrefix: string, filter?: LineFilter): LineRecord | undefined {
		const call = this.getCall(callIdOrPrefix);
		if (!call) return undefined;
		const matcher = makePatternMatcher(filter);
		if (!matcher) return undefined;
		const { sql: where, params } = this.lineWhere(call.id, filter);
		const stmt = this.db.prepare(
			`SELECT * FROM lines WHERE ${where} ORDER BY seq ASC, id ASC LIMIT ?`,
		);
		for (const line of stmt.iterate(...params, DEFAULT_OUTPUT_MAX_LINES_PER_CALL) as Iterable<LineRecord>) {
			if (matcher(line.text)) return line;
		}
		return undefined;
	}

	getLines(idOrPrefix: string, filter?: LineFilter): LineQueryResult {
		const call = this.getCall(idOrPrefix);
		if (!call) return { lines: [], matched_count: 0, total_lines: 0, truncated: false };
		const matcher = makePatternMatcher(filter);
		const { sql: where, params } = this.lineWhere(call.id, filter);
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
		if (matcher) {
			// SQL pushes down call/stream/line_no; JS handles the pattern on a bounded prefix.
			// Without tail, stop after offset + limit matches plus one probe match for exact truncation.
			const stopAfter = tail === undefined && limit !== undefined ? offset + limit + 1 : undefined;
			matchedCount = 0;
			const found: LineRecord[] = [];
			const stmt = this.db.prepare(
				`SELECT * FROM lines WHERE ${where} ORDER BY seq ASC, id ASC LIMIT ?`,
			);
			let scanned = 0;
			for (const line of stmt.iterate(...params, MAX_GET_LINES_MATCH_SCAN + 1) as Iterable<LineRecord>) {
				if (scanned >= MAX_GET_LINES_MATCH_SCAN) {
					scanCapped = true;
					break;
				}
				scanned++;
				if (!matcher(line.text)) continue;
				if (matchedCount >= offset && (stopAfter === undefined || found.length < limit! + 1)) {
					found.push(line);
				}
				matchedCount++;
				if (stopAfter !== undefined && matchedCount >= stopAfter) break;
			}
			out = tail !== undefined
				? found.slice(Math.max(0, found.length - tail))
				: found.slice(0, limit);
			if (tail !== undefined && limit !== undefined) out = out.slice(0, limit);
		} else {
			matchedCount = (
				this.db.prepare(`SELECT COUNT(*) AS n FROM lines WHERE ${where}`).get(...params) as { n: number }
			).n;
			if (tail !== undefined) {
				// Apply offset ascending, take the last `tail` rows, then first `limit` of those — all in SQL.
				const sql =
					`SELECT * FROM (SELECT * FROM (SELECT * FROM lines WHERE ${where} ` +
					`ORDER BY seq ASC, id ASC LIMIT -1 OFFSET ?) ORDER BY seq DESC, id DESC LIMIT ?) ` +
					`ORDER BY seq ASC, id ASC` +
					(limit !== undefined ? " LIMIT ?" : "");
				out = this.db
					.prepare(sql)
					.all(...params, offset, tail, ...(limit !== undefined ? [limit] : [])) as LineRecord[];
			} else {
				out = this.db
					.prepare(`SELECT * FROM lines WHERE ${where} ORDER BY seq ASC, id ASC LIMIT ? OFFSET ?`)
					.all(...params, limit ?? -1, offset) as LineRecord[];
			}
		}
		return {
			lines: out,
			matched_count: matchedCount,
			total_lines: totalLines,
			truncated: out.length < matchedCount || scanCapped,
		};
	}

	/**
	 * Strictly validate a `before` cutoff and return ONE authoritative cutoff expression.
	 * Accepts only anchored ISO date/timestamp, anchored compact YYYYMMDD[_HHMMSS],
	 * or a resolvable exact call ID / unique prefix. Anything else throws.
	 */
	private beforePredicate(before: string): { sql: string; params: unknown[] } {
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

	private deleteSelection(opts: Omit<DeleteOptions, "confirm">): { where: string; params: unknown[] } | undefined {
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
		const params: unknown[] = [];
		if (opts.current_session_id !== undefined && !opts.include_current) {
			conditions.push("pi_session_id != ?");
			params.push(opts.current_session_id);
		}
		if (opts.older_than_days !== undefined) {
			if (!Number.isFinite(opts.older_than_days) || opts.older_than_days < 0) {
				throw new Error("deleteCalls: older_than_days must be a non-negative number");
			}
			const cutoff = new Date(Date.now() - opts.older_than_days * 86400000).toISOString();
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

	private countDeletedSelection(where: string, params: unknown[]): DeleteResult {
		const ids = (
			this.db.prepare(`SELECT id FROM calls WHERE ${where}`).all(...params) as { id: string }[]
		).map((r) => r.id);
		const countStmt = this.db.prepare("SELECT COUNT(*) AS n FROM lines WHERE call_id = ?");
		let deletedLines = 0;
		for (const id of ids) {
			deletedLines += (countStmt.get(id) as { n: number }).n;
		}
		return { deleted_calls: ids.length, deleted_lines: deletedLines };
	}

	/** Dry-run preview for guarded deleteConfirmation flows; never mutates the database. */
	previewDelete(opts: Omit<DeleteOptions, "confirm">): DeleteResult {
		const selection = this.deleteSelection(opts);
		if (!selection) return { deleted_calls: 0, deleted_lines: 0 };
		return this.countDeletedSelection(selection.where, selection.params);
	}

	deleteCalls(opts: DeleteOptions): DeleteResult {
		if (opts.confirm !== true) throw new Error("deleteCalls requires confirm: true");
		const selection = this.deleteSelection(opts);
		if (!selection) return { deleted_calls: 0, deleted_lines: 0 };
		this.db.exec("BEGIN");
		try {
			const result = this.countDeletedSelection(selection.where, selection.params);
			this.db.prepare(`DELETE FROM calls WHERE ${selection.where}`).run(...selection.params);
			this.db.exec("COMMIT");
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

	close(): void {
		this.db.close();
	}
}

export type { StreamName };
