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
	for (const key of ["regexFallback", "budgetExceeded", "inputTruncated"]) {
		assert.ok(props[key], `missing optional schema field ${key}`);
	}
	assert.equal(props.ranges_shown.type, "array");
	assert.equal(props.ephemeral.type, "boolean");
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
			assert.equal(captured.options.maxTokens, 2048);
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
		assert.equal(huge.structuredContent.lines_provided, 1);
		assert.deepEqual(huge.structuredContent.ranges_shown, ["stdout:8-8"]);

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
		assert.match(capped.text, /; stopped at max turns \(2\)/);
		assert.match(capped.structuredContent.answer, /; stopped at max turns \(2\)/);
		assert.equal(capped.structuredContent.lines_provided, 5);
		assert.deepEqual(capped.structuredContent.ranges_shown, ["stdout:1-3", "stdout:2-3"]);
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
