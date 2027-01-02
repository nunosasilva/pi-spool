import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { cleanupDir, db as dbMod, tempDir } from "./harness.mjs";

const require = createRequire(import.meta.url);

function findJiti() {
	if (process.env.PI_JITI_PATH) return process.env.PI_JITI_PATH;
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	const releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	for (const release of releases) {
		const candidate = join(releasesDir, release, "node_modules", "jiti");
		try {
			require.resolve(candidate);
			return candidate;
		} catch {
			// Try the next release.
		}
	}
	throw new Error("jiti not found in any installed pi release; set PI_JITI_PATH");
}

const { createJiti } = require(findJiti());
const jiti = createJiti(import.meta.url, { interopDefault: true });
const queryMod = await jiti.import("../query.ts");
const { EPHEMERAL_SYSTEM_PROMPT, buildSelectionNote, effectiveLlmBudget, effectiveEphemeralBudget, formatLines, queryLlm, selectLlmWindow, selectLlmWindowDetailed } = queryMod;

const CALL_ID = "20260101_000000_000_deadbeef";

function line(seq, stream, line_no, text, id = seq) {
	return { id, call_id: CALL_ID, seq, stream, line_no, text };
}

function makeConfig(overrides = {}) {
	return {
		dbPath: "/tmp/opencode/pi-spool-test.sqlite",
		timeoutMs: 120000,
		maxBytesPerStream: 5 * 1024 * 1024,
		maxLinesPerStream: 50000,
		previewLines: 5,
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
		stdout_lines: 3,
		stderr_lines: 2,
		stdout_bytes: 100,
		stderr_bytes: 40,
		truncated: 0,
		killed: 0,
		timed_out: 0,
		expected_ec_matched: 0,
		...overrides,
	};
}

test("formatLines prefixes each line with [stream:line_no]", () => {
	const lines = [line(1, "stdout", 1, "first"), line(2, "stderr", 1, "boom")];
	assert.equal(formatLines(lines), "[stdout:1] first\n[stderr:1] boom");
	assert.equal(formatLines([]), "");
});

test("selectLlmWindow prioritizes stderr, error-ish lines, and stdout head/tail in seq order", () => {
	const lines = [
		line(1, "stdout", 1, "head one"),
		line(2, "stdout", 2, "plain two"),
		line(3, "stdout", 3, "plain three"),
		line(4, "stdout", 4, "plain four"),
		line(5, "stdout", 5, "tail five"),
		line(6, "stdout", 6, "fatal: disk full"),
		line(7, "stderr", 1, "warning: deprecated flag"),
		line(8, "stderr", 2, "stack trace details"),
	];
	const result = { lines, matched_count: lines.length, total_lines: lines.length, truncated: false };
	const selected = selectLlmWindow(result, { llmInputLines: 5, llmInputChars: 60000 });
	assert.equal(selected.length, 5);
	const formatted = formatLines(selected);
	assert.match(formatted, /\[stderr:1\] warning: deprecated flag/);
	assert.match(formatted, /\[stderr:2\] stack trace details/);
	assert.match(formatted, /\[stdout:6\] fatal: disk full/);
	assert.match(formatted, /\[stdout:1\] head one/);
	assert.match(formatted, /\[stdout:5\] tail five/);
	// Output must still be in seq order.
	const seqs = selected.map((l) => l.seq);
	assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
});

test("selectLlmWindow sorts by seq before head/tail selection when input lines are out of order", () => {
	const lines = [
		line(4, "stdout", 4, "row four"),
		line(2, "stdout", 2, "row two"),
		line(6, "stdout", 6, "row six"),
		line(1, "stdout", 1, "row one"),
		line(5, "stdout", 5, "row five"),
		line(3, "stdout", 3, "row three"),
	];
	const result = { lines, matched_count: lines.length, total_lines: lines.length, truncated: false };
	const selected = selectLlmWindow(result, { llmInputLines: 3, llmInputChars: 60000 });
	assert.deepEqual(selected.map((l) => l.seq), [1, 2, 6]);
});

test("selectLlmWindow prioritizes uppercase FAIL lines as error-ish", () => {
	const lines = [
		line(1, "stdout", 1, "head one"),
		line(2, "stdout", 2, "plain two"),
		line(3, "stdout", 3, "plain three"),
		line(4, "stdout", 4, "plain four"),
		line(5, "stdout", 5, "FAIL: build broke"),
		line(6, "stdout", 6, "tail six"),
	];
	const result = { lines, matched_count: lines.length, total_lines: lines.length, truncated: false };
	const selected = selectLlmWindow(result, { llmInputLines: 3, llmInputChars: 60000 });
	assert.equal(selected.length, 3);
	assert.ok(formatLines(selected).includes("[stdout:5] FAIL: build broke"), "FAIL must be prioritized over plain lines");
	assert.deepEqual(selected.map((l) => l.seq), [1, 5, 6]);
});

