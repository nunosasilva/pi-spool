/** Pure shared helpers: one source of truth for storage classification, degradation disclosure, and header forcing. */

export const STORAGE_ERROR_RE =
	/\b(?:SQLITE_[A-Z0-9_]+|database|disk\s+is\s+full|ENOENT|EACCES|ENOSPC|EEXIST|no\s+such\s+table|read\s+failed)\b/i;

/** True for SQLite / filesystem storage failures that must trigger the STOP banner. */
export function isStorageError(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err ?? "");
	const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
	return STORAGE_ERROR_RE.test(message) || STORAGE_ERROR_RE.test(code);
}

/** Preserve a storage error `code` when it is not already present in the message. */
export function storageErrorMessage(err: unknown): string {
	const rawMessage = err instanceof Error ? err.message : String(err);
	const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
	return code && STORAGE_ERROR_RE.test(code) && !rawMessage.includes(code) ? `${code}: ${rawMessage}` : rawMessage;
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
