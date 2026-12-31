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

/** Hard ceilings for the configurable ephemeral context fractions. */
export const MIN_EPHEMERAL_INPUT_CHARS = 320;
/** Minimum answer-token ceiling for tiny context windows (allows at least one tool turn). */
export const MIN_EPHEMERAL_ANSWER_TOKENS = 256;
export const EPHEMERAL_INPUT_FRACTION_CAP = 0.5;
export const EPHEMERAL_OUTPUT_FRACTION_CAP = 0.5;
/** Cumulative all-turns tool-result text share for the multi-turn investigate agent. */
export const INVESTIGATE_TOOL_RESULT_FRACTION = 0.18;
/** Conservative chars-per-token estimate for shell output (JSON, base64, code, ANSI). */
export const DEFAULT_EPHEMERAL_CHARS_PER_TOKEN = 2;

/** Single normalization of the chars-per-token estimate, used by config and both LLM modules. */
export function normalizeCharsPerToken(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.min(8, Math.floor(value))
		: DEFAULT_EPHEMERAL_CHARS_PER_TOKEN;
}

export interface EphemeralBudget {
	contextWindow?: number;
	inputChars: number;
	inputLines: number;
	maxTokens: number;
	inputFraction: number;
	outputFraction: number;
	charsPerToken: number;
	/** True when contextWindow capped input below config.llmInputChars. */
	boundedByContext: boolean;
	/** True when the 320-char input readability floor exceeded the capped input budget. */
	flooredInputByReadability?: boolean;
	/** True when the 256-token answer readability floor exceeded the fraction-derived cap. */
	flooredOutputByReadability?: boolean;
}

export interface EphemeralBudgetConfig {
	llmInputLines: number;
	llmInputChars: number;
	ephemeralMaxTokens: number;
	ephemeralInputFraction: number;
	ephemeralOutputFraction: number;
	ephemeralCharsPerToken: number;
}

function clampFraction(value: number, fallback: number, cap: number): number {
	return Number.isFinite(value) && value > 0 ? Math.min(cap, value) : fallback;
}

/**
 * Derive bounded ephemeral LLM input/output caps from the resolved model's contextWindow.
 * Fractions are estimated token shares converted to chars with a conservative chars/token
 * factor (default 2), so even dense code/log text stays within the intended context share.
 */
export function ephemeralBudget(opts: {
	config: EphemeralBudgetConfig;
	contextWindow?: number;
	lineCap?: number;
}): EphemeralBudget {
	const { config, contextWindow } = opts;
	const inputFraction = clampFraction(config.ephemeralInputFraction, 0.4, EPHEMERAL_INPUT_FRACTION_CAP);
	const outputFraction = clampFraction(config.ephemeralOutputFraction, 0.25, EPHEMERAL_OUTPUT_FRACTION_CAP);
	const charsPerToken = normalizeCharsPerToken(config.ephemeralCharsPerToken);
	let inputChars = Math.max(0, Math.floor(config.llmInputChars));
	let maxTokens = Math.max(1, Math.floor(config.ephemeralMaxTokens));
	let boundedByContext = false;
	let flooredInputByReadability = false;
	let flooredOutputByReadability = false;
	if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
		const windowChars = Math.floor(contextWindow * inputFraction * charsPerToken);
		if (windowChars < inputChars) boundedByContext = true;
		inputChars = Math.min(inputChars, windowChars);
		if (inputChars < MIN_EPHEMERAL_INPUT_CHARS) flooredInputByReadability = true;
		inputChars = Math.max(inputChars, MIN_EPHEMERAL_INPUT_CHARS);
		const answerWindow = Math.floor(contextWindow * outputFraction);
		if (answerWindow < MIN_EPHEMERAL_ANSWER_TOKENS) flooredOutputByReadability = true;
		maxTokens = Math.min(maxTokens, Math.max(MIN_EPHEMERAL_ANSWER_TOKENS, answerWindow));
	}
	return {
		...(typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0
			? { contextWindow }
			: {}),
		inputChars: Math.max(0, inputChars),
		inputLines: Math.max(0, Math.floor(Math.min(config.llmInputLines, opts.lineCap ?? Number.MAX_SAFE_INTEGER))),
		maxTokens,
		inputFraction,
		outputFraction,
		charsPerToken,
		boundedByContext,
		...(flooredInputByReadability ? { flooredInputByReadability: true } : {}),
		...(flooredOutputByReadability ? { flooredOutputByReadability: true } : {}),
	};
}

/** Loud disclosure of the EFFECTIVE ephemeral context budget (empty when contextWindow is unknown). */
export function ephemeralBudgetNote(budget: EphemeralBudget): string {
	if (budget.contextWindow === undefined) return "";
	const effectivePct = Math.round(budget.inputChars / (budget.charsPerToken * budget.contextWindow) * 100);
	const reason = budget.flooredInputByReadability
		? ", input readability floor"
		: budget.boundedByContext
			? ""
			: ", config-capped";
	const answerFloorReason = budget.flooredOutputByReadability ? ", answer readability floor" : "";
	return `; ephemeral budget: ${budget.inputChars} chars (${effectivePct}% of ` +
		`${budget.contextWindow}-token context, ~${budget.charsPerToken} chars/token${reason}${answerFloorReason})`;
}
