/** Deterministic line selection and bounded ephemeral LLM querying. */
import { randomUUID } from "node:crypto";
import { redactHeadersForAudit, type ToolCallsConfig } from "./config.ts";
import { expectedEcFromSpec, type ToolCallsDB } from "./db.ts";
import { formatExpectedEc } from "./runner.ts";
import type {
	CallRecord,
	EphemeralQueryRecord,
	LineQueryResult,
	LineRecord,
	StreamName,
} from "./types.ts";

/** Short fixed prompt so the ephemeral request keeps a stable, cacheable prefix. */
export const EPHEMERAL_SYSTEM_PROMPT =
	"You answer focused questions about captured shell command output. " +
	"Use only the metadata and numbered output lines provided. " +
	"Be concise and direct; cite relevant [stream:line_no] lines when useful. " +
	"Do not speculate about lines you were not given.";

const ERROR_HINT =
	/\b(error|errors|err|exception|fatal|fail(?:ed|ure)?s?|panic|traceback|critical|warning|warn|denied|refused|timeout|timed\s*out|abort(?:ed)?|assert(?:ion)?|segfault|crash(?:ed)?|unhandled|killed|oom|errno)\b|(?:^|[\s:])(?:E|W|F|ERR|WARN|ERROR|FATAL)\s*[:\]]/i;

export interface ModelLike {
	provider: string;
	id: string;
	contextWindow?: number;
}

export interface AssistantResponseLike {
	content?: Array<{ type?: string; text?: string }>;
	usage?: unknown;
	errorMessage?: string;
	stopReason?: string;
	model?: string;
	provider?: string;
}

export interface UsageRecordLike {
	kind: "ephemeral";
	provider?: string;
	model?: string;
	usage?: unknown;
	note?: string;
}

export interface ModelRegistryLike {
	find(provider: string, modelId: string): ModelLike | undefined;
	complete(
		model: ModelLike,
		context: { systemPrompt: string; messages: Array<{ role: "user"; content: string }> },
		options?: {
			headers?: Record<string, string>;
			signal?: AbortSignal;
			maxTokens?: number;
		},
	): Promise<AssistantResponseLike>;
}

export interface QueryLlmContext {
	model?: ModelLike;
	modelRegistry: ModelRegistryLike;
	appendUsage?: (record: UsageRecordLike) => void;
	pi?: { appendUsage?: (record: UsageRecordLike) => void };
}

export interface QueryLlmArgs {
	call: CallRecord;
	question: string;
	pattern?: string;
	regex?: boolean;
	stream?: string;
	config: ToolCallsConfig;
	signal?: AbortSignal;
}

const COMMAND_CAP = 1000;
const PURPOSE_CAP = 300;
const QUESTION_CAP = 1000;
const MAX_LLM_INPUT_LINES = 160;
// ~2.5 chars per token, with half the context window reserved for prompt/answer overhead.
const CONTEXT_WINDOW_CHAR_FACTOR = 0.5 * 2.5;

/** Effective bounded LLM input budget: config caps plus active model's contextWindow when known. */
export function effectiveLlmBudget(
	config: ToolCallsConfig,
	contextWindow?: number,
): { llmInputLines: number; llmInputChars: number } {
	let lines = Math.min(config.llmInputLines, MAX_LLM_INPUT_LINES);
	let chars = config.llmInputChars;
	if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
		chars = Math.min(chars, Math.floor(contextWindow * CONTEXT_WINDOW_CHAR_FACTOR));
	}
	return {
		llmInputLines: Math.max(0, Math.floor(lines)),
		llmInputChars: Math.max(0, Math.floor(chars)),
	};
}

const CLIP_TEXT_SUFFIX = "… [clipped]";

function clipText(text: string, max: number): string {
	if (max <= 0) return "";
	if (text.length <= max) return text;
	if (max <= CLIP_TEXT_SUFFIX.length) return CLIP_TEXT_SUFFIX.slice(0, max);
	return `${text.slice(0, max - CLIP_TEXT_SUFFIX.length)}${CLIP_TEXT_SUFFIX}`;
}

