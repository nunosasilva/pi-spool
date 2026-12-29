import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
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

function escapeLike(value: string): string {
	return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function makePatternMatcher(filter?: LineFilter): ((text: string) => boolean) | undefined {
	const pattern = filter?.pattern;
	if (pattern === undefined || pattern === "") return undefined;
	if (filter.regex === false) {
		const needle = pattern.toLowerCase();
		return (text) => text.toLowerCase().includes(needle);
	}
	try {
		const re = new RegExp(pattern, "i");
		return (text) => re.test(text);
	} catch {
		const needle = pattern.toLowerCase();
		return (text) => text.toLowerCase().includes(needle);
	}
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
		this.db.prepare(`UPDATE calls SET ${assignments} WHERE id = ?`).run(...values, id);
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

	listCalls(opts: ListOptions = {}): CallRecord[] {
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
		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
		const limitSql = opts.limit !== undefined && opts.limit >= 0 ? " LIMIT ?" : "";
		if (limitSql) params.push(Math.floor(opts.limit!));
		return this.db
			.prepare(`SELECT * FROM calls ${where} ORDER BY started_at DESC, id DESC${limitSql}`)
			.all(...params) as CallRecord[];
	}

	getLines(idOrPrefix: string, filter?: LineFilter): LineQueryResult {
		const call = this.getCall(idOrPrefix);
		if (!call) return { lines: [], matched_count: 0, total_lines: 0, truncated: false };
		const all = this.db
			.prepare("SELECT * FROM lines WHERE call_id = ? ORDER BY seq ASC, id ASC")
			.all(call.id) as LineRecord[];
		const stream = filter?.stream;
		const matcher = makePatternMatcher(filter);
		const start = filter?.start_line;
		const end = filter?.end_line;
		const matched = all.filter((line) => {
			if (stream !== undefined && stream !== "both" && line.stream !== stream) return false;
			if (start !== undefined && line.line_no < start) return false;
			if (end !== undefined && line.line_no > end) return false;
			if (matcher && !matcher(line.text)) return false;
			return true;
		});
		let out = matched;
		const offset = Math.max(0, Math.floor(filter?.offset ?? 0));
		if (offset > 0) out = out.slice(offset);
		if (filter?.tail !== undefined && filter.tail >= 0) {
			const n = Math.floor(filter.tail);
			out = out.slice(Math.max(0, out.length - n));
		}
		if (filter?.limit !== undefined && filter.limit >= 0) {
			out = out.slice(0, Math.floor(filter.limit));
		}
		return {
			lines: out,
			matched_count: matched.length,
			total_lines: all.length,
			truncated: out.length < matched.length,
		};
	}

	private beforePredicate(before: string): { sql: string; params: string[] } | undefined {
		const parts: string[] = [];
		const params: string[] = [];
		const iso = before.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2}))?/);
		const compact = before.match(/^(\d{4})(\d{2})(\d{2})(?:_?(\d{2})(\d{2})(\d{2}))?$/);
		if (iso) {
			parts.push("started_at < ?");
			params.push(before.slice(0, iso[0].length));
			parts.push("id < ?");
			params.push(`${iso[1]}${iso[2]}${iso[3]}_${iso[4] ?? "00"}${iso[5] ?? "00"}${iso[6] ?? "00"}`);
		} else if (compact) {
			parts.push("id < ?");
			params.push(`${compact[1]}${compact[2]}${compact[3]}${compact[4] ? `_${compact[4]}${compact[5]}${compact[6]}` : ""}`);
			parts.push("started_at < ?");
			params.push(
				`${compact[1]}-${compact[2]}-${compact[3]}${compact[4] ? `T${compact[4]}:${compact[5]}:${compact[6]}` : ""}`,
			);
		} else {
			parts.push("id < ?");
			params.push(before);
		}
		try {
			const ref = this.getCall(before);
			if (ref) {
				parts.push("started_at < ?", "id < ?");
				params.push(ref.started_at, ref.id);
			}
		} catch {
			// Ambiguous prefix: fall back to the textual cutoff above.
		}
		return parts.length ? { sql: `(${parts.join(" AND ")})`, params } : undefined;
	}

	deleteCalls(opts: DeleteOptions): DeleteResult {
		if (opts.confirm !== true) throw new Error("deleteCalls requires confirm: true");
		const hasSelector =
			opts.id !== undefined || opts.older_than_days !== undefined || opts.before !== undefined;
		if (!hasSelector) {
			throw new Error("deleteCalls requires id, older_than_days, or before");
		}
		let where: string;
		let params: unknown[];
		if (opts.id !== undefined) {
			const call = this.getCall(opts.id);
			if (!call) return { deleted_calls: 0, deleted_lines: 0 };
			if (call.pi_session_id === opts.current_session_id && !opts.include_current) {
				throw new Error(
					`Refusing to delete call ${call.id} from the current session; pass include_current: true to override`,
				);
			}
			where = "id = ?";
			params = [call.id];
		} else {
			const conditions: string[] = [];
			params = [];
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
				if (pred) {
					conditions.push(pred.sql);
					params.push(...pred.params);
				}
			}
			if (conditions.length === 0) return { deleted_calls: 0, deleted_lines: 0 };
			where = conditions.join(" AND ");
		}
		this.db.exec("BEGIN");
		try {
			const ids = (
				this.db.prepare(`SELECT id FROM calls WHERE ${where}`).all(...params) as { id: string }[]
			).map((r) => r.id);
			const countStmt = this.db.prepare("SELECT COUNT(*) AS n FROM lines WHERE call_id = ?");
			let deletedLines = 0;
			for (const id of ids) {
				deletedLines += (countStmt.get(id) as { n: number }).n;
			}
			this.db.prepare(`DELETE FROM calls WHERE ${where}`).run(...params);
			this.db.exec("COMMIT");
			return { deleted_calls: ids.length, deleted_lines: deletedLines };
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
