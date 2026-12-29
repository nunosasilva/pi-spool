/** Pi extension entry: compact SQLite-backed shell tools and ephemeral querying. */
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadConfig } from "./config.ts";
import { ToolCallsDB } from "./db.ts";
import { formatLines, queryLlm, selectLlmWindow, type QueryLlmContext } from "./query.ts";
import { generateCallId, runCommand } from "./runner.ts";
import type { LineQueryResult, LineRecord, ToolCallsConfig } from "./types.ts";

const OUR_TOOLS = ["execute", "query", "list", "delete"] as const;

let loadedConfig: ToolCallsConfig | undefined;
let loadedDb: ToolCallsDB | undefined;

function ensureState(cwd?: string): { config: ToolCallsConfig; db: ToolCallsDB } {
	if (!loadedConfig) loadedConfig = loadConfig({ agentDir: getAgentDir(), cwd });
	if (!loadedDb) loadedDb = new ToolCallsDB(loadedConfig.dbPath);
	return { config: loadedConfig, db: loadedDb };
}

function sessionIdOf(ctx: { sessionManager?: { getSessionId?: () => string } }): string {
	return ctx.sessionManager?.getSessionId?.() ?? "unknown";
}

function textResult(text: string, details?: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		...(details ? { details } : {}),
	};
}

function errorResult(text: string, details?: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text }],
		...(details ? { details } : {}),
		isError: true,
	};
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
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
	command: Type.String({ description: "Shell command to run via sh -c" }),
	expected_ec: Type.Optional(Type.Integer({ description: "Expected exit code (default 0)" })),
	purpose: Type.Optional(Type.String({ description: "Short reason for running this command, shown in list" })),
	timeout_ms: Type.Optional(Type.Integer({ minimum: 1, description: "Override timeout in milliseconds" })),
});

