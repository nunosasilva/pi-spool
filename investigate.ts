/** Bounded tool-using ephemeral LLM over a stored call's lines. */
import { randomUUID } from "node:crypto";
import type { Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { redactHeadersForAudit, type ToolCallsConfig } from "./config.ts";
import { createRegexBudget, expectedEcFromSpec, MAX_PATTERN_CHARS, type ToolCallsDB } from "./db.ts";
import { formatExpectedEc } from "./runner.ts";
import {
	clipText,
	DEFAULT_EPHEMERAL_CHARS_PER_TOKEN,
	degradationNote,
	ephemeralBudget,
	forceEphemeralHeader,
	INVESTIGATE_TOOL_RESULT_FRACTION,
	MIN_EPHEMERAL_INPUT_CHARS,
	normalizeCharsPerToken,
	isStorageError,
	onlyTrueFlags,
	storageErrorMessage,
	type DegradationFlags,
	type EphemeralBudget,
} from "./shared.ts";
import type { CallRecord, EphemeralQueryRecord, LineQueryResult, LineRecord } from "./types.ts";

/** Short fixed prompt so the ephemeral request keeps a stable, cacheable prefix. */
export const INVESTIGATE_SYSTEM_PROMPT =
	"You answer focused questions about captured shell command output. " +
	"Use only the call metadata and numbered lines returned by the read_lines tool. " +
	"Use read_lines to inspect numbered lines by range (start_line, end_line, limit), stream, or pattern (regex or literal), paging through large output across turns. " +
	"Each turn has a bounded tool-call, line, and character budget, so prefer a few targeted reads over broad fan-out. " +
	"Do not re-read the same range or pattern twice; reuse what was already returned or answer now. " +
	"Cite relevant [stream:line_no] lines, be concise, and stop as soon as you are confident. " +
	"Never speculate about lines you have not seen.";

export const investigateOutputSchema = Type.Object({
	id: Type.String({ description: "Call ID" }),
	mode: Type.String({ description: "Query mode (investigate)" }),
	answer: Type.String({ description: "Final answer from the ephemeral LLM" }),
	turns: Type.Integer({ description: "Number of ephemeral model turns used" }),
	lines_provided: Type.Integer({ description: "Total stored lines actually delivered in subsequent ephemeral turns" }),
	ranges_shown: Type.Array(Type.String(), {
		description: "Line ranges actually delivered via read_lines, e.g. stdout:1-100 (capped at 20)",
	}),
	ephemeral: Type.Boolean({ description: "True when answered by an ephemeral LLM call" }),
	ephemeralBudget: Type.Optional(
		Type.Object(
			{
				contextWindow: Type.Optional(Type.Integer({ description: "Resolved ephemeral model context window in tokens" })),
				inputChars: Type.Integer({ description: "Config-capped (32 KiB), further bounded by context: cumulative all-turns tool-result char budget" }),
				inputLines: Type.Integer({ description: "Per-turn read_lines line cap" }),
				maxTokens: Type.Integer({ description: "Config-capped, further bounded by context: cumulative answer token cap" }),
				inputFraction: Type.Number({ description: "Fixed cumulative tool-result share of context (0.18)" }),
				outputFraction: Type.Number({ description: "Configured answer fraction of context (capped at 0.5)" }),
				charsPerToken: Type.Integer({ description: "Conservative chars-per-token estimate" }),
				boundedByContext: Type.Boolean({ description: "True when contextWindow capped input below config" }),
				flooredInputByReadability: Type.Optional(Type.Boolean({ description: "True when the 320-char tool-result readability floor exceeded the fraction cap" })),
				flooredOutputByReadability: Type.Optional(Type.Boolean({ description: "True when the 256-token answer readability floor exceeded the fraction cap" })),
			},
			{ description: "Effective context-derived ephemeral budget" },
		),
	),
	regexFallback: Type.Optional(
		Type.Boolean({ description: "True when invalid or unsupported regex fell back to literal substring matching" }),
	),
	budgetExceeded: Type.Optional(
		Type.Boolean({ description: "True when the regex scan budget expired and results are partial" }),
	),
	linesOmittedByCharBudget: Type.Optional(
		Type.Integer({ description: "Number of matched lines omitted from read_lines results due to the per-turn character budget" }),
	),
	lineTextClipped: Type.Optional(
		Type.Boolean({ description: "True when a delivered line's text was clipped to the character budget" }),
	),
	tokenLimitHit: Type.Optional(
		Type.Boolean({ description: "True when the final ephemeral answer stopped at the model token limit" }),
	),
	answerBudgetExhausted: Type.Optional(
		Type.Boolean({ description: "True when cumulative answer tokens reached the context-derived cap" }),
	),
	pendingToolCalls: Type.Optional(
		Type.Integer({ description: "Number of tool calls left unexecuted because max turns was reached" }),
	),
	stoppedAtMaxTurns: Type.Optional(
		Type.Boolean({ description: "True when the investigation stopped at max turns with pending tool calls" }),
	),
	rangesOmitted: Type.Optional(
		Type.Integer({ description: "Number of line ranges omitted because rangesShown is capped at 20" }),
	),
	duplicateReads: Type.Optional(
		Type.Integer({ description: "Number of repeated read_lines calls skipped because the exact same lines were already read" }),
	),
	aborted: Type.Optional(
		Type.Boolean({ description: "True when the investigation stopped because the abort signal fired" }),
	),
});

export interface InvestigateModel {
	provider: string;
	id: string;
	contextWindow?: number;
}

export interface InvestigateDeps {
	db: ToolCallsDB;
	config: ToolCallsConfig;
	boundContext: (text: string) => string;
	model: InvestigateModel;
	modelRegistry: {
		streamSimple(model: any, context: any, options?: any): any;
		find?(provider: string, id: string): any;
	};
	appendUsage?: (record: any) => void;
	onStorageError?: (message: string) => void;
	signal?: AbortSignal;
}

export interface InvestigateArgs {
	call: CallRecord;
	question: string;
	stream?: "stdout" | "stderr" | "both";
	pattern?: string;
	regex?: boolean;
	maxTurns?: number;
	maxLinesPerTurn?: number;
	maxToolCallsPerTurn?: number;
}

export interface InvestigateResult {
	text: string;
	details: Record<string, unknown>;
	structuredContent: Record<string, unknown>;
}

const COMMAND_CAP = 1000;
const PURPOSE_CAP = 300;
const QUESTION_CAP = 1000;
const DEFAULT_MAX_TURNS = 6;
const MAX_TURNS_CAP = 16;
const DEFAULT_MAX_LINES_PER_TURN = 300;
const MAX_LINES_PER_TURN_CAP = 1000;
const DEFAULT_MAX_TOOL_CALLS_PER_TURN = 6;
const MAX_TOOL_CALLS_PER_TURN_CAP = 12;
// Cumulative all-turns ephemeral transcript budget: independent of the main-session
// maxContextChars (which bounds only the returned stub), still derived from contextWindow.
const TOOL_RESULT_CHARS = 32 * 1024;
const TOOL_RESULT_MARGIN = 16;
const HEADER_RESERVE = 220;
const MIN_TOOL_BODY_CHARS = 64;
const MIN_CHAR_BUDGET = MIN_EPHEMERAL_INPUT_CHARS;
const MAX_RANGES_SHOWN = 20;
/** Per-toolResult readable floor reserved before rendering read bodies in a turn. */
const MIN_TOOL_RESULT_CHARS = 16;
/** Cumulative wall-clock ceiling on read_lines regex scan time only (model latency excluded). */
const INVESTIGATE_REGEX_BUDGET_MS = 1000;
const STREAMS = new Set(["stdout", "stderr", "both"]);
const BUDGET_EXHAUSTED_TEXT = "read_lines budget exhausted for this turn";
const BUDGET_EXHAUSTED_SHORT = "read_lines budget exhausted";
const BUDGET_EXHAUSTED_PLACEHOLDER = "budget exhausted";
/** Clamp to [1, cap] so direct API callers passing 0 or negatives still get one turn/line/tool call. */
function clamp(value: number | undefined, fallback: number, cap: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.min(cap, Math.max(1, Math.floor(value)));
}

/**
 * Derive the cumulative (all-turns) ephemeral tool-result char budget from contextWindow.
 * Multi-turn transcripts accumulate tool schemas, prior bodies, and reasoning, so tool results
 * get ~18% of context (estimated tokens -> chars) rather than the single-turn input fraction.
 * Independent of the main-session maxContextChars bounder.
 */
function deriveCharBudget(deps: InvestigateDeps, contextWindow?: number): number {
	let budget = TOOL_RESULT_CHARS;
	const charsPerToken = normalizeCharsPerToken(deps.config.ephemeralCharsPerToken);
	if (typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
		budget = Math.min(budget, Math.floor(contextWindow * INVESTIGATE_TOOL_RESULT_FRACTION * charsPerToken));
	}
	return Math.max(MIN_CHAR_BUDGET, Math.min(TOOL_RESULT_CHARS, budget));
}

function resolveModel(deps: InvestigateDeps): InvestigateModel {
	const spec = deps.config.ephemeralModel;
	if (spec) {
		const slash = spec.indexOf("/");
		if (slash > 0) {
			const found = deps.modelRegistry.find?.(spec.slice(0, slash), spec.slice(slash + 1));
			if (found) return found;
		} else if (deps.model) {
			const found = deps.modelRegistry.find?.(deps.model.provider, spec);
			if (found) return found;
		}
		throw new Error(`Configured ephemeral model not found: ${spec}`);
	}
	if (deps.model) return deps.model;
	throw new Error("No active model available for ephemeral investigate");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return undefined;
}

/** Returns undefined when tool arguments cannot be parsed as a JSON object. */
function parseToolArgs(raw: unknown): Record<string, unknown> | undefined {
	if (typeof raw === "string") {
		try {
			return asRecord(JSON.parse(raw));
		} catch {
			return undefined;
		}
	}
	return asRecord(raw);
}

function isPositiveInt(value: unknown): boolean {
	return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * Canonical key for an effective read_lines filter. Default-equivalent forms collapse
 * (omitted/"" pattern, omitted/"both" stream, omitted/true regex, omitted/1 start_line,
 * omitted/default effective limit), while the pattern itself stays case-sensitive.
 * The signature limit is the requested limit clamped to maxLinesPerTurn, independent of
 * turnLinesUsed: the per-turn line cap is enforced separately when calling db.getLines,
 * so an identical effective request keeps one signature within a turn.
 */
function readLinesSignature(opts: {
	stream?: string;
	pattern?: string;
	regex?: boolean;
	startLine?: number;
	endLine?: number;
	limit: number;
}): string {
	const pattern = typeof opts.pattern === "string" && opts.pattern !== "" ? opts.pattern : "";
	return JSON.stringify([
		opts.stream ?? "both",
		pattern,
		// An empty pattern disables matching, so regex has no effect; otherwise undefined means true.
		pattern === "" ? true : opts.regex !== false,
		opts.startLine ?? 1,
		opts.endLine ?? null,
		opts.limit,
	]);
}

/** Compact range labels for the exact lines actually provided, e.g. stdout:1-100. */
export function formatRanges(lines: LineRecord[]): string[] {
	const ranges: string[] = [];
	let current: { stream: string; start: number; end: number } | undefined;
	for (const line of lines) {
		if (current && current.stream === line.stream && line.line_no === current.end + 1) {
			current.end = line.line_no;
		} else {
			if (current) ranges.push(`${current.stream}:${current.start}-${current.end}`);
			current = { stream: line.stream, start: line.line_no, end: line.line_no };
		}
	}
	if (current) ranges.push(`${current.stream}:${current.start}-${current.end}`);
	return ranges;
}

const EPHEMERAL_LINE_CHARS = 8 * 1024;
const EPHEMERAL_CLIP_SUFFIX = "… [clip]";
const EPHEMERAL_RESULT_CLIP_NOTE = "… [result clipped]";
const NUMBERED_LINE_RE = /^\[(stdout|stderr):\d+\] /;

/** Clip one line to EPHEMERAL_LINE_CHARS using the ephemeral budget, not the main bounder. */
function clipEphemeralLine(raw: string): { text: string; clipped: boolean } {
	if (raw.length <= EPHEMERAL_LINE_CHARS) return { text: raw, clipped: false };
	return {
		text: `${raw.slice(0, EPHEMERAL_LINE_CHARS - EPHEMERAL_CLIP_SUFFIX.length)}${EPHEMERAL_CLIP_SUFFIX}`,
		clipped: true,
	};
}

/** Bound ephemeral tool-result text against an explicit char budget, never the main-session bounder. */
function clipEphemeral(text: string, maxChars: number): string {
	if (maxChars <= 0) return "";
	if (maxChars <= EPHEMERAL_RESULT_CLIP_NOTE.length) return EPHEMERAL_RESULT_CLIP_NOTE.slice(0, maxChars);
	const kept: string[] = [];
	let chars = 0;
	for (const rawLine of text.split("\n")) {
		const line = clipEphemeralLine(rawLine).text;
		const cost = line.length + (kept.length > 0 ? 1 : 0);
		if (chars + cost + EPHEMERAL_RESULT_CLIP_NOTE.length + 1 > maxChars) {
			if (kept.length === 0) {
				// Keep diagnostic text from an oversized first line (e.g. a failed read) instead
				// of collapsing the entire result to the bare clip note.
				const room = maxChars - EPHEMERAL_RESULT_CLIP_NOTE.length;
				return `${line.slice(0, room)}${EPHEMERAL_RESULT_CLIP_NOTE}`;
			}
			return `${kept.join("\n")}\n${EPHEMERAL_RESULT_CLIP_NOTE}`;
		}
		kept.push(line);
		chars += cost;
	}
	return kept.join("\n");
}

function renderToolLines(
	lines: LineRecord[],
	budget: number,
): { text: string; shown: LineRecord[]; lineTextClipped: boolean; linesOmittedByCharBudget: number } {
	const rendered: string[] = [];
	const shown: LineRecord[] = [];
	let chars = 0;
	let lineTextClipped = false;
	for (const line of lines) {
		const rawFormatted = `[${line.stream}:${line.line_no}] ${line.text}`;
		const bounded = clipEphemeralLine(rawFormatted);
		const formatted = bounded.text;
		if (bounded.clipped) lineTextClipped = true;
		if (formatted.length < rawFormatted.length) lineTextClipped = true;
		const cost = formatted.length + (rendered.length > 0 ? 1 : 0);
		if (rendered.length > 0 && chars + cost > budget) break;
		if (rendered.length === 0 && formatted.length > budget) {
			// Only count a clipped line if enough room remains to show its identity plus a clip marker.
			if (budget >= 16) {
				const suffix = "… [clip]";
				rendered.push(`${formatted.slice(0, Math.max(0, budget - suffix.length))}${suffix}`);
				shown.push(line);
				lineTextClipped = true;
			}
			break;
		}
		rendered.push(formatted);
		shown.push(line);
		chars += cost;
	}
	return {
		text: rendered.join("\n"),
		shown,
		lineTextClipped,
		linesOmittedByCharBudget: lines.length - shown.length,
	};
}

function buildToolDescription(
	turnCharBudget: number,
	maxToolCallsPerTurn: number,
	maxLinesPerTurn: number,
): string {
	return (
		"Read numbered stored output lines from this call. Page with start_line/end_line/limit, " +
		"filter by stream and/or case-insensitive pattern (regex defaults to true; set false for literal substring). " +
		"Initial stream/pattern/regex are defaults; read_lines may broaden or override them. " +
		`Each turn allows at most ${maxToolCallsPerTurn} tool calls, ${maxLinesPerTurn} lines, and ~${turnCharBudget} characters across all results (subject to the cumulative ceiling across all turns); ask for smaller ranges when truncated.`
	);
}

/**
 * Bound the final answer while keeping the disclosure suffix visible even when the bounder
 * clips long text. Only shrinks the body if the suffix would otherwise be clipped away.
 */
function boundAnswerWithDisclosure(
	boundContext: (text: string) => string,
	base: string,
	suffix: string,
): string {
	if (!suffix) return boundContext(base);
	const full = boundContext(`${base}${suffix}`);
	if (full.endsWith(suffix)) return full;
	let low = 0;
	let high = base.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (boundContext(`${base.slice(0, mid)}${suffix}`).endsWith(suffix)) low = mid;
		else high = mid - 1;
	}
	return boundContext(`${base.slice(0, low)}${suffix}`);
}

function extractText(response: any): string {
	if (!response || !Array.isArray(response.content)) return "";
	return response.content
		.filter((part: any) => part?.type === "text" && typeof part.text === "string")
		.map((part: any) => part.text as string)
		.join("\n");
}

function extractToolCalls(response: any): any[] {
	if (!response || !Array.isArray(response.content)) return [];
	return response.content.filter((part: any) => part?.type === "toolCall");
}

/**
 * Answer a question about a stored call using an ephemeral model restricted to one read-only
 * `read_lines` tool. Never sends the full output in one prompt and never mutates main context.
 */
export async function investigate(
	deps: InvestigateDeps,
	args: InvestigateArgs,
): Promise<InvestigateResult> {
	if (typeof args.pattern === "string" && args.pattern.length > MAX_PATTERN_CHARS) {
		throw new Error(`pattern exceeds ${MAX_PATTERN_CHARS} characters`);
	}
	const maxTurns = clamp(args.maxTurns, DEFAULT_MAX_TURNS, MAX_TURNS_CAP);
	const maxLinesPerTurn = clamp(args.maxLinesPerTurn, DEFAULT_MAX_LINES_PER_TURN, MAX_LINES_PER_TURN_CAP);
	const maxToolCallsPerTurn = clamp(
		args.maxToolCallsPerTurn,
		DEFAULT_MAX_TOOL_CALLS_PER_TURN,
		MAX_TOOL_CALLS_PER_TURN_CAP,
	);
	const headers = forceEphemeralHeader(deps.config.ephemeralHeader);
	let remainingRegexMs = INVESTIGATE_REGEX_BUDGET_MS;
	let model: InvestigateModel;
	let modelLabel = "unknown";
	let budget: EphemeralBudget | undefined;
	let turnCharBudget = TOOL_RESULT_CHARS;
	const { call, question } = args;

	const tool: Tool = {
		name: "read_lines",
		description: buildToolDescription(turnCharBudget, maxToolCallsPerTurn, maxLinesPerTurn),
		parameters: Type.Object({
			start_line: Type.Optional(
				Type.Integer({ minimum: 1, description: "First per-stream line number to include" }),
			),
			end_line: Type.Optional(
				Type.Integer({ minimum: 1, description: "Last per-stream line number to include" }),
			),
			stream: Type.Optional(
				Type.Union(
					[
						Type.Literal("stdout"),
						Type.Literal("stderr"),
						Type.Literal("both"),
					],
					{ description: "Output stream to read (default: both)" },
				),
			),
			pattern: Type.Optional(
				Type.String({ description: "Case-insensitive regex or substring filter" }),
			),
			regex: Type.Optional(
				Type.Boolean({ description: "Interpret pattern as regex (true) or literal substring (false)" }),
			),
			limit: Type.Optional(
				Type.Integer({
					minimum: 1,
					maximum: maxLinesPerTurn,
					description: `Maximum lines to return (capped at ${maxLinesPerTurn})`,
				}),
			),
		}),
	};
	const tools: Tool[] = [tool];

	const metadata = [
		`call_id: ${call.id}`,
		`purpose: ${clipText(call.purpose ?? "", PURPOSE_CAP)}`,
		`command: ${clipText(call.command ?? "", COMMAND_CAP)}`,
		`exit_code: ${call.actual_ec ?? "unknown"} (expected ${formatExpectedEc(expectedEcFromSpec(call.expected_ec_spec))})`,
		`stored_lines: stdout ${call.stdout_lines}, stderr ${call.stderr_lines}`,
	];
	if (args.stream) metadata.push(`default_stream: ${args.stream} (read_lines may override)`);
	if (args.pattern) metadata.push(`default_pattern: ${clipText(args.pattern, 200)} (read_lines may override)`);
	if (args.regex !== undefined) metadata.push(`default_regex: ${args.regex} (read_lines may override)`);
	if (call.truncated) metadata.push("output_capped: true");
	metadata.push(`question: ${clipText(question, QUESTION_CAP)}`);
	const initialContent = metadata.join("\n");

	const messages: any[] = [{ role: "user", content: initialContent }];
	const rangesShown: string[] = [];
	const flags: DegradationFlags = {};
	let linesProvided = 0;
	let totalRanges = 0;
	let linesOmittedByCharBudget = 0;
	let lineTextClipped = false;
	let turns = 0;
	let finalAnswer = "";
	let accumulatedText = "";
	let stoppedAtMaxTurns = false;
	let pendingToolCalls = 0;
	let tokenLimitHit = false;
	let aborted = false;
	let charsUsedAllTurns = 0;
	let answerTokensUsed = 0;
	let answerBudgetExhausted = false;
	/** Canonical read_lines signature -> first turn that executed it. */
	const executedReads = new Map<string, number>();
	const usedToolCallIds = new Set<string>();
	let duplicateReads = 0;

	const record = (text: string, error?: string): void => {
		const row: EphemeralQueryRecord = {
			id: randomUUID(),
			call_id: call.id,
			pi_session_id: call.pi_session_id,
			question,
			mode: "investigate",
			model: modelLabel,
			lines_provided: linesProvided,
			header_sent: JSON.stringify(redactHeadersForAudit(headers)),
			created_at: new Date().toISOString(),
			response_chars: text.length,
			...(error ? { error } : {}),
		};
		try {
			deps.db.recordEphemeralQuery(row);
		} catch {
			// Telemetry must never break an ephemeral answer.
		}
	};

	try {
		model = resolveModel(deps);
		modelLabel = `${model.provider}/${model.id}`;
		// One effective contextWindow for both tool-result and answer caps: resolved ephemeral
		// model first, falling back to the active model when it omits contextWindow.
		const contextWindow = model.contextWindow ?? deps.model?.contextWindow;
		budget = ephemeralBudget({ config: deps.config, contextWindow });
		const totalCharBudget = deriveCharBudget(deps, contextWindow);
		// Investigate's actual cumulative input is tool-result text, not query-style llmInputChars.
		budget = {
			...budget,
			inputChars: totalCharBudget,
			inputLines: maxLinesPerTurn,
			inputFraction: INVESTIGATE_TOOL_RESULT_FRACTION,
			boundedByContext: contextWindow !== undefined && totalCharBudget < TOOL_RESULT_CHARS,
			flooredInputByReadability: contextWindow !== undefined &&
				Math.floor(contextWindow * INVESTIGATE_TOOL_RESULT_FRACTION * budget.charsPerToken) < MIN_CHAR_BUDGET,
		};
		if (contextWindow !== undefined) {
			const effectivePct = Math.round(totalCharBudget / (contextWindow * budget.charsPerToken) * 100);
			const fractionChars = Math.floor(contextWindow * INVESTIGATE_TOOL_RESULT_FRACTION * budget.charsPerToken);
			const capNote = totalCharBudget < fractionChars
				? ", 32 KiB cap"
				: fractionChars < MIN_CHAR_BUDGET
					? ", readability floor"
					: "";
			messages[0].content +=
				`\nephemeral_budget: tool results <= ${totalCharBudget} chars cumulative ` +
				`(${effectivePct}% of ${contextWindow}-token context${capNote}), ` +
				`cumulative answer <= ${budget.maxTokens} tokens`;
		}
		turnCharBudget = Math.max(MIN_CHAR_BUDGET, Math.floor(totalCharBudget / maxTurns));
		tool.description = buildToolDescription(turnCharBudget, maxToolCallsPerTurn, maxLinesPerTurn);
		for (let turn = 1; turn <= maxTurns; turn++) {
			if (deps.signal?.aborted) {
				aborted = true;
				turns = turn - 1;
				finalAnswer = accumulatedText;
				break;
			}
			// Cumulative answer-token ceiling: later turns get only what remains of the budget.
			// Never skip the first turn even for a tiny ephemeralMaxTokens.
			const answerCap = budget?.maxTokens ?? deps.config.ephemeralMaxTokens;
			const remainingAnswerTokens = answerCap - answerTokensUsed;
			if (answerTokensUsed > 0 && remainingAnswerTokens <= 16) {
				answerBudgetExhausted = true;
				turns = turn - 1;
				finalAnswer = accumulatedText;
				break;
			}
			turns = turn;
			const response = await deps.modelRegistry.streamSimple(
				model,
				{ systemPrompt: INVESTIGATE_SYSTEM_PROMPT, messages, tools },
				{ headers, signal: deps.signal, maxTokens: Math.max(1, remainingAnswerTokens) },
			).result();

			if (response?.usage) {
				try {
					deps.appendUsage?.({
						kind: "ephemeral",
						provider: response.provider ?? model.provider,
						model: response.model ?? model.id,
						usage: response.usage,
						note: "pi-spool investigate",
					});
				} catch {
					// Telemetry must never break an investigation answer or lose the telemetry row.
				}
			}

			const stopReason = response?.stopReason;
			if (stopReason === "error" || stopReason === "aborted" || response?.errorMessage) {
				const detail =
					response?.errorMessage ||
					(stopReason === "aborted"
						? "model stopped with aborted"
						: `model stopped with ${stopReason ?? "error"}`);
				throw new Error(`ephemeral investigate failed: ${detail}`);
			}

			if (stopReason === "length") tokenLimitHit = true;
			const text = extractText(response);
			if (text) accumulatedText = accumulatedText ? `${accumulatedText}\n${text}` : text;
			// Drop surplus assistant toolCall parts beyond the per-turn cap: turning them into
			// isError stubs would flood the transcript past the declared char ceiling, and
			// unmatched toolCalls break the next provider request.
			const toolCalls = extractToolCalls(response).slice(0, maxToolCallsPerTurn);
			const charsPerToken = budget?.charsPerToken ?? DEFAULT_EPHEMERAL_CHARS_PER_TOKEN;
			const usageOutput = response?.usage?.output;
			// Prefer a positive provider output-token count (includes reasoning/thinking tokens);
			// zero/absent usage on a non-empty response is unusable, so fall back to the char proxy
			// to keep cumulative accounting strictly enforced across turns.
			const proxyTokens = Math.ceil(
				(text.length + (toolCalls.length > 0 ? JSON.stringify(toolCalls).length : 0)) / charsPerToken,
			);
			answerTokensUsed += typeof usageOutput === "number" && Number.isFinite(usageOutput) && usageOutput > 0
				? Math.ceil(usageOutput)
				: proxyTokens;
			// Models may emit empty or duplicate toolCallIds; synthesize unique ids so the
			// assistant toolCall parts and their toolResult responses stay valid.
			const resolvedIds: string[] = [];
			for (let i = 0; i < toolCalls.length; i++) {
				const rawId = typeof toolCalls[i]?.id === "string" ? toolCalls[i].id : "";
				let id = rawId;
				if (!id || usedToolCallIds.has(id)) {
					id = `read_lines_${turn}_${i}`;
					let suffix = 1;
					while (usedToolCallIds.has(id)) id = `read_lines_${turn}_${i}_${suffix++}`;
				}
				usedToolCallIds.add(id);
				resolvedIds.push(id);
			}
			// Enumerate toolCall parts by position, not object identity: a model may reuse the
			// same part object for multiple calls, and indexOf would alias them to one id.
			let toolCallIndex = 0;
			const assistantContent = Array.isArray(response?.content)
				? response.content.flatMap((part: any) => {
					if (part?.type !== "toolCall") return [part];
					const index = toolCallIndex++;
					if (index >= maxToolCallsPerTurn) return [];
					return [resolvedIds[index] !== part.id ? { ...part, id: resolvedIds[index] } : part];
				})
				: [];
			messages.push(
				response?.role === "assistant"
					? { ...response, content: assistantContent }
					: { role: "assistant", content: assistantContent, timestamp: Date.now() },
			);

			if (toolCalls.length === 0) {
				finalAnswer = text.trim() ? text : accumulatedText;
				break;
			}

			// Tool results on the final turn would have no subsequent model request to receive them.
			if (turn === maxTurns) {
				pendingToolCalls = toolCalls.length;
				stoppedAtMaxTurns = true;
				finalAnswer = text.trim() ? text : accumulatedText;
				break;
			}

			// Per-turn floor cannot exceed the remaining cumulative budget, so the declared
			// totalCharBudget is a real ceiling even for tiny context windows / high maxTurns.
			const currentTurnCharBudget = Math.min(
				turnCharBudget,
				Math.max(0, totalCharBudget - charsUsedAllTurns),
			);
			let turnLinesUsed = 0;
			let turnCharsUsed = 0;
			let turnToolCallsUsed = 0;
			/**
			 * Never omit a toolResult for an emitted assistant toolCall: providers reject the
			 * next request when ids are unmatched. reserveChars holds back the readable minimum
			 * (content + separator) for each later toolResult in this turn.
			 */
			const pushToolResult = (
				toolCallId: string,
				toolName: string,
				content: string,
				isError: boolean,
				reserveChars: number,
			): void => {
				const remaining = Math.max(0, currentTurnCharBudget - turnCharsUsed - 1 - reserveChars);
				let bounded = content.length <= remaining ? content : "";
				if (!bounded) {
					// Prefer a readable whole-word prefix; never push an empty or half-word stub.
					const clipped = content.slice(0, remaining);
					const clean = clipped.replace(/\s+\S*$/, "").trim();
					const wholeWord =
						clean.length >= 4 && clipped.startsWith(clean) && /\s/.test(content[clean.length] ?? "");
					const fallbacks = isError
						? [BUDGET_EXHAUSTED_SHORT, BUDGET_EXHAUSTED_PLACEHOLDER, "exhausted", "error"]
						: ["read_lines returned no lines", "no lines", "empty"];
					// A short whole-word prefix like "read_lines" is not a readable error body.
					const readableWord = !isError || /budget|exhausted|error/i.test(clean);
					bounded = wholeWord && readableWord ? clean : (fallbacks.find((s) => s.length <= remaining) ?? "");
				}
				if (!bounded) {
					// Slightly exceeding the char cap is preferable to an unmatched toolCall id.
					bounded = BUDGET_EXHAUSTED_PLACEHOLDER;
				}
				messages.push({
					role: "toolResult",
					toolCallId,
					toolName,
					content: [{ type: "text", text: bounded }],
					isError,
					timestamp: Date.now(),
				});
				turnCharsUsed += bounded.length + 1;
				charsUsedAllTurns += bounded.length + 1;
			};

			for (let i = 0; i < toolCalls.length; i++) {
				const tc = toolCalls[i];
				turnToolCallsUsed++;
				const toolCallId = resolvedIds[i];
				const toolName = typeof tc?.name === "string" ? tc.name : "";
				const remainingChars = Math.max(0, currentTurnCharBudget - turnCharsUsed - 1);
				// Reserve a small readable minimum for every later toolResult BEFORE rendering
				// this result, so normal budget-exhausted errors always fit and no toolCall
				// is left without a toolResult.
				const reserveChars = MIN_TOOL_RESULT_CHARS * (toolCalls.length - i - 1);
				const remainingForResult = Math.max(0, remainingChars - reserveChars);
				if (
					turnToolCallsUsed > maxToolCallsPerTurn ||
					turnLinesUsed >= maxLinesPerTurn ||
					remainingChars < MIN_TOOL_BODY_CHARS + HEADER_RESERVE + TOOL_RESULT_MARGIN
				) {
					const detail =
						`${BUDGET_EXHAUSTED_TEXT} (max ${maxToolCallsPerTurn} tool calls, ` +
						`${maxLinesPerTurn} lines, ${currentTurnCharBudget} chars remaining this turn)`;
					const body =
						remainingForResult >= detail.length ? detail
							: remainingForResult >= BUDGET_EXHAUSTED_TEXT.length ? BUDGET_EXHAUSTED_TEXT
								: remainingForResult >= BUDGET_EXHAUSTED_SHORT.length ? BUDGET_EXHAUSTED_SHORT
									: remainingForResult >= BUDGET_EXHAUSTED_PLACEHOLDER.length ? BUDGET_EXHAUSTED_PLACEHOLDER
										: BUDGET_EXHAUSTED_TEXT;
					pushToolResult(toolCallId, toolName, body, true, reserveChars);
					continue;
				}
				if (toolName !== "read_lines") {
					pushToolResult(
						toolCallId,
						toolName,
						clipEphemeral(`Unknown tool ${JSON.stringify(toolName)}; only read_lines is available`, 512),
						true,
						reserveChars,
					);
					continue;
				}
				const params = parseToolArgs(tc?.arguments);
				if (!params) {
					pushToolResult(
						toolCallId,
						toolName,
						clipEphemeral("Invalid read_lines JSON arguments; expected a JSON object", 512),
						true,
						reserveChars,
					);
					continue;
				}
				const startLine = params.start_line;
				const endLine = params.end_line;
				// Initial stream/pattern/regex are defaults for the ephemeral model, not hard
				// constraints: it may broaden or change them to follow multi-hop clues.
				const stream = params.stream ?? args.stream;
				const pattern = params.pattern ?? args.pattern;
				const regex = params.regex ?? args.regex;
				const requestedLimit = params.limit;
				const invalid: string[] = [];
				if (startLine !== undefined && !isPositiveInt(startLine)) invalid.push("start_line");
				if (endLine !== undefined && !isPositiveInt(endLine)) invalid.push("end_line");
				if (stream !== undefined && (typeof stream !== "string" || !STREAMS.has(stream))) {
					invalid.push("stream");
				}
				if (pattern !== undefined && typeof pattern !== "string") invalid.push("pattern");
				if (typeof pattern === "string" && pattern.length > MAX_PATTERN_CHARS) {
					invalid.push(`pattern exceeds ${MAX_PATTERN_CHARS} characters`);
				}
				if (regex !== undefined && typeof regex !== "boolean") invalid.push("regex");
				if (requestedLimit !== undefined && !isPositiveInt(requestedLimit)) invalid.push("limit");
				if (tc?.argumentsError) invalid.push(String(tc.argumentsError));

				if (invalid.length > 0) {
					pushToolResult(
						toolCallId,
						toolName,
						clipEphemeral(`Invalid read_lines arguments: ${invalid.join(", ")}`, 512),
						true,
						reserveChars,
					);
					continue;
				}

				const effectiveRequestedLimit = requestedLimit === undefined ? maxLinesPerTurn : (requestedLimit as number);
				// db.getLines still receives the remaining per-turn line budget, but the dedup
				// signature stays stable within a turn by signing only the maxLinesPerTurn clamp.
				const limit = Math.min(effectiveRequestedLimit, maxLinesPerTurn - turnLinesUsed);
				const signature = readLinesSignature({
					stream: stream as string | undefined,
					pattern: pattern as string | undefined,
					regex: regex as boolean | undefined,
					startLine: startLine as number | undefined,
					endLine: endLine as number | undefined,
					limit: Math.min(effectiveRequestedLimit, maxLinesPerTurn),
				});
				const firstTurn = executedReads.get(signature);
				if (firstTurn !== undefined) {
					duplicateReads++;
					pushToolResult(
						toolCallId,
						toolName,
						clipEphemeral(
							`Already read these exact lines in turn ${firstTurn}; choose a different range/pattern or answer now.`,
							512,
						),
						false,
						reserveChars,
					);
					continue;
				}
				// Later toolResults keep their reserved minimum via pushToolResult's remainingForResult.
				// Reserve space for later toolResults here too, so the rendered/accounted text
				// matches what pushToolResult actually delivers (no post-accounting clipping).
				const available = Math.max(0, remainingChars - reserveChars - TOOL_RESULT_MARGIN);
				// Only actual regex scans consume the cumulative budget: literal/no-pattern reads
				// have no regex deadline (they remain bounded by the 100k-line scan cap), and
				// model inference latency is never charged.
				const runsRegex =
					typeof pattern === "string" && pattern !== "" && regex !== false;
				const scanBudget = runsRegex ? createRegexBudget(Math.max(1, remainingRegexMs)) : undefined;
				const started = Date.now();
				let lineResult: LineQueryResult | undefined;
				try {
					lineResult = deps.db.getLines(call.id, {
						stream: stream as "stdout" | "stderr" | "both" | undefined,
						pattern: pattern as string | undefined,
						regex: regex as boolean | undefined,
						start_line: startLine as number | undefined,
						end_line: endLine as number | undefined,
						limit,
						...(scanBudget ? { regex_budget: scanBudget } : {}),
					});
				} catch (err) {
					const fullMessage = storageErrorMessage(err);
					if (isStorageError(err)) {
						try {
							deps.onStorageError?.(fullMessage);
						} catch {
							// Diagnostics must never mask the original error or break the loop.
						}
					}
					pushToolResult(
						toolCallId,
						toolName,
						clipEphemeral(`read_lines failed: ${fullMessage}`, 512),
						true,
						reserveChars,
					);
					continue;
				} finally {
					if (scanBudget) remainingRegexMs = Math.max(0, remainingRegexMs - (Date.now() - started));
				}
				if (!lineResult) {
					pushToolResult(
						toolCallId,
						toolName,
						clipEphemeral("read_lines returned no result", 512),
						true,
						reserveChars,
					);
					continue;
				}
				const turnFlags: DegradationFlags = {
					regexFallback: lineResult.regexFallback,
					budgetExceeded: lineResult.budgetExceeded,
				};
				if (lineResult.regexFallback) flags.regexFallback = true;
				if (lineResult.budgetExceeded) flags.budgetExceeded = true;

				const buildHeader = (shownCount: number, clipped: boolean, omitted: number): string =>
					`showing ${shownCount} of ${lineResult.matched_count} matched (${lineResult.total_lines} stored)` +
					(clipped ? "; line text clipped" : "") +
					(omitted > 0 ? `; ${omitted} lines omitted by char budget (more lines available)` : "") +
					(lineResult.truncated && omitted === 0 ? "; more lines available" : "") +
					degradationNote(onlyTrueFlags(turnFlags));

				let rendered = renderToolLines(
					lineResult.lines,
					Math.max(0, Math.min(available, currentTurnCharBudget - turnCharsUsed - 1) - HEADER_RESERVE),
				);
				let header = buildHeader(rendered.shown.length, rendered.lineTextClipped, rendered.linesOmittedByCharBudget);
				for (let pass = 0; pass < 3 && header.length + 1 + rendered.text.length > available; pass++) {
					rendered = renderToolLines(
						lineResult.lines,
						Math.max(0, Math.min(available, currentTurnCharBudget - turnCharsUsed - 1) - header.length - 1),
					);
					header = buildHeader(rendered.shown.length, rendered.lineTextClipped, rendered.linesOmittedByCharBudget);
				}
				const resultText = clipEphemeral(
					[header, rendered.text].join("\n"),
					Math.max(0, Math.min(available, currentTurnCharBudget - turnCharsUsed - 1)),
				);
				// Count only lines actually present in the delivered toolResult (final clip may drop more).
				const deliveredLineCount = resultText.split("\n").filter((l) => NUMBERED_LINE_RE.test(l)).length;
				const deliveredShown = rendered.shown.slice(0, deliveredLineCount);
				const deliveredOmitted = Math.max(
					rendered.linesOmittedByCharBudget,
					lineResult.lines.length - deliveredShown.length,
				);
				const deliveredClipped = rendered.lineTextClipped || resultText.includes(EPHEMERAL_CLIP_SUFFIX);
				if (deliveredClipped) lineTextClipped = true;
				let finalResult = resultText;
				if (
					deliveredShown.length !== rendered.shown.length ||
					deliveredOmitted !== rendered.linesOmittedByCharBudget
				) {
					const correctedHeader = buildHeader(deliveredShown.length, deliveredClipped, deliveredOmitted);
					const deliveredBody = resultText.split("\n").filter((l) => NUMBERED_LINE_RE.test(l)).join("\n");
					finalResult = clipEphemeral([correctedHeader, deliveredBody].filter(Boolean).join("\n"), available);
				}
				pushToolResult(toolCallId, toolName, finalResult, false, reserveChars);
				// Only a genuinely complete read is deduplicated: char-clipped, scan/budget-capped,
				// or reads cut short by the remaining turn budget must remain retryable later.
				// `lineResult.truncated` is true whenever limit < matched_count, so compare against
				// what the model actually asked for rather than treating any limit as truncation.
				const requestedCount = Math.min(effectiveRequestedLimit, maxLinesPerTurn);
				const satisfied =
					lineResult.matched_count <= deliveredShown.length ||
					deliveredShown.length >= requestedCount;
				const fullyDelivered =
					!deliveredClipped &&
					deliveredOmitted === 0 &&
					!lineResult.scanCapped &&
					!lineResult.budgetExceeded &&
					satisfied;
				if (fullyDelivered) executedReads.set(signature, turn);
				turnLinesUsed += deliveredShown.length;
				linesProvided += deliveredShown.length;
				linesOmittedByCharBudget += deliveredOmitted;
				const ranges = formatRanges(deliveredShown);
				totalRanges += ranges.length;
				for (const range of ranges) {
					if (rangesShown.length < MAX_RANGES_SHOWN) rangesShown.push(range);
				}
			}
		}
	} catch (err) {
		const error = err instanceof Error ? err.message : String(err);
		// A throwing bounder must never mask the real failure or drop the telemetry row.
		let safeText = accumulatedText || finalAnswer;
		try {
			safeText = deps.boundContext(safeText);
		} catch {
			safeText = safeText.slice(0, 2000);
		}
		record(safeText, error);
		throw err;
	}

	const rangesOmitted = Math.max(0, totalRanges - rangesShown.length);
	const disclosure: string[] = [];
	if (stoppedAtMaxTurns) {
		disclosure.push(
			`stopped at max turns (${turns})` +
				(pendingToolCalls > 0 ? ` with ${pendingToolCalls} pending tool calls` : ""),
		);
	}
	if (tokenLimitHit) disclosure.push("stopped at token limit");
	if (answerBudgetExhausted) disclosure.push("stopped at answer token budget");
	if (aborted) disclosure.push("aborted");
	if (rangesOmitted > 0) disclosure.push(`+${rangesOmitted} more ranges`);
	if (duplicateReads > 0) disclosure.push(`${duplicateReads} duplicate reads skipped`);
	const suffix = disclosure.length > 0 ? `; ${disclosure.join("; ")}` : "";
	const base = finalAnswer.trimEnd() || "(no final answer)";
	let text: string;
	try {
		text = boundAnswerWithDisclosure(deps.boundContext, base, suffix);
		record(text);
	} catch {
		// A throwing bounder must never reject a completed answer or lose the telemetry row.
		text = `${base.slice(0, Math.max(0, 2000 - suffix.length))}${suffix}`.slice(0, 2000);
		record(text);
	}
	const flagsOut = {
		...onlyTrueFlags(flags),
		...(linesOmittedByCharBudget > 0 ? { linesOmittedByCharBudget } : {}),
		...(lineTextClipped ? { lineTextClipped: true } : {}),
		...(tokenLimitHit ? { tokenLimitHit: true } : {}),
		...(answerBudgetExhausted ? { answerBudgetExhausted: true } : {}),
		...(aborted ? { aborted: true } : {}),
		...(pendingToolCalls > 0 ? { pendingToolCalls } : {}),
		...(stoppedAtMaxTurns ? { stoppedAtMaxTurns: true } : {}),
		...(rangesOmitted > 0 ? { rangesOmitted } : {}),
		...(duplicateReads > 0 ? { duplicateReads } : {}),
		...(budget ? { ephemeralBudget: budget } : {}),
	};
	const details = {
		id: call.id,
		mode: "investigate",
		turns,
		linesProvided,
		rangesShown,
		ephemeral: true,
		...flagsOut,
	};
	const structuredContent = {
		id: call.id,
		mode: "investigate",
		answer: text,
		turns,
		lines_provided: linesProvided,
		ranges_shown: rangesShown,
		ephemeral: true,
		...flagsOut,
	};
	return { text, details, structuredContent };
}
