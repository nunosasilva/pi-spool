/** Read-only storage diagnostics for SQLite write failures and `/spool doctor`. */
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { ToolCallsDB } from "./db.ts";

export interface StorageErrorEntry {
	at: string;
	message: string;
}

export interface StorageDiagnostics {
	dbPath: string;
	dbExists: boolean;
	dbBytes: number;
	walBytes: number;
	shmBytes: number;
	freeBytes: number | null;
	quickCheck: string;
	integrityCheck?: string;
	calls: number;
	lines: number;
	ephemeralQueries: number;
	errors: StorageErrorEntry[];
}

const UNAVAILABLE = "unavailable: diagnostics failed";
const MAX_DETAIL_CHARS = 160;

function safe<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

/** Compact human-readable byte size; null/unavailable free space is rendered as "unknown". */
export function formatBytes(bytes: number | null): string {
	if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "unknown";
	if (bytes < 1024) return `${Math.floor(bytes)} B`;
	const units = ["KiB", "MiB", "GiB", "TiB"];
	let value = bytes / 1024;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

function oneLine(value: unknown, max = MAX_DETAIL_CHARS): string {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/**
 * Snapshot of SQLite storage health and recent write errors. Every DB call is wrapped so
 * diagnostics can never throw or mask the original storage failure.
 */
export function diagnoseStorage(
	db: ToolCallsDB,
	recentErrors: StorageErrorEntry[],
	opts?: { full?: boolean },
): StorageDiagnostics {
	const dbPath = safe(() => String(db.dbPath ?? ""), "");
	const sizes = safe(() => db.fileSizes(), { db: 0, wal: 0, shm: 0 });
	const stats = safe(() => db.stats(), { calls: 0, lines: 0, ephemeral_queries: 0, dbPath });
	const errors = safe(
		() => recentErrors.map((entry) => ({ at: String(entry.at), message: String(entry.message) })),
		[] as StorageErrorEntry[],
	);
	return {
		dbPath,
		dbExists: dbPath ? safe(() => existsSync(dbPath), false) : false,
		dbBytes: safe(() => sizes.db, 0),
		walBytes: safe(() => sizes.wal, 0),
		shmBytes: safe(() => sizes.shm, 0),
		freeBytes: safe(() => db.freeDiskBytes(), null),
		quickCheck: safe(() => db.quickCheck(), UNAVAILABLE),
		...(opts?.full ? { integrityCheck: safe(() => db.integrityCheck(), UNAVAILABLE) } : {}),
		calls: safe(() => stats.calls, 0),
		lines: safe(() => stats.lines, 0),
		ephemeralQueries: safe(() => stats.ephemeral_queries, 0),
		errors,
	};
}

/** Compact 1–2 line auto-diagnosis embedded in the model-facing STOP banner. */
export function formatDoctorSummary(d: StorageDiagnostics): string {
	const dir = d.dbPath ? dirname(d.dbPath) : "(unknown)";
	return `Doctor (auto): db=${d.dbPath || "(unknown)"} (${formatBytes(d.dbBytes)}), ` +
		`wal=${formatBytes(d.walBytes)}, free=${formatBytes(d.freeBytes)} on ${dir}, ` +
		`quick_check=${oneLine(d.quickCheck)}, ${d.calls} calls / ${d.lines} lines, ` +
		`${d.errors.length} prior storage errors.`;
}

/** Full human-readable readout for `/spool doctor`. */
export function formatDoctorReport(d: StorageDiagnostics): string {
	const dir = d.dbPath ? dirname(d.dbPath) : "(unknown)";
	const lines = [
		"pi-spool storage doctor",
		`db: ${d.dbPath || "(unknown)"} (exists: ${d.dbExists})`,
		`sizes: db=${formatBytes(d.dbBytes)} (${d.dbBytes} B), wal=${formatBytes(d.walBytes)} (${d.walBytes} B), shm=${formatBytes(d.shmBytes)} (${d.shmBytes} B)`,
		`free space on ${dir}: ${formatBytes(d.freeBytes)}${d.freeBytes === null ? "" : ` (${d.freeBytes} B)`}`,
		`quick_check: ${oneLine(d.quickCheck, 500)}`,
		...(d.integrityCheck !== undefined ? [`integrity_check: ${oneLine(d.integrityCheck, 500)}`] : []),
		`counts: ${d.calls} calls, ${d.lines} lines, ${d.ephemeralQueries} ephemeral queries`,
		`recent storage errors (${d.errors.length}):`,
		...(d.errors.length > 0
			? d.errors.map((entry) => `  - ${oneLine(entry.at, 64)} ${oneLine(entry.message, 500)}`)
			: ["  (none)"]),
		"suggestions:",
		"  - Free disk space (SQLite WAL/SHM files can grow until the volume fills).",
		`  - Check write permissions on ${dir} and the db/wal/shm files.`,
		'  - Run "/spool prune days=7 --yes" to remove old calls and reclaim space.',
		"  - Do not blindly re-run side-effecting commands; decide with the user whether the command is safe to repeat.",
	];
	return lines.join("\n");
}