const queryParameters = Type.Object({
	id: Type.String({ description: "Call ID or unique prefix returned by execute or list" }),
	mode: Type.Optional(
		Type.Union(
			[
				Type.Literal("lines"),
				Type.Literal("around"),
				Type.Literal("head"),
				Type.Literal("tail"),
				Type.Literal("summary"),
				Type.Literal("llm"),
			],
			{ description: "Deterministic mode (default lines), or llm for an ephemeral model answer" },
		),
	),
	pattern: Type.Optional(Type.String({ description: "Regex or substring filter (hint for llm mode)" })),
	regex: Type.Optional(Type.Boolean({ description: "Force regex interpretation of pattern" })),
	stream: Type.Optional(
		Type.Union([Type.Literal("stdout"), Type.Literal("stderr"), Type.Literal("both")], {
			description: "Filter by output stream (default both)",
		}),
	),
	start_line: Type.Optional(Type.Integer({ minimum: 1, description: "First per-stream line number to include" })),
	end_line: Type.Optional(Type.Integer({ minimum: 1, description: "Last per-stream line number to include" })),
	around: Type.Optional(Type.Integer({ minimum: 0, description: "Context lines around each match in around mode" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Max lines to return, capped by maxQueryLines" })),
	offset: Type.Optional(Type.Integer({ minimum: 0, description: "Skip this many matched lines" })),
	question: Type.Optional(
		Type.String({ description: "Question for the ephemeral LLM; supplying it implies mode llm" }),
	),
});

const listParameters = Type.Object({
	filter: Type.Optional(Type.String({ description: "Substring/LIKE filter over purpose, command, or id" })),
	session_id: Type.Optional(Type.String({ description: "Restrict to a Pi session id" })),
	current_session_only: Type.Optional(Type.Boolean({ description: "Restrict to the current Pi session" })),
	since: Type.Optional(Type.String({ description: "ISO timestamp lower bound" })),
	until: Type.Optional(Type.String({ description: "ISO timestamp upper bound" })),
	ec_mismatch_only: Type.Optional(Type.Boolean({ description: "Only calls whose EC did not match expected_ec" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, description: "Max rows (default 50, max 200)" })),
});

const deleteParameters = Type.Object({
	confirm: Type.Boolean({ description: "Must be true to delete anything" }),
	id: Type.Optional(Type.String({ description: "Delete a single call id or unique prefix (ignores age)" })),
	older_than_days: Type.Optional(Type.Number({ minimum: 0, description: "Delete calls older than this many days" })),
	before: Type.Optional(Type.String({ description: "Delete calls before this date/ISO timestamp or id prefix" })),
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
): { call: ReturnType<ToolCallsDB["getCall"]>; result: LineQueryResult } | { error: string } {
	const call = db.getCall(params.id);
	if (!call) return { error: `Call not found: ${params.id}` };
	const maxLines = Math.max(1, Math.min(params.limit ?? config.maxQueryLines, config.maxQueryLines));
	const stream = params.stream;
	const mode = params.mode ?? "lines";
	let result: LineQueryResult;

	if (mode === "tail") {
		result = db.getLines(call.id, { stream, pattern: params.pattern, regex: params.regex, tail: maxLines });
	} else if (mode === "head") {
		result = db.getLines(call.id, { stream, pattern: params.pattern, regex: params.regex, limit: maxLines });
	} else if (mode === "summary") {
		const all = db.getLines(call.id, { stream, pattern: params.pattern, regex: params.regex });
		const previewLimit = Math.min(maxLines, Math.max(config.previewLines * 2, 10));
		const selected = selectLlmWindow(all, {
			llmInputLines: previewLimit,
			llmInputChars: config.llmInputChars,
		});
		result = { ...all, lines: selected };
	} else if (mode === "around") {
		const context = Math.max(0, Math.min(params.around ?? 2, Math.floor(maxLines / 2)));
		const matches = db.getLines(call.id, {
			stream,
			pattern: params.pattern,
			regex: params.regex,
			limit: Math.min(maxLines, 50),
		});
		const collected = new Map<number, LineRecord>();
		for (const match of matches.lines) {
			const window = db.getLines(call.id, {
				stream: match.stream,
				start_line: Math.max(1, match.line_no - context),
				end_line: match.line_no + context,
			});
			for (const line of window.lines) {
				if (collected.size >= maxLines) break;
				collected.set(line.id, line);
			}
			if (collected.size >= maxLines) break;
		}
		result = {
			lines: [...collected.values()].sort((a, b) => a.seq - b.seq || a.id - b.id),
			matched_count: matches.matched_count,
			total_lines: matches.total_lines,
			truncated: collected.size >= maxLines || matches.lines.length < matches.matched_count,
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
	return { call, result };
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "execute",
		label: "execute (stored output)",
		description:
			"Run a shell command and store every stdout/stderr line in SQLite. Returns only a compact stub with a call ID.",
		promptSnippet: "Run command; full output stored in SQLite, returns compact stub with ID",
		promptGuidelines: [
			"Use execute instead of bash for shell commands; only its compact stub enters your context.",
			"Include a short purpose so the call is easy to find later with list.",
			"Use query with the returned ID to inspect specific lines or ask an ephemeral LLM question.",
		],
		parameters: executeParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
			const { config, db } = ensureState(ctx.cwd);
			const expectedEc = params.expected_ec ?? 0;
			const id = generateCallId();
			try {
				const run = await runCommand({
					db,
					id,
					command: params.command,
					cwd: ctx.cwd,
					piSessionId: sessionIdOf(ctx),
					expectedEc,
					purpose: params.purpose ?? truncate(params.command, 120),
					timeoutMs: params.timeout_ms ?? config.timeoutMs,
					maxBytesPerStream: config.maxBytesPerStream,
					maxLinesPerStream: config.maxLinesPerStream,
					env: process.env,
					signal,
				});
				const preview = Math.min(Math.max(0, config.previewLines), 50);
				const outPreview = preview > 0
					? formatLines(db.getLines(id, { stream: "stdout", limit: preview }).lines)
					: "";
				const errPreview = preview > 0
					? formatLines(db.getLines(id, { stream: "stderr", limit: preview }).lines)
					: "";
				const errTail = !run.matched && preview > 0
					? formatLines(db.getLines(id, { stream: "stderr", tail: preview }).lines)
					: "";
				const parts = [
					`id: ${run.id}`,
					`ec: ${run.actualEc ?? "?"} (expected ${run.expectedEc}) ${run.matched ? "OK" : "MISMATCH"}`,
					`lines: stdout ${run.stdoutLines}, stderr ${run.stderrLines}; bytes: stdout ${run.stdoutBytes}, stderr ${run.stderrBytes}`,
					`duration: ${run.durationMs}ms${run.truncated ? "; truncated" : ""}${run.killed ? "; killed" : ""}${run.timedOut ? "; timed out" : ""}`,
				];
				if (outPreview) parts.push(`preview stdout (first ${preview}):\n${outPreview}`);
				if (errPreview) parts.push(`preview stderr (first ${preview}):\n${errPreview}`);
				if (errTail && errTail !== errPreview) parts.push(`preview stderr (last ${preview}):\n${errTail}`);
				parts.push(
					`Hint: full output is in SQLite. Use query with id "${run.id}" for exact lines (pattern/head/tail/around) or question "..." for an ephemeral LLM answer.`,
				);
				return textResult(parts.join("\n"), {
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
				});
			} catch (err) {
				return errorResult(`execute failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	pi.registerTool({
		name: "query",
		label: "query (stored output)",
		description:
			"Inspect a stored call's output with exact [stream:line_no] lines, or ask a question answered by an ephemeral LLM call that does not enter main session context.",
		promptSnippet: "Inspect stored command output by ID: exact line filters or ephemeral LLM question",
		promptGuidelines: [
			"Use query with an ID from execute or list to inspect stored output without loading full command output into context.",
			"Prefer deterministic query modes (pattern, stream, head, tail, around, lines) for exact lines; set question or mode llm only for summarization or interpretation.",
		],
		parameters: queryParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
			const { config, db } = ensureState(ctx.cwd);
			const isLlm = params.mode === "llm" || Boolean(params.question?.trim());
			try {
				if (isLlm) {
					const resolved = db.getCall(params.id);
					if (!resolved) return errorResult(`Call not found: ${params.id}`);
					const question = params.question?.trim() || "Summarize the important output and any errors.";
					const queryCtx = Object.create(ctx) as QueryLlmContext & { appendUsage: typeof pi.appendUsage };
					queryCtx.appendUsage = (record) => pi.appendUsage(record);
					const answer = await queryLlm(queryCtx, db, {
						call: resolved,
						question,
						pattern: params.pattern,
						stream: params.stream,
						config,
						signal: signal ?? ctx.signal,
					});
					return textResult(
						[
							`id: ${resolved.id}  model: ${answer.model}  lines_provided: ${answer.linesProvided} (ephemeral; main context unchanged)`,
							answer.text || "(empty answer)",
						].join("\n"),
						{
							id: resolved.id,
							model: answer.model,
							linesProvided: answer.linesProvided,
							ephemeral: true,
						},
					);
				}

				const out = deterministicQuery(db, config, params);
				if ("error" in out) return errorResult(out.error);
				const { call, result } = out;
				if (!call) return errorResult(`Call not found: ${params.id}`);
				const header = [
					`id: ${call.id}  ec: ${call.actual_ec ?? "?"} (expected ${call.expected_ec})  lines: stdout ${call.stdout_lines}, stderr ${call.stderr_lines}`,
					`showing ${result.lines.length} of ${result.matched_count} matched lines (${result.total_lines} total)${result.truncated ? "; truncated" : ""}`,
				].join("\n");
				const body = formatLines(result.lines);
				const hint = `Hint: use query with question "..." on id "${call.id}" for an ephemeral LLM answer.`;
				return textResult([header, body, hint].filter(Boolean).join("\n"), {
					id: call.id,
					mode: params.mode ?? "lines",
					showing: result.lines.length,
					matched: result.matched_count,
					total: result.total_lines,
					truncated: result.truncated,
				});
			} catch (err) {
				return errorResult(`query failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	pi.registerTool({
		name: "list",
		label: "list (stored calls)",
		description: "Find stored call IDs by purpose, command, date, session, or exit-code mismatch.",
		promptSnippet: "Find stored command call IDs by purpose, command, date, session, or EC mismatch",
		promptGuidelines: ["Use list to recover a call ID when you need to query earlier command output."],
		parameters: listParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const { db } = ensureState(ctx.cwd);
			try {
				const limit = Math.min(Math.max(1, params.limit ?? 50), 200);
				const calls = db.listCalls({
					filter: params.filter,
					session_id: params.current_session_only ? sessionIdOf(ctx) : params.session_id,
					since: params.since,
					until: params.until,
					ec_mismatch_only: params.ec_mismatch_only,
					limit,
				});
				const rows = calls.map((call) =>
					[
						call.id,
						`${call.actual_ec ?? "?"} (exp ${call.expected_ec})`,
						`${call.stdout_lines}/${call.stderr_lines}`,
						truncate(call.purpose || call.command, 100),
					].join(" | "),
				);
				return textResult(
					[`id | ec | lines (out/err) | purpose`, ...rows].join("\n"),
					{ count: calls.length },
				);
			} catch (err) {
				return errorResult(`list failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	pi.registerTool({
		name: "delete",
		label: "delete (stored calls)",
		description:
			"Guarded maintenance: delete stored calls by ID, age, or cutoff. Requires confirm: true; current session is protected unless include_current: true.",
		promptSnippet: "Guarded deletion of stored calls (confirm: true, current session protected)",
		promptGuidelines: [
			"Use delete only for explicit cleanup; always pass confirm: true and avoid include_current unless the user asks to delete current-session calls.",
		],
		parameters: deleteParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx: ExtensionContext) {
			const { config, db } = ensureState(ctx.cwd);
			if (!config.deleteEnabled) return errorResult("delete is disabled by configuration");
			if (params.confirm !== true) return errorResult("delete requires confirm: true");
			if (!params.id && params.older_than_days === undefined && !params.before) {
				return errorResult("delete requires one of id, older_than_days, or before");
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
					`deleted ${result.deleted_calls} calls (${result.deleted_lines} lines)`,
					result,
				);
			} catch (err) {
				return errorResult(`delete refused: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});

	pi.on("session_start", async (_event, ctx) => {
		const { config } = ensureState(ctx.cwd);
		applyToolSet(pi, config);
	});

	pi.registerCommand("toolcalls", {
		description: "Inspect tool-calls-db: stats, prune [days], path, help",
		handler: async (args, ctx) => {
			const { config, db } = ensureState(ctx.cwd);
			const [sub, ...rest] = args.trim().split(/\s+/);
			try {
				if (sub === "stats") {
					const stats = db.stats();
					ctx.ui.notify(
						`calls: ${stats.calls}, lines: ${stats.lines}, ephemeral_queries: ${stats.ephemeral_queries}\ndb: ${stats.dbPath}`,
						"info",
					);
				} else if (sub === "prune") {
					const days = Number(rest[0] ?? 7);
					if (!Number.isFinite(days) || days < 0) {
						ctx.ui.notify(`Invalid days: ${rest[0]}`, "error");
						return;
					}
					if (!config.deleteEnabled) {
						ctx.ui.notify("delete is disabled by configuration", "warning");
						return;
					}
					const result = db.deleteCalls({
						confirm: true,
						older_than_days: days,
						current_session_id: sessionIdOf(ctx),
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
						"/toolcalls stats | /toolcalls prune [days] (default 7, current session protected) | /toolcalls path | /toolcalls help",
						"info",
					);
				}
			} catch (err) {
				ctx.ui.notify(`/toolcalls failed: ${err instanceof Error ? err.message : String(err)}`, "error");
			}
		},
	});
}
