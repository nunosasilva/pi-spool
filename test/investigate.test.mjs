import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { cleanupDir, db as dbMod, findJiti, tempDir } from "./harness.mjs";

const jitiPath = findJiti();
const releaseNodeModules = join(dirname(dirname(jitiPath)), "node_modules");
const typeboxPath = join(releaseNodeModules, "typebox", "build", "index.mjs");
const minimalType = {
	Object: (properties) => ({ type: "object", properties }),
	String: (options) => ({ type: "string", ...options }),
	Integer: (options) => ({ type: "integer", ...options }),
	Boolean: (options) => ({ type: "boolean", ...options }),
	Optional: (schema) => schema,
	Union: (anyOf) => ({ anyOf }),
	Literal: (constValue) => ({ type: "literal", const: constValue }),
	Array: (items) => ({ type: "array", items }),
};
const { createJiti } = createRequire(import.meta.url)(jitiPath);
const jiti = createJiti(import.meta.url, {
	interopDefault: true,
	virtualModules: existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } },
	...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
});
const { INVESTIGATE_SYSTEM_PROMPT, investigate, investigateOutputSchema, formatRanges } =
	await jiti.import("../investigate.ts");
const { ToolCallsDB } = dbMod;

const CALL_ID = "20260101_000000_000_deadbeef";
const CLIP_SUFFIX = "… [clip]";

function makeConfig(overrides = {}) {
	return {
		dbPath: join(tempDir("pi-spool-inv-cfg-"), "calls.sqlite"),
		timeoutMs: 120000,
		maxBytesPerStream: 5 * 1024 * 1024,
		maxLinesPerStream: 50000,
		previewLines: 5,
		inlineLineThreshold: 1000,
		inlineByteThreshold: 8192,
		maxContextChars: 10 * 1024,
		maxQueryLines: 200,
		llmInputLines: 160,
		llmInputChars: 16000,
		ephemeralModel: undefined,
		ephemeralHeader: { "x-session-ephemeral": "1" },
		ephemeralMaxTokens: 2048,
		deleteEnabled: true,
		replaceBash: true,
		...overrides,
	};
}

function makeCall(overrides = {}) {
	return {
		id: CALL_ID,
		pi_session_id: "sess-1",
		cwd: "/tmp",
		command: "make test",
		expected_ec: 0,
		actual_ec: 1,
		purpose: "run tests",
		started_at: "2026-01-01T00:00:00.000Z",
		ended_at: "2026-01-01T00:00:01.000Z",
		duration_ms: 1000,
		stdout_lines: 10,
		stderr_lines: 3,
		stdout_bytes: 200,
		stderr_bytes: 50,
		truncated: 0,
		killed: 0,
		timed_out: 0,
		expected_ec_matched: 0,
		...overrides,
	};
}

/** Mirrors index.ts's ContextBounder: 8192-char per-line cap and 10 KiB total cap. */
function boundContext(text, maxChars = 10 * 1024) {
	const lines = text.split("\n").map((line) =>
		line.length <= 8192 ? line : `${line.slice(0, 8192 - CLIP_SUFFIX.length)}${CLIP_SUFFIX}`,
	);
	let acc = "";
	for (const line of lines) {
		const candidate = acc ? `${acc}\n${line}` : line;
		if (candidate.length + "… [result clipped]".length + 1 > maxChars) {
			return acc ? `${acc}\n… [result clipped]` : "… [result clipped]";
		}
		acc = candidate;
	}
	return acc;
}

function setupDb(stdoutTexts = [], stderrTexts = []) {
	const dir = tempDir("pi-spool-investigate-");
	const database = new ToolCallsDB(join(dir, "calls.sqlite"));
	const call = makeCall({
		stdout_lines: stdoutTexts.length,
		stderr_lines: stderrTexts.length,
	});
	database.createCall(call);
	database.finishCall(CALL_ID, {
		actual_ec: call.actual_ec,
		ended_at: call.ended_at,
		duration_ms: call.duration_ms,
		stdout_lines: stdoutTexts.length,
		stderr_lines: stderrTexts.length,
		stdout_bytes: 200,
		stderr_bytes: 50,
		expected_ec_matched: 0,
	});
	const lines = [];
	let seq = 1;
	stdoutTexts.forEach((text, i) => lines.push({ seq: seq++, stream: "stdout", line_no: i + 1, text }));
	stderrTexts.forEach((text, i) => lines.push({ seq: seq++, stream: "stderr", line_no: i + 1, text }));
	database.appendLines(CALL_ID, lines);
	return { db: database, dir, call };
}

function textBlock(text) {
	return { type: "text", text };
}

function toolBlock(id, name, arguments_) {
	return { type: "toolCall", id, name, arguments: arguments_ };
}

function makeRegistry(scripts, modelOverride) {
	const calls = [];
	const registry = {
		calls,
		found: new Map(),
		find(provider, id) {
			return registry.found.get(`${provider}/${id}`);
		},
		streamSimple(model, context, options) {
			const index = calls.length;
			calls.push({
				model,
				context,
				options,
				messagesSnapshot: JSON.parse(JSON.stringify(context.messages)),
			});
			const script = scripts[index];
			if (!script) throw new Error(`Unexpected streamSimple turn ${index + 1}`);
			return {
				async result() {
					if (script.onResult) await script.onResult();
					if (script.throwError) throw script.throwError;
					return {
						role: "assistant",
						api: "openai-completions",
						provider: model.provider,
						model: model.id,
						content: script.content ?? [],
						usage: script.usage ?? { input: 10, output: 5, totalTokens: 15 },
						stopReason: script.stopReason ?? "stop",
						errorMessage: script.errorMessage,
						timestamp: Date.now(),
					};
				},
			};
		},
	};
	registry.defaultModel = modelOverride ?? { provider: "local", id: "exact-active-model", contextWindow: 64000 };
	return registry;
}

function ephemeralQueries(db) {
	return db.db.prepare("SELECT * FROM ephemeral_queries ORDER BY created_at ASC, rowid ASC").all();
}

test("investigateOutputSchema declares all structuredContent fields", () => {
	const props = investigateOutputSchema.properties;
	for (const key of ["id", "mode", "answer", "turns", "lines_provided", "ranges_shown", "ephemeral"]) {
		assert.ok(props[key], `missing required schema field ${key}`);
	}
	for (const key of [
		"regexFallback",
		"budgetExceeded",
		"linesOmittedByCharBudget",
		"lineTextClipped",
		"tokenLimitHit",
		"pendingToolCalls",
		"stoppedAtMaxTurns",
		"rangesOmitted",
		"duplicateReads",
		"aborted",
	]) {
		assert.ok(props[key], `missing optional schema field ${key}`);
	}
	assert.equal(props.duplicateReads.type, "integer");
	assert.equal(props.ranges_shown.type, "array");
	assert.equal(props.ephemeral.type, "boolean");
	assert.equal(props.linesOmittedByCharBudget.type, "integer");
	assert.equal(props.lineTextClipped.type, "boolean");
	assert.equal(props.rangesOmitted.type, "integer");
});

