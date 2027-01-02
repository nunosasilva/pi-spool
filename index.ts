/** Pi extension entry: compact SQLite-backed shell tools and ephemeral querying. */
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import {
	getAgentDir,
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { loadConfig } from "./config.ts";
import {
	createRegexBudget,
	expectedEcFromSpec,
	formatRangeSummary,
	LIST_REGEX_SCAN_BUDGET_MS,
	makePatternMatcher,
	MAX_PATTERN_CHARS,
	REGEX_BUDGET_ERROR,
	ToolCallsDB,
	type StreamRangeSummary,
} from "./db.ts";
import {
	formatLines,
	queryLlm,
	selectLlmWindowDetailed,
	type ModelRegistryLike,
	type QueryLlmContext,
} from "./query.ts";
import { investigate, investigateOutputSchema } from "./investigate.ts";
import {
	diagnoseStorage,
	formatDoctorReport,
	formatDoctorSummary,
	type StorageErrorEntry,
} from "./doctor.ts";
import { formatExpectedEc, generateCallId, resolveShellConfig, runCommand, type RunCommandResultWithExtras } from "./runner.ts";
import {
	degradationNote,
	isStorageError,
	onlyTrueFlags,
	storageErrorMessage,
	type DegradationFlags,
} from "./shared.ts";
import type { ExpectedEc, LineQueryResult, LineRecord, ToolCallsConfig } from "./types.ts";

/** Runner result extended with stream pipe diagnostics (distinct from SQLite/filesystem `dbError`). */
type ExecuteRunResult = RunCommandResultWithExtras & { streamError?: string };

const OUR_TOOLS = ["spool-execute", "spool-query", "spool-investigate", "spool-list", "spool-delete"] as const;
const MAX_TIMEOUT_MS = 600_000;
const MAX_CONTEXT_LINE_CHARS = 8 * 1024;
const MIN_CONTEXT_CHARS = 2048;
const CONTEXT_HEADER_MARGIN = 256;
const LINE_CLIP_SUFFIX = "… [clip]";
const RESULT_CLIP_NOTE = "… [result clipped]";
const ERROR_MODE_HEAD = 10;
const ERROR_MODE_TAIL = 10;
const MAX_STRUCTURED_LINE_NOS = 200;
const MAX_LIST_MATCH_SNIPPET_CHARS = 120;
const MAX_SCRIPT_FILE_BYTES = 1024 * 1024;
const MAX_SCRIPT_PURPOSE_CHARS = 120;
const MAX_STDIN_BYTES = 5 * 1024 * 1024;
const DEFAULT_TAIL_LINES = 2;
const DEFAULT_TAIL_CHARS = 256;
/** Outputs this small do not need the full query menu even when output_lines suppresses line text. */
const SMALL_OUTPUT_LINES = 20;
const NO_MATCH_STAGES = new Set(["grep", "egrep", "fgrep", "rg", "test", "["]);

const degradationFlags = onlyTrueFlags;

/** Last-resort matcher check for around mode and list calls without a content-scan result. */
function detectedRegexFallback(pattern?: string, regex?: boolean): boolean {
	if (!pattern || regex === false) return false;
	try {
		return asMatcher(makePatternMatcher({ pattern, regex }))?.regexFallback === true;
	} catch {
		return false;
	}
}

/** Tolerate both function matchers and object matchers with a test/matches method. */
function asMatcher(value: unknown): ((text: string) => boolean) & DegradationFlags | undefined {
	if (!value) return undefined;
	if (typeof value === "function") {
		return value as (text: string) => boolean & DegradationFlags;
	}
	if (typeof value === "object") {
		const obj = value as DegradationFlags & {
			test?: (text: string) => boolean;
			matches?: (text: string) => boolean;
		};
		const fn = obj.test ?? obj.matches;
		if (typeof fn === "function") {
			const bound = (text: string) => fn.call(obj, text);
			return Object.assign(bound, degradationFlags(obj));
		}
	}
	return undefined;
}

function isLineRecord(value: unknown): value is LineRecord {
	return Boolean(value && typeof value === "object" && "text" in value && "line_no" in value);
}

/** Conservatively detect a final pipeline stage whose nonzero EC often means "no match". */
function noMatchPipelineStage(command: string): string | undefined {
	let quote: string | undefined;
	let escaped = false;
	let stageStart = 0;
	let end = command.length;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			continue;
		}
		// Unquoted # at the start of a word begins a shell comment: nothing after it runs.
		if (ch === "#" && (i === 0 || /[\s;|&()]/.test(command[i - 1]))) {
			end = i;
			break;
		}
		if (ch === ";") {
			stageStart = i + 1;
			continue;
		}
		if (ch === "&" && command[i + 1] === "&") {
			i++;
			stageStart = i + 1;
			continue;
		}
		if (ch === "|") {
			if (command[i + 1] === "|") {
				i++;
				stageStart = i + 1;
				continue;
			}
			stageStart = i + 1;
		}
	}
	let tokens = command.slice(stageStart, end).trim().split(/\s+/).filter(Boolean);
	while (tokens.length > 0) {
		const head = tokens[0].replace(/^!/, "");
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) || ["command", "env", "nohup", "exec"].includes(head)) {
			tokens = tokens.slice(1);
			continue;
		}
		break;
	}
	const stage = (tokens[0] ?? "").split("/").pop() ?? "";
	return NO_MATCH_STAGES.has(stage) ? stage : undefined;
}

/** Per-config bounder that clips formatted lines and whole results to the main-context budget. */
class ContextBounder {
	readonly maxChars: number;

	constructor(maxContextChars: number) {
		this.maxChars = Math.max(MIN_CONTEXT_CHARS, Math.floor(maxContextChars || 0));
	}

	clipFormattedLine(line: string): { text: string; clipped: boolean } {
		if (line.length <= MAX_CONTEXT_LINE_CHARS) return { text: line, clipped: false };
		return {
			text: `${line.slice(0, Math.max(0, MAX_CONTEXT_LINE_CHARS - LINE_CLIP_SUFFIX.length))}${LINE_CLIP_SUFFIX}`,
			clipped: true,
		};
	}

	/** Clip individual formatted lines and the total text so results never flood main context. */
	boundContextDetailed(text: string): { text: string; clipped: boolean } {
		let clipped = false;
		const clipLine = (line: string): string => {
			const bounded = this.clipFormattedLine(line);
			if (bounded.clipped) clipped = true;
			return bounded.text;
		};
		let acc = "";
		for (const line of text.split("\n").map(clipLine)) {
			const candidate = acc ? `${acc}\n${line}` : line;
			if (candidate.length + RESULT_CLIP_NOTE.length + 1 > this.maxChars) {
				clipped = true;
				return { text: acc ? `${acc}\n${RESULT_CLIP_NOTE}` : RESULT_CLIP_NOTE, clipped };
			}
			acc = candidate;
		}
		return { text: acc, clipped };
	}

	boundContext(text: string): string {
		return this.boundContextDetailed(text).text;
	}

	/** Bound formatted line output using the shared formatLines output. */
	boundFormattedLinesDetailed(lines: LineRecord[]): { text: string; clipped: boolean } {
		return this.boundContextDetailed(formatLines(lines));
	}

	/** Body budget remaining after header, hint, and safety margin. */
	bodyBudgetFor(header: string, hint: string): number {
		return Math.max(0, this.maxChars - header.length - hint.length - CONTEXT_HEADER_MARGIN);
	}
}

let loadedConfig: ToolCallsConfig | undefined;
let loadedDb: ToolCallsDB | undefined;
let loadedBounder: ContextBounder | undefined;
/** In-flight async tool executions; shutdown defers closing the DB until they drain. */
let inFlightRuns = 0;
let shutdownPending = false;
/** session_start requests that arrived while shutdown was draining, replayed once closed. */
const pendingSessionStarts: Array<() => void> = [];

/** Recent storage failures for `/spool doctor`; newest last, capped at 10. */
const MAX_RECENT_STORAGE_ERRORS = 10;
const recentStorageErrors: StorageErrorEntry[] = [];

function recordStorageError(message: string): void {
	recentStorageErrors.push({ at: new Date().toISOString(), message });
	if (recentStorageErrors.length > MAX_RECENT_STORAGE_ERRORS) {
		recentStorageErrors.splice(0, recentStorageErrors.length - MAX_RECENT_STORAGE_ERRORS);
	}
}

const STORAGE_ERROR_BANNER = "SPOOL STORAGE ERROR — STOP AND REPORT TO USER";
const STORAGE_ERROR_FIX =
	"Fix storage (free space / permissions / /spool prune days=7 --yes) and decide with the user whether the command is safe to repeat.";
const STORAGE_ERROR_READ_STOP =
	"Stored output could not be read; no command was executed; fix storage and retry the query.";
const STORAGE_ERROR_READ_FIX =
	"Fix storage (free space / permissions / /spool prune days=7 --yes); no command was executed, so retrying the read is safe.";
const STORAGE_PREFIX_RE = /^\[pi-spool\]\s+[A-Za-z]+\s+failed(?:\s*\([^)]*\))?:\s*/;
const MAX_ERROR_LINE_CHARS = 700;
const MAX_DOCTOR_SUMMARY_CHARS = 360;

function clipErrorLine(line: string, max: number): { text: string; clipped: boolean } {
	if (line.length <= max) return { text: line, clipped: false };
	return { text: `${line.slice(0, Math.max(0, max - 1))}…`, clipped: true };
}

/** Leading error signature that must survive near-cap clipping of the dbError line. */
function errorEssence(message: string): string {
	const firstLine = message.replace(/\r\n/g, "\n").split("\n").find((line) => line.trim()) ?? "";
	return firstLine.replace(STORAGE_PREFIX_RE, "").trim().slice(0, 60);
}

/** Concise truthful note when stdout/stderr pipe errors occurred (never a storage failure). */
function streamErrorNote(streamError: string | undefined): string | undefined {
	if (!streamError) return undefined;
	const singleLine = streamError.replace(/\s*\r?\n\s*/g, "; ").trim();
	if (!singleLine) return undefined;
	return `Note: ${clipErrorLine(singleLine, 400).text} (stored output may be incomplete)`;
}

/**
 * Loud bounded STOP banner with embedded auto-diagnosis. Reserves room for the banner,
 * commandRan/no-rerun warning, doctor summary, and fix line before budget-clipping the
 * `dbError:` lines; strips redundant `[pi-spool] ... failed (...)` prefixes if needed so
 * the SQLite error code/message survives near the context cap.
 */
function storageErrorText(args: {
	run?: ExecuteRunResult;
	dbErrorMessage: string;
	doctorSummary: string;
	bounder: ContextBounder;
	commandRan: boolean;
	readFailure?: boolean;
	streamError?: string;
}): string {
	const { run, dbErrorMessage, bounder, commandRan, readFailure } = args;
	const banner = STORAGE_ERROR_BANNER;
	const doctor = clipErrorLine(
		args.doctorSummary,
		Math.min(MAX_DOCTOR_SUMMARY_CHARS, Math.max(80, Math.floor(bounder.maxChars / 3))),
	).text;
	const streamNote = streamErrorNote(args.streamError);
	const stopLine = readFailure
		? STORAGE_ERROR_READ_STOP
		: commandRan && run
			? `The command ran (ec: ${run.actualEc ?? "?"} above); do NOT re-run side-effecting commands just to recover output.`
			: "The command did NOT start; after fixing storage you may retry.";
	const trailing = [stopLine, doctor, readFailure ? STORAGE_ERROR_READ_FIX : STORAGE_ERROR_FIX];
	const required = [banner, ...(streamNote ? [streamNote] : []), ...trailing];
	const requiredLen = required.join("\n").length;
	// Keep the actual ec line before the no-rerun warning; drop the id first if space is tight.
	const meta = run ? [
		`ec: ${run.actualEc ?? "?"} (expected ${formatExpectedEc(run.expectedEc)}) ${run.matched ? "OK" : "MISMATCH"}`,
		`id: ${run.id}`,
	] : [];
	// boundContextDetailed itself keeps a RESULT_CLIP_NOTE margin while accumulating lines,
	// so reserve both our own optional clip note and its safety margin.
	const reserve = 2 * (RESULT_CLIP_NOTE.length + 1) + 2;
	const essence = errorEssence(dbErrorMessage);
	const cleanedLines = dbErrorMessage.replace(/\r\n/g, "\n").split("\n");

	const buildErrorBlock = (budget: number, stripPrefix: boolean): { lines: string[]; truncated: boolean } => {
		const source = stripPrefix
			? cleanedLines.map((line) => line.replace(STORAGE_PREFIX_RE, ""))
			: cleanedLines;
		const lines: string[] = [];
		let used = 0;
		let truncated = false;
		for (let i = 0; i < source.length; i++) {
			const prefix = lines.length === 0 ? "dbError: " : "";
			const remaining = budget - used - (lines.length > 0 ? 1 : 0) - prefix.length;
			if (remaining <= 0) {
				truncated = true;
				break;
			}
			const { text, clipped } = clipErrorLine(source[i], Math.min(MAX_ERROR_LINE_CHARS, remaining));
			const out = `${prefix}${text}`;
			lines.push(out);
			used += out.length + (lines.length > 0 ? 1 : 0);
			if (clipped || i < source.length - 1) truncated = true;
		}
		return { lines, truncated };
	};

	for (const stripPrefix of [false, true]) {
		for (let keepMeta = meta.length; keepMeta >= 0; keepMeta--) {
			const metaLines = meta.slice(0, keepMeta);
			const metaLen = metaLines.length ? metaLines.join("\n").length + 1 : 0;
			const errorBudget = Math.max(0, bounder.maxChars - requiredLen - 1 - metaLen - reserve);
			const err = buildErrorBlock(errorBudget, stripPrefix);
			if (!stripPrefix && essence && !err.lines.join("\n").includes(essence)) continue;
			const parts = [
				banner,
				...err.lines,
				...(err.truncated ? [RESULT_CLIP_NOTE] : []),
				...(streamNote ? [streamNote] : []),
				...metaLines,
				...trailing,
			];
			const bounded = bounder.boundContextDetailed(parts.join("\n"));
			if (required.every((line) => bounded.text.includes(line))) return bounded.text;
		}
	}
	// Never emit a STOP banner without any trace of the original storage error.
	const fallbackEssence = essence || dbErrorMessage.replace(/\s+/g, " ").slice(0, 200) || "(empty error message)";
	return bounder.boundContext(
		[banner, `dbError: ${clipErrorLine(fallbackEssence, Math.min(MAX_ERROR_LINE_CHARS, 120)).text}`, ...trailing].join("\n"),
	);
}

