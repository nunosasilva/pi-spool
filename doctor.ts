/** Read-only storage diagnostics for SQLite write failures and `/spool doctor`. */
import { existsSync, statfsSync, statSync } from "node:fs";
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
	/** Set when the DB handle could not be opened, e.g. permissions or path errors. */
	openError?: string;
}

const UNAVAILABLE = "unavailable: diagnostics failed";
const UNAVAILABLE_OPEN = "unavailable: DB could not open";
const MAX_DETAIL_CHARS = 160;
const MAX_SUMMARY_DBPATH_CHARS = 120;
const MAX_SUMMARY_CHARS = 360;

function safe<T>(fn: () => T, fallback: T): T {
	try {
		return fn();
	} catch {
		return fallback;
	}
}

/** Byte sizes of the DB and WAL/SHM sidecars without needing an open DB handle. */
function fileSizesAt(dbPath: string): { db: number; wal: number; shm: number } {
	const sizeOf = (path: string): number => safe(() => statSync(path).size, 0);
	return { db: sizeOf(dbPath), wal: sizeOf(`${dbPath}-wal`), shm: sizeOf(`${dbPath}-shm`) };
}

/** Free bytes on the filesystem containing dbPath without needing an open DB handle. */
function freeDiskBytesAt(dbPath: string): number | null {
	// dirname("") is ".", which would report CWD free space for an unknown DB path.
	if (!dbPath) return null;
	return safe(() => {
		const stats = statfsSync(dirname(dbPath));
		return typeof stats.bsize === "number" && typeof stats.bavail === "number"
			? stats.bsize * stats.bavail
			: null;
	}, null);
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
 * diagnostics can never throw or mask the original storage failure. When `db` is undefined
 * (DB initialization failed), filesystem diagnostics still work while DB-backed checks report
 * "unavailable: DB could not open".
 */
export function diagnoseStorage(
	db: ToolCallsDB | undefined,
	recentErrors: StorageErrorEntry[],
	opts?: { full?: boolean; dbPath?: string; openError?: string },
): StorageDiagnostics {
	const dbPath = safe(() => String(db?.dbPath ?? opts?.dbPath ?? ""), "");
	const sizes = safe(() => db?.fileSizes() ?? fileSizesAt(dbPath), { db: 0, wal: 0, shm: 0 });
	const stats = safe(() => db?.stats(), undefined);
	const errors = safe(
		() => recentErrors.map((entry) => ({ at: String(entry.at), message: String(entry.message) })),
		[] as StorageErrorEntry[],
	);
	const openError = db === undefined ? (oneLine(opts?.openError, MAX_DETAIL_CHARS) || UNAVAILABLE_OPEN) : undefined;
	const countOf = (value: unknown): number =>
		typeof value === "number" && Number.isFinite(value) ? value : 0;
	return {
		dbPath,
		dbExists: dbPath ? safe(() => existsSync(dbPath), false) : false,
		dbBytes: safe(() => sizes.db, 0),
		walBytes: safe(() => sizes.wal, 0),
		shmBytes: safe(() => sizes.shm, 0),
		freeBytes: safe(() => dbPath ? (db ? db.freeDiskBytes() : freeDiskBytesAt(dbPath)) : null, null),
		quickCheck: db === undefined ? UNAVAILABLE_OPEN : safe(() => String(db.quickCheck() ?? UNAVAILABLE), UNAVAILABLE),
		...(opts?.full
			? { integrityCheck: db === undefined ? UNAVAILABLE_OPEN : safe(() => String(db.integrityCheck() ?? UNAVAILABLE), UNAVAILABLE) }
			: {}),
		calls: safe(() => countOf(stats?.calls), 0),
		lines: safe(() => countOf(stats?.lines), 0),
		ephemeralQueries: safe(() => countOf(stats?.ephemeral_queries), 0),
		errors,
		...(openError !== undefined ? { openError } : {}),
	};
}

/** Compact 1–2 line auto-diagnosis embedded in the model-facing STOP banner. */
export function formatDoctorSummary(d: StorageDiagnostics): string {
	// Derive the directory from the FULL dbPath (not the display-clipped path) so the
	// summary's free-space directory normally agrees with formatDoctorReport. If the summary
	// would exceed the cap, render() shrinks path first, then dirText, then quickCheck below
	// so the mandatory counts clause always survives.
	const dir = d.dbPath ? dirname(d.dbPath) : "(unknown)";
	let path = d.dbPath ? oneLine(d.dbPath, MAX_SUMMARY_DBPATH_CHARS) : "(unknown)";
	let dirText = dir;
	let quickCheck = oneLine(d.quickCheck);
	const render = () =>
		`Doctor (auto): db=${path} (${formatBytes(d.dbBytes)}), ` +
		`wal=${formatBytes(d.walBytes)}, free=${formatBytes(d.freeBytes)} on ${dirText}, ` +
		`quick_check=${quickCheck}, ${d.calls} calls / ${d.lines} lines, ` +
		`${d.errors.length} recent storage errors.`;
	let summary = render();
	// Shrink path first, then dirname, then quick_check so the mandatory counts clause always
	// survives instead of the final oneLine cut truncating it from the end.
	if (summary.length > MAX_SUMMARY_CHARS && d.dbPath && path.length > 1) {
		path = oneLine(d.dbPath, Math.max(1, path.length - (summary.length - MAX_SUMMARY_CHARS)));
		summary = render();
	}
	if (summary.length > MAX_SUMMARY_CHARS && dirText.length > 1) {
		dirText = oneLine(dir, Math.max(1, dirText.length - (summary.length - MAX_SUMMARY_CHARS)));
		summary = render();
	}
	if (summary.length > MAX_SUMMARY_CHARS && quickCheck.length > 1) {
		quickCheck = oneLine(quickCheck, Math.max(1, quickCheck.length - (summary.length - MAX_SUMMARY_CHARS)));
		summary = render();
	}
	return oneLine(summary, MAX_SUMMARY_CHARS);
}

/** Full human-readable readout for `/spool doctor`. */
export function formatDoctorReport(d: StorageDiagnostics): string {
	const dir = d.dbPath ? dirname(d.dbPath) : "(unknown)";
	const lines = [
		"pi-spool storage doctor",
		`db: ${d.dbPath || "(unknown)"} (exists: ${d.dbExists})`,
		`sizes: db=${formatBytes(d.dbBytes)} (${d.dbBytes} B), wal=${formatBytes(d.walBytes)} (${d.walBytes} B), shm=${formatBytes(d.shmBytes)} (${d.shmBytes} B)`,
		`free space on ${dir}: ${formatBytes(d.freeBytes)}${d.freeBytes === null ? "" : ` (${d.freeBytes} B)`}`,
		...(d.openError !== undefined ? [`db open error: ${oneLine(d.openError, 500)}`] : []),
		`quick_check: ${oneLine(d.quickCheck, 500)}`,
		...(d.integrityCheck !== undefined ? [`integrity_check: ${oneLine(d.integrityCheck, 500)}`] : []),
		...(d.openError !== undefined
			? [`counts: ${UNAVAILABLE_OPEN}`]
			: [`counts: ${d.calls} calls, ${d.lines} lines, ${d.ephemeralQueries} ephemeral queries`]),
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