export interface QueryLlmResult {
	text: string;
	linesProvided: number;
	model: string;
	selectionNote: string;
	usage?: unknown;
	/** True when an invalid/unsupported regex fell back to literal substring matching. */
	regexFallback?: boolean;
	/** True when the regex scan budget expired and only partial lines were provided. */
	budgetExceeded?: boolean;
	/** True when input was truncated before matching. */
	inputTruncated?: boolean;
	/** True when the model stopped at its token limit. */
	tokenLimitHit?: boolean;
}

/** Concise, accurate statement of which lines reached the ephemeral model and why. */
export function buildSelectionNote(opts: {
	selectedLines: number;
	matchedCount: number;
	totalLines: number;
	callTruncated: boolean;
	filtered: boolean;
	charClipped?: boolean;
	regexFallback?: boolean;
	budgetExceeded?: boolean;
	inputTruncated?: boolean;
	tokenLimitHit?: boolean;
}): string {
	const { selectedLines, matchedCount, totalLines, callTruncated, filtered, charClipped = false } = opts;
	let note: string;
	if (!charClipped && selectedLines >= totalLines) {
		note = `all ${totalLines} stored lines provided`;
	} else {
		note =
			`ephemeral selection: ${selectedLines} of ${totalLines} lines ` +
			`(stderr and error-like lines prioritized, plus stdout head/tail)`;
		if (selectedLines < totalLines) note += "; not all stored lines were shown";
	}
	if (filtered || matchedCount < totalLines) {
		note += `; pattern/stream filter matched ${matchedCount} of ${totalLines} stored lines`;
	}
	if (charClipped) note += "; line text was clipped to fit the character budget";
	if (callTruncated) note += "; stored output was capped during capture (incomplete)";
	if (opts.regexFallback) note += "; invalid regex treated as literal substring";
	if (opts.budgetExceeded) note += "; regex budget exceeded — partial results";
	if (opts.inputTruncated) note += "; input truncated";
	if (opts.tokenLimitHit) note += "; stopped at token limit";
	return note;
}

function formatLine(line: LineRecord): string {
	return `[${line.stream}:${line.line_no}] ${line.text}`;
}

/** Format lines with stream and 1-based line number prefixes. */
export function formatLines(lines: LineRecord[]): string {
	return lines.map(formatLine).join("\n");
}

/**
 * Deterministic prefilter bounding LLM input: prioritize stderr and error/warning-ish lines,
 * plus head/tail of stdout, then fill remaining slots in seq order. Output preserves seq order
 * and respects hard caps on both line count and character count. `clipped` reports whether any
 * line text was cut or lines were skipped because of the character budget.
 */
export function selectLlmWindowDetailed(
	result: LineQueryResult,
	opts: { llmInputLines: number; llmInputChars: number },
): { lines: LineRecord[]; clipped: boolean } {
	const maxLines = Math.max(0, Math.floor(opts.llmInputLines || 0));
	const maxChars = Math.max(0, Math.floor(opts.llmInputChars || 0));
	if (maxLines === 0 || maxChars === 0 || result.lines.length === 0) {
		return { lines: [], clipped: result.lines.length > 0 };
	}

	const entries = result.lines
		.map((line, index) => ({ line, index }))
		.sort((a, b) => a.seq - b.seq || a.index - b.index);

	const seen = new Set<number>();
	const chosen: typeof entries = [];
	const push = (entry: (typeof entries)[number], quota: number) => {
		if (chosen.length >= quota || seen.has(entry.index)) return;
		seen.add(entry.index);
		chosen.push(entry);
	};

	const headCount = Math.max(1, Math.floor(maxLines / 4));
	const tailCount = Math.max(1, Math.floor(maxLines / 4));
	const importantQuota = Math.max(0, maxLines - headCount - tailCount);

	const isErrorish = (entry: (typeof entries)[number]) => ERROR_HINT.test(entry.line.text);
	const isStderr = (entry: (typeof entries)[number]) => entry.line.stream === "stderr";

	for (const entry of entries) if (isStderr(entry) && isErrorish(entry)) push(entry, importantQuota);
	for (const entry of entries) if (isStderr(entry)) push(entry, importantQuota);
	for (const entry of entries) if (!isStderr(entry) && isErrorish(entry)) push(entry, importantQuota);

	const stdout = entries.filter((entry) => entry.line.stream === "stdout");
	let addedHead = 0;
	for (const entry of stdout) {
		if (addedHead >= headCount) break;
		const before = chosen.length;
		push(entry, maxLines);
		if (chosen.length > before) addedHead++;
	}
	let addedTail = 0;
	for (const entry of [...stdout].reverse()) {
		if (addedTail >= tailCount) break;
		const before = chosen.length;
		push(entry, maxLines);
		if (chosen.length > before) addedTail++;
	}
	for (const entry of entries) push(entry, maxLines);

	const selected: LineRecord[] = [];
	let clipped = false;
	let chars = 0;
	for (const { line } of chosen.slice(0, maxLines)) {
		const cost = formatLine(line).length + 1;
		if (selected.length > 0 && chars + cost > maxChars) {
			clipped = true;
			continue;
		}
		if (cost > maxChars) {
			// A single oversized line: clip it rather than returning no context at all.
			clipped = true;
			const prefix = `[${line.stream}:${line.line_no}] `;
			selected.push({ ...line, text: line.text.slice(0, Math.max(0, maxChars - prefix.length)) });
			break;
		}
		selected.push(line);
		chars += cost;
	}
	return { lines: selected.sort((a, b) => a.seq - b.seq || a.id - b.id), clipped };
}