/** Single STOP-banner response for every spool-execute storage failure point. */
function storageErrorResponse(args: {
	db: ToolCallsDB | undefined;
	bounder: ContextBounder;
	dbErrorMessage: string;
	commandRan: boolean;
	readFailure?: boolean;
	run?: ExecuteRunResult;
	streamError?: string;
	extraDetails?: Record<string, unknown>;
	dbPath?: string;
	openError?: string;
}) {
	const { db, bounder, dbErrorMessage, commandRan, readFailure, run } = args;
	recordStorageError(dbErrorMessage);
	const diagnosis = diagnoseStorage(db, recentStorageErrors, {
		...(db === undefined ? { dbPath: args.dbPath, openError: args.openError } : {}),
	});
	const text = storageErrorText({
		run,
		dbErrorMessage,
		doctorSummary: formatDoctorSummary(diagnosis),
		bounder,
		commandRan,
		readFailure,
		streamError: args.streamError,
	});
	return errorResult(text, {
		...(run ? {
			id: run.id,
			actualEc: run.actualEc,
			expectedEc: run.expectedEc,
			matched: run.matched,
			stdoutLines: run.stdoutLines,
			stderrLines: run.stderrLines,
			stdoutBytes: run.stdoutBytes,
			stderrBytes: run.stderrBytes,
			truncated: run.truncated,
			killed: run.killed,
			timedOut: run.timedOut,
			...(run.binaryDetected ? { binaryDetected: true } : {}),
			...(run.ansiStripped ? { ansiStripped: true } : {}),
		} : {}),
		...args.extraDetails,
		...(readFailure ? { readFailure: true } : {}),
		dbError: dbErrorMessage,
		...(args.streamError ? { streamError: args.streamError } : {}),
		doctor: {
			freeBytes: diagnosis.freeBytes,
			quickCheck: diagnosis.quickCheck,
			calls: diagnosis.calls,
			lines: diagnosis.lines,
			ephemeralQueries: diagnosis.ephemeralQueries,
		},
	});
}

/** Read-path storage failure in a query/list/investigate outer catch: banner + doctor ring. */
function readStorageFailureResponse(
	toolName: string,
	err: unknown,
	db: ToolCallsDB,
	bounder: ContextBounder,
) {
	return storageErrorResponse({
		db,
		bounder,
		dbErrorMessage: `${toolName} failed: ${storageErrorMessage(err)}`,
		commandRan: false,
		readFailure: true,
	});
}

const FALLBACK_BOUNDER = new ContextBounder(10 * 1024);