test("investigate pages with read_lines, sends ephemeral header on every turn, and records usage/query", async () => {
	const stdoutTexts = Array.from({ length: 10 }, (_, i) => `out line ${i + 1}`);
	const stderrTexts = ["err one", "err two", "err three"];
	const { db, dir, call } = setupDb(stdoutTexts, stderrTexts);
	const controller = new AbortController();
	const u1 = { input: 100, output: 20, totalTokens: 120 };
	const u2 = { input: 200, output: 30, totalTokens: 230 };
	const registry = makeRegistry([
		{
			content: [toolBlock("tc1", "read_lines", { start_line: 1, end_line: 5, stream: "stdout", limit: 5 })],
			usage: u1,
		},
		{ content: [textBlock("Failure starts at [stdout:3] out line 3.")], usage: u2 },
	]);
	const usageRecords = [];
	const config = makeConfig({
		// Case-variant marker must be overridden, other headers preserved.
		ephemeralHeader: { "X-SESSION-EPHEMERAL": "0", "x-custom": "keep" },
	});
	const deps = {
		db,
		config,
		boundContext,
		model: registry.defaultModel,
		modelRegistry: registry,
		appendUsage: (record) => usageRecords.push(record),
		signal: controller.signal,
	};

	try {
		const result = await investigate(deps, { call, question: "What failed?", maxLinesPerTurn: 10 });

		assert.equal(registry.calls.length, 2, "one ephemeral request per turn");
		for (const captured of registry.calls) {
			assert.equal(captured.options.headers["x-session-ephemeral"], "1");
			assert.equal(captured.options.headers["x-custom"], "keep");
			assert.equal(Object.keys(captured.options.headers).filter((k) => k.toLowerCase() === "x-session-ephemeral").length, 1);
			assert.ok(captured.options.maxTokens <= 2048 && captured.options.maxTokens > 0, "per-turn cap stays within cumulative answer budget");
			assert.equal(captured.options.signal, controller.signal);
			assert.equal(captured.context.systemPrompt, INVESTIGATE_SYSTEM_PROMPT);
			assert.equal(captured.context.tools.length, 1);
			assert.equal(captured.context.tools[0].name, "read_lines");
			assert.equal(captured.context.tools[0].parameters.properties.limit.maximum, 10);
			assert.equal(captured.context.tools[0].parameters.properties.start_line.minimum, 1);
		}
		const initial = registry.calls[0].messagesSnapshot;
		assert.equal(initial.length, 1);
		assert.equal(initial[0].role, "user");
		assert.match(initial[0].content, /call_id: 20260101_000000_000_deadbeef/);
		assert.match(initial[0].content, /purpose: run tests/);
		assert.match(initial[0].content, /command: make test/);
		assert.match(initial[0].content, /exit_code: 1 \(expected 0\)/);
		assert.match(initial[0].content, /stored_lines: stdout 10, stderr 3/);
		assert.match(initial[0].content, /question: What failed\?/);

		const toolResult = registry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.ok(toolResult, "second turn must receive a toolResult message");
		assert.equal(toolResult.toolCallId, "tc1");
		assert.equal(toolResult.toolName, "read_lines");
		assert.equal(toolResult.isError, false);
		assert.ok(toolResult.timestamp > 0);
		const body = toolResult.content[0].text;
		for (let i = 1; i <= 5; i++) assert.ok(body.includes(`[stdout:${i}] out line ${i}`));
		assert.ok(!body.includes("[stdout:6]"), "must not include unrequested lines");
		assert.ok(!body.includes("[stderr:"), "must honor stream filter");

		assert.equal(usageRecords.length, 2, "usage appended per turn");
		assert.deepEqual(usageRecords.map((r) => r.usage), [u1, u2]);
		for (const record of usageRecords) {
			assert.equal(record.kind, "ephemeral");
			assert.equal(record.note, "pi-spool investigate");
			assert.equal(record.provider, "local");
			assert.equal(record.model, "exact-active-model");
		}

		const rows = ephemeralQueries(db);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].mode, "investigate");
		assert.equal(rows[0].call_id, CALL_ID);
		assert.equal(rows[0].pi_session_id, "sess-1");
		assert.equal(rows[0].question, "What failed?");
		assert.equal(rows[0].model, "local/exact-active-model");
		assert.equal(rows[0].lines_provided, 5);
		assert.equal(rows[0].response_chars, result.text.length);
		assert.equal(rows[0].error, null);
		assert.equal(JSON.parse(rows[0].header_sent)["x-session-ephemeral"], "1");

		assert.equal(result.text, "Failure starts at [stdout:3] out line 3.");
		assert.equal(result.details.id, CALL_ID);
		assert.equal(result.details.mode, "investigate");
		assert.equal(result.details.turns, 2);
		assert.equal(result.details.linesProvided, 5);
		assert.deepEqual(result.details.rangesShown, ["stdout:1-5"]);
		assert.equal(result.details.ephemeral, true);
		assert.equal(result.structuredContent.answer, "Failure starts at [stdout:3] out line 3.");
		assert.equal(result.structuredContent.lines_provided, 5);
		assert.deepEqual(result.structuredContent.ranges_shown, ["stdout:1-5"]);
		assert.equal(result.structuredContent.turns, 2);
		assert.equal(result.structuredContent.ephemeral, true);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate returns the answer and records ephemeral_queries even when appendUsage throws", async () => {
	const { db, dir, call } = setupDb(["out line 1", "out line 2"], ["err one"]);
	const registry = makeRegistry([
		{
			content: [toolBlock("tc1", "read_lines", { start_line: 1, end_line: 2, stream: "stdout" })],
			usage: { input: 100, output: 20 },
		},
		{ content: [textBlock("Answer: [stdout:2] out line 2.")], usage: { input: 50, output: 10 } },
	]);
	let usageAttempts = 0;
	const deps = {
		db,
		config: makeConfig(),
		boundContext,
		model: registry.defaultModel,
		modelRegistry: registry,
		appendUsage: () => {
			usageAttempts++;
			throw new Error("telemetry unavailable");
		},
	};
	try {
		const result = await investigate(deps, { call, question: "What is on line 2?", maxLinesPerTurn: 10 });
		assert.equal(usageAttempts, 2, "appendUsage attempted once per turn");
		assert.equal(result.text, "Answer: [stdout:2] out line 2.");
		assert.equal(result.structuredContent.answer, "Answer: [stdout:2] out line 2.");
		const rows = ephemeralQueries(db);
		assert.equal(rows.length, 1, "telemetry row must not be lost");
		assert.equal(rows[0].mode, "investigate");
		assert.equal(rows[0].error, null);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("read_lines enforces maxLinesPerTurn, char budget, and propagates degradation flags", async () => {
	const stdoutTexts = Array.from({ length: 12 }, (_, i) =>
		i === 7 ? `big ${"x".repeat(12000)}` : i === 3 ? "broken (code 9)" : `row ${i + 1}`,
	);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const cappedRegistry = makeRegistry([
			{ content: [toolBlock("tc1", "read_lines", { start_line: 2, end_line: 12, limit: 500 })] },
			{ content: [textBlock("Done.")] },
		]);
		const first = await investigate(
			{ db, config: makeConfig(), boundContext, model: cappedRegistry.defaultModel, modelRegistry: cappedRegistry },
			{ call, question: "Show rows", maxLinesPerTurn: 3 },
		);
		assert.equal(filters[0].limit, 3, "requested limit is capped at maxLinesPerTurn");
		assert.equal(filters[0].start_line, 2);
		assert.equal(filters[0].end_line, 12);
		assert.equal(first.structuredContent.lines_provided, 3);
		assert.deepEqual(first.structuredContent.ranges_shown, ["stdout:2-4"]);
		assert.equal(first.text, "Done.");
		const cappedToolResult = cappedRegistry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.match(cappedToolResult.content[0].text, /\[stdout:2\] row 2/);
		assert.match(cappedToolResult.content[0].text, /\[stdout:4\] broken \(code 9\)/);
		assert.ok(!cappedToolResult.content[0].text.includes("[stdout:5]"));

		// Huge single line must be bounded to ~8192 chars, and char clipping disclosed.
		const hugeRegistry = makeRegistry([
			{ content: [toolBlock("h1", "read_lines", { start_line: 8, end_line: 8 })] },
			{ content: [textBlock("Huge line answer.")] },
		]);
		const huge = await investigate(
			{ db, config: makeConfig(), boundContext, model: hugeRegistry.defaultModel, modelRegistry: hugeRegistry },
			{ call, question: "Show big line", maxLinesPerTurn: 10 },
		);
		assert.equal(huge.text, "Huge line answer.");
		const hugeToolResult = hugeRegistry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.ok(hugeToolResult.content[0].text.length <= 8192 + 300, "tool result stays near 8192 chars");
		assert.match(hugeToolResult.content[0].text, /\[stdout:8\] big/);
		assert.match(hugeToolResult.content[0].text, /line text clipped/);
		assert.ok(!hugeToolResult.content[0].text.includes("lines omitted by char budget"));
		assert.equal(huge.structuredContent.lines_provided, 1);
		assert.deepEqual(huge.structuredContent.ranges_shown, ["stdout:8-8"]);
		assert.equal(huge.structuredContent.lineTextClipped, true);
		assert.equal(huge.structuredContent.linesOmittedByCharBudget, undefined);

		// Invalid regex triggers literal-substring fallback and must propagate the flag.
		const fallbackRegistry = makeRegistry([
			{ content: [toolBlock("f1", "read_lines", { pattern: "(", regex: true })] },
			{ content: [textBlock("Fallback answer.")] },
		]);
		const fallback = await investigate(
			{ db, config: makeConfig(), boundContext, model: fallbackRegistry.defaultModel, modelRegistry: fallbackRegistry },
			{ call, question: "Find broken line", maxLinesPerTurn: 10 },
		);
		assert.equal(fallback.details.regexFallback, true);
		assert.equal(fallback.structuredContent.regexFallback, true);
		const fallbackToolResult = fallbackRegistry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.match(fallbackToolResult.content[0].text, /invalid regex treated as literal substring/);
		assert.match(fallbackToolResult.content[0].text, /\[stdout:4\] broken \(code 9\)/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("maxTurns cap discloses incompleteness; unknown tool and invalid args are isError toolResults", async () => {
	const { db, dir, call } = setupDb(["a", "b", "c"], []);
	const registry = makeRegistry([
		{ content: [toolBlock("t1", "read_lines", { start_line: 1 })] },
		{ content: [toolBlock("t2", "read_lines", { start_line: 2 })] },
		{ content: [textBlock("unreachable")] },
	]);
	const deps = { db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry };

	try {
		const capped = await investigate(deps, { call, question: "Paging", maxTurns: 2 });
		assert.equal(registry.calls.length, 2);
		assert.equal(capped.details.turns, 2);
		assert.match(capped.text, /; stopped at max turns \(2\) with 1 pending tool calls/);
		assert.match(capped.structuredContent.answer, /; stopped at max turns \(2\) with 1 pending tool calls/);
		assert.equal(capped.details.stoppedAtMaxTurns, true);
		assert.equal(capped.details.pendingToolCalls, 1);
		assert.equal(capped.structuredContent.stoppedAtMaxTurns, true);
		assert.equal(capped.structuredContent.pendingToolCalls, 1);
		assert.equal(ephemeralQueries(db)[0].lines_provided, 3, "only delivered lines count");
		assert.equal(capped.structuredContent.lines_provided, 3, "final-turn tool calls are not executed or counted");
		assert.deepEqual(capped.structuredContent.ranges_shown, ["stdout:1-3"]);
		assert.equal(
			registry.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult").length,
			1,
			"no toolResult message for the final-turn pending tool call",
		);
	} finally {
		db.close();
		cleanupDir(dir);
	}

	const second = setupDb(["a", "b"], []);
	const badRegistry = makeRegistry([
		{ content: [toolBlock("bad1", "bash", { command: "echo nope" })] },
		{ content: [toolBlock("bad2", "read_lines", { stream: "stdin", limit: -3 })] },
		{ content: [textBlock("Recovered without tools.")] },
	]);
	const badDeps = {
		db: second.db,
		config: makeConfig(),
		boundContext,
		model: badRegistry.defaultModel,
		modelRegistry: badRegistry,
	};
	try {
		const result = await investigate(badDeps, { call: second.call, question: "Try tools" });
		const turn2 = badRegistry.calls[1].messagesSnapshot;
		const unknown = turn2.find((m) => m.toolCallId === "bad1");
		assert.equal(unknown.isError, true);
		assert.match(unknown.content[0].text, /Unknown tool/);
		const turn3 = badRegistry.calls[2].messagesSnapshot;
		const invalid = turn3.find((m) => m.toolCallId === "bad2");
		assert.equal(invalid.isError, true);
		assert.match(invalid.content[0].text, /Invalid read_lines arguments/);
		assert.match(invalid.content[0].text, /stream/);
		assert.match(invalid.content[0].text, /limit/);
		assert.equal(result.structuredContent.lines_provided, 0);
		assert.deepEqual(result.structuredContent.ranges_shown, []);
		assert.equal(result.text, "Recovered without tools.");
	} finally {
		second.db.close();
		cleanupDir(second.dir);
	}
});

test("error and aborted stopReason throw and record a failed ephemeral_queries row", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	const errorRegistry = makeRegistry([{ content: [textBlock("partial")], stopReason: "error", errorMessage: "rate limit" }]);
	try {
		await assert.rejects(
			investigate(
				{ db, config: makeConfig(), boundContext, model: errorRegistry.defaultModel, modelRegistry: errorRegistry },
				{ call, question: "Why?" },
			),
			/ephemeral investigate failed: rate limit/,
		);
		const rows = ephemeralQueries(db);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].mode, "investigate");
		assert.match(rows[0].error, /rate limit/);
	} finally {
		db.close();
		cleanupDir(dir);
	}

	const aborted = setupDb(["line 1"], []);
	const abortRegistry = makeRegistry([{ content: [], stopReason: "aborted" }]);
	try {
		await assert.rejects(
			investigate(
				{
					db: aborted.db,
					config: makeConfig(),
					boundContext,
					model: abortRegistry.defaultModel,
					modelRegistry: abortRegistry,
				},
				{ call: aborted.call, question: "Why?" },
			),
			/ephemeral investigate failed: model stopped with aborted/,
		);
		assert.match(ephemeralQueries(aborted.db)[0].error, /aborted/);
	} finally {
		aborted.db.close();
		cleanupDir(aborted.dir);
	}
});

test("configured ephemeral model is resolved via modelRegistry.find or throws explicitly", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2"], []);
	const resolved = { provider: "custom", id: "cheap-model", contextWindow: 32000 };
	const registry = makeRegistry([{ content: [toolBlock("t1", "read_lines", { limit: 2 })] }, { content: [textBlock("ok")] }]);
	registry.found.set("custom/cheap-model", resolved);
	const config = makeConfig({ ephemeralModel: "custom/cheap-model" });
	const deps = { db, config, boundContext, model: registry.defaultModel, modelRegistry: registry };

	try {
		const result = await investigate(deps, { call, question: "Check" });
		assert.equal(registry.calls[0].model, resolved);
		assert.equal(registry.calls[1].model, resolved);
		assert.equal(ephemeralQueries(db)[0].model, "custom/cheap-model");
		assert.equal(result.structuredContent.lines_provided, 2);
		assert.deepEqual(result.structuredContent.ranges_shown, ["stdout:1-2"]);

		// Shorthand spec resolves against the active model's provider.
		const shorthand = { provider: "local", id: "fast-model" };
		const shorthandRegistry = makeRegistry([{ content: [textBlock("shorthand ok")] }]);
		shorthandRegistry.found.set("local/fast-model", shorthand);
		await investigate(
			{
				db,
				config: makeConfig({ ephemeralModel: "fast-model" }),
				boundContext,
				model: shorthandRegistry.defaultModel,
				modelRegistry: shorthandRegistry,
			},
			{ call, question: "Check" },
		);
		assert.equal(shorthandRegistry.calls[0].model, shorthand);

		await assert.rejects(
			investigate(
				{ db, config: makeConfig({ ephemeralModel: "missing/nope" }), boundContext, model: registry.defaultModel, modelRegistry: registry },
				{ call, question: "Check" },
			),
			/Configured ephemeral model not found: missing\/nope/,
		);
		assert.match(ephemeralQueries(db).at(-1).error, /Configured ephemeral model not found/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("formatRanges collapses consecutive per-stream line numbers", () => {
	assert.deepEqual(
		formatRanges([
			{ stream: "stdout", line_no: 1 },
			{ stream: "stdout", line_no: 2 },
			{ stream: "stdout", line_no: 3 },
			{ stream: "stderr", line_no: 1 },
			{ stream: "stdout", line_no: 9 },
		]),
		["stdout:1-3", "stderr:1-1", "stdout:9-9"],
	);
	assert.deepEqual(formatRanges([]), []);
});

test("per-turn tool-call and line budgets bound fan-out without db.getLines past the budget", async () => {
	const stdoutTexts = Array.from({ length: 20 }, (_, i) => `row ${i + 1} ${"x".repeat(40)}`);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const fanout = makeRegistry([
			{
				content: Array.from({ length: 10 }, (_, i) =>
					toolBlock(`fan${i}`, "read_lines", { start_line: i + 1, end_line: i + 1, limit: 1 }),
				),
			},
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: fanout.defaultModel, modelRegistry: fanout },
			{ call, question: "Fan out", maxToolCallsPerTurn: 4, maxLinesPerTurn: 6 },
		);
		assert.equal(filters.length, 4, "only the first four tool calls reach db.getLines");
		const assistant = fanout.calls[1].messagesSnapshot.find((m) => m.role === "assistant");
		const emitted = assistant.content.filter((p) => p.type === "toolCall");
		assert.equal(emitted.length, 4, "surplus assistant toolCall parts are dropped, not stubbed");
		const results = fanout.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(results.length, 4, "every retained toolCall gets a toolResult");
		assert.equal(results.filter((r) => r.isError).length, 0);
		assert.deepEqual(results.map((r) => r.toolCallId), emitted.map((c) => c.id));
		assert.equal(result.structuredContent.lines_provided, 4);
		assert.deepEqual(result.structuredContent.ranges_shown, [
			"stdout:1-1",
			"stdout:2-2",
			"stdout:3-3",
			"stdout:4-4",
		]);
		assert.equal(result.text, "Done.");

		// Cumulative line cap across multiple successful tool calls in one turn.
		filters.length = 0;
		const cumulative = makeRegistry([
			{
				content: [
					toolBlock("l1", "read_lines", { start_line: 1, limit: 3 }),
					toolBlock("l2", "read_lines", { start_line: 4, limit: 3 }),
					toolBlock("l3", "read_lines", { start_line: 7, limit: 3 }),
					toolBlock("l4", "read_lines", { start_line: 10, limit: 3 }),
				],
			},
			{ content: [textBlock("Cumulative done.")] },
		]);
		const linesResult = await investigate(
			{ db, config: makeConfig(), boundContext, model: cumulative.defaultModel, modelRegistry: cumulative },
			{ call, question: "Cumulative", maxToolCallsPerTurn: 4, maxLinesPerTurn: 7 },
		);
		assert.deepEqual(filters.map((f) => f.limit), [3, 3, 1], "remaining line budget caps each call");
		const lineResults = cumulative.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(lineResults[3].isError, true);
		assert.match(lineResults[3].content[0].text, /read_lines budget exhausted for this turn/);
		assert.equal(linesResult.structuredContent.lines_provided, 7);
		assert.equal(linesResult.text, "Cumulative done.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("cumulative char budget omits lines truthfully and separates line-text clipping", async () => {
	const stdoutTexts = Array.from({ length: 30 }, (_, i) => `line ${i + 1} ${"x".repeat(50)}`);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				content: [
					toolBlock("c1", "read_lines", { limit: 10 }),
					toolBlock("c2", "read_lines", { start_line: 11, limit: 10 }),
					toolBlock("c3", "read_lines", { start_line: 21, limit: 10 }),
				],
			},
			{ content: [textBlock("Char done.")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 7200 },
				modelRegistry: registry,
			},
			{ call, question: "Char budget" },
		);
		const results = registry.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(results.length, 3);
		assert.equal(results.length - results.filter((r) => r.isError).length, filters.length, "no db.getLines past char exhaustion");
		assert.ok(filters.length < 3, "char exhaustion prevents at least one read_lines call");
		assert.equal(results[0].isError, false);
		assert.match(results[0].content[0].text, /\d+ lines omitted by char budget \(more lines available\)/);
		assert.ok(!results[0].content[0].text.includes("line text clipped"), "omitted lines are not text clipping");
		assert.equal(results[2].isError, true);
		assert.match(results[2].content[0].text, /read_lines budget exhausted for this turn/);
		const totalChars = results.reduce((sum, r) => sum + r.content[0].text.length, 0);
		const totalBudget = Math.max(320, Math.min(32 * 1024, Math.floor(7200 * 0.18 * 2)));
		const turnBudget = Math.max(320, Math.floor(totalBudget / 6));
		assert.ok(totalChars <= turnBudget, `cumulative tool result chars stay within budget (got ${totalChars})`);
		const deliveredLines = results
			.filter((r) => !r.isError)
			.flatMap((r) => r.content[0].text.split("\n").filter((l) => l.startsWith("[stdout:")).length)
			.reduce((sum, n) => sum + n, 0);
		assert.equal(result.structuredContent.lines_provided, deliveredLines);
		assert.equal(result.details.linesOmittedByCharBudget, 10 - deliveredLines);
		assert.equal(result.structuredContent.linesOmittedByCharBudget, 10 - deliveredLines);
		assert.equal(result.structuredContent.lineTextClipped, undefined);
		assert.equal(result.text, "Char done.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("initial stream, pattern, and regex are defaults that read_lines may override; oversized initial patterns throw", async () => {
	const { db, dir, call } = setupDb(["failure stdout", "other stdout"], ["failure detail", "other stderr"]);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				content: [
					toolBlock("c1", "read_lines", {
						stream: "both",
						pattern: "stdout",
						regex: true,
						limit: 10,
					}),
				],
			},
			{ content: [textBlock("Only stderr failure.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Find failure", stream: "stderr", pattern: "failure", regex: false },
		);
		assert.equal(filters.length, 1);
		// Model-supplied read_lines args override the initial defaults, enabling multi-hop search.
		assert.equal(filters[0].stream, "both");
		assert.equal(filters[0].pattern, "stdout");
		assert.equal(filters[0].regex, true);
		const toolResult = registry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.ok(toolResult.content[0].text.includes("[stdout:1] failure stdout"));
		assert.ok(!toolResult.content[0].text.includes("[stderr:"));
		assert.equal(result.structuredContent.lines_provided, 2);
		assert.deepEqual(result.structuredContent.ranges_shown, ["stdout:1-2"]);
		assert.equal(result.text, "Only stderr failure.");

		const badArgs = makeRegistry([{ content: [textBlock("unreachable")] }]);
		await assert.rejects(
			investigate(
				{ db, config: makeConfig(), boundContext, model: badArgs.defaultModel, modelRegistry: badArgs },
				{ call, question: "Too long", pattern: "x".repeat(501) },
			),
			/pattern exceeds 500 characters/,
		);
		assert.equal(badArgs.calls.length, 0, "invalid initial pattern fails before any model request");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("stopReason length on the final answer discloses the token limit", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([{ content: [textBlock("Partial answer")], stopReason: "length" }]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Explain" },
		);
		assert.equal(result.text, "Partial answer; stopped at token limit");
		assert.equal(result.details.tokenLimitHit, true);
		assert.equal(result.structuredContent.tokenLimitHit, true);
		assert.equal(result.structuredContent.answer, "Partial answer; stopped at token limit");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("rangesShown caps at 20 with truthful +N more ranges disclosure and accurate linesProvided", async () => {
	const { db, dir, call } = setupDb(Array.from({ length: 40 }, (_, i) => `row ${i + 1}`), []);
	try {
		const scripts = Array.from({ length: 8 }, (_, turn) => ({
			content: Array.from({ length: 4 }, (_, i) => {
				const lineNo = turn * 4 + i + 1;
				return toolBlock(`r${turn}_${i}`, "read_lines", { start_line: lineNo, end_line: lineNo, limit: 1 });
			}),
		}));
		const registry = makeRegistry(scripts);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Many ranges", maxTurns: 8 },
		);
		assert.equal(result.structuredContent.lines_provided, 28, "7 executed turns x 4 delivered lines");
		assert.equal(result.details.rangesShown.length, 20);
		assert.equal(result.structuredContent.ranges_shown.length, 20);
		assert.match(result.text, /; stopped at max turns \(8\) with 4 pending tool calls; \+8 more ranges/);
		assert.equal(result.details.rangesOmitted, 8);
		assert.equal(result.structuredContent.rangesOmitted, 8);
		assert.equal(result.details.pendingToolCalls, 4);
		assert.equal(result.details.stoppedAtMaxTurns, true);
		assert.equal(ephemeralQueries(db)[0].lines_provided, 28);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("small contextWindow clamps the char budget and direct API zero values clamp to 1", async () => {
	const { db, dir, call } = setupDb(Array.from({ length: 100 }, (_, i) => `row ${i + 1} ${"x".repeat(80)}`), []);
	try {
		const small = makeRegistry([
			{ content: [toolBlock("s1", "read_lines", { limit: 100 })] },
			{ content: [textBlock("Small model done.")] },
		]);
		small.defaultModel = { provider: "local", id: "tiny", contextWindow: 4096 };
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: small.defaultModel, modelRegistry: small },
			{ call, question: "Small window" },
		);
		const toolResult = small.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		// floor(4096 * 0.5 * 2.5) = 5120, below the 8192 default.
		assert.ok(toolResult.content[0].text.length <= 5120, `bounded by small contextWindow (${toolResult.content[0].text.length})`);
		assert.match(toolResult.content[0].text, /\d+ lines omitted by char budget \(more lines available\)/);
		assert.ok(result.structuredContent.lines_provided > 0);
		assert.ok(result.structuredContent.lines_provided < 100);
		assert.equal(result.text, "Small model done.");

		const clamped = makeRegistry([{ content: [textBlock("One turn.")] }]);
		const one = await investigate(
			{ db, config: makeConfig(), boundContext, model: clamped.defaultModel, modelRegistry: clamped },
			{ call, question: "Clamp", maxTurns: 0, maxLinesPerTurn: -5, maxToolCallsPerTurn: 0 },
		);
		assert.equal(clamped.calls.length, 1);
		assert.equal(one.details.turns, 1);
		assert.equal(clamped.calls[0].context.tools[0].parameters.properties.limit.maximum, 1);
		assert.equal(one.text, "One turn.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("cumulative char budget is divided across turns and disclosed in the read_lines description", async () => {
	const stdoutTexts = Array.from({ length: 100 }, (_, i) => `row ${i + 1} ${"x".repeat(80)}`);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	try {
		const maxTurns = 4;
		const totalBudget = 1600;
		const turnBudget = Math.max(320, Math.floor(totalBudget / maxTurns));
		const registry = makeRegistry([
			{ content: [toolBlock("t1", "read_lines", { start_line: 1, limit: 100 })] },
			{ content: [toolBlock("t2", "read_lines", { start_line: 20, limit: 100 })] },
			{ content: [toolBlock("t3", "read_lines", { start_line: 40, limit: 100 })] },
			{ content: [textBlock("Budget done.")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: Math.round(totalBudget / (0.18 * 2)) + 1 },
				modelRegistry: registry,
			},
			{ call, question: "Cumulative", maxTurns },
		);
		assert.equal(registry.calls.length, 4);
		const description = registry.calls[0].context.tools[0].description;
		assert.match(description, /~400 characters across all results/);
		assert.ok(!description.includes("~8192 characters"), "description reflects the effective per-turn budget");
		const allResults = registry.calls[3].messagesSnapshot.filter((m) => m.role === "toolResult");
		let cumulative = 0;
		for (const id of ["t1", "t2", "t3"]) {
			const results = allResults.filter((r) => r.toolCallId === id);
			assert.ok(results.length >= 1);
			assert.ok(results.some((r) => !r.isError), `${id} delivers at least one read_lines result`);
			const chars = results.reduce((sum, r) => sum + r.content[0].text.length, 0);
			assert.ok(chars <= turnBudget, `${id} tool results within ${turnBudget} chars (got ${chars})`);
			cumulative += chars;
		}
		assert.ok(cumulative <= totalBudget, `cumulative tool-result chars stay within ${totalBudget} (got ${cumulative})`);
		assert.ok(cumulative < 3 * totalBudget, "turns do not each accumulate a full context window");
		assert.equal(result.text, "Budget done.");
		assert.ok(result.structuredContent.lines_provided > 0);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("stopReason length with tool calls discloses token limit alongside pending calls", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2"], []);
	try {
		const finalTurn = makeRegistry([
			{ content: [toolBlock("t1", "read_lines", { limit: 1 })], stopReason: "length" },
		]);
		const capped = await investigate(
			{ db, config: makeConfig(), boundContext, model: finalTurn.defaultModel, modelRegistry: finalTurn },
			{ call, question: "Explain", maxTurns: 1 },
		);
		assert.equal(capped.details.tokenLimitHit, true);
		assert.equal(capped.structuredContent.tokenLimitHit, true);
		assert.equal(capped.details.pendingToolCalls, 1);
		assert.match(capped.text, /stopped at token limit/);
		assert.match(capped.text, /stopped at max turns \(1\) with 1 pending tool calls/);

		const midTurn = makeRegistry([
			{ content: [toolBlock("t2", "read_lines", { limit: 1 })], stopReason: "length" },
			{ content: [textBlock("Done.")] },
		]);
		const resumed = await investigate(
			{ db, config: makeConfig(), boundContext, model: midTurn.defaultModel, modelRegistry: midTurn },
			{ call, question: "Explain" },
		);
		assert.equal(resumed.details.tokenLimitHit, true);
		assert.match(resumed.text, /Done\.; stopped at token limit/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("rangesOmitted is reported and +N more ranges survives boundContext clipping", async () => {
	const { db, dir, call } = setupDb(Array.from({ length: 60 }, (_, i) => `row ${i + 1}`), []);
	const cappedBound = (text) => boundContext(text, 1600);
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { pattern: "^row [0-9]*[13579]$", limit: 100 })] },
			{ content: [textBlock("B".repeat(3000))] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext: cappedBound, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Clipped answer", maxTurns: 2 },
		);
		assert.equal(result.details.rangesShown.length, 20);
		assert.equal(result.details.rangesOmitted, 10);
		assert.equal(result.structuredContent.rangesOmitted, 10);
		assert.match(result.text, /; \+10 more ranges/);
		assert.ok(result.text.length <= 1600, `bounded answer stays within cap (${result.text.length})`);
		assert.equal(result.structuredContent.answer, result.text);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("ephemeral read_lines results are not re-clipped by the main-session bounder", async () => {
	const longLines = Array.from({ length: 200 }, (_, i) => `row ${i + 1} ${"x".repeat(80)}`);
	const { db, dir, call } = setupDb(longLines, []);
	try {
		// max_turns: 2 yields ~16 KiB/turn > the main bounder's 10 KiB default.
		const registry = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { limit: 1000 })] },
			{ content: [textBlock("Done.")] },
		]);
		const mainBound = (text) => boundContext(text, 10 * 1024);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext: mainBound, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Large page", maxTurns: 2 },
		);
		const toolResult = registry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		const delivered = toolResult.content[0].text.split("\n").filter((l) => /^\[stdout:\d+\] /.test(l));
		assert.equal(result.structuredContent.lines_provided, delivered.length, "accounting matches delivered lines");
		assert.equal(result.details.linesOmittedByCharBudget, longLines.length - delivered.length);
		assert.ok(!toolResult.content[0].text.includes("… [result clipped]"), "main bounder did not clip tool result");
		assert.ok(toolResult.content[0].text.length > 10 * 1024, "ephemeral budget exceeds main cap");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("small main-session bounder does not truncate delivered read_lines lines", async () => {
	const shortLines = Array.from({ length: 100 }, (_, i) => `line ${i + 1} short`);
	const { db, dir, call } = setupDb(shortLines, []);
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { limit: 100 })] },
			{ content: [textBlock("Done.")] },
		]);
		const smallBound = (text) => boundContext(text, 2048);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext: smallBound, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "All short lines" },
		);
		const toolResult = registry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		const delivered = toolResult.content[0].text.split("\n").filter((l) => /^\[stdout:\d+\] /.test(l));
		assert.equal(delivered.length, 100);
		assert.equal(result.structuredContent.lines_provided, 100);
		assert.equal(result.details.linesOmittedByCharBudget, undefined);
		assert.ok(!toolResult.content[0].text.includes("… [result clipped]"));
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate uses fresh per-scan regex budgets under a cumulative ceiling and discloses expiry", async () => {
	const { db, dir, call } = setupDb(["alpha", "beta", "gamma"], []);
	const budgets = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		if (filter?.regex_budget) budgets.push(filter.regex_budget);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { pattern: "a", limit: 1 })] },
			{ content: [toolBlock("r2", "read_lines", { pattern: "b", start_line: 2, limit: 1 })] },
			{ content: [textBlock("Shared budget done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Shared budget" },
		);
		assert.equal(budgets.length, 2);
		assert.notEqual(budgets[0], budgets[1], "each db.getLines scan receives a fresh RegexBudget");
		assert.ok(
			budgets[1].deadlineMs <= budgets[0].deadlineMs + 20,
			"cumulative scan deadline is not reset per turn",
		);
		assert.ok(budgets[0].calls >= 1, "regex tests are still bounded by the scan budget");
		assert.equal(result.details.budgetExceeded, undefined);

		// Expire the scan budget before a further read: degradation is disclosed, not silent.
		const expiring = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { pattern: ".*.*.*b", limit: 10 })] },
			{ content: [textBlock("After expiry")] },
		]);
		db.getLines = (id, filter) => {
			const scanBudget = filter?.regex_budget;
			if (scanBudget) scanBudget.deadlineMs = Date.now() - 1;
			return rawGetLines(id, filter);
		};
		const expired = await investigate(
			{ db, config: makeConfig(), boundContext, model: expiring.defaultModel, modelRegistry: expiring },
			{ call, question: "Expired budget" },
		);
		assert.equal(expired.details.budgetExceeded, true);
		assert.equal(expired.structuredContent.budgetExceeded, true);
		const expiredToolResult = expiring.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.match(expiredToolResult.content[0].text, /regex budget exceeded — partial results/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("model inference latency longer than the regex budget does not expire read_lines scans", async () => {
	const { db, dir, call } = setupDb(["ERROR needle here", "other line"], []);
	const budgets = [];
	const realNow = Date.now;
	const clock = { now: realNow() };
	Date.now = () => clock.now;
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		if (filter?.regex_budget) budgets.push(filter.regex_budget);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				// 1100ms > the 1000ms cumulative regex scan ceiling; only model latency.
				onResult: async () => {
					clock.now += 1100;
				},
				content: [toolBlock("r1", "read_lines", { pattern: "needle", limit: 10 })],
			},
			{ content: [textBlock("Found [stdout:1] ERROR needle here")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Find needle" },
		);
		assert.equal(result.details.budgetExceeded, undefined);
		assert.equal(result.structuredContent.budgetExceeded, undefined);
		assert.equal(result.details.linesProvided, 1);
		assert.equal(budgets.length, 1);
		assert.equal(budgets[0].deadlineMs, clock.now + 1000, "scan starts with a full regex budget after model latency");
		const toolResult = registry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.equal(toolResult.isError, false);
		assert.ok(!toolResult.content[0].text.includes("regex budget exceeded"));
		assert.ok(toolResult.content[0].text.includes("[stdout:1] ERROR needle here"));
		assert.equal(result.text, "Found [stdout:1] ERROR needle here");
		for (const captured of registry.calls) {
			assert.equal(captured.options.headers["x-session-ephemeral"], "1");
		}
	} finally {
		Date.now = realNow;
		db.close();
		cleanupDir(dir);
	}
});

test("cumulative regex scan ceiling is enforced across multiple patterned reads", async () => {
	const { db, dir, call } = setupDb(["ERROR needle one", "ERROR needle two", "other"], []);
	const budgets = [];
	const realNow = Date.now;
	const clock = { now: realNow() };
	const start = clock.now;
	Date.now = () => clock.now;
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		if (filter?.regex_budget) budgets.push(filter.regex_budget);
		// Simulate 600ms of actual regex scanning per call (no model latency charged).
		clock.now += 600;
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				// 5000ms of local model inference must not consume the scan budget.
				onResult: async () => {
					clock.now += 5000;
				},
				content: [toolBlock("r1", "read_lines", { pattern: "needle", limit: 10 })],
			},
			{ content: [toolBlock("r2", "read_lines", { pattern: "needle", start_line: 2, limit: 10 })] },
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Find needles" },
		);
		assert.equal(budgets.length, 2);
		assert.notEqual(budgets[0], budgets[1], "fresh scan budget per read_lines call");
		assert.equal(budgets[0].deadlineMs, start + 5000 + 1000, "first scan gets the full 1000ms ceiling");
		assert.equal(budgets[1].deadlineMs, budgets[0].deadlineMs, "second scan keeps the same cumulative ceiling");
		const firstToolResult = registry.calls[1].messagesSnapshot.find((m) => m.toolCallId === "r1");
		assert.ok(firstToolResult.content[0].text.includes("[stdout:1] ERROR needle one"));
		assert.ok(!firstToolResult.content[0].text.includes("regex budget exceeded"));
		const secondToolResult = registry.calls[2].messagesSnapshot.find((m) => m.toolCallId === "r2");
		assert.match(secondToolResult.content[0].text, /regex budget exceeded — partial results/);
		assert.equal(result.details.budgetExceeded, true);
		assert.equal(result.structuredContent.budgetExceeded, true);
		assert.ok(result.details.linesProvided >= 1, "lines from scans within budget are still delivered");
	} finally {
		Date.now = realNow;
		db.close();
		cleanupDir(dir);
	}
});

