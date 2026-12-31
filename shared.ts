/** Pure shared helpers: one source of truth for storage classification, degradation disclosure, and header forcing. */

export const STORAGE_ERROR_RE =
	/\b(?:SQLITE_[A-Z0-9_]+|database|disk\s+is\s+full|disk\s+I\/O\s+error|ENOENT|EACCES|ENOSPC|EEXIST|no\s+such\s+table|read\s+failed)\b/i;

/** SQLite primary result codes that mean storage/filesystem failure (not SQL logic errors). */
const SQLITE_STORAGE_ERRCODES = new Set([
	3,  // SQLITE_PERM
	8,  // SQLITE_READONLY
	10, // SQLITE_IOERR (extended codes share primary code in the low byte)
	11, // SQLITE_CORRUPT
	13, // SQLITE_FULL
	14, // SQLITE_CANTOPEN
	26, // SQLITE_NOTADB
]);

function isSqliteStorageErrcode(err: unknown): boolean {
	const errcode = err && typeof err === "object" && "errcode" in err ? (err as { errcode?: unknown }).errcode : undefined;
	return typeof errcode === "number" && Number.isInteger(errcode) && SQLITE_STORAGE_ERRCODES.has(errcode & 0xff);
}

function errorField(err: unknown, key: string): string {
	return err && typeof err === "object" && key in err
		? String((err as Record<string, unknown>)[key] ?? "")
		: "";
}

/** True for SQLite / filesystem storage failures that must trigger the STOP banner. */
export function isStorageError(err: unknown): boolean {
	if (isSqliteStorageErrcode(err)) return true;
	const message = err instanceof Error ? err.message : String(err ?? "");
	// Node's node:sqlite uses the shared code ERR_SQLITE_ERROR for both SQL logic errors
	// (errcode 1) and I/O failures (errcode 10), so never blanket-match that code alone.
	return STORAGE_ERROR_RE.test(message) ||
		STORAGE_ERROR_RE.test(errorField(err, "code")) ||
		STORAGE_ERROR_RE.test(errorField(err, "errstr"));
}

/** Preserve a storage error `code`/`errstr` when it is not already present in the message. */
export function storageErrorMessage(err: unknown): string {
	let message = err instanceof Error ? err.message : String(err);
	const code = errorField(err, "code");
	if (code && STORAGE_ERROR_RE.test(code) && !message.includes(code)) message = `${code}: ${message}`;
	const errstr = errorField(err, "errstr");
	if (errstr && STORAGE_ERROR_RE.test(errstr) && !message.includes(errstr)) message = `${message} (${errstr})`;
	return message;
}

/** Loud degradation flags propagated from the shared matcher/db layer. */
export interface DegradationFlags {
	regexFallback?: boolean;
	budgetExceeded?: boolean;
}

/** Keep only explicitly true degradation flags for details/structuredContent. */
export function onlyTrueFlags(flags: DegradationFlags): DegradationFlags {
	return {
		...(flags.regexFallback ? { regexFallback: true } : {}),
		...(flags.budgetExceeded ? { budgetExceeded: true } : {}),
	};
}

export function degradationNote(flags: DegradationFlags): string {
	const notes: string[] = [];
	if (flags.regexFallback) notes.push("invalid regex treated as literal substring");
	if (flags.budgetExceeded) notes.push("regex budget exceeded — partial results");
	return notes.length ? `; ${notes.join("; ")}` : "";
}

export const CLIP_TEXT_SUFFIX = "… [clipped]";

/** Clip metadata so the returned string (including the clip suffix) never exceeds `max`. */
export function clipText(text: string, max: number): string {
	if (max <= 0) return "";
	if (text.length <= max) return text;
	if (max <= CLIP_TEXT_SUFFIX.length) return CLIP_TEXT_SUFFIX.slice(0, max);
	return `${text.slice(0, max - CLIP_TEXT_SUFFIX.length)}${CLIP_TEXT_SUFFIX}`;
}

/** Ephemeral marker is mandatory even if config has an empty header or case-variant keys. */
export function forceEphemeralHeader(headers: Record<string, string> | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(headers ?? {})) {
		if (key.toLowerCase() !== "x-session-ephemeral") out[key] = value;
	}
	out["x-session-ephemeral"] = "1";
	return out;
}