function closeLoadedDb(): void {
	try {
		loadedDb?.close();
	} catch (err) {
		console.error(`pi-spool: close failed: ${err instanceof Error ? err.message : String(err)}`);
	} finally {
		loadedDb = undefined;
		loadedConfig = undefined;
		loadedBounder = undefined;
		shutdownPending = false;
	}
	const queued = pendingSessionStarts.splice(0);
	for (const start of queued) {
		try {
			start();
		} catch (err) {
			console.error(`pi-spool: deferred session_start failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}

function endInFlightRun(): void {
	inFlightRuns = Math.max(0, inFlightRuns - 1);
	if (shutdownPending && inFlightRuns === 0) closeLoadedDb();
}

/** Hold the DB open for the duration of a spool-execute run, even across session_shutdown. */
function withInFlightRun<T>(fn: (...args: any[]) => Promise<T>): (...args: any[]) => Promise<T> {
	return async (...args: any[]) => {
		if (shutdownPending) {
			return errorResult(FALLBACK_BOUNDER.boundContext("pi-spool is shutting down")) as T;
		}
		inFlightRuns++;
		try {
			return await fn(...args);
		} finally {
			endInFlightRun();
		}
	};
}

function ensureState(cwd?: string): {
	config: ToolCallsConfig;
	db: ToolCallsDB;
	bounder: ContextBounder;
} {
	if (shutdownPending) throw new Error("pi-spool is shutting down");
	if (!loadedConfig) loadedConfig = loadConfig({ agentDir: getAgentDir(), cwd });
	if (!loadedDb) loadedDb = new ToolCallsDB(loadedConfig.dbPath);
	if (!loadedBounder) loadedBounder = new ContextBounder(loadedConfig.maxContextChars);
	return { config: loadedConfig, db: loadedDb, bounder: loadedBounder };
}

/** Never let DB initialization failures escape a tool handler as raw exceptions. */
function safeEnsureState(toolName: string, cwd?: string):
	| { ok: true; state: ReturnType<typeof ensureState> }
	| { ok: false; error: string } {
	// Shutdown lifecycle rejection is not a storage failure: never add it to the doctor ring.
	if (shutdownPending) return { ok: false, error: "pi-spool is shutting down" };
	try {
		return { ok: true, state: ensureState(cwd) };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		recordStorageError(`${toolName}: ${message}`);
		return { ok: false, error: `${toolName} failed: ${message} (try /spool doctor)` };
	}
}

function sessionIdOf(ctx: { sessionManager?: { getSessionId?: () => string } }): string {
	return ctx.sessionManager?.getSessionId?.() ?? "unknown";
}

function textResult(
	text: string,
	details?: Record<string, unknown>,
	structuredContent?: Record<string, unknown>,
): AgentToolResult<unknown> {
	return {
		content: [{ type: "text" as const, text }],
		...(details ? { details } : {}),
		...(structuredContent ? { structuredContent } : {}),
	} as unknown as AgentToolResult<unknown>;
}

function errorResult(text: string, details?: Record<string, unknown>): AgentToolResult<unknown> {
	return {
		content: [{ type: "text" as const, text }],
		...(details ? { details } : {}),
		isError: true,
	} as unknown as AgentToolResult<unknown>;
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** Clip stdin text at `maxBytes` without splitting a UTF-8 character. */
function clipStdinUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return { text, truncated: false };
	let end = maxBytes;
	while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
	return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/** Dedupe line numbers for structuredContent (no stream tag in a plain number array). */
function dedupeLineNos(nos: number[], cap = MAX_STRUCTURED_LINE_NOS): number[] {
	return [...new Set(nos)].slice(0, cap);
}

const SHELL_SYNTAX_ERROR = /Syntax error:|redirection unexpected|unexpected EOF|syntax error near/i;
const QUERY_MENU =
	'question="..." (optionally with pattern/stream) asks the configured ephemeral model (your active model by default) in a clean bounded context — use it for answers from many/noisy lines; or filter exact text with mode=lines|errors|head|tail|around|summary|count|exists (pattern|regex|stream|start_line|end_line|limit|offset; around=<N> implies around); for large/unfamiliar output use spool-investigate';
const inlineNote = (id: string, truncated: boolean, clipped: boolean): string => truncated
	? `(output_lines=all; captured output ${clipped ? "clipped to context cap" : "included inline"}; stored output was capped during capture; SQLite ID ${id})`
	: clipped
		? `(output_lines=all; output clipped to context cap; full output in SQLite as ID ${id})`
		: `(output_lines=all; full output included inline; also stored in SQLite as ID ${id})`;
const inlineHint = (truncated: boolean, clipped: boolean): string => truncated
	? "Hint: captured output above (SQLite copy was capped); call spool-query for exact lines or question=\"...\" (clean bounded LLM)."
	: clipped
		? "Hint: output was clipped; call spool-query with this id for exact lines or question=\"...\" (clean bounded LLM)."
		: "Hint: full output above (also in SQLite); call spool-query for exact lines or question=\"...\" (clean bounded LLM).";
/** SQLite wording that stays truthful when capture hit a byte/line cap during recording. */
const sqliteCopyLabel = (truncated: boolean): string =>
	truncated ? "captured output in SQLite (capture was capped during recording)" : "full output in SQLite";
const tailHint = (id: string, truncated: boolean): string => truncated
	? `Hint: captured output in SQLite as ${id} (capture was capped during recording); call spool-query for exact lines or question="..." (clean bounded LLM).`
	: `Hint: full output in SQLite as ${id}; call spool-query for exact lines or question="..." (clean bounded LLM).`;
const compactHint = (id: string): string =>
	`Hint: stored as ${id}; spool-query for output.`;
const stubHint = (id: string): string =>
	`Hint: stored output is in SQLite as ${id}; call spool-query with this id using: ${QUERY_MENU}.`;
const shortQueryHint = (id: string): string =>
	`Hint: on id "${id}", spool-query can filter exact lines or answer question="..." in a clean bounded LLM call.`;
const fullQueryHint = (id: string): string =>
	`Hint: on id "${id}", spool-query can: ${QUERY_MENU}.`;
/** Full query menu only pays for itself when meaningful output was omitted or capture was capped. */
const needsFullMenu = (shown: number, total: number, runTruncated: boolean): boolean =>
	runTruncated || (total > SMALL_OUTPUT_LINES && shown < total);

interface ErrorGroups {
	headStderr: LineRecord[];
	tailStderr: LineRecord[];
	headStdout: LineRecord[];
	tailStdout: LineRecord[];
}

interface ErrorMeta {
	stderrTotal: number;
	stdoutCandidatesTotal: number;
	includeStdout: boolean;
	stderrCap: number;
	errHeadCount: number;
	errTailCount: number;
	caveats: string[];
}

interface BudgetedGroup {
	label: string;
	lines: LineRecord[];
	budget: number;
	keepTail: boolean;
}

interface GroupRenderStat {
	label: string;
	total: number;
	shown: number;
	omitted: number;
	keepTail: boolean;
}

interface BudgetRender {
	body: string;
	shown: LineRecord[];
	lineClipped: boolean;
	omitted: number;
	groups: GroupRenderStat[];
}

/** Render selected lines within a strict character budget, honoring per-group head/tail preference. */
function renderBudgetedBody(groups: BudgetedGroup[], bodyBudget: number, bounder: ContextBounder): BudgetRender {
	const contentBudget = Math.max(0, bodyBudget - RESULT_CLIP_NOTE.length - 1);
	const chosen = new Map<number, LineRecord>();
	let lineClipped = false;
	let omitted = 0;
	const groupStats: GroupRenderStat[] = [];
	for (const group of groups) {
		const ordered = [...group.lines].sort((a, b) =>
			group.keepTail ? b.seq - a.seq || b.id - a.id : a.seq - b.seq || a.id - b.id,
		);
		let used = 0;
		const groupShown: LineRecord[] = [];
		for (const line of ordered) {
			const formatted = bounder.clipFormattedLine(formatLines([line]));
			const cost = formatted.text.length + (used > 0 ? 1 : 0);
			if (used + cost > group.budget || used + cost > contentBudget) continue;
			used += cost;
			groupShown.push(line);
			chosen.set(line.id, line);
			if (formatted.clipped) lineClipped = true;
		}
		const omittedInGroup = ordered.length - groupShown.length;
		omitted += omittedInGroup;
		groupStats.push({
			label: group.label,
			total: ordered.length,
			shown: groupShown.length,
			omitted: omittedInGroup,
			keepTail: group.keepTail,
		});
	}
	const totalLines = groupStats.reduce((sum, stat) => sum + stat.total, 0);
	const shown = [...chosen.values()].sort((a, b) => a.seq - b.seq || a.id - b.id);
	if (shown.length === 0 && totalLines > 0 && contentBudget <= 0) {
		// Header exhausted the context budget: disclose the hidden body explicitly.
		return { body: RESULT_CLIP_NOTE, shown: [], lineClipped: false, omitted: totalLines, groups: groupStats };
	}
	if (shown.length === 0 && totalLines > 0 && contentBudget > 0) {
		// Even with a tiny budget, include one representative (possibly clipped) line.
		const preferred = groups.find((group) => group.lines.length > 0)!;
		const ordered = [...preferred.lines].sort((a, b) =>
			preferred.keepTail ? b.seq - a.seq || b.id - a.id : a.seq - b.seq || a.id - b.id,
		);
		const pick = ordered[0];
		const raw = bounder.clipFormattedLine(formatLines([pick])).text;
		const single = raw.length <= contentBudget
			? raw
			: `${raw.slice(0, Math.max(0, contentBudget - LINE_CLIP_SUFFIX.length))}${LINE_CLIP_SUFFIX}`;
		if (single !== raw) lineClipped = true;
		omitted = totalLines - 1;
		for (const stat of groupStats) {
			const shownHere = stat.label === preferred.label ? 1 : 0;
			stat.shown = shownHere;
			stat.omitted = stat.total - shownHere;
		}
		return {
			body: omitted > 0 ? `${single}\n${RESULT_CLIP_NOTE}` : single,
			shown: [pick],
			lineClipped,
			omitted,
			groups: groupStats,
		};
	}
	const bodyLines = shown.map((line) => bounder.clipFormattedLine(formatLines([line])).text);
	const body = omitted > 0 && bodyLines.length > 0
		? `${bodyLines.join("\n")}\n${RESULT_CLIP_NOTE}`
		: bodyLines.join("\n");
	return { body, shown, lineClipped, omitted, groups: groupStats };
}

/** Split one half of the errors body between stderr (prioritized) and stdout head/tail. */
function errorHalfGroups(
	stderr: LineRecord[],
	stdout: LineRecord[],
	budget: number,
	keepTail: boolean,
	suffix: string,
): BudgetedGroup[] {
	if (stderr.length === 0 && stdout.length === 0) return [];
	if (stdout.length === 0) return [{ label: `${suffix}-stderr`, lines: stderr, budget, keepTail }];
	if (stderr.length === 0) return [{ label: `${suffix}-stdout`, lines: stdout, budget, keepTail }];
	const stdoutBudget = Math.floor(budget / 4);
	return [
		{ label: `${suffix}-stderr`, lines: stderr, budget: Math.max(0, budget - stdoutBudget), keepTail },
		{ label: `${suffix}-stdout`, lines: stdout, budget: stdoutBudget, keepTail },
	];
}

function bodyGroupsForMode(
	mode: string,
	result: LineQueryResult,
	errorGroups: ErrorGroups | undefined,
	bodyBudget: number,
): BudgetedGroup[] {
	if (mode === "errors" && errorGroups) {
		const half = Math.floor(bodyBudget / 2);
		return [
			...errorHalfGroups(errorGroups.headStderr, errorGroups.headStdout, half, false, "head"),
			...errorHalfGroups(errorGroups.tailStderr, errorGroups.tailStdout, half, true, "tail"),
		];
	}
	return [{ label: "all", lines: result.lines, budget: bodyBudget, keepTail: mode === "tail" }];
}

interface PagingMeta {
	next_offset?: number;
	remaining?: number;
	next_start_line?: number;
	next_end_line?: number;
	clause: string;
}

/** Render at most the last DEFAULT_TAIL_LINES lines within a strict char budget, keeping the newest line. */
function renderDefaultTail(lines: LineRecord[], bounder: ContextBounder, charBudget: number): {
	body: string;
	shown: LineRecord[];
	textClipped: boolean;
} {
	const rendered: string[] = [];
	const shown: LineRecord[] = [];
	let used = 0;
	let textClipped = false;
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i];
		// Applies the 8192-char per-line cap before the small default tail cap.
		const formatted = bounder.clipFormattedLine(formatLines([line]));
		if (formatted.clipped) textClipped = true;
		const separator = rendered.length > 0 ? 1 : 0;
		const available = charBudget - used - separator;
		if (formatted.text.length <= available) {
			rendered.unshift(formatted.text);
			shown.unshift(line);
			used += formatted.text.length + separator;
			continue;
		}
		if (available > LINE_CLIP_SUFFIX.length) {
			rendered.unshift(`${formatted.text.slice(0, available - LINE_CLIP_SUFFIX.length)}${LINE_CLIP_SUFFIX}`);
			shown.unshift(line);
			textClipped = true;
			used = charBudget;
		}
		break;
	}
	return { body: rendered.join("\n"), shown, textClipped };
}

/** Pointer to the immediately preceding EARLIER lines after a tail render (per-stream line numbers). */
function earlierLinesPointer(id: string, shown: Pick<LineRecord, "stream" | "line_no">[], tailN: number): string {
	const streamsShown = new Set(shown.map((line) => line.stream));
	const earliest = shown.reduce((min, line) => Math.min(min, line.line_no), Infinity);
	return streamsShown.size === 1 && Number.isFinite(earliest) && earliest > 1
		? `next: spool-query id ${id} start_line=${Math.max(1, earliest - tailN)} end_line=${earliest - 1} (earlier lines, mode lines)`
		: `next: spool-query id ${id} mode=errors, or spool-investigate for earlier lines`;
}

/** Count `[stream:line_no]` lines actually present in bounded result text. */
function countRenderedLines(text: string): number {
	let count = 0;
	for (const _match of text.matchAll(/^\[(?:stdout|stderr):\d+\]/gm)) count++;
	return count;
}

const NUMBERED_LINE = /^\[(?:stdout|stderr):\d+\]/;
const SHOWING_CLAUSE = /^showing last (\d+) of (\d+) lines (\(default tail\)|\(output_lines=\d+\))(.*)$/;

/** Extract stream/line_no references from `[stream:line_no]` lines actually visible in text. */
function visibleLineRefs(text: string): Array<Pick<LineRecord, "stream" | "line_no">> {
	const refs: Array<Pick<LineRecord, "stream" | "line_no">> = [];
	for (const match of text.matchAll(/^\[(stdout|stderr):(\d+)\]/gm)) {
		refs.push({ stream: match[1] as "stdout" | "stderr", line_no: Number(match[2]) });
	}
	return refs;
}

/** Every trailing diagnostic/disclosure line that must survive context bounding. */
const REQUIRED_DISCLOSURE = /^(?:SPOOL STORAGE ERROR|Hint:|Note:|dbError:|stderr: \(empty\)$)/;

function requiredDisclosureLines(text: string): string[] {
	return text.split("\n").filter((line) => REQUIRED_DISCLOSURE.test(line));
}

/**
 * Near the context cap, drop whole older body lines (never the disclosures) until the
 * pointer and every required disclosure line (Hint:/Note:/dbError:/stderr: (empty)) fit,
 * then recompute the pointer from the numbered lines actually surviving in the stub so
 * it can never skip dropped lines. `emitPointer: false` is used for clipped `"all"` output,
 * which shrinks body lines to save disclosures without adding a preview-stub pointer.
 */
function shrinkStubForDisclosures(opts: {
	text: string;
	id: string;
	tailN: number;
	pointer?: string;
	bounder: ContextBounder;
	emitPointer?: boolean;
}): string {
	const { text, id, tailN, pointer, bounder } = opts;
	const emitPointer = opts.emitPointer ?? true;
	const lines = text.split("\n");
	const required = requiredDisclosureLines(text);
	const firstBody = lines.findIndex((line) => NUMBERED_LINE.test(line));
	let lastBody = -1;
	if (firstBody >= 0) {
		lastBody = firstBody;
		while (lastBody + 1 < lines.length && NUMBERED_LINE.test(lines[lastBody + 1])) lastBody++;
	}
	const hadBodyFragment = lines.some((line) => /^\[(?:stdout|stderr):/.test(line) && !NUMBERED_LINE.test(line));
	const prefix = (firstBody >= 0 ? lines.slice(0, firstBody) : lines)
		.filter((line) =>
			!line.startsWith("next: spool-query id ") &&
			!REQUIRED_DISCLOSURE.test(line) &&
			!(/^\[(?:stdout|stderr):/.test(line) && !NUMBERED_LINE.test(line)),
		);
	const bodyLines = firstBody >= 0 ? lines.slice(firstBody, lastBody + 1) : [];
	const bodyHadClipNote = hadBodyFragment ||
		(firstBody >= 0 && lines.slice(lastBody + 1).includes(RESULT_CLIP_NOTE));
	const fallbackPointer = `next: spool-query id ${id} mode=errors, or start_line=1`;
	let fallbackResult: string | undefined;
	for (let keep = bodyLines.length; keep >= 0; keep--) {
		const dropped = bodyLines.length - keep;
		const visibleBody = bodyLines.slice(bodyLines.length - keep);
		const nextPointer = !emitPointer
			? undefined
			: visibleBody.length > 0
				? earlierLinesPointer(id, visibleLineRefs(visibleBody.join("\n")), tailN)
				: (pointer || bodyLines.length > 0 ? fallbackPointer : undefined);
		const clippedLineVisible = visibleBody.some((line) => line.includes(LINE_CLIP_SUFFIX));
		const adjustedPrefix = prefix.map((line) => {
			const match = SHOWING_CLAUSE.exec(line);
			if (!match) return line;
			const disclosures = clippedLineVisible
				? match[4]
				: match[4].replace(/; (?:line text clipped|tail text clipped to 256 chars)/g, "");
			return `showing last ${keep} of ${match[2]} lines ${match[3]}${disclosures}`;
		});
		const body = (dropped > 0 || (bodyHadClipNote && visibleBody.length > 0))
			? [RESULT_CLIP_NOTE, ...visibleBody]
			: visibleBody;
		const candidate = [...adjustedPrefix, ...body, ...(nextPointer ? [nextPointer] : []), ...required].join("\n");
		const bounded = bounder.boundContextDetailed(candidate);
		if ((!nextPointer || bounded.text.includes(nextPointer)) && required.every((line) => bounded.text.includes(line))) {
			return bounded.text;
		}
		fallbackResult ??= bounded.text;
	}
	return fallbackResult ?? bounder.boundContext(text);
}

/** Diagnostic notes shared by default and output_lines-controlled execute results. */
function executeNotes(run: ExecuteRunResult, commandText: string, stderrSample: string): string[] {
	const notes: string[] = [];
	if (!run.matched) {
		if (run.stderrLines === 0) notes.push("stderr: (empty)");
		// A timeout or abort kills the pipeline before grep/test can report a real "no match".
		// Capture truncation does not affect the exit code, so it does not suppress the note.
		const stage = !run.timedOut && !run.killed ? noMatchPipelineStage(commandText) : undefined;
		if (stage) {
			notes.push(`Note: final pipeline stage is ${stage}; a nonzero EC can mean "no match" rather than an error.`);
		}
	}
	if (run.binaryDetected) {
		notes.push("Note: binary/invalid UTF-8 bytes detected; NUL and invalid sequences were escaped in stored lines.");
	}
	if (run.ansiStripped) {
		notes.push("Note: ANSI escape sequences were stripped from stored lines.");
	}
	if (SHELL_SYNTAX_ERROR.test(stderrSample)) {
		notes.push("Note: shell syntax error; use script_path with write for multi-line or complex commands.");
	}
	const streamNote = streamErrorNote(run.streamError);
	if (streamNote) notes.push(streamNote);
	return notes;
}

/** Compute a follow-up pointer ONLY when the rendered selection is sequential head-to-tail. */
function computePaging(
	params: {
		offset?: number;
		pattern?: string;
		stream?: "stdout" | "stderr" | "both";
		start_line?: number;
		end_line?: number;
	},
	mode: string,
	result: LineQueryResult,
	rendered: BudgetRender,
	singleStreamSelection: boolean,
): PagingMeta | undefined {
	// around/errors/summary select non-contiguously (around/errors reject offset, summary ignores it);
	// keep their honest `; truncated` / omission disclosures without a sequential paging pointer.
	if (mode === "around" || mode === "errors" || mode === "summary") return undefined;
	// Text-only clipping omits no lines, so it must not produce a false paging pointer;
	// when lines were ALSO omitted, a continuation pointer is still valid.
	if (rendered.lineClipped && rendered.omitted === 0 && !result.truncated) return undefined;
	if (rendered.shown.length === 0) return undefined;
	if (rendered.omitted === 0 && !result.truncated) return undefined;

	const capped = Boolean(result.scanCapped || result.budgetExceeded);
	if (mode === "tail") {
		// end_line is a per-stream line number applied to both streams, so a mixed-stream tail
		// pointer would skip earlier lines from the other stream. Only point back when the
		// selection (and call) is single-stream; otherwise rely on the honest ; truncated note.
		if (!singleStreamSelection) return undefined;
		const firstShownLine = rendered.shown[0].line_no;
		return firstShownLine > 1
			? {
					next_end_line: firstShownLine - 1,
					clause: `; next: end_line=${firstShownLine - 1} (use mode lines)`,
				}
			: undefined;
	}
	if (capped) {
		// matched_count is only a lower bound when the DB scan stopped early; no exact remaining.
		return { clause: "; more lines may remain (scan capped/budget exceeded)" };
	}

	const singleStream = params.stream === "stdout" || params.stream === "stderr";
	const contiguous = rendered.shown.every(
		(line, i) => i === 0 || line.line_no === rendered.shown[i - 1].line_no + 1,
	);
	const lastShownLine = rendered.shown.at(-1)?.line_no;
	const next_start_line = !params.pattern && singleStream && contiguous && lastShownLine !== undefined
		? lastShownLine + 1
		: undefined;
	if (params.start_line !== undefined || params.end_line !== undefined) {
		// offset is relative to the filtered slice, so prefer an absolute start_line pointer.
		return next_start_line !== undefined
			? { next_start_line, clause: `; next: start_line=${next_start_line}` }
			: undefined;
	}
	// Advance past the last shown line's position in result.lines, not shown.length:
	// renderBudgetedBody may skip an over-budget line and continue with later smaller lines,
	// so shown can be a non-contiguous subsequence. Using its length would re-serve lines.
	const lastShown = rendered.shown.at(-1);
	const lastShownIndex = lastShown ? result.lines.findIndex((line) => line.id === lastShown.id) : -1;
	const consumed = lastShownIndex >= 0 ? lastShownIndex + 1 : rendered.shown.length;
	const next_offset = (params.offset ?? 0) + consumed;
	const remaining = Math.max(0, result.matched_count - next_offset);
	if (remaining <= 0 && !result.earlyExit) return undefined;
	// When a pattern scan stopped at offset + limit + 1, remaining is only a lower bound:
	// disclose it instead of reporting an exact count that hides most matches.
	const lowerBound = result.earlyExit === true;
	const clause = `; next: offset=${next_offset} (` +
		`${lowerBound ? "at least " : ""}${remaining} more matched${lowerBound ? "; count approximate" : ""})` +
		(next_start_line !== undefined ? `; start_line=${next_start_line}` : "");
	return {
		next_offset,
		remaining,
		...(next_start_line !== undefined ? { next_start_line } : {}),
		clause,
	};
}

interface AroundMeta {
	matchedIds: Set<number>;
	matchedTotal: number;
	matchedLineNos: number[];
}

interface SummaryMeta {
	clipped: boolean;
	charBudget: number;
}

/** Build a header policy that reports exactly the lines and text that survived rendering. */
function displaySelectionLine(opts: {
	basePolicy: string;
	mode: string;
	result: LineQueryResult;
	rendered: BudgetRender;
	errorMeta?: ErrorMeta;
	aroundMeta?: AroundMeta;
	summaryMeta?: SummaryMeta;
}): string {
	const { basePolicy, mode, result, rendered, errorMeta, aroundMeta, summaryMeta } = opts;
	const shown = rendered.shown;
	const approx = Boolean(result.scanCapped || result.budgetExceeded || result.earlyExit);
	const approxNote = approx ? "; matched count approximate" : "";
	const suffix = degradationNote(result);
	const baseApproxNote = basePolicy.includes("; matched count approximate") ? "" : approxNote;
	const clipChars = mode === "summary" && summaryMeta ? summaryMeta.charBudget : MAX_CONTEXT_LINE_CHARS;
	const lineClipNote = rendered.lineClipped && !basePolicy.includes("line text clipped")
		? `; line text clipped to ${clipChars} chars`
		: "";
	if (!(mode === "around" && aroundMeta) && !(mode === "summary" && summaryMeta) && rendered.omitted === 0 && shown.length === result.lines.length) {
		return `${basePolicy}${lineClipNote}${suffix}${baseApproxNote}`;
	}
	if (mode === "summary" && summaryMeta) {
		const omitNote = rendered.omitted > 0
			? `; display clipped: showing first ${shown.length} of ${result.lines.length} selected lines; ` +
				`tail omitted (${rendered.omitted} lines)${basePolicy.includes("; truncated") ? "" : "; truncated"}`
			: "";
		return `${basePolicy}${omitNote}${lineClipNote}${suffix}${baseApproxNote}`;
	}
	const shownStderr = shown.filter((line) => line.stream === "stderr").length;
	const shownStdout = shown.length - shownStderr;
	const omittedNote = (): string => {
		if (rendered.omitted <= 0) return "";
		// renderBudgetedBody can skip an over-budget line and keep later ones, so the omitted
		// lines are not always at the tail (head) just because the mode prefers the head (tail).
		const shownIds = new Set(shown.map((line) => line.id));
		const isPrefix = result.lines.slice(0, shown.length).every((line) => shownIds.has(line.id));
		const isSuffix = result.lines.slice(result.lines.length - shown.length).every((line) => shownIds.has(line.id));
		if (isPrefix && !isSuffix) {
			return `; display clipped: showing first ${shown.length} of ${result.lines.length} selected lines; ` +
				`tail omitted (${rendered.omitted} lines); truncated`;
		}
		if (isSuffix && !isPrefix) {
			return `; display clipped: showing last ${shown.length} of ${result.lines.length} selected lines; ` +
				`head omitted (${rendered.omitted} lines); truncated`;
		}
		return `; display clipped: showing ${shown.length} of ${result.lines.length} selected lines; ` +
			`${rendered.omitted} lines omitted by display budget; truncated`;
	};
	if (mode === "around" && aroundMeta) {
		const matchedShown = shown.filter((line) => aroundMeta.matchedIds.has(line.id)).length;
		const contextShown = shown.length - matchedShown;
		return (
			`showing ${shown.length} lines (${matchedShown} of ${aroundMeta.matchedTotal} matched + ${contextShown} context lines; ` +
			`${shownStderr} stderr, ${shownStdout} stdout displayed) of ${result.total_lines} total` +
			`${result.truncated && rendered.omitted === 0 ? "; truncated" : ""}${omittedNote()}${lineClipNote}${suffix}${approxNote}`
		);
	}
	if (mode === "errors" && errorMeta) {
		const stat = (label: string): GroupRenderStat =>
			rendered.groups.find((group) => group.label === label) ??
			{ label, total: 0, shown: 0, omitted: 0, keepTail: false };
		const headErr = stat("head-stderr");
		const tailErr = stat("tail-stderr");
		const headOut = stat("head-stdout");
		const tailOut = stat("tail-stdout");
		const headOmitted = headErr.omitted + headOut.omitted;
		const tailOmitted = tailErr.omitted + tailOut.omitted;
		const caveats = [...errorMeta.caveats];
		if (headOmitted > 0) {
			caveats.push(`head group clipped (${headOmitted} of ${headErr.total + headOut.total} lines omitted; middle lines omitted)`);
		}
		if (tailOmitted > 0) {
			caveats.push(`tail group clipped (${tailOmitted} of ${tailErr.total + tailOut.total} earlier lines omitted; recent tail lines kept)`);
		}
		if (headErr.total > 0 && headErr.shown === 0) caveats.push("head stderr omitted due to display budget");
		if (tailErr.total > 0 && tailErr.shown === 0) caveats.push("tail stderr omitted due to display budget");
		if (headOut.omitted + tailOut.omitted > 0) caveats.push("stdout head/tail partly omitted due to display budget");
		if (rendered.lineClipped) caveats.push(`line text clipped to ${MAX_CONTEXT_LINE_CHARS} chars`);
		const policyParts = [`${shownStderr} of ${errorMeta.stderrTotal} stderr`];
		if (errorMeta.includeStdout) {
			policyParts.push(`${shownStdout} of ${errorMeta.stdoutCandidatesTotal} stdout head/tail`);
		}
		const truncated = rendered.omitted > 0 || shown.length < result.lines.length;
		return (
			`showing ${shown.length} lines (${policyParts.join("; ")}) of ${result.matched_count} matched (${result.total_lines} total); ` +
			`display clipped: showing ${shown.length} of ${result.lines.length} selected lines ` +
			`(head stderr ${headErr.shown}/${headErr.total}, tail stderr ${tailErr.shown}/${tailErr.total}); ` +
			`${caveats.join("; ")}${truncated ? "; truncated" : ""}${suffix}${approxNote}`
		);
	}
	return (
		`showing ${shown.length} lines (${shown.length} displayed of ${result.matched_count} matched; ` +
		`${shownStderr} stderr, ${shownStdout} stdout displayed) of ${result.total_lines} total` +
		`${omittedNote()}${lineClipNote}${suffix}${approxNote}`
	);
}

function applyToolSet(pi: ExtensionAPI, config: ToolCallsConfig): void {
	if (!config.replaceBash) return;
	const active = pi.getActiveTools();
	const next = new Set(active);
	next.delete("bash");
	for (const name of OUR_TOOLS) next.add(name);
	pi.setActiveTools([...next]);
}

const executeParameters = Type.Object({
	command: Type.Optional(
		Type.String({ description: "Shell command to run via sh -c; provide exactly one of command or script_path" }),
	),
	script_path: Type.Optional(
		Type.String({
			description:
				"Path to a shell script file run with the resolved shell (relative to cwd or absolute); composes with write for multi-line scripts without shell quoting gymnastics, must resolve via realpath strictly inside cwd (symlinks escaping cwd are rejected), and must be <= 1 MiB",
		}),
	),
	expected_ec: Type.Optional(
		Type.Union(
			[
				Type.Integer({ description: "Single expected exit code (default 0); e.g. 1 for grep/rg or test/[ where no match is normal" }),
				Type.Literal("any"),
				Type.Array(Type.Integer(), {
					minItems: 1,
					description: "Non-empty list of acceptable exit codes, e.g. [0,1] for grep pipelines (0 = match, 1 = no match, >1 = error)",
				}),
			],
			{
				description:
					"Expected exit code(s) (default 0): an integer, \"any\" to accept any exit code, or a non-empty array such as [0,1] for grep/rg pipelines where 1 means no match (avoiding spurious MISMATCH warnings).",
			},
		),
	),
	purpose: Type.Optional(Type.String({ description: "Short reason for running this command, shown in spool-list" })),
	cwd: Type.Optional(
		Type.String({ description: "Working directory for the command (absolute, or relative to the session cwd)" }),
	),
	timeout_ms: Type.Optional(
		Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT_MS, description: "Override timeout in milliseconds (max 600000)" }),
	),
	stdin_from: Type.Optional(
		Type.String({
			description: "Call ID/unique prefix (or 'last') whose stored output becomes stdin for this command; default stdout stream",
		}),
	),
	stdin_stream: Type.Optional(
		Type.Union(
			[Type.Literal("stdout"), Type.Literal("stderr"), Type.Literal("both")],
			{ description: "Stream to feed from stdin_from (default stdout)" },
		),
	),
	output_lines: Type.Optional(
		Type.Union(
			[Type.Integer({ minimum: 0 }), Type.Literal("all")],
			{
				description:
					"Controls how much captured output enters your context. \"all\": complete result (subject to the context cap) — use for directory listings, git status, file searches, reading command output. 0: only exit code, output size and line counts — or inspect selectively afterwards with spool-query. N: last N lines. Omitted: short preview, suitable for builds, tests, installations and potentially verbose commands. All options preserve captured output for subsequent queries.",
			},
		),
	),
});

const queryParameters = Type.Object({
	id: Type.String({ description: "Call ID or unique prefix returned by spool-execute or spool-list" }),
	mode: Type.Optional(
		Type.Union(
			[
				Type.Literal("lines"),
				Type.Literal("around"),
				Type.Literal("head"),
				Type.Literal("tail"),
				Type.Literal("errors"),
				Type.Literal("summary"),
				Type.Literal("count", { description: "Return number of matching lines without loading them into context" }),
				Type.Literal("exists", { description: "Return whether any line matches" }),
				Type.Literal("llm"),
			],
			{
				description:
					"Deterministic mode (default lines; errors = stderr head/tail and stdout head/tail; count/exists = cheap deterministic answers), or llm to answer a question in the clean bounded ephemeral call (prefer passing question= instead)",
			},
		),
	),
	pattern: Type.Optional(
		Type.String({ description: "Regex or substring filter (prefilters lines in both deterministic and llm modes)" }),
	),
	regex: Type.Optional(
		Type.Boolean({
			description:
				"Regex match (hybrid: native RegExp for screened-safe patterns, linear-time Thompson NFA fallback for risky patterns, full-line testing with a shared wall-clock scan budget; falls back to literal substring with loud disclosure if invalid or unsupported, and returns partial results on budget expiry); false forces literal substring without a regex deadline",
		}),
	),
	stream: Type.Optional(
		Type.Union([Type.Literal("stdout"), Type.Literal("stderr"), Type.Literal("both")], {
			description: "Filter by output stream (default both)",
		}),
	),
	start_line: Type.Optional(Type.Integer({ minimum: 1, description: "First per-stream line number to include" })),
	end_line: Type.Optional(Type.Integer({ minimum: 1, description: "Last per-stream line number to include" })),
	around: Type.Optional(
		Type.Integer({ minimum: 0, description: "Context lines around each match; implies mode around when mode is omitted" }),
	),
	limit: Type.Optional(
		Type.Integer({
			minimum: 1,
			description: "Max lines to return, capped by maxQueryLines (rejected by count/exists)",
		}),
	),
	offset: Type.Optional(
		Type.Integer({
			minimum: 0,
			description: "Skip this many matched lines (ignored by summary; rejected by around/errors/llm/count/exists)",
		}),
	),
	question: Type.Optional(
		Type.String({
			description:
				"Ask about the stored output instead of loading lines into your context; runs one clean bounded call (configured ephemeral model, active by default; short system prompt + metadata header + selected lines + your question; supports pattern/stream prefilter) and returns only the answer. Implies mode llm.",
		}),
	),
});

const streamRangeOutputSchema = Type.Object({
	count: Type.Integer({ description: "Number of lines in this stream" }),
	ranges: Type.Array(Type.Array(Type.Integer()), {
		description:
			"Contiguous [start, end] global 1-based arrival position ranges (seq order, capped); query result labels [stream:line_no] are per-stream line numbers",
	}),
	omittedRanges: Type.Integer({ description: "Number of additional ranges omitted by the cap" }),
	firstLine: Type.Optional(Type.Integer({ description: "First global arrival position" })),
	lastLine: Type.Optional(Type.Integer({ description: "Last global arrival position" })),
});

/** Machine-readable query result for codemode scripts (Pi passes structuredContent instead of text). */
const queryOutputSchema = Type.Object({
	id: Type.String({ description: "Call ID" }),
	mode: Type.String({ description: "Query mode used (deterministic mode name or llm)" }),
	matched_line_nos: Type.Array(Type.Integer(), {
		description: "Per-stream line numbers of matched lines (deduped, capped at 200; empty in llm mode)",
	}),
	shown_line_nos: Type.Array(Type.Integer(), {
		description: "Per-stream line numbers of actually rendered lines (deduped, capped at 200; empty in llm mode)",
	}),
	matched: Type.Integer({ description: "Number of matched lines (lines provided in llm mode)" }),
	total: Type.Integer({ description: "Total stored lines" }),
	truncated: Type.Boolean({ description: "Whether matches, selected lines, or displayed lines were omitted" }),
	next_offset: Type.Optional(
		Type.Integer({ description: "Suggested offset for the next sequential (mode lines/head) spool-query call" }),
	),
	remaining: Type.Optional(
		Type.Integer({
			description: "Approximate number of matched lines after next_offset in sequential modes (lower bound when a pattern scan early-exits)",
		}),
	),
	next_start_line: Type.Optional(
		Type.Integer({ description: "Suggested start_line for the next single-stream sequential query (no pattern)" }),
	),
	next_end_line: Type.Optional(
		Type.Integer({ description: "Suggested end_line for the next `mode: lines` query (earlier lines before the first shown tail line)" }),
	),
	lineRanges: Type.Optional(
		Type.Object(
			{
				totalLines: Type.Integer({ description: "Total stored lines across both streams" }),
				positionBasis: Type.Optional(Type.Literal("global_arrival_position")),
				streams: Type.Object({ stdout: streamRangeOutputSchema, stderr: streamRangeOutputSchema }),
			},
			{
				description:
					"Global 1-based arrival position ranges per stream (seq order); query line labels [stream:line_no] use per-stream line numbers",
			},
		),
	),
	ephemeral: Type.Optional(Type.Boolean({ description: "True when answered by an ephemeral LLM call" })),
	answer: Type.Optional(Type.String({ description: "Ephemeral LLM answer text (llm mode only)" })),
	ephemeralBudget: Type.Optional(
		Type.Object(
			{
				contextWindow: Type.Optional(Type.Integer({ description: "Resolved ephemeral model context window in tokens" })),
				inputChars: Type.Integer({ description: "Config-capped, further bounded by context: candidate input char budget" }),
				inputLines: Type.Integer({ description: "Candidate input line cap" }),
				maxTokens: Type.Integer({ description: "Config-capped, further bounded by context: cumulative answer token cap" }),
				inputFraction: Type.Number({ description: "Configured input fraction of context (capped at 0.5)" }),
				outputFraction: Type.Number({ description: "Configured answer fraction of context (capped at 0.5)" }),
				charsPerToken: Type.Integer({ description: "Conservative chars-per-token estimate" }),
				boundedByContext: Type.Boolean({ description: "True when contextWindow capped input below config" }),
				flooredInputByReadability: Type.Optional(Type.Boolean({ description: "True when the 320-char input readability floor exceeded the capped input budget" })),
				flooredOutputByReadability: Type.Optional(Type.Boolean({ description: "True when the 256-token answer readability floor exceeded the fraction cap" })),
			},
			{ description: "Effective context-derived ephemeral budget (llm mode only)" },
		),
	),
	tokenLimitHit: Type.Optional(
		Type.Boolean({ description: "True when the ephemeral LLM stopped at its token limit (llm mode)" }),
	),
	count: Type.Optional(Type.Integer({ description: "Number of matching lines (count/exists modes)" })),
	exists: Type.Optional(Type.Boolean({ description: "Whether any line matches (count/exists modes)" })),
	regexFallback: Type.Optional(Type.Boolean({ description: "True when invalid or unsupported regex fell back to literal substring matching" })),
	budgetExceeded: Type.Optional(Type.Boolean({ description: "True when the regex scan budget expired and results are partial" })),
	matchedApproximate: Type.Optional(Type.Boolean({ description: "True when matched count is only a lower bound because the scan hit a cap or budget" })),
});

const listParameters = Type.Object({
	filter: Type.Optional(Type.String({ description: "Case-insensitive literal substring over purpose, command, or id" })),
	output_pattern: Type.Optional(
		Type.String({
			description:
				"Search stored stdout/stderr line text (not purpose/command); shows one bounded match snippet per call. Case-insensitive regex by default, or literal substring when output_regex is false (max 500 chars)",
		}),
	),
	output_regex: Type.Optional(
		Type.Boolean({
			description:
				"Regex match for output_pattern (default true; hybrid native RegExp / linear-time Thompson NFA over full lines with a shared wall-clock scan budget; invalid or unsupported regex falls back to literal substring with loud disclosure, and budget expiry returns partial results); false forces literal substring without a regex deadline",
		}),
	),
	session_id: Type.Optional(Type.String({ description: "Restrict to a Pi session id (ignored when current_session_only is true)" })),
	current_session_only: Type.Optional(
		Type.Boolean({ description: "Restrict to the current Pi session (takes precedence over session_id)" }),
	),
	since: Type.Optional(Type.String({ description: "ISO timestamp lower bound" })),
	until: Type.Optional(Type.String({ description: "ISO timestamp upper bound" })),
	ec_mismatch_only: Type.Optional(Type.Boolean({ description: "Only calls whose EC did not match expected_ec" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Max rows (default 50, max 200)" })),
});

/** Machine-readable list result for codemode scripts (Pi passes structuredContent instead of text). */
const listOutputSchema = Type.Object({
	rows: Type.Array(
		Type.Object({
			id: Type.String({ description: "Call ID" }),
			ec: Type.Union([Type.Integer(), Type.Null()], {
				description: "Actual exit code, or null if not recorded",
			}),
			expected_ec: Type.Union(
				[Type.Integer(), Type.Literal("any"), Type.Array(Type.Integer())],
				{ description: "Expected exit code(s): integer, \"any\", or an array of acceptable codes" },
			),
			purpose: Type.String({ description: "Call purpose (or command fallback), clipped to 100 chars" }),
			stdout_lines: Type.Integer({ description: "Number of stored stdout lines" }),
			stderr_lines: Type.Integer({ description: "Number of stored stderr lines" }),
			snippet: Type.Optional(
				Type.String({ description: "First bounded matching output line (when output_pattern is set)" }),
			),
			snippet_stream: Type.Optional(
				Type.String({ description: "Stream of the matching snippet (stdout or stderr)" }),
			),
			snippet_line_no: Type.Optional(
				Type.Integer({ description: "Per-stream line number of the matching snippet" }),
			),
		}),
		{ description: "Matching call rows in the same order as the bounded text output" },
	),
	count: Type.Integer({ description: "Number of returned rows" }),
	scannedCalls: Type.Integer({ description: "Number of calls scanned" }),
	scanCapped: Type.Optional(Type.Boolean({ description: "True when the output line scan hit its budget" })),
	scannedLines: Type.Optional(Type.Integer({ description: "Number of stored lines scanned for output_pattern" })),
	snippetErrors: Type.Optional(Type.Integer({ description: "Number of non-storage per-call snippet lookup failures" })),
	regexFallback: Type.Optional(Type.Boolean({ description: "True when invalid or unsupported regex fell back to literal substring matching" })),
	budgetExceeded: Type.Optional(Type.Boolean({ description: "True when the regex scan budget expired and results are partial" })),
	matchedApproximate: Type.Optional(Type.Boolean({ description: "True when matched count is only a lower bound because the scan hit a cap or budget" })),
});

const deleteParameters = Type.Object({
	confirm: Type.Boolean({ description: "Must be true to delete anything" }),
	id: Type.Optional(
		Type.String({ description: "Delete a single call id or unique prefix (ignores age; takes precedence over older_than_days and before)" }),
	),
	older_than_days: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, description: "Delete calls older than this many days (must be > 0; ignored when id is given)" }),
	),
	before: Type.Optional(
		Type.String({
			description: "Delete calls before this date/ISO timestamp or id prefix; date/time cutoffs without an explicit timezone are UTC (Z) (ignored when id is given)",
		}),
	),
	include_current: Type.Optional(Type.Boolean({ description: "Allow deleting current session's calls (default false)" })),
});

function deterministicQuery(
	db: ToolCallsDB,
	config: ToolCallsConfig,
	params: {
		id: string;
		mode?: string;
		pattern?: string;
		regex?: boolean;
		stream?: "stdout" | "stderr" | "both";
		start_line?: number;
		end_line?: number;
		around?: number;
		limit?: number;
		offset?: number;
	},
): {
	call: ReturnType<ToolCallsDB["getCall"]>;
	result: LineQueryResult;
	policy?: string;
	errorGroups?: ErrorGroups;
	errorMeta?: ErrorMeta;
	aroundMeta?: AroundMeta;
	summaryMeta?: SummaryMeta;
} | { error: string } {
	const call = db.getCall(params.id);
	if (!call) return { error: `Call not found: ${params.id}` };
	const maxLines = Math.max(1, Math.min(params.limit ?? config.maxQueryLines, config.maxQueryLines));
	const stream = params.stream;
	const mode = params.mode ?? "lines";

	if (params.start_line !== undefined && params.end_line !== undefined && params.start_line > params.end_line) {
		return { error: "start_line must be <= end_line" };
	}
	if (mode === "around") {
		if (params.start_line !== undefined || params.end_line !== undefined) {
			return { error: "start_line/end_line cannot be combined with mode \"around\"" };
		}
		if (params.offset !== undefined) {
			return { error: "offset cannot be combined with mode \"around\"" };
		}
	} else if (params.around !== undefined) {
		return { error: "around is only valid with mode \"around\"" };
	} else if (
		(mode === "head" || mode === "tail" || mode === "errors" || mode === "summary") &&
		(params.start_line !== undefined || params.end_line !== undefined)
	) {
		return { error: `start_line/end_line cannot be combined with mode "${mode}"` };
	}
	if (mode === "errors" && params.offset !== undefined) {
		return { error: "offset cannot be combined with mode \"errors\"" };
	}

	let result: LineQueryResult;
	let errorPolicy: string | undefined;
	let summaryPolicy: string | undefined;
	let errorGroups: ErrorGroups | undefined;
	let errorMeta: ErrorMeta | undefined;
	let aroundMeta: AroundMeta | undefined;
	let summaryMeta: SummaryMeta | undefined;

	if (mode === "tail") {
		result = db.getLines(call.id, {
			stream,
			pattern: params.pattern,
			regex: params.regex,
			tail: maxLines,
			offset: params.offset,
		});
	} else if (mode === "head") {
		result = db.getLines(call.id, {
			stream,
			pattern: params.pattern,
			regex: params.regex,
			limit: maxLines,
			offset: params.offset,
		});
	} else if (mode === "errors") {
		const all = db.getLines(call.id, { stream, pattern: params.pattern, regex: params.regex });
		const stderr = all.lines.filter((line) => line.stream === "stderr");
		const stdout = stream === "stderr" ? [] : all.lines.filter((line) => line.stream === "stdout");
		const stdoutHead = stdout.slice(0, ERROR_MODE_HEAD);
		const stdoutHeadIds = new Set(stdoutHead.map((line) => line.id));
		const stdoutTail = stdout.slice(-ERROR_MODE_TAIL).filter((line) => !stdoutHeadIds.has(line.id));
		const stdoutCandidates = [...stdoutHead, ...stdoutTail];
		// Reserve room for stdout head/tail (up to half the budget) so huge stderr never hides both ends.
		const stdoutReserve = Math.min(stdoutCandidates.length, Math.floor(maxLines / 2), ERROR_MODE_HEAD + ERROR_MODE_TAIL);
		const stderrCap = maxLines - stdoutReserve;
		const errHeadCount = Math.min(stderr.length, Math.floor(stderrCap / 2));
		const errTailCount = Math.min(stderr.length - errHeadCount, stderrCap - errHeadCount);
		const stderrHead = stderr.length <= stderrCap
			? stderr.slice(0, Math.ceil(stderr.length / 2))
			: stderr.slice(0, errHeadCount);
		const stderrTail = stderr.length <= stderrCap
			? stderr.slice(Math.ceil(stderr.length / 2))
			: stderr.slice(stderr.length - errTailCount);
		const collected = new Map<number, LineRecord>([...stderrHead, ...stderrTail].map((line) => [line.id, line]));
		const chosenStdoutHead: LineRecord[] = [];
		const chosenStdoutTail: LineRecord[] = [];
		for (const line of stdoutHead) {
			if (collected.size >= maxLines) break;
			collected.set(line.id, line);
			chosenStdoutHead.push(line);
		}
		for (const line of stdoutTail) {
			if (collected.size >= maxLines) break;
			collected.set(line.id, line);
			chosenStdoutTail.push(line);
		}
		const lines = [...collected.values()].sort((a, b) => a.seq - b.seq || a.id - b.id);
		const selectedIds = new Set(lines.map((line) => line.id));
		const stderrShown = [...stderrHead, ...stderrTail].filter((line) => selectedIds.has(line.id)).length;
		const stdoutShown = chosenStdoutHead.length + chosenStdoutTail.length;
		const caveats: string[] = [];
		if (stderr.length > stderrCap) {
			caveats.push(
				`stderr capped (first ${errHeadCount} and last ${errTailCount} of ${stderr.length} shown; middle omitted)`,
			);
		}
		if (stdoutCandidates.length > stdoutShown) {
			caveats.push("stdout head/tail partly omitted due to line cap");
		}
		const policyParts = [`${stderrShown} of ${stderr.length} stderr`];
		if (stream !== "stderr") policyParts.push(`${stdoutShown} of ${stdoutCandidates.length} stdout head/tail`);
		errorPolicy =
			`showing ${lines.length} lines (${policyParts.join("; ")}) of ${all.matched_count} matched (${all.total_lines} total)` +
			(caveats.length ? `; ${caveats.join("; ")}` : "") +
			(lines.length < all.matched_count ? "; truncated" : "");
		errorGroups = {
			headStderr: stderrHead.filter((line) => selectedIds.has(line.id)),
			tailStderr: stderrTail.filter((line) => selectedIds.has(line.id)),
			headStdout: chosenStdoutHead,
			tailStdout: chosenStdoutTail,
		};
		errorMeta = {
			stderrTotal: stderr.length,
			stdoutCandidatesTotal: stdoutCandidates.length,
			includeStdout: stream !== "stderr",
			stderrCap,
			errHeadCount,
			errTailCount,
			caveats,
		};
		result = {
			lines,
			matched_count: all.matched_count,
			total_lines: all.total_lines,
			truncated: lines.length < all.matched_count,
			...degradationFlags(all),
		};
	} else if (mode === "summary") {
		const all = db.getLines(call.id, { stream, pattern: params.pattern, regex: params.regex });
		const previewLimit = Math.min(maxLines, Math.max(config.previewLines * 2, 10));
		const charBudget = Math.min(config.llmInputChars, MAX_CONTEXT_LINE_CHARS);
		const window = selectLlmWindowDetailed(all, {
			llmInputLines: previewLimit,
			llmInputChars: charBudget,
		});
		const selected = window.lines;
		result = { ...all, lines: selected, truncated: selected.length < all.matched_count };
		const selectedNote = selected.length < all.matched_count ? "; truncated" : "";
		const clipNote = window.clipped ? `; line text clipped to ${charBudget} chars` : "";
		summaryPolicy =
			`showing ${selected.length} of ${all.matched_count} matched lines (${all.total_lines} total)` +
			`; summary selection: stderr/error-like lines prioritized plus stdout head/tail, ` +
			`bounded by ${previewLimit} lines / ${charBudget} chars${clipNote}${selectedNote}`;
		summaryMeta = { clipped: window.clipped, charBudget };
	} else if (mode === "around") {
		const context = Math.max(0, Math.min(params.around ?? 2, Math.floor(maxLines / 2)));
		// Fetch all lines of the call ONCE instead of one query per match.
		const all = db.getLines(call.id);
		const matcher = asMatcher(makePatternMatcher({ pattern: params.pattern, regex: params.regex }));
		const aroundFlags: DegradationFlags = degradationFlags({
			regexFallback: matcher?.regexFallback ?? detectedRegexFallback(params.pattern, params.regex),
			budgetExceeded: matcher?.budgetExceeded,
		});
		const matches: LineRecord[] = [];
		for (const line of all.lines) {
			if (stream !== undefined && stream !== "both" && line.stream !== stream) continue;
			if (matcher) {
				try {
					if (!matcher(line.text)) continue;
				} catch (err) {
					if (String(err).includes(REGEX_BUDGET_ERROR)) {
						aroundFlags.budgetExceeded = true;
						break;
					}
					throw err;
				}
			}
			matches.push(line);
		}
		const matchSlice = matches.slice(0, maxLines);
		const byStreamLine = new Map<string, LineRecord>();
		for (const line of all.lines) byStreamLine.set(`${line.stream}:${line.line_no}`, line);
		const collected = new Map<number, LineRecord>();
		for (const match of matchSlice) {
			for (let n = Math.max(1, match.line_no - context); n <= match.line_no + context; n++) {
				const line = byStreamLine.get(`${match.stream}:${n}`);
				if (!line) continue;
				if (collected.size >= maxLines) break;
				collected.set(line.id, line);
			}
			if (collected.size >= maxLines) break;
		}
		result = {
			lines: [...collected.values()].sort((a, b) => a.seq - b.seq || a.id - b.id),
			matched_count: matches.length,
			total_lines: all.total_lines,
			truncated: collected.size >= maxLines || matchSlice.length < matches.length,
			...aroundFlags,
		};
		aroundMeta = {
			matchedIds: new Set(matchSlice.map((match) => match.id)),
			matchedTotal: matches.length,
			matchedLineNos: matchSlice.map((match) => match.line_no),
		};
	} else {
		result = db.getLines(call.id, {
			stream,
			pattern: params.pattern,
			regex: params.regex,
			start_line: params.start_line,
			end_line: params.end_line,
			limit: maxLines,
			offset: params.offset,
		});
	}
	return {
		call,
		result,
		...(errorPolicy !== undefined || summaryPolicy !== undefined
			? { policy: errorPolicy ?? summaryPolicy }
			: {}),
		...(errorGroups !== undefined ? { errorGroups } : {}),
		...(errorMeta !== undefined ? { errorMeta } : {}),
		...(aroundMeta !== undefined ? { aroundMeta } : {}),
		...(summaryMeta !== undefined ? { summaryMeta } : {}),
	};
}

export default function (pi: ExtensionAPI) {
	// Every async tool execution uses the DB handle; hold shutdown until all drain.
	const registerSpoolTool = <TParams extends TSchema, TDetails = unknown>(
		def: ToolDefinition<TParams, TDetails>,
	): void => {
		pi.registerTool({ ...def, execute: withInFlightRun(def.execute) });
	};
	registerSpoolTool({
		name: "spool-execute",
		label: "spool-execute (stored output)",
		description:
			"Execute a shell command and store its stdout/stderr for later retrieval. Returns a call ID, exit code, output line and byte counts, and a short preview by default (last 2 lines, ≤256 chars). Choose `output_lines` according to what you need from the command; use `spool-query` with the ID for exact lines or `question=\"...\"` (clean bounded LLM), without rerunning. Honors Pi's Bash settings; `stdin_from` pipes stored output into this command.",
		promptSnippet:
			"Execute a shell command; choose output_lines: 0|N|'all' for exit status, tail or full output; short preview + call ID, full output in SQLite (spool-query); stdin_from: <id>|'last' to pipe stored output",
		promptGuidelines: [
			"Before executing a command, consider whether you need its output, its exit status, or both. If you need every result from a reasonably small command, request output_lines: \"all\" on the initial execution.",
			"When output size is unpredictable, use output_lines: 0 to inspect stored line and byte counts first, then spool-query for only what you need. Avoid piping through head, tail or wc merely to control context consumption, as this prevents Spool from capturing the original output.",
			"Omit `expected_ec` for ordinary commands (defaults to 0); use `[0,1]` or `\"any\"` when multiple exit codes are acceptable. Add a short `purpose` only when the command's intent is unclear or worth remembering.",
			"Use spool-query with the returned ID for exact lines (try mode errors first for failures) or follow the next: pointer on clipped sequential results; to get an answer from many/noisy lines without loading them into your context, pass question=\"...\" (clean bounded LLM call, same model by default); pass stdin_from with a call ID (or 'last') and optional stdin_stream to pipe stored output into grep/jq/awk/sort without rerunning.",
			"For multi-line scripts, use write to create a file and pass script_path (must resolve strictly inside cwd, <= 1 MiB); provide exactly one of command or script_path. Pass output_lines: N for the last N stored lines in arrival order.",
		],
		parameters: executeParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
			const ready = safeEnsureState("spool-execute", ctx.cwd);
			if (!ready.ok) return errorResult(FALLBACK_BOUNDER.boundContext(ready.error));
			const { config, db, bounder } = ready.state;
			if (params.timeout_ms !== undefined) {
				if (typeof params.timeout_ms !== "number" || !Number.isInteger(params.timeout_ms) || params.timeout_ms < 1) {
					return errorResult(bounder.boundContext("timeout_ms must be an integer >= 1"));
				}
				if (params.timeout_ms > MAX_TIMEOUT_MS) {
					return errorResult(bounder.boundContext(`timeout_ms must be <= ${MAX_TIMEOUT_MS}`));
				}
			}
			const hasCommand = params.command !== undefined;
			const hasScript = params.script_path !== undefined;
			if (hasCommand === hasScript) {
				return errorResult(bounder.boundContext("spool-execute requires exactly one of command or script_path"));
			}
			const expectedEc: ExpectedEc = params.expected_ec ?? 0;
			const id = generateCallId();
			let run: ExecuteRunResult | undefined;
			try {
				const runCwd = params.cwd ? resolve(ctx.cwd, params.cwd) : ctx.cwd;
				let resolvedScript: string | undefined;
				let realCwd: string | undefined;
				let realScript: string | undefined;
				if (hasScript) {
					resolvedScript = resolve(runCwd, params.script_path!);
					// Resolve symlinks on both sides FIRST so the size/readability checks apply to the
					// exact canonical inode/path we pass to the runner (no symlink-rebind gap).
					let canonicalCwd: string;
					let canonicalScript: string;
					try {
						canonicalCwd = realpathSync(runCwd);
						canonicalScript = realpathSync(resolvedScript);
					} catch (err) {
						return errorResult(
							bounder.boundContext(
								`script_path realpath failed: ${resolvedScript} (${err instanceof Error ? err.message : String(err)})`,
							),
							{ scriptPath: params.script_path, reason: "realpath_failed" },
						);
					}
					const cwdPrefix = canonicalCwd.endsWith(sep) ? canonicalCwd : `${canonicalCwd}${sep}`;
					// realCwd === "/" makes startsWith(cwdPrefix) vacuous, so reject it conservatively.
					if (canonicalCwd === sep || !canonicalScript.startsWith(cwdPrefix)) {
						return errorResult(
							bounder.boundContext(
								`script_path must resolve inside cwd (symlinks escaping cwd are rejected): ${resolvedScript} -> ${canonicalScript} outside ${canonicalCwd}`,
							),
							{ scriptPath: params.script_path, reason: "outside_cwd", realScript: canonicalScript, realCwd: canonicalCwd },
						);
					}
					let scriptStat;
					try {
						scriptStat = statSync(canonicalScript);
						if (!scriptStat.isFile()) throw new Error("not a regular file");
						if (scriptStat.size > MAX_SCRIPT_FILE_BYTES) {
							return errorResult(
								bounder.boundContext(
									`script_path exceeds 1 MiB (${MAX_SCRIPT_FILE_BYTES} bytes): ${resolvedScript} (${scriptStat.size} bytes)`,
								),
								{ scriptPath: params.script_path, reason: "too_large", sizeBytes: scriptStat.size, maxBytes: MAX_SCRIPT_FILE_BYTES },
							);
						}
						accessSync(canonicalScript, fsConstants.R_OK);
					} catch (err) {
						return errorResult(
							bounder.boundContext(
								`script_path not found or not readable: ${resolvedScript} (${err instanceof Error ? err.message : String(err)})`,
							),
							{ scriptPath: params.script_path, reason: "unreadable" },
						);
					}
					// Spawn the canonical realpaths so a symlink cannot be rebound between validation and spawn.
					realCwd = canonicalCwd;
					realScript = canonicalScript;
				}
				const commandText = hasScript ? `[script:${resolvedScript}]` : params.command!;
				const stdinStream = params.stdin_stream ?? "stdout";
				let stdinText: string | undefined;
				let stdinFromId: string | undefined;
				let stdinTruncated = false;
				let stdinSourceTruncated = false;
				const stdinNotes: string[] = [];
				if (params.stdin_from !== undefined) {
					let source;
					if (params.stdin_from === "last") {
						const latest = db.latestCompletedCall(sessionIdOf(ctx));
						if (!latest) {
							return errorResult(
								bounder.boundContext("stdin_from: 'last' has no completed call in the current session"),
								{ stdinFrom: "last", reason: "no_completed_calls" },
							);
						}
						source = latest;
					} else {
						try {
							source = db.getCall(params.stdin_from);
						} catch (err) {
							const message = err instanceof Error ? err.message : String(err);
							return errorResult(bounder.boundContext(`stdin_from failed: ${message}`), {
								stdinFrom: params.stdin_from,
								reason: message.includes("Ambiguous") ? "ambiguous" : "invalid_id",
							});
						}
						if (!source) {
							return errorResult(
								bounder.boundContext(`stdin_from call not found: ${params.stdin_from}`),
								{ stdinFrom: params.stdin_from, reason: "not_found" },
							);
						}
					}
					const sourceLines = db.getLines(source.id, { stream: stdinStream }).lines;
					const reconstructed = sourceLines.length > 0
						? `${sourceLines.map((line) => line.text).join("\n")}\n`
						: "";
					const clipped = clipStdinUtf8(reconstructed, MAX_STDIN_BYTES);
					stdinText = clipped.text;
					stdinFromId = source.id;
					stdinTruncated = clipped.truncated;
					stdinSourceTruncated = source.truncated === 1;
					stdinNotes.push(
						"Note: stdin reconstructed from sanitized stored lines (ANSI stripped; NUL and invalid UTF-8 escaped during capture).",
					);
					if (stdinTruncated) {
						stdinNotes.push("Note: stdin input capped at 5 MiB; remaining lines omitted.");
					}
					if (stdinSourceTruncated) {
						stdinNotes.push("Note: stdin source capture was capped; input may be incomplete.");
					}
				}
				const settings = (ctx as ExtensionContext & {
					getSettings?: () => { shellPath?: string; shellCommandPrefix?: string };
				}).getSettings?.();
				run = await runCommand({
					db,
					id,
					command: commandText,
					shellConfig: resolveShellConfig(settings?.shellPath, settings?.shellCommandPrefix),
					...(realScript !== undefined ? { scriptPath: realScript } : {}),
					...(stdinText !== undefined ? { stdinText } : {}),
					cwd: realCwd ?? runCwd,
					piSessionId: sessionIdOf(ctx),
					expectedEc,
					purpose: params.purpose ??
						(stdinFromId !== undefined
							? truncate(`stdin from ${stdinFromId}: ${commandText}`, 120)
							: hasScript
								? truncate(`script: ${params.script_path}`, MAX_SCRIPT_PURPOSE_CHARS)
								: truncate(commandText, 120)),
					timeoutMs: Math.min(params.timeout_ms ?? config.timeoutMs, MAX_TIMEOUT_MS),
					maxBytesPerStream: config.maxBytesPerStream,
					maxLinesPerStream: config.maxLinesPerStream,
					env: process.env,
					signal,
				});
				const dbError: unknown = run.dbError;
				const dbErrorMessage = dbError !== undefined
					? (dbError instanceof Error ? dbError.message : String(dbError))
					: undefined;
				if (dbErrorMessage !== undefined) {
					if (isStorageError(new Error(dbErrorMessage))) {
						return storageErrorResponse({
							db,
							bounder,
							dbErrorMessage,
							commandRan: true,
							run,
							...(run.streamError ? { streamError: run.streamError } : {}),
						});
					}
					// Non-storage dbError (e.g. appendLines validation): no disk/permissions advice
					// or doctor ring, but still isError, bounded, and honest that the command ran.
					return errorResult(
						bounder.boundContext(
							`id: ${run.id}  ec: ${run.actualEc ?? "?"} (expected ${formatExpectedEc(run.expectedEc)})\n` +
							`Note: dbError: ${dbErrorMessage}\n` +
							`The command ran; do NOT re-run side-effecting commands just to recover output.`,
						),
						{ dbError: dbErrorMessage },
					);
				}
				const outputLines = params.output_lines;
				const totalLines = run.stdoutLines + run.stderrLines;
				const lineRanges: StreamRangeSummary = db.getStreamRanges(id);
				const parts = [
					`id: ${run.id}`,
					`ec: ${run.actualEc ?? "?"} (expected ${formatExpectedEc(run.expectedEc)}) ${run.matched ? "OK" : "MISMATCH"}`,
					`${formatRangeSummary(lineRanges)}; bytes: stdout ${run.stdoutBytes}, stderr ${run.stderrBytes}`,
					`duration: ${run.durationMs}ms${run.truncated ? "; truncated" : ""}${run.killed ? "; killed" : ""}${run.timedOut ? "; timed out" : ""}`,
				];
				const stderrSample = db.getLines(id, { stream: "stderr", limit: 50 }).lines
					.map((line) => line.text)
					.join("\n");
				const notes = [...executeNotes(run, commandText, stderrSample), ...stdinNotes];
				let inlineOutput = false;
				let outputLinesMeta: { outputLines: number; outputLinesLimited: boolean } | undefined;
				let allNoteIndex = -1;
				let allHintIndex = -1;
				let allBodyClipped = false;
				let pointer: string | undefined;
				if (outputLines === "all") {
					const allBody = bounder.boundFormattedLinesDetailed(db.getLines(id).lines);
					allBodyClipped = allBody.clipped;
					allNoteIndex = parts.push(inlineNote(run.id, run.truncated, allBodyClipped)) - 1;
					if (allBody.text) parts.push(allBody.text);
					allHintIndex = parts.push("") - 1;
				} else if (outputLines !== undefined) {
					const tailN = Math.floor(outputLines);
					const hint = needsFullMenu(Math.min(tailN, totalLines), totalLines, run.truncated)
						? stubHint(run.id)
						: compactHint(run.id);
					const tailLines = tailN > 0 ? db.getLines(id, { tail: tailN }).lines : [];
					const provisionalClause = `showing last ${tailLines.length} of ${totalLines} lines (output_lines=${tailN}); ${sqliteCopyLabel(run.truncated)}`;
					const provisionalPointer = totalLines > 0
						? `next: spool-query id ${run.id} mode=errors, or start_line=1`
						: "";
					const headerEstimate = [
						...parts,
						provisionalClause,
						provisionalPointer,
						hint,
						...notes,
					].filter(Boolean).join("\n");
					const bodyBudget = bounder.bodyBudgetFor(headerEstimate, hint);
					const rendered = tailLines.length > 0
						? renderBudgetedBody(
								[{ label: "tail", lines: tailLines, budget: bodyBudget, keepTail: true }],
								bodyBudget,
								bounder,
							)
						: { body: "", shown: [], lineClipped: false, omitted: 0, groups: [] };
					const shown = rendered.shown.length;
					const clause =
						`showing last ${shown} of ${totalLines} lines (output_lines=${tailN}); ${sqliteCopyLabel(run.truncated)}` +
						(rendered.lineClipped ? "; line text clipped" : "") +
						(rendered.omitted > 0 ? "; display clipped" : "");
					parts.push(clause);
					if (rendered.body) parts.push(rendered.body);
					if (shown < totalLines) {
						pointer = tailN === 0
							? `next: spool-query id ${run.id} mode=errors, or start_line=1`
							: earlierLinesPointer(run.id, rendered.shown, tailN);
						parts.push(pointer);
					}
					parts.push(hint);
					outputLinesMeta = { outputLines: shown, outputLinesLimited: shown < totalLines };
				} else {
					// Default: a short tail keeps filler out of main context; stored output stays in SQLite.
					const hint = tailHint(run.id, run.truncated);
					const tailLines = db.getLines(id, { tail: DEFAULT_TAIL_LINES }).lines;
					const rendered = renderDefaultTail(tailLines, bounder, DEFAULT_TAIL_CHARS);
					const shown = rendered.shown.length;
					parts.push(
						`showing last ${shown} of ${totalLines} lines (default tail); ${sqliteCopyLabel(run.truncated)}` +
						(rendered.textClipped ? "; tail text clipped to 256 chars" : ""),
					);
					if (rendered.body) parts.push(rendered.body);
					if (shown < totalLines) {
						pointer = earlierLinesPointer(run.id, rendered.shown, DEFAULT_TAIL_LINES);
						parts.push(pointer);
					}
					parts.push(hint);
					outputLinesMeta = { outputLines: shown, outputLinesLimited: shown < totalLines };
				}
				parts.push(...notes);
				let finalText = parts.filter(Boolean).join("\n");
				// Bound the FINAL assembled text so no suffix can bypass the cap.
				// When close to the cap, drop earlier *whole lines* so the next: pointer and all
				// trailing required disclosures survive without gluing onto a clipped line.
				const boundedFinal = bounder.boundContextDetailed(finalText);
				if (outputLines === "all") {
					const assemble = (): string => parts.filter(Boolean).join("\n");
					let clipped = allBodyClipped || boundedFinal.clipped;
					inlineOutput = !clipped && !run.truncated;
					parts[allNoteIndex] = inlineNote(run.id, run.truncated, clipped);
					parts[allHintIndex] = inlineHint(run.truncated, clipped);
					finalText = assemble();
					let boundedAll = bounder.boundContextDetailed(finalText);
					if (boundedAll.clipped && !clipped) {
						// Adding the hint/notes pushed the assembled result past the cap.
						clipped = true;
						inlineOutput = false;
						parts[allNoteIndex] = inlineNote(run.id, run.truncated, true);
						parts[allHintIndex] = inlineHint(run.truncated, true);
						finalText = assemble();
						boundedAll = bounder.boundContextDetailed(finalText);
					}
					const requiredDisclosures = requiredDisclosureLines(finalText);
					const disclosuresSurvived = requiredDisclosures.every((line) => boundedAll.text.includes(line));
					const boundedText = boundedFinal.clipped || boundedAll.clipped || !disclosuresSurvived
						? shrinkStubForDisclosures({
								text: finalText,
								id: run.id,
								tailN: 0,
								bounder,
								emitPointer: false,
							})
						: boundedAll.text;
					const shown = countRenderedLines(boundedText);
					outputLinesMeta = { outputLines: shown, outputLinesLimited: shown < totalLines };
					finalText = boundedText;
				} else if (boundedFinal.clipped) {
					const requiredDisclosures = requiredDisclosureLines(finalText);
					const pointerSurvived = pointer === undefined || boundedFinal.text.includes(pointer);
					const disclosuresSurvived = requiredDisclosures.every((line) => boundedFinal.text.includes(line));
					finalText = pointerSurvived && disclosuresSurvived
						? boundedFinal.text
						: shrinkStubForDisclosures({
								text: finalText,
								id: run.id,
								tailN: outputLines === undefined ? DEFAULT_TAIL_LINES : Math.floor(outputLines),
								pointer,
								bounder,
							});
				} else {
					finalText = boundedFinal.text;
				}
				if (outputLinesMeta) {
					const delivered = outputLines === "all"
						? outputLinesMeta.outputLines
						: countRenderedLines(finalText);
					outputLinesMeta = { outputLines: delivered, outputLinesLimited: delivered < totalLines };
				}
				const details = {
					id: run.id,
					actualEc: run.actualEc,
					expectedEc: run.expectedEc,
					matched: run.matched,
					stdoutLines: run.stdoutLines,
					stderrLines: run.stderrLines,
					stdoutBytes: run.stdoutBytes,
					stderrBytes: run.stderrBytes,
					lineRanges,
					truncated: run.truncated,
					killed: run.killed,
					timedOut: run.timedOut,
					inline: inlineOutput,
					...(outputLinesMeta
						? { outputLines: outputLinesMeta.outputLines, outputLinesLimited: outputLinesMeta.outputLinesLimited }
						: {}),
					...(run.binaryDetected ? { binaryDetected: true } : {}),
					...(run.ansiStripped ? { ansiStripped: true } : {}),
					...(run.streamError ? { streamError: run.streamError } : {}),
					...(stdinFromId !== undefined
						? {
								stdinFrom: stdinFromId,
								stdinStream,
								...(stdinTruncated ? { stdinTruncated: true } : {}),
								...(stdinSourceTruncated ? { stdinSourceTruncated: true } : {}),
							}
						: {}),
				};
				return textResult(finalText, details);
			} catch (err) {
				const message = storageErrorMessage(err);
				if (isStorageError(err)) {
					return storageErrorResponse({
						db,
						bounder,
						dbErrorMessage: message,
						commandRan: run !== undefined,
						run,
						...(run?.streamError ? { streamError: run.streamError } : {}),
					});
				}
				return errorResult(bounder.boundContext(`spool-execute failed: ${message}`));
			}
		},
	});

	registerSpoolTool({
		name: "spool-query",
		label: "spool-query (stored output)",
		description:
			"Inspect stored output by call ID: deterministic modes (lines, errors, head, tail, around, summary, count, exists) for exact text/counts/slices, or question=\"...\" (mode llm; optionally with pattern/stream) for an answer from many/noisy lines without loading them into your context. question= runs the configured ephemeral model (active model by default) in a clean bounded context — short fixed system prompt, small metadata header (call id, command, purpose, selection policy), selected lines, and your question — returning only the bounded answer. LLM input/answer are capped to configurable fractions (default 40% / 25%, hard cap 50%) of its context window; the effective budget is disclosed.",
		promptSnippet: "Inspect stored command output by ID: exact line filters, count/exists, or question=\"...\" for a clean bounded LLM answer",
		promptGuidelines: [
			"Use spool-query with an ID from spool-execute or spool-list to inspect stored output without loading full command output into context; use mode count or exists with pattern/stream for cheap deterministic answers without loading matching lines.",
			"Use deterministic modes (lines, errors, head, tail, around, summary, count, exists) when you need exact text to quote, edit, or verify, exact counts/line numbers, or a specific range; pass pattern/stream to prefilter and around=<N> to imply mode around.",
			"Use question=\"...\" (or mode llm; optionally with pattern/stream) when you need an answer about many or noisy lines rather than the lines themselves — summarize failures, find the first root cause, extract values, or triage output before deciding next steps. If you'd otherwise pull more than ~50 lines into context just to read them, ask question= instead. It runs a clean bounded call with the configured ephemeral model (your active model by default: short fixed system prompt, small metadata header with call id, command, purpose, and selection policy, selected lines, and your question) and returns only the bounded answer to yours.",
		],
		parameters: queryParameters,
		outputSchema: queryOutputSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
			const ready = safeEnsureState("spool-query", ctx.cwd);
			if (!ready.ok) return errorResult(FALLBACK_BOUNDER.boundContext(ready.error));
			const { config, db, bounder } = ready.state;
			const hasQuestion = Boolean(params.question?.trim());
			// Passing around=<N> implies mode around, just as question implies mode llm.
			const effectiveMode = params.mode ?? (params.around !== undefined && !hasQuestion ? "around" : undefined);
			const countQueryMode = effectiveMode === "count" || effectiveMode === "exists" ? effectiveMode : undefined;
			if (countQueryMode) {
				const conflictKeys = (["limit", "offset", "around", "question"] as const).filter((key) =>
					key === "question" ? hasQuestion : params[key] !== undefined,
				);
				if (conflictKeys.length > 0) {
					return errorResult(
						bounder.boundContext(
							`${countQueryMode} mode does not support ${conflictKeys.join(", ")}; ` +
								`use stream, pattern, regex, start_line, or end_line to filter`,
						),
					);
				}
				if (params.start_line !== undefined && params.end_line !== undefined && params.start_line > params.end_line) {
					return errorResult(bounder.boundContext("start_line must be <= end_line"));
				}
			}
			if (hasQuestion && params.mode !== undefined && params.mode !== "llm") {
				return errorResult(
					bounder.boundContext(
						`question cannot be combined with deterministic mode "${params.mode}"; use mode "llm" or omit mode`,
					),
				);
			}
			const isLlm = params.mode === "llm" || hasQuestion;
			if (isLlm) {
				const sliceKeys = (["start_line", "end_line", "limit", "offset", "around"] as const).filter(
					(key) => params[key] !== undefined,
				);
				if (sliceKeys.length > 0) {
					return errorResult(
						bounder.boundContext(
							`llm mode does not support ${sliceKeys.join(", ")}; use a deterministic mode for line slices, ` +
								`or pattern/stream to prefilter the LLM input`,
						),
					);
				}
			}
			try {
				if (countQueryMode) {
					const resolved = db.getCall(params.id);
					if (!resolved) return errorResult(bounder.boundContext(`Call not found: ${params.id}`));
					const result = db.getLines(resolved.id, {
						stream: params.stream,
						pattern: params.pattern,
						regex: params.regex,
						start_line: params.start_line,
						end_line: params.end_line,
						count_only: true,
					});
					const flags = degradationFlags(result);
					const matchedApproximate = Boolean(result.scanCapped || result.budgetExceeded || result.earlyExit);
					const notes = `${degradationNote(flags)}${matchedApproximate ? "; matched count approximate" : ""}`;
					const n = result.matched_count;
					const summaryLine = countQueryMode === "count"
						? `count: ${n} matching lines (of ${result.total_lines} stored)`
						: `exists: ${n > 0} (${n} matching lines)`;
					const header = `id: ${resolved.id}  ec: ${resolved.actual_ec ?? "?"} (expected ${formatExpectedEc(expectedEcFromSpec(resolved.expected_ec_spec))})`;
					const payload = {
						id: resolved.id,
						mode: countQueryMode,
						matched_line_nos: [],
						shown_line_nos: [],
						matched: n,
						total: result.total_lines,
						truncated: false,
						count: n,
						exists: n > 0,
						...flags,
						...(matchedApproximate ? { matchedApproximate: true } : {}),
					};
					return textResult(
						bounder.boundContext(`${header}\n${summaryLine}${notes}`),
						payload,
						{ ...payload },
					);
				}
				if (isLlm) {
					const resolved = db.getCall(params.id);
					if (!resolved) return errorResult(bounder.boundContext(`Call not found: ${params.id}`));
					const question = params.question?.trim() || "Summarize the important output and any errors.";
					const queryCtx: QueryLlmContext = {
						model: ctx.model,
						modelRegistry: ctx.modelRegistry as unknown as ModelRegistryLike,
						appendUsage: (record) =>
							pi.appendUsage(record as Parameters<ExtensionAPI["appendUsage"]>[0]),
					};
					const answer = await queryLlm(queryCtx, db, {
						call: resolved,
						question,
						pattern: params.pattern,
						regex: params.regex,
						stream: params.stream,
						config,
						signal: signal ?? ctx.signal,
					});
					const llmFlags = degradationFlags(answer);
					const tokenLimitDisclosure =
						answer.tokenLimitHit && !`${answer.selectionNote}\n${answer.text}`.includes("; stopped at token limit")
							? "; stopped at token limit"
							: "";
					const llmNotes = `${degradationNote(llmFlags)}${tokenLimitDisclosure}`;
					const tokenLimitFlag = answer.tokenLimitHit ? { tokenLimitHit: true } : {};
					const lineRanges = db.getStreamRanges(resolved.id);
					return textResult(
						bounder.boundContext(
							[
								`id: ${resolved.id}  ec: ${resolved.actual_ec ?? "?"} (expected ${formatExpectedEc(expectedEcFromSpec(resolved.expected_ec_spec))})  model: ${answer.model}  lines_provided: ${answer.linesProvided} (ephemeral; main context unchanged)${llmNotes}`,
								answer.selectionNote,
								answer.text || "(empty answer)",
							].join("\n"),
						),
						{
							id: resolved.id,
							model: answer.model,
							linesProvided: answer.linesProvided,
							selectionNote: answer.selectionNote,
							lineRanges,
							ephemeral: true,
							...llmFlags,
							...tokenLimitFlag,
							...(answer.budget ? { ephemeralBudget: answer.budget } : {}),
						},
						{
							id: resolved.id,
							mode: "llm",
							matched_line_nos: [],
							shown_line_nos: [],
							matched: answer.linesProvided,
							total: resolved.stdout_lines + resolved.stderr_lines,
							truncated: answer.linesProvided < resolved.stdout_lines + resolved.stderr_lines,
							lineRanges,
							ephemeral: true,
							answer: answer.text,
							...llmFlags,
							...tokenLimitFlag,
							...(answer.budget ? { ephemeralBudget: answer.budget } : {}),
						},
					);
				}

				const out = deterministicQuery(db, config, { ...params, mode: effectiveMode });
				if ("error" in out) return errorResult(bounder.boundContext(out.error));
				const { call, result } = out;
				if (!call) return errorResult(bounder.boundContext(`Call not found: ${params.id}`));
				const mode = effectiveMode ?? "lines";
				let needsMenu = Boolean(
					result.truncated ||
						result.lines.length < result.matched_count ||
						result.lines.length < result.total_lines ||
						result.scanCapped ||
						result.budgetExceeded ||
						result.earlyExit,
				);
				let hint = needsMenu ? fullQueryHint(call.id) : shortQueryHint(call.id);
				const lineRanges = db.getStreamRanges(call.id);
				const singleStreamSelection =
					params.stream === "stdout" ||
					params.stream === "stderr" ||
					lineRanges.streams.stdout.count === 0 ||
					lineRanges.streams.stderr.count === 0;
				const expectedEcText = formatExpectedEc(expectedEcFromSpec(call.expected_ec_spec));
				const headerId = `id: ${call.id}  ec: ${call.actual_ec ?? "?"} (expected ${expectedEcText})  ${formatRangeSummary(lineRanges)}`;
				const approximateCount = Boolean(result.scanCapped || result.budgetExceeded || result.earlyExit);
				const basePolicy = out.policy ??
					`showing ${result.lines.length} of ${result.matched_count} matched lines (${result.total_lines} total)` +
					`${result.truncated ? "; truncated" : ""}${approximateCount ? "; matched count approximate" : ""}`;
				const headerWith = (policy: string) => [headerId, policy].join("\n");
				const renderFor = (policy: string) => {
					const bodyBudget = bounder.bodyBudgetFor(headerWith(policy), hint);
					return renderBudgetedBody(bodyGroupsForMode(mode, result, out.errorGroups, bodyBudget), bodyBudget, bounder);
				};
				let rendered = renderFor(basePolicy);
				if (!needsMenu && rendered.omitted > 0) {
					needsMenu = true;
					hint = fullQueryHint(call.id);
					rendered = renderFor(basePolicy);
				}
				let selectionLine = displaySelectionLine({
					basePolicy,
					mode,
					result,
					rendered,
					errorMeta: out.errorMeta,
					aroundMeta: out.aroundMeta,
					summaryMeta: out.summaryMeta,
				});
				let paging = computePaging(params, mode, result, rendered, singleStreamSelection);
				let finalPolicy = `${selectionLine}${paging?.clause ?? ""}`;
				// Re-render against the actual final header length if the disclosure or next: pointer grew.
				for (let i = 0; i < 3 && headerWith(finalPolicy).length > headerWith(basePolicy).length; i++) {
					const prevPolicy = finalPolicy;
					rendered = renderFor(finalPolicy);
					selectionLine = displaySelectionLine({
						basePolicy,
						mode,
						result,
						rendered,
						errorMeta: out.errorMeta,
						aroundMeta: out.aroundMeta,
						summaryMeta: out.summaryMeta,
					});
					paging = computePaging(params, mode, result, rendered, singleStreamSelection);
					finalPolicy = `${selectionLine}${paging?.clause ?? ""}`;
					if (finalPolicy === prevPolicy) break;
				}
				const displayClipped = rendered.omitted > 0 || rendered.lineClipped;
				const truncated = Boolean(
					result.truncated || rendered.omitted > 0 || rendered.shown.length < result.lines.length,
				);
				const pagingFields = paging
					? {
							...(paging.next_offset !== undefined ? { next_offset: paging.next_offset } : {}),
							...(paging.remaining !== undefined ? { remaining: paging.remaining } : {}),
							...(paging.next_start_line !== undefined ? { next_start_line: paging.next_start_line } : {}),
							...(paging.next_end_line !== undefined ? { next_end_line: paging.next_end_line } : {}),
						}
					: {};
				const matchedLineNos = dedupeLineNos(
					out.aroundMeta
						? out.aroundMeta.matchedLineNos
						: result.lines.map((line) => line.line_no),
				);
				const resultFlags = degradationFlags(result);
				const matchedApproximate = Boolean(result.scanCapped || result.budgetExceeded || result.earlyExit);
				const approximateFlag = matchedApproximate ? { matchedApproximate: true } : {};
				return textResult(
					bounder.boundContext([headerWith(finalPolicy), hint, rendered.body].filter(Boolean).join("\n")),
					{
						id: call.id,
						mode,
						showing: rendered.shown.length,
						matched: result.matched_count,
						total: result.total_lines,
						truncated,
						displayClipped,
						lineRanges,
						...pagingFields,
						...resultFlags,
						...approximateFlag,
					},
					{
						id: call.id,
						mode,
						matched_line_nos: matchedLineNos,
						shown_line_nos: dedupeLineNos(rendered.shown.map((line) => line.line_no)),
						matched: result.matched_count,
						total: result.total_lines,
						truncated,
						lineRanges,
						...pagingFields,
						...resultFlags,
						...approximateFlag,
					},
				);
			} catch (err) {
				if (isStorageError(err)) return readStorageFailureResponse("spool-query", err, db, bounder);
				return errorResult(bounder.boundContext(`spool-query failed: ${storageErrorMessage(err)}`));
			}
		},
	});

	registerSpoolTool({
		name: "spool-list",
		label: "spool-list (stored calls)",
		description:
			"Find stored call IDs by purpose, command, date, session, or exit-code mismatch; pass output_pattern to search stored output text and get a matching snippet per call. Returns typed structuredContent (outputSchema) for codemode scripts.",
		promptSnippet:
			"Find call IDs by purpose/command/date/session/EC, or search stored output text with output_pattern; returns typed structuredContent for codemode scripts",
		promptGuidelines: [
			"Use spool-list to recover a call ID when you need to query earlier command output with spool-query.",
			"Pass output_pattern (with optional output_regex) to spool-list to search stored stdout/stderr line text — not purpose/command — and get a bounded matching snippet per call; this turns the DB into a searchable memory.",
			"Codemode scripts can consume spool-list's typed structuredContent (outputSchema): rows with id, ec, expected_ec, purpose, stdout_lines, stderr_lines, and optional snippet/snippet_stream/snippet_line_no, plus count, scannedCalls, scanCapped, scannedLines, snippetErrors (when non-storage snippet lookups fail), and degradation flags, instead of parsing the bounded text.",
		],
		parameters: listParameters,
		outputSchema: listOutputSchema,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const ready = safeEnsureState("spool-list", ctx.cwd);
			if (!ready.ok) return errorResult(FALLBACK_BOUNDER.boundContext(ready.error));
			const { db, bounder } = ready.state;
			const outputPattern = params.output_pattern?.trim() || undefined;
			const hasOutputPattern = outputPattern !== undefined;
			if (outputPattern !== undefined && outputPattern.length > MAX_PATTERN_CHARS) {
				return errorResult(bounder.boundContext(`output_pattern exceeds ${MAX_PATTERN_CHARS} characters`));
			}
			try {
				const limit = Math.min(Math.max(1, params.limit ?? 50), 200);
				// One deadline shared by the output scan and all snippet lookups in this list call.
				const regexBudget = createRegexBudget(LIST_REGEX_SCAN_BUDGET_MS);
				const opts = {
					filter: params.filter,
					session_id: params.current_session_only ? sessionIdOf(ctx) : params.session_id,
					since: params.since,
					until: params.until,
					ec_mismatch_only: params.ec_mismatch_only,
					limit,
				};
				const matchResult = hasOutputPattern
					? db.listCallsWithMatches({
							...opts,
							output_pattern: outputPattern,
							output_regex: params.output_regex,
							regex_budget: regexBudget,
						})
					: undefined;
				const calls = matchResult ? matchResult.calls : db.listCalls(opts);
				const withOutput = matchResult !== undefined;
				const listFlags: DegradationFlags = degradationFlags({
					regexFallback: matchResult?.regexFallback ?? detectedRegexFallback(outputPattern, params.output_regex),
					budgetExceeded: matchResult?.budgetExceeded,
				});
				let snippetBudgetExceeded = false;
				let snippetErrors = 0;
				const rows: string[] = [];
				const structuredRows: Array<{
					id: string;
					ec: number | null;
					expected_ec: ExpectedEc;
					purpose: string;
					stdout_lines: number;
					stderr_lines: number;
					snippet?: string;
					snippet_stream?: string;
					snippet_line_no?: number;
				}> = [];
				for (const call of calls) {
					const purpose = truncate(call.purpose || call.command, 100);
					const expectedEc = expectedEcFromSpec(call.expected_ec_spec);
					const structuredRow: (typeof structuredRows)[number] = {
						id: call.id,
						ec: call.actual_ec ?? null,
						expected_ec: expectedEc,
						purpose,
						stdout_lines: call.stdout_lines,
						stderr_lines: call.stderr_lines,
					};
					let row = [
						call.id,
						`${call.actual_ec ?? "?"} (exp ${formatExpectedEc(expectedEc)})`,
						`${call.stdout_lines}/${call.stderr_lines}`,
						purpose,
					].join(" | ");
					if (withOutput) {
						// Bounded per-call stream: stop at the first match instead of scanning all lines.
						const snippetFlags: DegradationFlags = {};
						let rawFirst: unknown;
						try {
							rawFirst = db.findFirstMatch(
								call.id,
								{
									pattern: outputPattern,
									regex: params.output_regex,
								},
								regexBudget,
								snippetFlags,
							);
						} catch (err) {
							// Storage errors still STOP and reach the doctor ring; other per-call
							// snippet errors must not discard the already collected rows.
							if (isStorageError(err)) throw err;
							snippetErrors++;
							rawFirst = undefined;
						}
						const first = isLineRecord(rawFirst) ? rawFirst : (rawFirst as { line?: LineRecord } | undefined)?.line;
						if (snippetFlags.regexFallback) listFlags.regexFallback = true;
						if (snippetFlags.budgetExceeded) {
							listFlags.budgetExceeded = true;
							snippetBudgetExceeded = true;
						}
						if (first) {
							const snippet = truncate(first.text.replace(/[\r\n]+/g, " "), MAX_LIST_MATCH_SNIPPET_CHARS);
							structuredRow.snippet = snippet;
							structuredRow.snippet_stream = first.stream;
							structuredRow.snippet_line_no = first.line_no;
							row += ` | match [${first.stream}:${first.line_no}] ${snippet}`;
						}
					}
					rows.push(row);
					structuredRows.push(structuredRow);
				}
				const scannedCalls = matchResult ? matchResult.scannedCalls : calls.length;
				const matchedApproximate = Boolean(matchResult?.scanCapped || matchResult?.budgetExceeded);
				const header =
					`id | ec | lines (out/err) | purpose [scanned ${scannedCalls} calls]` +
					`${matchResult?.scanCapped ? " [scan capped]" : ""}${degradationNote(listFlags)}` +
					`${matchedApproximate ? "; matched count approximate" : ""}` +
					`${snippetBudgetExceeded ? "; partial snippets" : ""}` +
					`${snippetErrors > 0 ? `; ${snippetErrors} snippet lookup(s) failed` : ""}`;
				const meta = {
					count: calls.length,
					scannedCalls,
					...(snippetErrors > 0 ? { snippetErrors } : {}),
					...(matchResult
						? {
								scanCapped: matchResult.scanCapped,
								scannedLines: matchResult.scannedLines,
							}
						: {}),
					...listFlags,
					...(matchedApproximate ? { matchedApproximate: true } : {}),
				};
				return textResult(bounder.boundContext([header, ...rows].join("\n")), meta, {
					rows: structuredRows,
					...meta,
				});
			} catch (err) {
				if (isStorageError(err)) return readStorageFailureResponse("spool-list", err, db, bounder);
				return errorResult(bounder.boundContext(`spool-list failed: ${storageErrorMessage(err)}`));
			}
		},
	});

	registerSpoolTool({
		name: "spool-delete",
		label: "spool-delete (stored calls)",
		description:
			"Guarded maintenance: delete stored calls by ID, age, or cutoff. Requires confirm: true; current session is protected unless include_current: true.",
		promptSnippet: "Guarded deletion of stored calls (confirm: true, current session protected)",
		promptGuidelines: [
			"Use spool-delete only for explicit cleanup; always pass confirm: true and avoid include_current unless the user asks to delete current-session calls.",
		],
		parameters: deleteParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const ready = safeEnsureState("spool-delete", ctx.cwd);
			if (!ready.ok) return errorResult(FALLBACK_BOUNDER.boundContext(ready.error));
			const { config, db, bounder } = ready.state;
			if (!config.deleteEnabled) return errorResult(bounder.boundContext("spool-delete is disabled by configuration"));
			if (params.confirm !== true) return errorResult(bounder.boundContext("spool-delete requires confirm: true"));
			// Blank IDs must never reach db.deleteCalls: an empty string resolves as a prefix
			// of every ID and would bypass age/cutoff selectors.
			if (params.id?.trim() === "") {
				return errorResult(bounder.boundContext("spool-delete id must not be blank"), { reason: "blank_id" });
			}
			if (!params.id && params.older_than_days === undefined && !params.before) {
				return errorResult(bounder.boundContext("spool-delete requires one of id, older_than_days, or before"));
			}
			// Match /spool prune: 0 or negative days must not silently mean "delete everything".
			if (
				!params.id &&
				params.older_than_days !== undefined &&
				(!Number.isFinite(params.older_than_days) || params.older_than_days <= 0)
			) {
				return errorResult(
					bounder.boundContext("spool-delete older_than_days must be > 0; use before for an explicit cutoff"),
					{ reason: "invalid_older_than_days" },
				);
			}
			try {
				const result = db.deleteCalls({
					confirm: true,
					id: params.id,
					older_than_days: params.older_than_days,
					before: params.before,
					current_session_id: sessionIdOf(ctx),
					include_current: params.include_current === true,
				});
				return textResult(
					bounder.boundContext(`deleted ${result.deleted_calls} calls (${result.deleted_lines} lines)`),
					{ ...result },
				);
			} catch (err) {
				return errorResult(bounder.boundContext(`spool-delete refused: ${err instanceof Error ? err.message : String(err)}`));
			}
		},
	});

	registerSpoolTool({
		name: "spool-investigate",
		label: "spool-investigate (ephemeral agent)",
		description:
			"Investigate large or unfamiliar stored output with a tool-using ephemeral LLM in a separate clean bounded context whose only tool is read-only read_lines over this call's stored lines (no shell, files, or main context). Uses the configured ephemeral model (your active model by default); returns the answer plus disclosed line ranges; every request carries x-session-ephemeral: 1. Cumulative tool-result text is capped at ~18% of its context window (<=32 KiB) and cumulative answer tokens at a configurable fraction (<=25% by default); the effective budget is disclosed in the result.",
		promptSnippet:
			"Paged LLM investigation over stored output: read_lines tool, bounded turns, clean separate context",
		promptGuidelines: [
			"Use spool-investigate when you need to investigate large or unfamiliar stored output and don't know which lines matter — it pages through numbered lines with a bounded read_lines tool in a clean separate context instead of loading everything into your context.",
			"Use spool-query instead for a single question over a known slice (question=\"...\"), exact lines, or filters you already understand.",
		],
		parameters: Type.Object({
			id: Type.String({ description: "Call ID or unique prefix returned by spool-execute or spool-list" }),
			question: Type.String({ description: "Question for the clean bounded ephemeral LLM to answer from stored lines" }),
			stream: Type.Optional(
				Type.Union([Type.Literal("stdout"), Type.Literal("stderr"), Type.Literal("both")], {
					description: "Default stream for read_lines (default both); the ephemeral model may override it to broaden its search",
				}),
			),
			pattern: Type.Optional(
				Type.String({
					description:
						"Default regex/substring filter for read_lines (max 500 chars; regex by default, or literal substring when regex is false); the ephemeral model may change it to follow new clues",
				}),
			),
			regex: Type.Optional(
				Type.Boolean({
					description: "Default regex vs literal substring interpretation of the initial pattern (false forces literal substring)",
				}),
			),
			max_turns: Type.Optional(
				Type.Integer({ minimum: 1, maximum: 16, description: "Max ephemeral LLM turns (default 6, max 16)" }),
			),
			max_lines_per_turn: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: 1000,
					description: "Per-turn cumulative budget of lines provided by read_lines (default 300, max 1000)",
				}),
			),
		}),
		outputSchema: investigateOutputSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
			const ready = safeEnsureState("spool-investigate", ctx.cwd);
			if (!ready.ok) return errorResult(FALLBACK_BOUNDER.boundContext(ready.error));
			const { config, db, bounder } = ready.state;
			if (params.pattern !== undefined && params.pattern.length > MAX_PATTERN_CHARS) {
				return errorResult(bounder.boundContext(`pattern exceeds ${MAX_PATTERN_CHARS} characters`), {
					reason: "pattern_too_long",
					maxChars: MAX_PATTERN_CHARS,
				});
			}
			try {
				const call = db.getCall(params.id);
				if (!call) return errorResult(bounder.boundContext(`Call not found: ${params.id}`));
				const answer = await investigate(
					{
						db,
						config,
						boundContext: (text) => bounder.boundContext(text),
						model: ctx.model as { provider: string; id: string; contextWindow?: number },
						modelRegistry: ctx.modelRegistry,
						appendUsage: (record) =>
							pi.appendUsage(record as Parameters<ExtensionAPI["appendUsage"]>[0]),
						signal: signal ?? ctx.signal,
						onStorageError: (message) => recordStorageError(message),
					},
					{
						call,
						question: params.question,
						stream: params.stream,
						pattern: params.pattern,
						regex: params.regex,
						maxTurns: params.max_turns,
						maxLinesPerTurn: params.max_lines_per_turn,
					},
				);
				const invDetails = answer.details;
				const notes: string[] = [];
				const degradation = degradationNote(invDetails as unknown as DegradationFlags);
				if (degradation) notes.push(degradation.slice(2));
				if (invDetails.tokenLimitHit) notes.push("stopped at token limit");
				if (invDetails.aborted) notes.push("aborted");
				if (typeof invDetails.pendingToolCalls === "number" && invDetails.pendingToolCalls > 0) {
					notes.push(`stopped at max turns (${invDetails.turns}) with ${invDetails.pendingToolCalls} pending tool calls`);
				}
				if (typeof invDetails.linesOmittedByCharBudget === "number" && invDetails.linesOmittedByCharBudget > 0) {
					notes.push(`${invDetails.linesOmittedByCharBudget} lines omitted by char budget`);
				}
				if (invDetails.lineTextClipped) notes.push("line text clipped");
				if (typeof invDetails.rangesOmitted === "number" && invDetails.rangesOmitted > 0) {
					notes.push(`+${invDetails.rangesOmitted} more ranges`);
				}
				// Avoid repeating disclosures investigate.ts already appended to its answer text.
				const disclosure = notes
					.filter((note) => !answer.text.includes(note))
					.map((note) => `; ${note}`)
					.join("");
				const headerParts = [
					`id: ${call.id}  ec: ${call.actual_ec ?? "?"} (expected ${formatExpectedEc(expectedEcFromSpec(call.expected_ec_spec))})`,
					formatRangeSummary(db.getStreamRanges(call.id)),
					`ephemeral investigate: ${invDetails.turns} turns, ${invDetails.linesProvided} lines provided (no shell/tools; main context unchanged)${disclosure}`,
				];
				return textResult(
					bounder.boundContext([...headerParts, answer.text].join("\n")),
					answer.details,
					answer.structuredContent,
				);
			} catch (err) {
				if (isStorageError(err)) return readStorageFailureResponse("spool-investigate", err, db, bounder);
				return errorResult(bounder.boundContext(`spool-investigate failed: ${storageErrorMessage(err)}`));
			}
		},
	});

	const runSessionStart = (
		cwd?: string,
		ui?: { notify?: (message: string, level?: "info" | "error" | "warning") => void },
	): void => {
		const ready = safeEnsureState("session_start", cwd);
		if (!ready.ok) {
			if (shutdownPending) {
				// Lifecycle drain, not a storage failure: replay setup once the DB is closed.
				pendingSessionStarts.push(() => runSessionStart(cwd, ui));
				return;
			}
			const config = loadConfig({ agentDir: getAgentDir(), cwd });
			const diagnosis = diagnoseStorage(undefined, recentStorageErrors, {
				dbPath: config.dbPath,
				openError: ready.error,
			});
			const notice = `${STORAGE_ERROR_BANNER}\n${ready.error}\n${formatDoctorSummary(diagnosis)}`;
			console.error(`pi-spool: ${notice}`);
			try {
				ui?.notify?.(notice, "error");
			} catch {
				// Console error and the doctor ring still record the failure.
			}
			return;
		}
		try {
			applyToolSet(pi, ready.state.config);
		} catch (err) {
			console.error(`pi-spool: session_start failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		runSessionStart(ctx.cwd, ctx.ui);
	});

	pi.on("session_shutdown", async () => {
		if (inFlightRuns > 0) {
			shutdownPending = true;
			return;
		}
		closeLoadedDb();
	});

	pi.registerCommand("spool", {
		description: "Inspect pi-spool: stats, doctor, prune [days|days=N] [--yes], path, help",
		handler: async (args, ctx) => {
			const [sub, ...rest] = args.trim().split(/\s+/);
			try {
				if (sub === "doctor") {
					// Runs even when DB initialization fails: filesystem diagnostics, the open
					// error, and the recent-error ring still explain the storage failure.
					const config = loadConfig({ agentDir: getAgentDir(), cwd: ctx.cwd });
					let db: ToolCallsDB | undefined = loadedDb;
					let ownDb: ToolCallsDB | undefined;
					let openError: string | undefined;
					if (!db) {
						try {
							ownDb = new ToolCallsDB(config.dbPath);
							db = ownDb;
						} catch (err) {
							openError = err instanceof Error ? err.message : String(err);
							recordStorageError(`/spool doctor: ${openError}`);
						}
					}
					try {
						ctx.ui.notify(
							formatDoctorReport(diagnoseStorage(db, recentStorageErrors, {
								full: true,
								dbPath: config.dbPath,
								openError,
							})),
							"info",
						);
					} finally {
						// Temporary diagnostic handle: never leave it attached to loadedDb.
						ownDb?.close();
					}
					return;
				}
				const { config, db } = ensureState(ctx.cwd);
				if (sub === "stats") {
					const stats = db.stats();
					ctx.ui.notify(
						`calls: ${stats.calls}, lines: ${stats.lines}, ephemeral_queries: ${stats.ephemeral_queries}\ndb: ${stats.dbPath}`,
						"info",
					);
				} else if (sub === "prune") {
					const tokens = rest.filter(Boolean);
					let days = 7;
					let daysLabel = "7";
					let hasDays = false;
					let confirmed = false;
					let invalid: string | undefined;
					let invalidDays = false;
					let duplicateDays: string | undefined;
					for (const token of tokens) {
						if (token === "--yes" || token === "-y") {
							confirmed = true;
							continue;
						}
						const match = /^(?:days=)?(\d+(?:\.\d+)?)$/.exec(token);
						if (!match) {
							invalid = token;
							break;
						}
						if (hasDays) {
							duplicateDays = token;
							break;
						}
						const parsed = Number(match[1]);
						if (!Number.isFinite(parsed) || parsed <= 0) {
							invalidDays = true;
							break;
						}
						days = parsed;
						daysLabel = token;
						hasDays = true;
					}
					if (duplicateDays !== undefined) {
						ctx.ui.notify(
							`Invalid prune argument: ${duplicateDays}; specify days only once (use days=N or a bare number, not both)`,
							"error",
						);
						return;
					}
					if (invalidDays) {
						ctx.ui.notify(
							"Invalid prune days: must be > 0; use days=1 --yes to delete everything older than 1 day",
							"error",
						);
						return;
					}
					if (invalid !== undefined) {
						ctx.ui.notify(`Invalid prune argument: ${invalid}; expected prune [days|days=N] [--yes]`, "error");
						return;
					}
					if (!config.deleteEnabled) {
						ctx.ui.notify("spool-delete is disabled by configuration", "warning");
						return;
					}
					const currentSessionId = sessionIdOf(ctx);
					const preview = db.previewDelete({
						older_than_days: days,
						current_session_id: currentSessionId,
						include_current: false,
					});
					if (!confirmed) {
						ctx.ui.notify(
							`/spool prune ${daysLabel}: would delete ${preview.deleted_calls} calls ` +
								`(${preview.deleted_lines} lines) outside the current session; ` +
								`run "/spool prune ${daysLabel} --yes" to confirm`,
							"info",
						);
						return;
					}
					const result = db.deleteCalls({
						confirm: true,
						older_than_days: days,
						current_session_id: currentSessionId,
						include_current: false,
					});
					ctx.ui.notify(
						`pruned ${result.deleted_calls} calls (${result.deleted_lines} lines) older than ${days} days`,
						"info",
					);
				} else if (sub === "path") {
					ctx.ui.notify(config.dbPath, "info");
				} else {
					ctx.ui.notify(
						"/spool stats | /spool doctor | /spool prune [days|days=N] [--yes] (default 7 days; days must be > 0; preview first, current session protected) | /spool path | /spool help",
						"info",
					);
				}
			} catch (err) {
				ctx.ui.notify(`/spool failed: ${err instanceof Error ? err.message : String(err)} (try /spool doctor)`, "error");
			}
		},
	});
}