test("slow literal and no-pattern reads do not consume the cumulative regex budget", async () => {
	const { db, dir, call } = setupDb(["first line", "ERROR needle here", "third line"], []);
	const budgets = [];
	const filters = [];
	const realNow = Date.now;
	const clock = { now: realNow() };
	Date.now = () => clock.now;
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		if (filter?.regex_budget) budgets.push(filter.regex_budget);
		// Two slow non-regex scans (>1000ms combined), then a short regex scan.
		clock.now += typeof filter?.pattern === "string" && filter.pattern !== "" && filter.regex !== false ? 10 : 600;
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { pattern: "first", regex: false, limit: 1 })] },
			{ content: [toolBlock("r2", "read_lines", { limit: 1 })] },
			{ content: [toolBlock("r3", "read_lines", { pattern: "needle", limit: 10 })] },
			{ content: [textBlock("Found [stdout:2] ERROR needle here")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Find needle" },
		);
		assert.equal(filters.length, 3);
		assert.equal("regex_budget" in filters[0], false, "literal scan has no regex_budget");
		assert.equal("regex_budget" in filters[1], false, "no-pattern scan has no regex_budget");
		assert.equal(budgets.length, 1, "only the patterned scan gets a RegexBudget");
		assert.equal(budgets[0].deadlineMs, clock.now + 990, "patterned scan keeps the full 1000ms ceiling");
		assert.equal(result.details.budgetExceeded, undefined);
		assert.equal(result.structuredContent.budgetExceeded, undefined);
		const patternedToolResult = registry.calls[3].messagesSnapshot.find((m) => m.toolCallId === "r3");
		assert.equal(patternedToolResult.isError, false);
		assert.ok(patternedToolResult.content[0].text.includes("[stdout:2] ERROR needle here"));
		assert.ok(!patternedToolResult.content[0].text.includes("regex budget exceeded"));
		assert.equal(result.details.linesProvided, 3);
	} finally {
		Date.now = realNow;
		db.close();
		cleanupDir(dir);
	}
});