test("selectLlmWindow enforces hard line and char caps", () => {
	const lines = Array.from({ length: 40 }, (_, i) =>
		line(i + 1, "stdout", i + 1, `row ${i + 1} ${"x".repeat(20)}`),
	);
	const result = { lines, matched_count: 40, total_lines: 40, truncated: false };
	const selected = selectLlmWindow(result, { llmInputLines: 8, llmInputChars: 60000 });
	assert.equal(selected.length, 8);
	assert.ok(formatLines(selected).length <= 60000);

	const charCapped = selectLlmWindow(result, { llmInputLines: 20, llmInputChars: 120 });
	assert.ok(formatLines(charCapped).length <= 120);
	assert.ok(charCapped.length > 0);

	const huge = [line(1, "stderr", 1, "E".repeat(1000))];
	const clipped = selectLlmWindow(
		{ lines: huge, matched_count: 1, total_lines: 1, truncated: false },
		{ llmInputLines: 10, llmInputChars: 30 },
	);
	assert.equal(clipped.length, 1);
	assert.ok(formatLines(clipped).length <= 30);

	assert.deepEqual(
		selectLlmWindow(result, { llmInputLines: 0, llmInputChars: 1000 }),
		[],
	);
});

test("queryLlm sends x-session-ephemeral: 1, records usage/query, and does not mutate main context", async () => {
	const history = [{ role: "user", content: "main conversation history" }];
	const historySnapshot = JSON.stringify(history);
	const activeModel = { provider: "local", id: "exact-active-model" };
	const usage = { input: 42, output: 7, totalTokens: 49, cost: { total: 0 } };
	let captured;
	const ctx = {
		model: activeModel,
		sessionManager: { getMessages: () => history },
		modelRegistry: {
			find: () => undefined,
			complete: async (model, context, options) => {
				captured = { model, context, options };
				return {
					role: "assistant",
					content: [{ type: "text", text: "The test failed on line 3." }],
					usage,
					provider: model.provider,
					model: model.id,
				};
			},
		},
		pi: {
			appendUsage: (record) => usageRecords.push(record),
		},
	};
	const usageRecords = [];
	const queryRecords = [];
	const storedLines = [
		line(1, "stdout", 1, "running suite"),
		line(2, "stdout", 2, "1 test failed"),
		line(3, "stderr", 1, "AssertionError: expected 1 to equal 2"),
	];
	const db = {
		getLines: (id, filter) => {
			assert.equal(id, CALL_ID);
			const filtered = filter?.stream && filter.stream !== "both"
				? storedLines.filter((l) => l.stream === filter.stream)
				: storedLines;
			return { lines: filtered, matched_count: filtered.length, total_lines: storedLines.length, truncated: false };
		},
		recordEphemeralQuery: (row) => queryRecords.push(row),
	};
	const config = makeConfig();
	const signal = new AbortController().signal;

	const answer = await queryLlm(ctx, db, {
		call: makeCall(),
		question: "What failed?",
		config,
		signal,
	});

	assert.equal(answer.text, "The test failed on line 3.");
	assert.equal(answer.linesProvided, 3);
	assert.equal(answer.model, "local/exact-active-model");
	assert.equal(answer.usage, usage);

	assert.ok(captured, "modelRegistry.complete must be called");
	assert.equal(captured.model, activeModel);
	assert.deepEqual(captured.options.headers, { "x-session-ephemeral": "1" });
	assert.equal(captured.options.headers["x-session-ephemeral"], "1");
	assert.equal(captured.options.maxTokens, 2048);
	assert.equal(captured.options.signal, signal);
	assert.equal(captured.context.systemPrompt, EPHEMERAL_SYSTEM_PROMPT);
	assert.equal(captured.context.messages.length, 1);
	assert.equal(captured.context.messages[0].role, "user");
	const content = captured.context.messages[0].content;
	assert.match(content, /call_id: 20260101_000000_000_deadbeef/);
	assert.match(content, /exit_code: 1 \(expected 0\)/);
	assert.match(content, /\[stderr:1\] AssertionError: expected 1 to equal 2/);
	assert.match(content, /question: What failed\?/);

	assert.equal(usageRecords.length, 1);
	assert.equal(usageRecords[0].kind, "ephemeral");
	assert.equal(usageRecords[0].provider, "local");
	assert.equal(usageRecords[0].usage, usage);
	assert.equal(usageRecords[0].note, "pi-spool query");

	assert.equal(queryRecords.length, 1);
	assert.equal(queryRecords[0].call_id, "20260101_000000_000_deadbeef");
	assert.equal(queryRecords[0].pi_session_id, "sess-1");
	assert.equal(queryRecords[0].question, "What failed?");
	assert.equal(queryRecords[0].mode, "llm");
	assert.equal(queryRecords[0].model, "local/exact-active-model");
	assert.equal(queryRecords[0].lines_provided, 3);
	assert.equal(queryRecords[0].response_chars, answer.text.length);
	assert.match(queryRecords[0].header_sent, /x-session-ephemeral/);
	assert.match(queryRecords[0].header_sent, /"1"/);

	// Main session context/history stays untouched.
	assert.equal(JSON.stringify(history), historySnapshot);
	assert.equal(captured.context.messages.length, 1);
	assert.equal("messages" in ctx, false);
});