/** Array-returning wrapper around selectLlmWindowDetailed (keeps the documented contract). */
export function selectLlmWindow(
	result: LineQueryResult,
	opts: { llmInputLines: number; llmInputChars: number },
): LineRecord[] {
	return selectLlmWindowDetailed(result, opts).lines;
}

function resolveModel(
	ctx: QueryLlmContext,
	config: ToolCallsConfig,
): ModelLike {
	const spec = config.ephemeralModel;
	if (spec) {
		const slash = spec.indexOf("/");
		if (slash > 0) {
			const found = ctx.modelRegistry.find?.(spec.slice(0, slash), spec.slice(slash + 1));
			if (found) return found;
		} else if (ctx.model) {
			const found = ctx.modelRegistry.find?.(ctx.model.provider, spec);
			if (found) return found;
		}
		throw new Error(`Configured ephemeral model not found: ${spec}`);
	}
	if (ctx.model) return ctx.model;
	throw new Error("No active model available for ephemeral query");
}

function extractText(response: AssistantResponseLike | undefined): string {
	if (!response || !Array.isArray(response.content)) return "";
	return response.content
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
}

/** Ask the active (or configured ephemeral) model about a small, bounded slice of stored output. */
export async function queryLlm(
	ctx: QueryLlmContext,
	db: ToolCallsDB,
	args: QueryLlmArgs,
): Promise<QueryLlmResult> {
	const { call, question, pattern, regex, stream, signal } = args;
	const config = args.config;
	// Merge at call time so config.ephemeralHeader can never drop the ephemeral marker (or override its value),
	// including case-variant spellings of the header name.
	const headers: Record<string, string> = {};
	for (const [key, value] of Object.entries(config.ephemeralHeader ?? {})) {
		if (key.toLowerCase() !== "x-session-ephemeral") headers[key] = value;
	}
	headers["x-session-ephemeral"] = "1";
	const model = resolveModel(ctx, config);
	const modelLabel = `${model.provider}/${model.id}`;

	const lineFilter: { stream?: StreamName | "both"; pattern?: string; regex?: boolean } = {};
	if (stream === "stdout" || stream === "stderr" || stream === "both") lineFilter.stream = stream;
	if (pattern) lineFilter.pattern = pattern;
	if (regex !== undefined) lineFilter.regex = regex;
	const lineResult = db.getLines(call.id, lineFilter);
	const flags = {
		...(lineResult.regexFallback ? { regexFallback: true } : {}),
		...(lineResult.budgetExceeded ? { budgetExceeded: true } : {}),
		...(lineResult.inputTruncated ? { inputTruncated: true } : {}),
	};
	const window = selectLlmWindowDetailed(lineResult, effectiveLlmBudget(config, model.contextWindow));
	const selected = window.lines;
	const filtered = Boolean(pattern || (stream && stream !== "both"));
	let selectionNote = buildSelectionNote({
		selectedLines: selected.length,
		matchedCount: lineResult.matched_count,
		totalLines: lineResult.total_lines,
		callTruncated: Boolean(call.truncated),
		filtered,
		charClipped: window.clipped,
		...flags,
	});

	const metadata = [
		`call_id: ${call.id}`,
		`purpose: ${clipText(call.purpose, PURPOSE_CAP)}`,
		`command: ${clipText(call.command, COMMAND_CAP)}`,
		`exit_code: ${call.actual_ec ?? "unknown"} (expected ${formatExpectedEc(expectedEcFromSpec(call.expected_ec_spec))})`,
		`stored_lines: stdout ${call.stdout_lines}, stderr ${call.stderr_lines}`,
		`lines_provided: ${selected.length} of ${lineResult.matched_count} matched (${lineResult.total_lines} total)`,
		`selection_policy: ${selectionNote}`,
	];
	if (pattern) metadata.push(`pattern: ${clipText(pattern, 200)}`);
	if (stream) metadata.push(`stream: ${stream}`);
	if (call.truncated) metadata.push("output_capped: true");
	if (flags.regexFallback) metadata.push("regex_fallback: true (invalid regex treated as literal substring)");
	if (flags.budgetExceeded) metadata.push("regex_budget_exceeded: true (partial results)");
	if (flags.inputTruncated) metadata.push("input_truncated: true");
	const content = [
		metadata.join("\n"),
		"--- output ---",
		formatLines(selected),
		"--- end output ---",
		`question: ${clipText(question, QUESTION_CAP)}`,
	].join("\n");

	const record = (text: string, error?: string): void => {
		const row: EphemeralQueryRecord = {
			id: randomUUID(),
			call_id: call.id,
			pi_session_id: call.pi_session_id,
			question,
			mode: "llm",
			model: modelLabel,
			lines_provided: selected.length,
			header_sent: JSON.stringify(redactHeadersForAudit(headers)),
			created_at: new Date().toISOString(),
			response_chars: text.length,
			...(error ? { error } : {}),
		};
		try {
			db.recordEphemeralQuery(row);
		} catch {
			// Telemetry must never break an ephemeral answer.
		}
	};

	let response: AssistantResponseLike;
	try {
		response = await ctx.modelRegistry.complete(
			model,
			{ systemPrompt: EPHEMERAL_SYSTEM_PROMPT, messages: [{ role: "user", content }] },
			{ headers, signal, maxTokens: config.ephemeralMaxTokens },
		);
	} catch (err) {
		record("", err instanceof Error ? err.message : String(err));
		throw err;
	}

	const rawText = extractText(response);
	const stopReason = response?.stopReason;
	const isErrorStop =
		stopReason === "error" ||
		stopReason === "aborted" ||
		(stopReason !== undefined && stopReason !== "stop" && stopReason !== "length" && rawText.length === 0);
	if (isErrorStop || response?.errorMessage) {
		const detail =
			response?.errorMessage ||
			(stopReason === "aborted"
				? "model stopped with aborted (partial answer discarded)"
				: `model stopped with ${stopReason ?? "error"} without an answer`);
		record("", detail);
		throw new Error(`ephemeral LLM query failed: ${detail}`);
	}
	const tokenLimitHit = stopReason === "length";
	if (tokenLimitHit) selectionNote += "; stopped at token limit";
	const text = tokenLimitHit
		? `${rawText.trimEnd() || "(empty answer)"}; stopped at token limit`
		: rawText;
	// Persist the audit row before telemetry so a throwing appendUsage can never lose it.
	record(text, response?.errorMessage);
	const usage = response?.usage;
	const provider = response?.provider ?? model.provider;
	const appendUsage = ctx.appendUsage ?? ctx.pi?.appendUsage;
	if (usage && appendUsage) {
		try {
			appendUsage({
				kind: "ephemeral",
				provider,
				model: response?.model ?? model.id,
				usage,
				note: "pi-spool query",
			});
		} catch {
			// Telemetry must never break an ephemeral answer.
		}
	}
	return {
		text,
		linesProvided: selected.length,
		model: modelLabel,
		selectionNote,
		usage,
		...flags,
		...(tokenLimitHit ? { tokenLimitHit: true } : {}),
	};
}