test("per-turn char budget floor never multiplies past the cumulative ceiling", async () => {
	const { db, dir, call } = setupDb(Array.from({ length: 50 }, (_, i) => `line ${i + 1} ${"x".repeat(30)}`), []);
	try {
		const totalBudget = 320; // contextWindow 256 -> floor(256 * 1.25) = 320
		const registry = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { limit: 20 })] },
			{ content: [toolBlock("r2", "read_lines", { limit: 20 })] },
			{ content: [toolBlock("r3", "read_lines", { limit: 20 })] },
			{ content: [textBlock("Done.")] },
		]);
		await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 256 },
				modelRegistry: registry,
			},
			{ call, question: "Tiny budget", maxTurns: 8 },
		);
		const allResults = registry.calls[3].messagesSnapshot.filter((m) => m.role === "toolResult");
		const cumulative = allResults.reduce((sum, r) => sum + r.content[0].text.length + 1, 0);
		assert.ok(cumulative <= totalBudget, `cumulative tool-result chars ${cumulative} <= ${totalBudget}`);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("a throwing boundContext on the error path does not mask the real failure or drop telemetry", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([
			{ content: [textBlock("")], stopReason: "error", errorMessage: "provider boom" },
		]);
		const throwingBound = () => {
			throw new Error("bounder broken");
		};
		await assert.rejects(
			investigate(
				{ db, config: makeConfig(), boundContext: throwingBound, model: registry.defaultModel, modelRegistry: registry },
				{ call, question: "Fail" },
			),
			/provider boom/,
		);
	} finally {
		db.close();
	}
	const { DatabaseSync } = await import("node:sqlite");
	const check = new DatabaseSync(join(dir, "calls.sqlite"));
	try {
		const rows = check.prepare("SELECT error, mode FROM ephemeral_queries").all();
		assert.equal(rows.length, 1);
		assert.equal(rows[0].mode, "investigate");
		assert.match(rows[0].error, /provider boom/);
	} finally {
		check.close();
		cleanupDir(dir);
	}
});