test("queryLlm returns the answer and records ephemeral_queries even when appendUsage throws", async () => {
	const dir = tempDir("pi-spool-query-usage-");
	const database = new dbMod.ToolCallsDB(join(dir, "calls.sqlite"));
	const call = makeCall();
	database.createCall(call);
	database.appendLines(CALL_ID, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "looking for errors" },
		{ seq: 2, stream: "stderr", line_no: 1, text: "AssertionError: boom" },
	]);
	const usage = { input: 12, output: 4, totalTokens: 16 };
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async () => ({
				content: [{ type: "text", text: "AssertionError: boom on [stderr:1]" }],
				usage,
				provider: "local",
				model: "active-model",
			}),
		},
		appendUsage: () => {
			throw new Error("usage sink unavailable");
		},
	};
	try {
		const answer = await queryLlm(ctx, database, {
			call,
			question: "What failed?",
			config: makeConfig(),
		});
		assert.equal(answer.text, "AssertionError: boom on [stderr:1]");
		assert.equal(answer.linesProvided, 2);
		assert.equal(answer.usage, usage);

		const rows = database.db.prepare("SELECT * FROM ephemeral_queries").all();
		assert.equal(rows.length, 1, "ephemeral_queries row must still be recorded");
		assert.equal(rows[0].call_id, CALL_ID);
		assert.equal(rows[0].mode, "llm");
		assert.equal(rows[0].lines_provided, 2);
		assert.equal(rows[0].response_chars, answer.text.length);
		assert.equal(rows[0].error, null);
		assert.match(rows[0].header_sent, /"x-session-ephemeral":"1"/);
	} finally {
		database.close();
		cleanupDir(dir);
	}
});

test("queryLlm resolves config.ephemeralModel via modelRegistry.find and still sends the ephemeral header", async () => {
	const overrideModel = { provider: "local", id: "cheap-model" };
	let captured;
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: (provider, id) => (provider === "local" && id === "cheap-model" ? overrideModel : undefined),
			complete: async (model, context, options) => {
				captured = { model, context, options };
				return { content: [{ type: "text", text: "ok" }] };
			},
		},
	};
	const queryRecords = [];
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: (row) => queryRecords.push(row),
	};
	const answer = await queryLlm(ctx, db, {
		call: makeCall(),
		question: "Summarize",
		config: makeConfig({ ephemeralModel: "local/cheap-model" }),
	});
	assert.equal(captured.model, overrideModel);
	assert.equal(captured.options.headers["x-session-ephemeral"], "1");
	assert.equal(captured.context.systemPrompt, EPHEMERAL_SYSTEM_PROMPT);
	assert.equal(answer.model, "local/cheap-model");
	assert.equal(queryRecords.length, 1);
	assert.equal(queryRecords[0].header_sent, JSON.stringify({ "x-session-ephemeral": "1" }));
});

test("queryLlm records an error and rethrows when the model call fails", async () => {
	const queryRecords = [];
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async () => {
				throw new Error("provider unreachable");
			},
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: (row) => queryRecords.push(row),
	};
	await assert.rejects(
		queryLlm(ctx, db, { call: makeCall(), question: "Why?", config: makeConfig() }),
		/provider unreachable/,
	);
	assert.equal(queryRecords.length, 1);
	assert.equal(queryRecords[0].error, "provider unreachable");
	assert.match(queryRecords[0].header_sent, /x-session-ephemeral/);
});

test("queryLlm forces x-session-ephemeral: 1 even when config.ephemeralHeader is overridden", async () => {
	const cases = [
		{ "x-custom": "abc" },
		{ "x-session-ephemeral": "0", "x-trace": "t1" },
		{},
	];
	for (const overridden of cases) {
		let captured;
		const queryRecords = [];
		const ctx = {
			model: { provider: "local", id: "active-model" },
			modelRegistry: {
				find: () => undefined,
				complete: async (model, context, options) => {
					captured = { options };
					return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
				},
			},
		};
		const db = {
			getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
			recordEphemeralQuery: (row) => queryRecords.push(row),
		};
		const config = makeConfig({ ephemeralHeader: overridden });
		await queryLlm(ctx, db, { call: makeCall(), question: "Summarize", config });
		assert.equal(captured.options.headers["x-session-ephemeral"], "1");
		for (const [k, v] of Object.entries(overridden)) {
			if (k !== "x-session-ephemeral") assert.equal(captured.options.headers[k], v);
		}
		// Audit rows keep header names and the ephemeral marker, but redact other values.
		assert.equal(
			queryRecords[0].header_sent,
			JSON.stringify(Object.fromEntries(
				Object.entries(captured.options.headers).map(([k, v]) =>
					[k, k.toLowerCase() === "x-session-ephemeral" ? v : "[redacted]"]),
			)),
		);
		assert.doesNotMatch(queryRecords[0].header_sent, /"(?:abc|t1)"/);
		assert.equal(config.ephemeralHeader, overridden, "queryLlm must not mutate config.ephemeralHeader");
	}
});