test("long stored lines stay identified in read_lines even with a tiny main bounder", async () => {
	const { db, dir, call } = setupDb(["A".repeat(12000)], []);
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("r1", "read_lines", { limit: 1 })] },
			{ content: [textBlock("Done.")] },
		]);
		const tinyBound = (text) => boundContext(text, 2048);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext: tinyBound, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Long line" },
		);
		const toolResult = registry.calls[1].messagesSnapshot.find((m) => m.role === "toolResult");
		assert.match(toolResult.content[0].text, /^\[stdout:1\] /m, "line identity survives clipping");
		assert.ok(!toolResult.content[0].text.startsWith("… [result clipped]"));
		assert.equal(result.structuredContent.lines_provided, 1);
		assert.equal(result.details.lineTextClipped, true);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate initial prompt renders the full expected_ec_spec, not the legacy numeric fallback", async () => {
	const { db, dir } = setupDb(["line 1"], []);
	try {
		for (const spec of ["[0,1]", "any", "7", null]) {
			db.db.prepare("UPDATE calls SET expected_ec = 0, expected_ec_spec = ? WHERE id = ?").run(spec, CALL_ID);
			const call = db.getCall(CALL_ID);
			const registry = makeRegistry([{ content: [textBlock("ok")] }]);
			await investigate(
				{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
				{ call, question: "Summarize" },
			);
			const expected = spec === "[0,1]" ? "(expected 0|1)"
				: spec === "any" ? "(expected any)"
					: spec === "7" ? "(expected 7)" : "(expected 0)";
			assert.ok(
				registry.calls[0].messagesSnapshot[0].content.includes(`exit_code: 1 ${expected}`),
				`expected ${expected} in investigate metadata`,
			);
		}
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("repeated read_lines calls across turns are skipped without re-querying the DB or double-counting lines", async () => {
	const stdoutTexts = ["PASS one", "FAIL two", "FAIL three", "PASS four"];
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("dup1", "read_lines", { pattern: "FAIL", limit: 10 })] },
			{ content: [toolBlock("dup2", "read_lines", { pattern: "FAIL", limit: 10 })] },
			{ content: [textBlock("Found the FAIL lines.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "What failed?", pattern: "FAIL", regex: true },
		);
		assert.equal(filters.length, 1, "db.getLines invoked once for the repeated call");
		assert.deepEqual(filters[0].pattern, "FAIL");
		assert.equal(filters[0].regex, true);
		assert.equal(filters[0].limit, 10);

		const firstToolResult = registry.calls[1].messagesSnapshot.find((m) => m.toolCallId === "dup1");
		const secondToolResult = registry.calls[2].messagesSnapshot.find((m) => m.toolCallId === "dup2");
		assert.equal(firstToolResult.isError, false);
		assert.match(firstToolResult.content[0].text, /\[stdout:2\] FAIL two/);
		assert.equal(secondToolResult.isError, false);
		assert.match(
			secondToolResult.content[0].text,
			/Already read these exact lines in turn 1; choose a different range\/pattern or answer now\./,
		);
		assert.ok(!secondToolResult.content[0].text.includes("[stdout:2]"), "no lines delivered on the duplicate");

		assert.equal(result.details.linesProvided, 2, "linesProvided is not doubled");
		assert.equal(result.structuredContent.lines_provided, 2);
		assert.deepEqual(result.details.rangesShown, ["stdout:2-3"]);
		assert.deepEqual(result.structuredContent.ranges_shown, ["stdout:2-3"]);
		assert.equal(result.details.linesOmittedByCharBudget, undefined);
		assert.equal(result.details.duplicateReads, 1);
		assert.equal(result.structuredContent.duplicateReads, 1);
		assert.equal(ephemeralQueries(db)[0].lines_provided, 2);
		assert.match(result.text, /Found the FAIL lines\.; 1 duplicate reads skipped/);
		assert.match(
			registry.calls[0].context.systemPrompt,
			/Do not re-read the same range or pattern twice/,
		);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("read_lines signature collapses default-equivalent args, preserves pattern case, and executes distinct args", async () => {
	const stdoutTexts = ["FAIL alpha", "fail beta", "PASS gamma", "FAIL delta"];
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("n1", "read_lines", { pattern: "FAIL", limit: 10 })] },
			{
				content: [
					toolBlock("n2", "read_lines", {
						pattern: "FAIL",
						stream: "both",
						regex: true,
						start_line: 1,
						limit: 10,
					}),
				],
			},
			{ content: [toolBlock("n3", "read_lines", { pattern: "fail", limit: 10 })] },
			{ content: [toolBlock("n4", "read_lines", { pattern: "FAIL", start_line: 3, limit: 10 })] },
			{ content: [toolBlock("n5", "read_lines", { pattern: "FAIL", limit: 5 })] },
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Compare filters" },
		);
		assert.equal(filters.length, 4, "only the default-equivalent n2 call is skipped");
		assert.deepEqual(
			filters.map((f) => [f.pattern, f.start_line ?? null, f.limit]),
			[
				["FAIL", null, 10],
				["fail", null, 10],
				["FAIL", 3, 10],
				["FAIL", null, 5],
			],
		);
		const dup = registry.calls[2].messagesSnapshot.find((m) => m.toolCallId === "n2");
		assert.match(dup.content[0].text, /Already read these exact lines in turn 1/);
		assert.equal(result.details.duplicateReads, 1);
		assert.equal(result.structuredContent.duplicateReads, 1);
		assert.match(result.text, /Done\.; 1 duplicate reads skipped/);

		// Empty pattern and omitted pattern are equivalent, and an irrelevant regex flag does not
		// split the key; distinct limits still execute normally.
		filters.length = 0;
		const plain = makeRegistry([
			{ content: [toolBlock("p1", "read_lines", { start_line: 1, limit: 2 })] },
			{
				content: [
					toolBlock("p2", "read_lines", {
						start_line: 1,
						stream: "both",
						pattern: "",
						regex: false,
						limit: 2,
					}),
				],
			},
			{ content: [toolBlock("p3", "read_lines", { limit: 3 })] },
			{ content: [textBlock("Plain done.")] },
		]);
		const plainResult = await investigate(
			{ db, config: makeConfig(), boundContext, model: plain.defaultModel, modelRegistry: plain },
			{ call, question: "Plain ranges", maxLinesPerTurn: 10 },
		);
		assert.equal(filters.length, 2);
		assert.deepEqual(filters.map((f) => f.limit), [2, 3]);
		const plainDup = plain.calls[2].messagesSnapshot.find((m) => m.toolCallId === "p2");
		assert.match(plainDup.content[0].text, /Already read these exact lines in turn 1/);
		assert.equal(plainResult.details.duplicateReads, 1);
		assert.equal(plainResult.details.linesProvided, 5, "2 + 3 delivered lines, duplicate not counted");
		assert.equal(plainResult.text, "Plain done.; 1 duplicate reads skipped");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("deduplication signature stays stable within a turn as the remaining per-turn line budget shrinks", async () => {
	const stdoutTexts = Array.from({ length: 10 }, (_, i) => `row ${i + 1}`);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		// The signature clamps to maxLinesPerTurn (12), not maxLinesPerTurn - turnLinesUsed:
		// otherwise the two repeated start_line=6 reads would sign 7, then 2, and re-deliver
		// rows 6-10 twice (15 lines provided for 10 unique lines).
		// db.getLines still receives the remaining per-turn line budget (7 on the second read).
		const registry = makeRegistry([
			{
				content: [
					toolBlock("small", "read_lines", { start_line: 1, limit: 5 }),
					toolBlock("rest1", "read_lines", { start_line: 6 }),
					toolBlock("rest2", "read_lines", { start_line: 6 }),
					toolBlock("rest3", "read_lines", { start_line: 6, limit: 100 }),
				],
			},
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "What are the first rows?", maxLinesPerTurn: 12 },
		);
		assert.equal(filters.length, 2, "identical effective limits are deduplicated despite shrinking remaining lines");
		assert.deepEqual(
			filters.map((f) => [f.start_line ?? null, f.limit]),
			[[1, 5], [6, 7]],
		);
		for (const id of ["rest2", "rest3"]) {
			const dup = registry.calls[1].messagesSnapshot.find((m) => m.toolCallId === id);
			assert.match(dup.content[0].text, /Already read these exact lines in turn 1/);
		}
		assert.equal(result.details.linesProvided, 10, "same lines are not delivered twice");
		assert.equal(result.structuredContent.lines_provided, 10);
		assert.deepEqual(result.details.rangesShown, ["stdout:1-5", "stdout:6-10"]);
		assert.equal(result.details.duplicateReads, 2);
		assert.equal(result.structuredContent.duplicateReads, 2);
		assert.equal(ephemeralQueries(db)[0].lines_provided, 10);
		assert.match(result.text, /Done\.; 2 duplicate reads skipped/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("char-clipped read_lines results are not deduplicated so the model can retry the same range", async () => {
	const stdoutTexts = Array.from({ length: 60 }, (_, i) => `row ${i + 1} ${"x".repeat(60)}`);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("c1", "read_lines", { limit: 60 })] },
			{ content: [toolBlock("c2", "read_lines", { limit: 60 })] },
			{ content: [textBlock("Paged through the rest.")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 1800 },
				modelRegistry: registry,
			},
			{ call, question: "Read all rows" },
		);
		assert.equal(filters.length, 2, "retry of a char-truncated read must reach db.getLines again");
		const reads = ["c1", "c2"].map((id, i) =>
			registry.calls[i + 1].messagesSnapshot.find((m) => m.toolCallId === id),
		);
		for (const r of reads) {
			assert.equal(r.isError, false);
			assert.match(r.content[0].text, /lines omitted by char budget/);
			assert.doesNotMatch(r.content[0].text, /Already read these exact lines/);
		}
		assert.equal(result.details.duplicateReads, undefined);
		const deliveredTotal = reads.reduce(
			(sum, r) => sum + r.content[0].text.split("\n").filter((l) => /^\[stdout:\d+\] /.test(l)).length,
			0,
		);
		assert.equal(result.structuredContent.lines_provided, deliveredTotal);
		assert.ok(result.details.linesOmittedByCharBudget > 0);
		assert.equal(result.text, "Paged through the rest.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("malformed read_lines JSON arguments produce an isError toolResult instead of a silent default read", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2"], []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				content: [
					toolBlock("bad1", "read_lines", "{not json"),
					toolBlock("bad2", "read_lines", "[1, 2, 3]"),
				],
			},
			{ content: [textBlock("Recovered without reading.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Check arguments" },
		);
		assert.equal(filters.length, 0, "malformed arguments must never trigger a default db.getLines read");
		const results = registry.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(results.length, 2);
		for (const r of results) {
			assert.equal(r.isError, true);
			assert.match(r.content[0].text, /^Invalid read_lines JSON arguments/);
		}
		assert.equal(result.structuredContent.lines_provided, 0);
		assert.equal(result.text, "Recovered without reading.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("accumulated answer text is preserved when ending on a tool-call-only turn", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2"], []);
	try {
		const maxTurnsRegistry = makeRegistry([
			{
				content: [
					textBlock("Partial finding from turn 1"),
					toolBlock("t1", "read_lines", { start_line: 1, limit: 1 }),
				],
			},
			{ content: [toolBlock("t2", "read_lines", { start_line: 2, limit: 1 })] },
		]);
		const capped = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: maxTurnsRegistry.defaultModel,
				modelRegistry: maxTurnsRegistry,
			},
			{ call, question: "Explain", maxTurns: 2 },
		);
		assert.equal(capped.text, "Partial finding from turn 1; stopped at max turns (2) with 1 pending tool calls");
		assert.equal(capped.structuredContent.answer, capped.text);
		assert.equal(ephemeralQueries(db)[0].response_chars, capped.text.length);

		const noToolCallsRegistry = makeRegistry([
			{
				content: [
					textBlock("Earlier explanation"),
					toolBlock("t1", "read_lines", { start_line: 1, limit: 1 }),
				],
			},
			{ content: [] },
		]);
		const emptyFinal = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: noToolCallsRegistry.defaultModel,
				modelRegistry: noToolCallsRegistry,
			},
			{ call, question: "Explain", maxTurns: 2 },
		);
		assert.equal(emptyFinal.text, "Earlier explanation");
		assert.equal(emptyFinal.structuredContent.answer, "Earlier explanation");
		assert.equal(emptyFinal.details.stoppedAtMaxTurns, undefined);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("abort signal stops the loop before issuing a streamSimple turn and discloses ; aborted", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2"], []);
	try {
		const preAborted = new AbortController();
		preAborted.abort();
		const preRegistry = makeRegistry([{ content: [textBlock("should not happen")] }]);
		const preResult = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: preRegistry.defaultModel,
				modelRegistry: preRegistry,
				signal: preAborted.signal,
			},
			{ call, question: "Explain" },
		);
		assert.equal(preRegistry.calls.length, 0, "no model request after pre-abort");
		assert.equal(preResult.text, "(no final answer); aborted");
		assert.equal(preResult.details.aborted, true);
		assert.equal(preResult.structuredContent.aborted, true);
		assert.equal(preResult.details.turns, 0);

		const midController = new AbortController();
		const midRegistry = makeRegistry([
			{
				onResult: () => midController.abort(),
				content: [textBlock("Partial turn 1"), toolBlock("t1", "read_lines", { limit: 1 })],
			},
		]);
		const midResult = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: midRegistry.defaultModel,
				modelRegistry: midRegistry,
				signal: midController.signal,
			},
			{ call, question: "Explain" },
		);
		assert.equal(midRegistry.calls.length, 1, "abort must prevent the next turn's streamSimple");
		assert.equal(midResult.text, "Partial turn 1; aborted");
		assert.equal(midResult.details.aborted, true);
		assert.equal(midResult.details.turns, 1);
		assert.equal(midResult.structuredContent.aborted, true);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("empty and duplicate toolCallIds are synthesized so toolCall and toolResult ids match", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2", "line 3", "line 4"], []);
	try {
		const registry = makeRegistry([
			{
				content: [
					toolBlock("", "read_lines", { start_line: 1, limit: 1 }),
					toolBlock("dup", "read_lines", { start_line: 2, limit: 1 }),
					toolBlock("dup", "read_lines", { start_line: 3, limit: 1 }),
					toolBlock("read_lines_1_0", "read_lines", { start_line: 4, limit: 1 }),
				],
			},
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Read rows" },
		);
		const turn2 = registry.calls[1].messagesSnapshot;
		const turn1 = turn2[1];
		const toolResults = turn2.filter((m) => m.role === "toolResult");
		const expectedIds = ["read_lines_1_0", "dup", "read_lines_1_2", "read_lines_1_3"];
		assert.deepEqual(toolResults.map((m) => m.toolCallId), expectedIds);
		assert.deepEqual(
			turn1.content.filter((part) => part.type === "toolCall").map((part) => part.id),
			expectedIds,
			"assistant toolCall ids must match their toolResult ids",
		);
		assert.equal(new Set(expectedIds).size, expectedIds.length);
		assert.equal(result.structuredContent.lines_provided, 4);
		assert.equal(result.text, "Done.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("a db.getLines error mid-loop becomes an isError toolResult without losing prior reads", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2", "line 3"], []);
	const calls = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		calls.push(filter);
		if (calls.length === 2) throw new Error("SQLITE_IOERR: disk error");
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				content: [
					toolBlock("ok1", "read_lines", { start_line: 1, limit: 1 }),
					toolBlock("fail1", "read_lines", { start_line: 2, limit: 1 }),
					toolBlock("ok2", "read_lines", { start_line: 3, limit: 1 }),
				],
			},
			{ content: [textBlock("Recovered with two lines.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Read rows" },
		);
		assert.equal(calls.length, 3);
		const results = registry.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(results.length, 3);
		assert.equal(results[0].isError, false);
		assert.match(results[0].content[0].text, /\[stdout:1\] line 1/);
		assert.equal(results[1].isError, true);
		assert.match(results[1].content[0].text, /SQLITE_IOERR: disk error/);
		assert.equal(results[2].isError, false);
		assert.match(results[2].content[0].text, /\[stdout:3\] line 3/);
		assert.equal(result.structuredContent.lines_provided, 2);
		assert.deepEqual(result.structuredContent.ranges_shown, ["stdout:1-1", "stdout:3-3"]);
		assert.equal(result.text, "Recovered with two lines.");
		const rows = ephemeralQueries(db);
		assert.equal(rows.length, 1);
		assert.equal(rows[0].error, null);
		assert.equal(rows[0].lines_provided, 2);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("per-call storage errors are reported via onStorageError without aborting the loop", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2", "line 3"], []);
	const storageErrors = [];
	let getLinesCalls = 0;
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		getLinesCalls++;
		if (getLinesCalls === 2) {
			throw Object.assign(new Error("SQLITE_IOERR: disk error"), { code: "SQLITE_IOERR" });
		}
		if (getLinesCalls === 3) throw new Error("not a storage failure");
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				content: [
					toolBlock("ok1", "read_lines", { start_line: 1, limit: 1 }),
					toolBlock("fail1", "read_lines", { start_line: 2, limit: 1 }),
					toolBlock("fail2", "read_lines", { start_line: 3, limit: 1 }),
				],
			},
			{ content: [textBlock("Recovered.")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: registry.defaultModel,
				modelRegistry: registry,
				onStorageError: (message) => storageErrors.push(message),
			},
			{ call, question: "Read rows" },
		);
		assert.equal(getLinesCalls, 3, "a per-call error does not abort the loop");
		assert.deepEqual(storageErrors, ["SQLITE_IOERR: disk error"], "only the storage error is reported");
		const results = registry.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(results.length, 3);
		assert.equal(results[0].isError, false);
		assert.match(results[0].content[0].text, /\[stdout:1\] line 1/);
		assert.equal(results[1].isError, true);
		assert.match(results[1].content[0].text, /SQLITE_IOERR: disk error/);
		assert.equal(results[2].isError, true);
		assert.match(results[2].content[0].text, /not a storage failure/);
		assert.equal(result.structuredContent.lines_provided, 1);
		assert.equal(result.text, "Recovered.");

		// A throwing diagnostics sink must never mask the read_lines error.
		getLinesCalls = 1;
		const throwingRegistry = makeRegistry([
			{ content: [toolBlock("e1", "read_lines", { start_line: 2, limit: 1 })] },
			{ content: [textBlock("Still answered.")] },
		]);
		const throwing = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: throwingRegistry.defaultModel,
				modelRegistry: throwingRegistry,
				onStorageError: () => {
					throw new Error("doctor sink broken");
				},
			},
			{ call, question: "Read rows" },
		);
		assert.equal(throwing.text, "Still answered.");
		const errorResult = throwingRegistry.calls[1].messagesSnapshot.find((m) => m.toolCallId === "e1");
		assert.equal(errorResult.isError, true);
		assert.match(errorResult.content[0].text, /SQLITE_IOERR: disk error/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("budget-exhausted tool results match every toolCall with a readable body", async () => {
	const { db, dir, call } = setupDb(Array.from({ length: 50 }, (_, i) => `row ${i + 1} ${"x".repeat(60)}`), []);
	try {
		const registry = makeRegistry([
			{
				content: Array.from({ length: 8 }, (_, i) =>
					toolBlock(`b${i}`, "read_lines", { start_line: 1, limit: 10 }),
				),
			},
			{ content: [textBlock("Done.")] },
		]);
		await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 2048 },
				modelRegistry: registry,
			},
			{ call, question: "Tight budget" },
		);
		const assistant = registry.calls[1].messagesSnapshot.find((m) => m.role === "assistant");
		const toolCalls = assistant.content.filter((p) => p.type === "toolCall");
		const results = registry.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(toolCalls.length, 6, "surplus toolCalls are dropped from the assistant message");
		assert.equal(results.length, toolCalls.length, "every retained toolCall gets a toolResult");
		assert.deepEqual(
			results.map((r) => r.toolCallId),
			toolCalls.map((c) => c.id),
			"toolResult ids match assistant toolCall ids in order",
		);
		assert.ok(results.some((r) => r.isError), "later calls exceed the turn char budget");
		assert.ok(results.some((r) => !r.isError), "the reserved turn budget still allows an initial read");
		for (const r of results) {
			const body = r.content[0].text;
			assert.ok(body.trim().length > 0, "never push an empty toolResult");
			assert.ok(!/^read_lines budget e$/.test(body), `no half-word truncation: ${JSON.stringify(body)}`);
			assert.ok(/^[a-z]/i.test(body), `readable body start: ${JSON.stringify(body)}`);
			if (r.isError) assert.ok(/budget|exhausted|error/i.test(body), `readable error body: ${JSON.stringify(body)}`);
		}
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("throwing recordEphemeralQuery and appendUsage on the success path cannot lose the answer", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	const originalRecord = db.recordEphemeralQuery.bind(db);
	db.recordEphemeralQuery = () => {
		throw new Error("telemetry DB unavailable");
	};
	try {
		const registry = makeRegistry([{ content: [textBlock("Answer despite telemetry failure.")] }]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: registry.defaultModel,
				modelRegistry: registry,
				appendUsage: () => {
					throw new Error("usage sink unavailable");
				},
			},
			{ call, question: "Explain" },
		);
		assert.equal(result.text, "Answer despite telemetry failure.");
		assert.equal(result.structuredContent.answer, "Answer despite telemetry failure.");
		assert.equal(result.details.turns, 1);
	} finally {
		db.recordEphemeralQuery = originalRecord;
		db.close();
		cleanupDir(dir);
	}
});

test("reserved per-call budget keeps delivered lines and lineTextClipped accounting consistent", async () => {
	const stdoutTexts = Array.from({ length: 300 }, (_, i) => `row ${i + 1} ${"x".repeat(70)}`);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	try {
		const toolCalls = Array.from({ length: 12 }, (_, i) =>
			toolBlock(`c${i}`, "read_lines", { limit: 100 }),
		);
		const registry = makeRegistry([
			{ content: toolCalls },
			{ content: [textBlock("Done.")] },
		]);
		await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 64000 },
				modelRegistry: registry,
			},
			{ call, question: "Twelve parallel reads" },
		);
		const assistant = registry.calls[1].messagesSnapshot.find((m) => m.role === "assistant");
		const emittedCalls = assistant.content.filter((p) => p.type === "toolCall");
		assert.equal(emittedCalls.length, 6, "surplus assistant toolCalls are dropped");
		const results = registry.calls[1].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(results.length, emittedCalls.length, "every toolCall gets a toolResult");
		assert.deepEqual(results.map((r) => r.toolCallId), emittedCalls.map((c) => c.id));
		for (const r of results) {
			assert.ok(r.content[0].text.length > 0);
			const lines = r.content[0].text.split("\n").filter((l) => /^\[stdout:\d+\] /.test(l));
			const lineClippedInText = r.content[0].text.includes("line text clipped") || r.content[0].text.includes(CLIP_SUFFIX);
			const anyLineHasClipSuffix = lines.some((l) => l.includes(CLIP_SUFFIX));
			assert.equal(anyLineHasClipSuffix, lineClippedInText, "delivered line clipping is disclosed");
		}
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("a tool-call flood beyond maxToolCallsPerTurn stays within the declared char ceiling", async () => {
	const { db, dir, call } = setupDb(Array.from({ length: 10 }, (_, i) => `row ${i + 1}`), []);
	const filters = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		filters.push(filter);
		return rawGetLines(id, filter);
	};
	try {
		const declaredCeiling = 320; // contextWindow 256 -> floor(256 * 1.25) = 320
		const maxToolCallsPerTurn = 3;
		const registry = makeRegistry([
			{
				content: Array.from({ length: 300 }, (_, i) =>
					toolBlock(`flood${i}`, "read_lines", { start_line: 1, limit: 1 }),
				),
			},
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 256 },
				modelRegistry: registry,
			},
			{ call, question: "Flood", maxToolCallsPerTurn, maxTurns: 3 },
		);
		assert.match(registry.calls[0].context.tools[0].description, /~320 characters across all results/);
		const turn2 = registry.calls[1].messagesSnapshot;
		const assistant = turn2.find((m) => m.role === "assistant");
		const toolCalls = assistant.content.filter((p) => p.type === "toolCall");
		const toolResults = turn2.filter((m) => m.role === "toolResult");
		assert.ok(toolCalls.length <= maxToolCallsPerTurn, `transcript carries at most ${maxToolCallsPerTurn} toolCalls (got ${toolCalls.length})`);
		assert.equal(toolCalls.length, maxToolCallsPerTurn);
		assert.equal(toolResults.length, toolCalls.length, "every retained toolCall has a toolResult");
		assert.deepEqual(toolResults.map((r) => r.toolCallId), toolCalls.map((c) => c.id));
		assert.ok(filters.length > 0 && filters.length <= toolCalls.length, "only retained toolCalls can reach db.getLines");
		const cumulative = toolResults.reduce((sum, r) => sum + r.content[0].text.length + 1, 0);
		assert.ok(cumulative <= declaredCeiling, `cumulative tool-result chars ${cumulative} <= declared ceiling ${declaredCeiling}`);
		assert.equal(result.text, "Done.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("a throwing boundContext on the success path returns truncated text and keeps the telemetry row", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const throwingBound = () => {
			throw new Error("bounder broken");
		};
		const longAnswer = "A".repeat(5000);
		const registry = makeRegistry([{ content: [textBlock(longAnswer)], stopReason: "length" }]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext: throwingBound,
				model: registry.defaultModel,
				modelRegistry: registry,
			},
			{ call, question: "Explain" },
		);
		assert.ok(result.text.startsWith("A".repeat(1900)), "answer body survives the throwing bounder");
		assert.ok(result.text.length <= 2000, `fallback truncates to 2000 chars (got ${result.text.length})`);
		assert.match(result.text, /; stopped at token limit$/, "disclosure survives the fallback");
		assert.equal(result.structuredContent.answer, result.text);
		assert.equal(result.details.tokenLimitHit, true);
		const rows = ephemeralQueries(db);
		assert.equal(rows.length, 1, "telemetry row must not be lost");
		assert.equal(rows[0].mode, "investigate");
		assert.equal(rows[0].error, null);
		assert.equal(rows[0].response_chars, result.text.length);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("clipEphemeral preserves diagnostic text from an oversized first line", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	db.getLines = () => {
		throw new Error("SQLITE_ERROR: " + "db detail ".repeat(200));
	};
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("err1", "read_lines", {})] },
			{ content: [textBlock("Recovered.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Read rows" },
		);
		const errorResult = registry.calls[1].messagesSnapshot.find((m) => m.toolCallId === "err1");
		assert.equal(errorResult.isError, true);
		assert.ok(errorResult.content[0].text.startsWith("read_lines failed: SQLITE_ERROR:"), "diagnostic prefix survives clipping");
		assert.ok(errorResult.content[0].text.endsWith("… [result clipped]"));
		assert.ok(errorResult.content[0].text.length <= 512);
		assert.notEqual(errorResult.content[0].text, "… [result clipped]");
		assert.equal(result.text, "Recovered.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("a duplicated assistant toolCall object gets positional ids matching its toolResults", async () => {
	const { db, dir, call } = setupDb(["line 1", "line 2", "line 3"], []);
	try {
		const shared = toolBlock("shared", "read_lines", { start_line: 1, limit: 1 });
		const registry = makeRegistry([
			{ content: [shared, shared, shared] },
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Repeated part" },
		);
		const turn2 = registry.calls[1].messagesSnapshot;
		const assistant = turn2.find((m) => m.role === "assistant");
		const expectedIds = ["shared", "read_lines_1_1", "read_lines_1_2"];
		assert.deepEqual(
			assistant.content.filter((p) => p.type === "toolCall").map((p) => p.id),
			expectedIds,
			"positional enumeration gives each duplicated part its own id",
		);
		assert.deepEqual(turn2.filter((m) => m.role === "toolResult").map((m) => m.toolCallId), expectedIds);
		assert.equal(new Set(expectedIds).size, expectedIds.length);
		assert.equal(result.details.duplicateReads, 2);
		assert.equal(result.text, "Done.; 2 duplicate reads skipped");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate prompt metadata clips never overshoot their caps", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([{ content: [textBlock("Done.")] }]);
		await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{
				call: { ...call, command: "C".repeat(5000), purpose: "P".repeat(2000) },
				question: "Q".repeat(4000),
				pattern: "A".repeat(400),
			},
		);
		const meta = registry.calls[0].context.messages[0].content.split("\n");
		for (const line of meta) {
			const idx = line.indexOf(": ");
			if (idx === -1) continue;
			const key = line.slice(0, idx);
			const value = line.slice(idx + 2).replace(/ \(read_lines may override\)$/, "");
			const cap = key === "purpose" ? 300 : key === "command" || key === "question" ? 1000
				: key === "default_pattern" ? 200 : undefined;
			if (cap !== undefined) {
				assert.ok(value.length <= cap, `${key} metadata (${value.length}) exceeds cap ${cap}`);
			}
		}
		assert.ok(meta.some((l) => l.startsWith("command: ") && l.includes("… [clipped]")));
		assert.ok(meta.some((l) => l.startsWith("question: ") && l.includes("… [clipped]")));
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("a db.getLines returning no result pushes an isError toolResult instead of skipping it", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	db.getLines = () => undefined;
	try {
		const registry = makeRegistry([
			{ content: [toolBlock("none1", "read_lines", {})] },
			{ content: [textBlock("Recovered.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Read rows" },
		);
		const turn2 = registry.calls[1].messagesSnapshot;
		const assistant = turn2.find((m) => m.role === "assistant");
		const toolResults = turn2.filter((m) => m.role === "toolResult");
		assert.equal(toolResults.length, 1, "every assistant toolCall receives a toolResult");
		assert.deepEqual(
			toolResults.map((r) => r.toolCallId),
			assistant.content.filter((p) => p.type === "toolCall").map((p) => p.id),
		);
		assert.equal(toolResults[0].isError, true);
		assert.match(toolResults[0].content[0].text, /read_lines returned no result/);
		assert.equal(result.structuredContent.lines_provided, 0);
		assert.equal(result.text, "Recovered.");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate discloses context-derived budget and caps maxTokens", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([{ content: [textBlock("Done.")] }]);
		const result = await investigate(
			{
				db,
				config: makeConfig({ ephemeralMaxTokens: 4096 }),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 8000 },
				modelRegistry: registry,
			},
			{ call, question: "Budget check" },
		);
		assert.equal(registry.calls[0].options.maxTokens, 2000, "answer cap tied to 25% of 8000-token context");
		const content = registry.calls[0].context.messages[0].content;
		assert.match(content, /ephemeral_budget: tool results <= 2880 chars cumulative \(18% of 8000-token context\), cumulative answer <= 2000 tokens/);
		assert.equal(result.details.ephemeralBudget.contextWindow, 8000);
		assert.equal(result.details.ephemeralBudget.inputChars, 2880);
		assert.equal(result.details.ephemeralBudget.maxTokens, 2000);
		assert.deepEqual(result.structuredContent.ephemeralBudget, result.details.ephemeralBudget);
		assert.ok(investigateOutputSchema.properties.ephemeralBudget);
		assert.ok(investigateOutputSchema.properties.ephemeralBudget.properties.flooredInputByReadability);
		assert.ok(investigateOutputSchema.properties.ephemeralBudget.properties.flooredOutputByReadability);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate uses the active model contextWindow fallback when ephemeralModel omits it", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([{ content: [textBlock("Done.")] }]);
		registry.found.set("local/cheap", { provider: "local", id: "cheap" });
		const result = await investigate(
			{
				db,
				config: makeConfig({ ephemeralModel: "local/cheap", ephemeralMaxTokens: 4096 }),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 8000 },
				modelRegistry: registry,
			},
			{ call, question: "Fallback context" },
		);
		assert.equal(registry.calls[0].options.maxTokens, 2000, "25% of 8000-token fallback window");
		assert.match(
			registry.calls[0].context.messages[0].content,
			/ephemeral_budget: tool results <= 2880 chars cumulative \(18% of 8000-token context\), cumulative answer <= 2000 tokens/,
		);
		assert.equal(result.details.ephemeralBudget.contextWindow, 8000);
		assert.equal(result.details.ephemeralBudget.maxTokens, 2000);
		assert.equal(result.details.ephemeralBudget.inputChars, 2880);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate discloses the effective share at large contextWindows and honors cumulative answer tokens", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([
			{ content: [textBlock("A".repeat(400))] },
			{ content: [textBlock("B".repeat(400))] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig(),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 200000 },
				modelRegistry: registry,
			},
			{ call, question: "Large context", maxTurns: 4 },
		);
		assert.match(
			registry.calls[0].context.messages[0].content,
			/ephemeral_budget: tool results <= 32768 chars cumulative \(8% of 200000-token context, 32 KiB cap\), cumulative answer <= 2048 tokens/,
		);
		assert.equal(result.details.ephemeralBudget.inputChars, 32768);
		assert.ok(registry.calls.every((c) => c.options.maxTokens <= 2048));
		// Cumulative answer tokens reduce the following turn's cap.
		if (registry.calls.length > 1) {
			assert.ok(registry.calls[1].options.maxTokens < registry.calls[0].options.maxTokens);
		}
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate stops cleanly when cumulative answer tokens reach the cap", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([
			{
				content: [textBlock("x".repeat(900)), toolBlock("t1", "read_lines", { limit: 1 })],
				usage: { input: 10, output: 390, totalTokens: 400 },
			},
			{ content: [textBlock("should not be reached")] },
			{ content: [textBlock("should not be reached")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig({ ephemeralMaxTokens: 400 }),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 64000 },
				modelRegistry: registry,
			},
			{ call, question: "Answer cap", maxTurns: 3 },
		);
		assert.equal(registry.calls.length, 1, "second turn is not issued after answer cap is exhausted");
		assert.equal(result.details.answerBudgetExhausted, true);
		assert.match(result.text, /stopped at answer token budget/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate counts provider usage.output (including reasoning) against cumulative answer cap", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([
			{
				content: [textBlock("short"), toolBlock("t1", "read_lines", { limit: 1 })],
				usage: { input: 10, output: 390, totalTokens: 400 },
			},
			{ content: [textBlock("should not be reached")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig({ ephemeralMaxTokens: 400 }),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 64000 },
				modelRegistry: registry,
			},
			{ call, question: "Usage accounting", maxTurns: 3 },
		);
		assert.equal(registry.calls.length, 1, "usage.output exhausted the cap despite short text");
		assert.equal(result.details.answerBudgetExhausted, true);
		assert.match(result.text, /stopped at answer token budget/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate falls back to char proxy when provider reports usage.output zero", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([
			{
				content: [textBlock("x".repeat(900)), toolBlock("t1", "read_lines", { limit: 1 })],
				usage: { input: 10, output: 0, totalTokens: 10 },
			},
			{ content: [textBlock("should not be reached")] },
		]);
		const result = await investigate(
			{
				db,
				config: makeConfig({ ephemeralMaxTokens: 400 }),
				boundContext,
				model: { ...registry.defaultModel, contextWindow: 64000 },
				modelRegistry: registry,
			},
			{ call, question: "Zero usage", maxTurns: 3 },
		);
		assert.equal(registry.calls.length, 1, "zero usage.output must not disable cumulative accounting");
		assert.equal(result.details.answerBudgetExhausted, true);
		assert.match(result.text, /stopped at answer token budget/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate still issues the first turn when ephemeralMaxTokens is tiny", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([{ content: [textBlock("short answer")] }]);
		const result = await investigate(
			{
				db,
				config: makeConfig({ ephemeralMaxTokens: 8 }),
				boundContext,
				model: registry.defaultModel,
				modelRegistry: registry,
			},
			{ call, question: "Tiny cap" },
		);
		assert.equal(registry.calls.length, 1);
		assert.equal(registry.calls[0].options.maxTokens, 8);
		assert.equal(result.details.answerBudgetExhausted, undefined);
		assert.match(result.text, /short answer/);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("investigate audit row redacts custom header values while sending them verbatim", async () => {
	const { db, dir, call } = setupDb(["line 1"], []);
	try {
		const registry = makeRegistry([{ content: [textBlock("Done.")] }]);
		await investigate(
			{
				db,
				config: makeConfig({ ephemeralHeader: { "x-session-ephemeral": "1", "x-auth": "secret-token" } }),
				boundContext,
				model: registry.defaultModel,
				modelRegistry: registry,
			},
			{ call, question: "Audit redaction" },
		);
		assert.equal(registry.calls[0].options.headers["x-auth"], "secret-token");
		const row = ephemeralQueries(db)[0];
		assert.equal(JSON.parse(row.header_sent)["x-session-ephemeral"], "1");
		assert.equal(JSON.parse(row.header_sent)["x-auth"], "[redacted]");
		assert.equal(row.header_sent.includes("secret-token"), false);
	} finally {
		db.close();
		cleanupDir(dir);
	}
});

test("a read truncated by remaining turn budget is not deduplicated on retry", async () => {
	const stdoutTexts = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`);
	const { db, dir, call } = setupDb(stdoutTexts, []);
	const reads = [];
	const rawGetLines = db.getLines.bind(db);
	db.getLines = (id, filter) => {
		reads.push(filter?.limit);
		return rawGetLines(id, filter);
	};
	try {
		const registry = makeRegistry([
			{
				content: [
					toolBlock("t1a", "read_lines", { start_line: 1, limit: 5 }),
					toolBlock("t1b", "read_lines", { start_line: 6 }),
				],
			},
			{ content: [toolBlock("t2a", "read_lines", { start_line: 6 })] },
			{ content: [textBlock("Done.")] },
		]);
		const result = await investigate(
			{ db, config: makeConfig(), boundContext, model: registry.defaultModel, modelRegistry: registry },
			{ call, question: "Clamped retry", maxTurns: 6, maxLinesPerTurn: 12 },
		);
		const turn2Results = registry.calls[2].messagesSnapshot.filter((m) => m.role === "toolResult");
		assert.equal(turn2Results[0].isError, false, "retry executes instead of Already read");
		assert.ok(!turn2Results[0].content[0].text.includes("Already read"));
		assert.equal(result.details.duplicateReads, undefined);
		assert.ok(result.structuredContent.lines_provided >= 17, "lines beyond first clamp are delivered on retry");
	} finally {
		db.close();
		cleanupDir(dir);
	}
});