test("queryLlm throws when complete() reports stopReason error or errorMessage", async () => {
	const responses = [
		{ content: [{ type: "text", text: "partial" }], stopReason: "error" },
		{ content: [{ type: "text", text: "" }], stopReason: "error" },
		{ content: [{ type: "text", text: "bad" }], stopReason: "stop", errorMessage: "HTTP 503" },
		{ content: [{ type: "text", text: "" }], stopReason: "aborted" },
		{ content: [{ type: "text", text: "partial answer" }], stopReason: "aborted" },
	];
	for (const response of responses) {
		const queryRecords = [];
		const ctx = {
			model: { provider: "local", id: "active-model" },
			modelRegistry: { find: () => undefined, complete: async () => response },
		};
		const db = {
			getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
			recordEphemeralQuery: (row) => queryRecords.push(row),
		};
		await assert.rejects(
			queryLlm(ctx, db, { call: makeCall(), question: "Why?", config: makeConfig() }),
			/ephemeral LLM query failed/,
		);
		assert.equal(queryRecords.length, 1);
		assert.ok(queryRecords[0].error);
	}
	const errorCtx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async () => ({ content: [], stopReason: "error", errorMessage: "context overflow" }),
		},
	};
	const errorDb = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	await assert.rejects(
		queryLlm(errorCtx, errorDb, { call: makeCall(), question: "Why?", config: makeConfig() }),
		/context overflow/,
	);
});

test("queryLlm clips oversized command, purpose, and question in prompt metadata", async () => {
	let content;
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async (_model, context) => {
				content = context.messages[0].content;
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
			},
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	await queryLlm(ctx, db, {
		call: makeCall({ command: "C".repeat(5000), purpose: "P".repeat(2000) }),
		question: "Q".repeat(4000),
		config: makeConfig(),
	});
	assert.ok(content.length < 3000, "prompt metadata must stay bounded");
	// Metadata values never overshoot their caps (the 11-char clip suffix is included).
	assert.ok(content.includes(`command: ${"C".repeat(989)}… [clipped]`));
	assert.ok(content.includes(`purpose: ${"P".repeat(289)}… [clipped]`));
	assert.ok(content.includes(`question: ${"Q".repeat(989)}… [clipped]`));
	assert.equal(content.includes("C".repeat(1000)), false);
	assert.equal(content.includes("Q".repeat(1000)), false);
});

test("queryLlm threads regex into db.getLines", async () => {
	const capturedFilters = [];
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async () => ({ content: [{ type: "text", text: "ok" }], stopReason: "stop" }),
		},
	};
	const db = {
		getLines: (id, filter) => {
			capturedFilters.push(filter);
			return { lines: [], matched_count: 0, total_lines: 0, truncated: false };
		},
		recordEphemeralQuery: () => {},
	};
	await queryLlm(ctx, db, {
		call: makeCall(),
		question: "Literal dot?",
		pattern: "a.b",
		regex: false,
		config: makeConfig(),
	});
	assert.deepEqual(capturedFilters[0], { pattern: "a.b", regex: false });
	await queryLlm(ctx, db, {
		call: makeCall(),
		question: "Regex dot?",
		pattern: "a.b",
		regex: true,
		config: makeConfig(),
	});
	assert.deepEqual(capturedFilters[1], { pattern: "a.b", regex: true });
});

test("effectiveLlmBudget uses small-model-safe caps and bounds by contextWindow", () => {
	assert.deepEqual(effectiveLlmBudget(makeConfig()), { llmInputLines: 160, llmInputChars: 16000 });
	// Large config values are capped: lines <= 160, chars <= floor(contextWindow * fraction * charsPerToken)
	// with a 320-char readability floor for tiny context windows.
	const large = makeConfig({ llmInputLines: 999, llmInputChars: 99999 });
	assert.deepEqual(effectiveLlmBudget(large, 8000), { llmInputLines: 160, llmInputChars: 6400 });
	assert.deepEqual(effectiveLlmBudget(large, 4097), { llmInputLines: 160, llmInputChars: 3277 });
	assert.deepEqual(effectiveLlmBudget(large, 256), { llmInputLines: 160, llmInputChars: 320 });
	assert.deepEqual(effectiveLlmBudget(large), { llmInputLines: 160, llmInputChars: 99999 });
	// Explicit smaller config values always win.
	assert.deepEqual(
		effectiveLlmBudget(makeConfig({ llmInputLines: 40, llmInputChars: 3000 }), 8000),
		{ llmInputLines: 40, llmInputChars: 3000 },
	);
});

test("effectiveEphemeralBudget enforces configurable fractions, hard caps, and answer-token ceilings", () => {
	const { effectiveEphemeralBudget } = queryMod;
	const defaults = effectiveEphemeralBudget(makeConfig(), 8000);
	assert.equal(defaults.inputChars, 6400, "40% of 8000 tokens at 2 chars/token");
	assert.equal(defaults.maxTokens, 2000, "25% of 8000 tokens");
	assert.equal(defaults.boundedByContext, true);
	assert.equal(defaults.inputFraction, 0.4);
	const tiny = effectiveEphemeralBudget(makeConfig(), 4096);
	assert.equal(tiny.inputChars, 3276);
	assert.equal(tiny.maxTokens, 1024);
	const huge = effectiveEphemeralBudget(makeConfig(), 200000);
	assert.equal(huge.inputChars, 16000, "config.llmInputChars remains the absolute ceiling");
	assert.equal(huge.maxTokens, 2048, "config.ephemeralMaxTokens remains the absolute ceiling");
	assert.equal(huge.boundedByContext, false);
	const custom = effectiveEphemeralBudget(
		makeConfig({ ephemeralInputFraction: 0.2, ephemeralOutputFraction: 0.1, ephemeralCharsPerToken: 2 }),
		8000,
	);
	assert.equal(custom.inputChars, 3200);
	assert.equal(custom.maxTokens, 800);
	// Hard cap 0.5 regardless of config; floor of 320 chars for tiny contexts.
	const capped = effectiveEphemeralBudget(makeConfig({ ephemeralInputFraction: 0.9, ephemeralOutputFraction: 0.9 }), 8000);
	assert.equal(capped.inputFraction, 0.5);
	assert.equal(capped.outputFraction, 0.5);
	assert.equal(effectiveEphemeralBudget(makeConfig(), 256).inputChars, 320);
});

test("ephemeralBudgetNote reports the effective share when config or floor binds", async () => {
	const { ephemeralBudgetNote } = await jiti.import("../shared.ts");
	const huge = effectiveEphemeralBudget(makeConfig(), 200000);
	assert.equal(huge.inputChars, 16000);
	assert.match(
		ephemeralBudgetNote(huge),
		/; ephemeral budget: 16000 chars \(4% of 200000-token context, ~2 chars\/token, config-capped\)/,
	);
	const tiny = effectiveEphemeralBudget(makeConfig(), 256);
	assert.equal(tiny.inputChars, 320);
	assert.equal(tiny.flooredInputByReadability, true);
	assert.equal(tiny.flooredOutputByReadability, true);
	assert.match(
		ephemeralBudgetNote(tiny),
		/; ephemeral budget: 320 chars \(63% of 256-token context, ~2 chars\/token, input readability floor, answer readability floor\)/,
	);
	// Only the answer floor binds at 1000-token context; the input is exactly 40%.
	const answerFloorOnly = effectiveEphemeralBudget(makeConfig(), 1000);
	assert.equal(answerFloorOnly.inputChars, 800);
	assert.equal(answerFloorOnly.flooredInputByReadability, undefined);
	assert.equal(answerFloorOnly.flooredOutputByReadability, true);
	assert.match(ephemeralBudgetNote(answerFloorOnly), /800 chars \(40% of 1000-token context, ~2 chars\/token, answer readability floor\)$/);
	// A config cap below the readability floor is disclosed as the floor, not "config-capped".
	const tinyConfig = effectiveEphemeralBudget(makeConfig({ llmInputChars: 100 }), 64000);
	assert.equal(tinyConfig.inputChars, 320);
	assert.equal(tinyConfig.flooredInputByReadability, true);
	assert.match(ephemeralBudgetNote(tinyConfig), /320 chars \(0% of 64000-token context, ~2 chars\/token, input readability floor\)/);
	const mid = effectiveEphemeralBudget(makeConfig(), 8000);
	assert.match(ephemeralBudgetNote(mid), /; ephemeral budget: 6400 chars \(40% of 8000-token context, ~2 chars\/token\)$/);
});

test("queryLlm falls back to active model contextWindow when ephemeral model omits it", async () => {
	let captured;
	const ctx = {
		model: { provider: "local", id: "active", contextWindow: 8000 },
		modelRegistry: {
			find: () => ({ provider: "local", id: "cheap" }),
			complete: async (_model, _context, options) => {
				captured = options;
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
			},
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	const answer = await queryLlm(ctx, db, {
		call: makeCall(),
		question: "Summarize",
		config: makeConfig({ ephemeralModel: "local/cheap", ephemeralMaxTokens: 4096 }),
	});
	assert.equal(answer.budget.contextWindow, 8000);
	assert.equal(answer.budget.inputChars, 6400);
	assert.equal(captured.maxTokens, 2000);
	assert.match(answer.selectionNote, /ephemeral budget: 6400 chars \(40% of 8000-token context/);
});

test("queryLlm discloses the effective budget and caps maxTokens from contextWindow", async () => {
	let captured;
	const ctx = {
		model: { provider: "local", id: "small-model", contextWindow: 8000 },
		modelRegistry: {
			find: () => undefined,
			complete: async (_model, _context, options) => {
				captured = options;
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
			},
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	const answer = await queryLlm(ctx, db, {
		call: makeCall(),
		question: "Summarize",
		config: makeConfig({ ephemeralMaxTokens: 4096 }),
	});
	assert.equal(captured.maxTokens, 2000, "answer cap tied to 25% of 8000-token context");
	assert.equal(answer.budget.inputChars, 6400);
	assert.equal(answer.budget.maxTokens, 2000);
	assert.match(answer.selectionNote, /; ephemeral budget: 6400 chars \(40% of 8000-token context, ~2 chars\/token\)$/);
});

test("queryLlm caps prompt lines and chars from ctx.model.contextWindow", async () => {
	const storedLines = Array.from({ length: 200 }, (_, i) =>
		line(i + 1, "stdout", i + 1, `row ${i + 1} ${"x".repeat(80)}`),
	);
	const db = {
		getLines: () => ({ lines: storedLines, matched_count: 200, total_lines: 200, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	const promptFor = async (contextWindow, configOverrides = {}) => {
		let content;
		const ctx = {
			model: { provider: "local", id: "small-model", contextWindow },
			modelRegistry: {
				find: () => undefined,
				complete: async (_model, context) => {
					content = context.messages[0].content;
					return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
				},
			},
		};
		await queryLlm(ctx, db, {
			call: makeCall(),
			question: "Summarize",
			config: makeConfig(configOverrides),
		});
		const body = content.split("--- output ---\n")[1].split("\n--- end output ---")[0];
		return { content, body, count: body.split("\n").length };
	};
	const tight = await promptFor(4000); // cap 5000 chars
	const roomy = await promptFor(8000); // cap 10000 chars
	assert.ok(tight.body.length <= 5000, `tight body too large: ${tight.body.length}`);
	assert.ok(roomy.body.length <= 10000, `roomy body too large: ${roomy.body.length}`);
	assert.ok(tight.count < roomy.count, "larger contextWindow should allow more lines");
	assert.ok(roomy.count <= 160, "lines must stay <= 160");
	const explicitSmaller = await promptFor(8000, { llmInputChars: 2000 });
	assert.ok(explicitSmaller.body.length <= 2000, "explicit smaller char budget must be honored");
	assert.ok(explicitSmaller.count < roomy.count);
});

test("queryLlm drops case-variant x-session-ephemeral headers at call time", async () => {
	let captured;
	const queryRecords = [];
	const overridden = {
		"X-Session-Ephemeral": "0",
		"X-SESSION-EPHEMERAL": "false",
		"x-custom": "keep",
	};
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async (_model, _context, options) => {
				captured = options;
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
			},
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: (row) => queryRecords.push(row),
	};
	await queryLlm(ctx, db, {
		call: makeCall(),
		question: "Summarize",
		config: makeConfig({ ephemeralHeader: overridden }),
	});
	assert.deepEqual(captured.headers, { "x-custom": "keep", "x-session-ephemeral": "1" });
	assert.equal(queryRecords[0].header_sent, JSON.stringify({ "x-custom": "[redacted]", "x-session-ephemeral": "1" }));
	assert.equal(configUnchanged(overridden), true);
});

function configUnchanged(overridden) {
	return overridden["X-Session-Ephemeral"] === "0" && overridden["X-SESSION-EPHEMERAL"] === "false";
}

test("queryLlm throws an explicit error when config.ephemeralModel cannot be resolved", async () => {
	let completeCalls = 0;
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async () => {
				completeCalls++;
				return { content: [{ type: "text", text: "should not be called" }] };
			},
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	await assert.rejects(
		queryLlm(ctx, db, {
			call: makeCall(),
			question: "Summarize",
			config: makeConfig({ ephemeralModel: "local/missing-model" }),
		}),
		/Configured ephemeral model not found: local\/missing-model/,
	);
	await assert.rejects(
		queryLlm(ctx, db, {
			call: makeCall(),
			question: "Summarize",
			config: makeConfig({ ephemeralModel: "missing-model" }),
		}),
		/Configured ephemeral model not found: missing-model/,
	);
	assert.equal(completeCalls, 0, "must not silently fall back to ctx.model");
});

test("queryLlm treats stopReason aborted with partial text as an error", async () => {
	const queryRecords = [];
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async () => ({ content: [{ type: "text", text: "partial answer" }], stopReason: "aborted" }),
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: (row) => queryRecords.push(row),
	};
	await assert.rejects(
		queryLlm(ctx, db, { call: makeCall(), question: "Why?", config: makeConfig() }),
		/ephemeral LLM query failed: model stopped with aborted/,
	);
	assert.equal(queryRecords.length, 1);
	assert.match(queryRecords[0].error, /aborted/);
	assert.equal(queryRecords[0].response_chars, 0);
});

test("selectLlmWindowDetailed reports char clipping and buildSelectionNote suppresses all-provided", () => {
	const huge = [line(1, "stderr", 1, "E".repeat(1000))];
	const result = { lines: huge, matched_count: 1, total_lines: 1, truncated: false };
	const clipped = selectLlmWindowDetailed(result, { llmInputLines: 10, llmInputChars: 30 });
	assert.equal(clipped.lines.length, 1);
	assert.equal(clipped.clipped, true);
	assert.ok(formatLines(clipped.lines).length <= 30);
	const clippedNote = buildSelectionNote({
		selectedLines: clipped.lines.length,
		matchedCount: 1,
		totalLines: 1,
		callTruncated: false,
		filtered: false,
		charClipped: clipped.clipped,
	});
	assert.equal(clippedNote.includes("all 1 stored lines provided"), false);
	assert.equal(clippedNote.includes("not all stored lines were shown"), false);
	assert.match(clippedNote, /; line text was clipped to fit the character budget$/);

	// Stopping at the char cap (skipping later lines) also counts as clipping.
	const several = [1, 2, 3, 4].map((n) => line(n, "stdout", n, `${"a".repeat(30)}${n}`));
	const charCapped = selectLlmWindowDetailed(
		{ lines: several, matched_count: 4, total_lines: 4, truncated: false },
		{ llmInputLines: 10, llmInputChars: 50 },
	);
	assert.equal(charCapped.clipped, true);
	assert.ok(charCapped.lines.length < 4);
	const cappedNote = buildSelectionNote({
		selectedLines: charCapped.lines.length,
		matchedCount: 4,
		totalLines: 4,
		callTruncated: true,
		filtered: false,
		charClipped: charCapped.clipped,
	});
	assert.equal(cappedNote.includes("all 4 stored lines provided"), false);
	assert.match(cappedNote, /; line text was clipped to fit the character budget; stored output was capped during capture \(incomplete\)$/);

	const clean = [line(1, "stdout", 1, "one"), line(2, "stderr", 1, "two")];
	const unclipped = selectLlmWindowDetailed(
		{ lines: clean, matched_count: 2, total_lines: 2, truncated: false },
		{ llmInputLines: 10, llmInputChars: 1000 },
	);
	assert.equal(unclipped.clipped, false);
	assert.equal(
		buildSelectionNote({
			selectedLines: unclipped.lines.length,
			matchedCount: 2,
			totalLines: 2,
			callTruncated: false,
			filtered: false,
			charClipped: unclipped.clipped,
		}),
		"all 2 stored lines provided",
	);
});

test("queryLlm selectionNote reports char-level clipping for oversized line text", async () => {
	let content;
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async (_model, context) => {
				content = context.messages[0].content;
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
			},
		},
	};
	const storedLines = [line(1, "stderr", 1, "E".repeat(1000))];
	const db = {
		getLines: () => ({ lines: storedLines, matched_count: 1, total_lines: 1, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	const answer = await queryLlm(ctx, db, {
		call: makeCall(),
		question: "What happened?",
		config: makeConfig({ llmInputChars: 120 }),
	});
	assert.equal(answer.linesProvided, 1);
	assert.equal(answer.selectionNote.includes("all 1 stored lines provided"), false);
	assert.match(answer.selectionNote, /; line text was clipped to fit the character budget$/);
	const outputBody = content.split("--- output ---\n")[1].split("\n--- end output ---")[0];
	assert.ok(outputBody.length <= 120);
	assert.match(content, /selection_policy: ephemeral selection: 1 of 1 lines.*line text was clipped/);
});

test("queryLlm propagates getLines degradation flags into result, selectionNote, and prompt metadata", async () => {
	let content;
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async (_model, context) => {
				content = context.messages[0].content;
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
			},
		},
	};
	const flags = { regexFallback: true, budgetExceeded: true };
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 3, truncated: true, ...flags }),
		recordEphemeralQuery: () => {},
	};
	const answer = await queryLlm(ctx, db, {
		call: makeCall(),
		question: "Summarize",
		pattern: "foo[",
		config: makeConfig(),
	});
	assert.equal(answer.regexFallback, true);
	assert.equal(answer.budgetExceeded, true);
	assert.equal(answer.inputTruncated, undefined);
	assert.match(answer.selectionNote, /; invalid regex treated as literal substring; regex budget exceeded — partial results$/);
	assert.match(content, /selection_policy: .*invalid regex treated as literal substring; regex budget exceeded — partial results/);
	assert.match(content, /regex_fallback: true/);
	assert.match(content, /regex_budget_exceeded: true/);
	assert.equal(content.includes("input_truncated"), false);

	// Clean getLines results must not set spurious true flags.
	const cleanDb = {
		getLines: () => ({
			lines: [line(1, "stdout", 1, "one")],
			matched_count: 1,
			total_lines: 1,
			truncated: false,
			regexFallback: false,
			budgetExceeded: false,
		}),
		recordEphemeralQuery: () => {},
	};
	const clean = await queryLlm(ctx, cleanDb, {
		call: makeCall(),
		question: "Summarize",
		config: makeConfig(),
	});
	assert.equal(clean.regexFallback, undefined);
	assert.equal(clean.budgetExceeded, undefined);
	assert.equal(clean.selectionNote, "all 1 stored lines provided");
});

test("queryLlm prompt metadata renders the full expected_ec_spec, not the legacy numeric fallback", async () => {
	const contents = [];
	const ctx = {
		model: { provider: "local", id: "active-model" },
		modelRegistry: {
			find: () => undefined,
			complete: async (_model, context) => {
				contents.push(context.messages[0].content);
				return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
			},
		},
	};
	const db = {
		getLines: () => ({ lines: [], matched_count: 0, total_lines: 0, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	for (const { spec, expected } of [
		{ spec: "[0,1]", expected: "(expected 0|1)" },
		{ spec: "any", expected: "(expected any)" },
		{ spec: "7", expected: "(expected 7)" },
		{ spec: null, expected: "(expected 0)" },
	]) {
		await queryLlm(ctx, db, {
			call: makeCall({ expected_ec: 0, expected_ec_spec: spec }),
			question: "Summarize",
			config: makeConfig(),
		});
		assert.ok(contents.at(-1).includes(`exit_code: 1 ${expected}`), `expected ${expected} in prompt metadata`);
	}
	assert.doesNotMatch(contents[0], /\(expected 0\)/);
	assert.doesNotMatch(contents[1], /\(expected 0\)/);
});

test("queryLlm bounds the prompt by the resolved ephemeral model's contextWindow, not the main model's", async () => {
	const storedLines = Array.from({ length: 200 }, (_, i) =>
		line(i + 1, "stdout", i + 1, `row ${i + 1} ${"x".repeat(80)}`),
	);
	const db = {
		getLines: () => ({ lines: storedLines, matched_count: 200, total_lines: 200, truncated: false }),
		recordEphemeralQuery: () => {},
	};
	const promptFor = async (mainWindow, ephemeralWindow) => {
		let content;
		let usedModel;
		const ephemeral = { provider: "local", id: "tiny-ephemeral", contextWindow: ephemeralWindow };
		const ctx = {
			model: { provider: "local", id: "huge-main", contextWindow: mainWindow },
			modelRegistry: {
				find: (provider, id) => (provider === "local" && id === "tiny-ephemeral" ? ephemeral : undefined),
				complete: async (model, context) => {
					usedModel = model;
					content = context.messages[0].content;
					return { content: [{ type: "text", text: "ok" }], stopReason: "stop" };
				},
			},
		};
		const answer = await queryLlm(ctx, db, {
			call: makeCall(),
			question: "Summarize",
			config: makeConfig({ ephemeralModel: "local/tiny-ephemeral" }),
		});
		assert.equal(usedModel, ephemeral);
		assert.equal(answer.model, "local/tiny-ephemeral");
		const body = content.split("--- output ---\n")[1].split("\n--- end output ---")[0];
		return body;
	};
	// Main model has 1M context, but the routed ephemeral model has only 512 -> 640 char cap.
	const tinyEphemeral = await promptFor(1_000_000, 512);
	assert.ok(tinyEphemeral.length <= 640, `ephemeral body too large: ${tinyEphemeral.length}`);
	assert.ok(tinyEphemeral.length > 0);
	// The reverse must also hold: a huge routed model is not capped by a tiny main model.
	const roomyEphemeral = await promptFor(512, 1_000_000);
	assert.ok(roomyEphemeral.length > 640, "main model's contextWindow must not cap the routed ephemeral model");
	assert.ok(roomyEphemeral.length < 16000, "config llmInputChars still bounds the prompt");
});

test("queryLlm discloses stopped at token limit on empty and partial answers without failing", async () => {
	const queryRecords = [];
	const ctxFor = (response) => ({
		model: { provider: "local", id: "active-model" },
		modelRegistry: { find: () => undefined, complete: async () => response },
	});
	const db = {
		getLines: () => ({ lines: [line(1, "stdout", 1, "only line")], matched_count: 1, total_lines: 1, truncated: false }),
		recordEphemeralQuery: (row) => queryRecords.push(row),
	};
	const empty = await queryLlm(
		ctxFor({ content: [{ type: "text", text: "" }], stopReason: "length" }),
		db,
		{ call: makeCall(), question: "Summarize", config: makeConfig() },
	);
	assert.equal(empty.tokenLimitHit, true);
	assert.match(empty.text, /; stopped at token limit$/);
	assert.match(empty.selectionNote, /; stopped at token limit$/);
	assert.equal(queryRecords.length, 1);
	assert.equal(queryRecords[0].error, undefined);
	assert.equal(queryRecords[0].response_chars, empty.text.length);

	const partial = await queryLlm(
		ctxFor({ content: [{ type: "text", text: "Partial answer" }], stopReason: "length" }),
		db,
		{ call: makeCall(), question: "Summarize", config: makeConfig() },
	);
	assert.equal(partial.tokenLimitHit, true);
	assert.equal(partial.text, "Partial answer; stopped at token limit");
	assert.match(partial.selectionNote, /; stopped at token limit$/);

	const clean = await queryLlm(
		ctxFor({ content: [{ type: "text", text: "Full answer" }], stopReason: "stop" }),
		db,
		{ call: makeCall(), question: "Summarize", config: makeConfig() },
	);
	assert.equal(clean.tokenLimitHit, undefined);
	assert.equal(clean.text, "Full answer");
	assert.equal(clean.selectionNote.includes("stopped at token limit"), false);
});
