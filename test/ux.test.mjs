import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { config as configMod, db as dbModule, tempDir, cleanupDir } from "./harness.mjs";

const require = createRequire(import.meta.url);
const tempRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : undefined;
const dir = mkdtempSync(join(tempRoot ?? homedir(), "pi-spool-ux-"));
const dbPath = join(dir, "calls.sqlite");
process.env.PI_SPOOL_DB_PATH = dbPath;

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

const jitiPath = findJiti();
const releaseNodeModules = join(dirname(dirname(jitiPath)), "node_modules");
const typeboxPath = join(releaseNodeModules, "typebox", "build", "index.mjs");

const minimalType = {
	Object: (properties) => ({ type: "object", properties }),
	String: (options) => ({ type: "string", ...options }),
	Number: (options) => ({ type: "number", ...options }),
	Integer: (options) => ({ type: "integer", ...options }),
	Boolean: (options) => ({ type: "boolean", ...options }),
	Null: () => ({ type: "null" }),
	Optional: (schema) => schema,
	Union: (anyOf) => ({ anyOf }),
	Literal: (constValue) => ({ type: "literal", const: constValue }),
	Array: (items) => ({ type: "array", items }),
};

const { createJiti } = require(jitiPath);
const jiti = createJiti(import.meta.url, {
	interopDefault: true,
	virtualModules: {
		"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
		...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
	},
	...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
});

const extension = (await jiti.import("../index.ts")).default;

function makePi() {
	const tools = new Map();
	const commands = new Map();
	const handlers = new Map();
	const usage = [];
	let activeTools = ["bash", "read", "edit", "write"];
	return {
		pi: {
			registerTool: (def) => tools.set(def.name, def),
			registerCommand: (name, def) => commands.set(name, def),
			on: (event, handler) => {
				if (!handlers.has(event)) handlers.set(event, []);
				handlers.get(event).push(handler);
			},
			getActiveTools: () => [...activeTools],
			setActiveTools: (names) => {
				activeTools = [...names];
			},
			appendUsage: (record) => usage.push(record),
		},
		tools,
		commands,
		handlers,
		usage,
	};
}

function makeCtx(pi, overrides = {}) {
	const completeCalls = [];
	return {
		ctx: {
			cwd: dir,
			ui: { notify: () => {} },
			sessionManager: { getSessionId: () => "session-ux" },
			model: { provider: "local", id: "active-model" },
			modelRegistry: {
				find: () => undefined,
				complete: async (model, context, options) => {
					completeCalls.push({ model, context, options });
					return {
						content: [{ type: "text", text: "ephemeral answer" }],
						usage: { input: 10, output: 5 },
						provider: model.provider,
						model: model.id,
						stopReason: "stop",
					};
				},
			},
			...overrides,
		},
		completeCalls,
	};
}

const env = makePi();
extension(env.pi);
const { tools, handlers } = env;
const { ctx } = makeCtx(env.pi);

function callTool(name, params, toolCtx = ctx) {
	return tools.get(name).execute(`call-${name}`, params, undefined, () => {}, toolCtx);
}

function textOf(result) {
	return result.content.map((part) => part.text).join("\n");
}

async function fire(event, eventData = {}, eventCtx = ctx) {
	for (const handler of handlers.get(event) ?? []) await handler(eventData, eventCtx);
}

const numberedLines = (text) => text.split("\n").filter((line) => /^\[(stdout|stderr):\d+\] /.test(line));

beforeEach(async () => {
	await fire("session_shutdown");
	delete process.env.PI_SPOOL_INLINE_LINES;
	delete process.env.PI_SPOOL_INLINE_BYTES;
	delete process.env.PI_SPOOL_MAX_LINES;
	delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
});

after(async () => {
	await fire("session_shutdown");
	rmSync(dir, { recursive: true, force: true });
});

test("config: inline thresholds defaults, config files, env overrides, and malformed values", () => {
	const root = tempDir("pi-tool-calls-ux-config-");
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		writeFileSync(
			join(agentDir, "pi-spool.json"),
			JSON.stringify({ inlineLineThreshold: 7, inlineByteThreshold: 200, maxContextChars: 6000 }),
		);
		writeFileSync(
			join(cwd, ".pi", "pi-spool.json"),
			JSON.stringify({ inlineLineThreshold: 11 }),
		);

		const defaults = configMod.loadConfig({ agentDir: join(root, "empty-agent"), cwd: join(root, "empty-cwd"), env: {} });
		assert.equal(defaults.inlineLineThreshold, 1000);
		assert.equal(defaults.inlineByteThreshold, 8192);
		assert.equal(defaults.maxContextChars, 10 * 1024);

		const fromFile = configMod.loadConfig({ agentDir, cwd, env: {} });
		assert.equal(fromFile.inlineLineThreshold, 11);
		assert.equal(fromFile.inlineByteThreshold, 200);
		assert.equal(fromFile.maxContextChars, 6000);

		const fromEnv = configMod.loadConfig({ agentDir, cwd, env: {
			PI_SPOOL_INLINE_LINES: "3",
			PI_SPOOL_INLINE_BYTES: "100",
			PI_SPOOL_MAX_CONTEXT_CHARS: "4096",
		} });
		assert.equal(fromEnv.inlineLineThreshold, 3);
		assert.equal(fromEnv.inlineByteThreshold, 100);
		assert.equal(fromEnv.maxContextChars, 4096);

		const malformed = configMod.loadConfig({ agentDir, cwd, env: {
			PI_SPOOL_INLINE_LINES: "-1",
			PI_SPOOL_INLINE_BYTES: "garbage",
			PI_SPOOL_MAX_CONTEXT_CHARS: "nope",
		} });
		assert.equal(malformed.inlineLineThreshold, 11);
		assert.equal(malformed.inlineByteThreshold, 200);
		assert.equal(malformed.maxContextChars, 6000);
	} finally {
		cleanupDir(root);
	}
});

test("spool-execute output_lines: \"all\" inlines small outputs with the full-output note", async () => {
	const result = await callTool("spool-execute", {
		command: "printf 'one\\ntwo\\n'; echo err >&2",
		output_lines: "all",
		purpose: "ux-inline-small",
	});
	const text = textOf(result);
	assert.equal(result.isError, undefined);
	assert.equal(result.details.inline, true);
	assert.match(text, new RegExp(`\\(output_lines=all; full output included inline; also stored in SQLite as ID ${result.details.id}\\)`));
	assert.match(text, /\[stdout:1\] one/);
	assert.match(text, /\[stdout:2\] two/);
	assert.match(text, /\[stderr:1\] err/);
	assert.match(text, /Hint: full output above \(also in SQLite\); call spool-query for exact lines or question="\.\.\." \(clean bounded LLM\)\./);
	assert.equal(text.includes("no spool-query needed"), false);
	for (const token of ["mode=lines|errors|head|tail|around|summary|count|exists", "start_line|end_line|limit|offset"]) {
		assert.equal(text.includes(token), false, `inline hint should not repeat the full menu (${token})`);
	}
	assert.equal(text.includes("preview stdout"), false);
	assert.equal(text.includes("preview stderr"), false);

	// The same exact lines are also stored in SQLite.
	const stored = await callTool("spool-query", { id: result.details.id, mode: "lines" });
	assert.equal(stored.details.showing, 3);
	assert.deepEqual(
		numberedLines(textOf(stored)).map((line) => line.replace(/^\[(stdout|stderr):\d+\] /, "")),
		["one", "two", "err"],
	);
});

test("spool-execute output_lines: \"all\" inlines ~66 short lines and up to the 8 KiB byte budget", async () => {
	// Realistic cat package.json && cat README.md shape: many short lines, small byte cost.
	const shortLines = await callTool("spool-execute", {
		command: "i=1; while [ \"$i\" -le 66 ]; do printf 'key_%02d: value-%02d\\n' \"$i\" \"$i\"; i=$((i+1)); done",
		output_lines: "all",
		purpose: "ux-inline-short-lines",
	});
	assert.equal(shortLines.details.inline, true);
	assert.equal(shortLines.details.stdoutLines, 66);
	const shortText = textOf(shortLines);
	assert.match(shortText, /full output included inline/);
	assert.match(shortText, /\[stdout:66\] key_66: value-66/);
	assert.equal(shortText.includes("preview stdout"), false);

	// Near the 8 KiB byte budget: 100 lines x 80 bytes = 8000 bytes stays inline.
	await fire("session_shutdown");
	const upper = await callTool("spool-execute", {
		command: "i=1; while [ \"$i\" -le 100 ]; do printf '%079d\\n' \"$i\"; i=$((i+1)); done",
		output_lines: "all",
		purpose: "ux-inline-8000",
	});
	assert.equal(upper.details.inline, true);
	assert.equal(upper.details.stdoutBytes, 8000);

	// Just over the byte budget (110 lines x 80 bytes = 8800 bytes) clips the inline body.
	await fire("session_shutdown");
	const overBudget = await callTool("spool-execute", {
		command: "i=1; while [ \"$i\" -le 110 ]; do printf '%079d\\n' \"$i\"; i=$((i+1)); done",
		output_lines: "all",
		purpose: "ux-inline-over-8192",
	});
	assert.equal(overBudget.details.inline, false);
	assert.match(textOf(overBudget), /output clipped to context cap/);

	// An 8 KiB single base64-ish line inlines intact (per-line clip matches the byte budget).
	await fire("session_shutdown");
	const longLine = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(\"A\".repeat(8000))'",
		output_lines: "all",
		purpose: "ux-inline-8000-single-line",
	});
	assert.equal(longLine.details.inline, true);
	assert.equal(longLine.details.stdoutBytes, 8000);
	assert.equal(textOf(longLine).includes("… [clip]"), false);
	assert.match(textOf(longLine), /full output included inline/);

	// Over the 8 KiB byte budget clips the single line.
	await fire("session_shutdown");
	const tooBigLine = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(\"A\".repeat(9000))'",
		output_lines: "all",
		purpose: "ux-inline-9000-single-line",
	});
	assert.equal(tooBigLine.details.inline, false);
	assert.equal(tooBigLine.details.stdoutBytes, 9000);
});

test("spool-execute default tail stays short and bounded by line count, char cap, and capture cap", async () => {
	const byLines = await callTool("spool-execute", { command: "seq 1 1200" });
	const byLinesText = textOf(byLines);
	assert.equal(byLines.details.inline, false);
	assert.equal(byLines.details.outputLines, 2);
	assert.equal(byLines.details.outputLinesLimited, true);
	assert.match(byLinesText, /showing last 2 of 1200 lines \(default tail\); full output in SQLite/);
	assert.deepEqual(numberedLines(byLinesText), ["[stdout:1199] 1199", "[stdout:1200] 1200"]);
	assert.match(byLinesText, new RegExp(`next: spool-query id ${byLines.details.id} start_line=1197 end_line=1198 \\(earlier lines, mode lines\\)`));
	assert.match(byLinesText, new RegExp(`Hint: full output in SQLite as ${byLines.details.id}; call spool-query for exact lines or question="..." \\(clean bounded LLM\\)\\.`));
	for (const token of ["mode=lines|errors|head|tail|around|summary|count|exists", "start_line|end_line|limit|offset"]) {
		assert.equal(byLinesText.includes(token), false, `short hint should not include ${token}`);
	}
	assert.equal(byLinesText.includes("full output included inline"), false);
	assert.equal(byLinesText.includes("preview stdout"), false);

	// Inline thresholds do not change the default short tail.
	await fire("session_shutdown");
	process.env.PI_SPOOL_INLINE_LINES = "100";
	process.env.PI_SPOOL_INLINE_BYTES = "10";
	const byBytes = await callTool("spool-execute", { command: "printf 'abcdefghij\\nklmnopqrst\\n'" });
	assert.equal(byBytes.details.inline, false);
	assert.equal(byBytes.details.outputLines, 2);
	assert.deepEqual(numberedLines(textOf(byBytes)), ["[stdout:1] abcdefghij", "[stdout:2] klmnopqrst"]);

	await fire("session_shutdown");
	delete process.env.PI_SPOOL_INLINE_LINES;
	delete process.env.PI_SPOOL_INLINE_BYTES;
	process.env.PI_SPOOL_MAX_LINES = "3";
	const capped = await callTool("spool-execute", { command: "seq 1 20" });
	assert.equal(capped.details.truncated, true);
	assert.equal(capped.details.inline, false);
	assert.equal(capped.details.outputLines, 2);
	const cappedText = textOf(capped);
	assert.match(cappedText, /; truncated/);
	assert.match(cappedText, /showing last 2 of 3 lines \(default tail\); captured output in SQLite \(capture was capped during recording\)/);
	assert.match(cappedText, new RegExp(`Hint: captured output in SQLite as ${capped.details.id} \\(capture was capped during recording\\); call spool-query for exact lines or question="..." \\(clean bounded LLM\\)\\.`));
	assert.equal(cappedText.includes("full output in SQLite"), false);
	assert.equal(cappedText.includes("full output included inline"), false);
});

test("spool-execute EC mismatch keeps default tail and adds empty-stderr and pipeline filter notes", async () => {
	const bigFailure = await callTool("spool-execute", {
		command:
			'i=1; while [ "$i" -le 20 ]; do echo "out$i"; i=$((i+1)); done; ' +
			'i=1; while [ "$i" -le 30 ]; do echo "err$i" >&2; i=$((i+1)); done; exit 1',
		purpose: "ux-big-failure",
	});
	assert.equal(bigFailure.details.matched, false);
	assert.equal(bigFailure.details.inline, false);
	assert.equal(bigFailure.details.outputLines, 2);
	const bigText = textOf(bigFailure);
	assert.match(bigText, /showing last 2 of 50 lines \(default tail\); full output in SQLite/);
	assert.deepEqual(numberedLines(bigText), ["[stderr:29] err29", "[stderr:30] err30"]);
	assert.equal(bigText.includes("preview stderr"), false);
	assert.equal(bigText.includes("preview stdout"), false);
	assert.equal(bigText.includes("stderr: (empty)"), false);

	// output_lines: "all" still exposes the full failing output for survey commands.
	const allFailure = await callTool("spool-execute", {
		command: "printf 'out\\n'; echo 'boom failed' >&2; exit 1",
		output_lines: "all",
	});
	assert.deepEqual(numberedLines(textOf(allFailure)), ["[stdout:1] out", "[stderr:1] boom failed"]);

	const emptyStderr = await callTool("spool-execute", { command: "printf 'only out\\n'; exit 4" });
	assert.equal(emptyStderr.details.matched, false);
	assert.match(textOf(emptyStderr), /stderr: \(empty\)/);

	for (const [command, stage] of [
		['printf "hello\\nworld\\n" | grep nomatch', "grep"],
		["[ -f /nonexistent-file-xyz ]", "["],
		["test -f /nonexistent-file-xyz", "test"],
	]) {
		const res = await callTool("spool-execute", { command });
		assert.equal(res.details.matched, false, `expected mismatch for ${command}`);
		assert.match(
			textOf(res),
			new RegExp(`Note: final pipeline stage is ${stage === "[" ? "\\[" : stage}; a nonzero EC can mean "no match" rather than an error\\.`),
		);
		assert.match(textOf(res), /stderr: \(empty\)/);
	}
	const rg = await callTool("spool-execute", { command: 'printf "hello\\nworld\\n" | rg nomatch' });
	assert.match(textOf(rg), /Note: final pipeline stage is rg;/);

	// A quoted pipe inside the final command must not trigger a false positive.
	const quoted = await callTool("spool-execute", { command: "printf 'a | grep' > /dev/null; exit 2" });
	assert.equal(quoted.details.matched, false);
	assert.equal(textOf(quoted).includes("final pipeline stage"), false);
});

test("spool-query mode errors returns all stderr plus stdout head/tail with explicit policy header", async () => {
	const seeded = await callTool("spool-execute", {
		command:
			'i=1; while [ "$i" -le 30 ]; do echo "out$i"; i=$((i+1)); done; ' +
			'i=1; while [ "$i" -le 12 ]; do echo "err$i" >&2; i=$((i+1)); done; exit 1',
		expected_ec: 1,
		purpose: "ux-errors-mode",
	});
	const id = seeded.details.id;
	assert.equal(seeded.details.matched, true);

	const errors = await callTool("spool-query", { id, mode: "errors" });
	assert.equal(errors.isError, undefined);
	assert.equal(errors.details.mode, "errors");
	assert.match(
		textOf(errors),
		/showing 32 lines \(12 of 12 stderr; 20 of 20 stdout head\/tail\) of 42 matched \(42 total\); truncated/,
	);
	assert.equal(textOf(errors).includes("all stderr +"), false);
	const lines = numberedLines(textOf(errors));
	assert.equal(lines.filter((line) => line.startsWith("[stderr:")).length, 12);
	assert.equal(lines.some((line) => line === "[stderr:1] err1"), true);
	assert.equal(lines.some((line) => line === "[stderr:12] err12"), true);
	assert.equal(lines.some((line) => line === "[stdout:1] out1"), true);
	assert.equal(lines.some((line) => line === "[stdout:10] out10"), true);
	assert.equal(lines.some((line) => line === "[stdout:21] out21"), true);
	assert.equal(lines.some((line) => line === "[stdout:30] out30"), true);
	assert.equal(lines.some((line) => line === "[stdout:15] out15"), false);
	// Deduplicated and in shared seq order.
	const database = new dbModule.ToolCallsDB(dbPath);
	try {
		const all = database.getLines(id).lines;
		const stdout = all.filter((line) => line.stream === "stdout");
		const expectedSelection = [
			...all.filter((line) => line.stream === "stderr"),
			...stdout.slice(0, 10),
			...stdout.slice(-10),
		];
		const expected = [...new Map(expectedSelection.map((line) => [line.id, line])).values()]
			.sort((a, b) => a.seq - b.seq || a.id - b.id)
			.map((line) => `[${line.stream}:${line.line_no}] ${line.text}`);
		assert.deepEqual(lines, expected);
		assert.equal(numberedLines(textOf(errors)).length, new Set(numberedLines(textOf(errors))).size);
	} finally {
		database.close();
	}

	const filtered = await callTool("spool-query", { id, mode: "errors", pattern: "err7|out25" });
	assert.equal(filtered.details.showing, 2);
	assert.match(textOf(filtered), /\[stderr:7\] err7/);
	assert.match(textOf(filtered), /\[stdout:25\] out25/);

	const stderrOnly = await callTool("spool-query", { id, mode: "errors", stream: "stderr" });
	assert.equal(stderrOnly.details.showing, 12);
	assert.equal(numberedLines(textOf(stderrOnly)).every((line) => line.startsWith("[stderr:")), true);

	const conflicts = [
		[{ mode: "errors", start_line: 1 }, /start_line\/end_line cannot be combined with mode "errors"/],
		[{ mode: "errors", end_line: 5 }, /start_line\/end_line cannot be combined with mode "errors"/],
		[{ mode: "errors", offset: 1 }, /offset cannot be combined with mode "errors"/],
		[{ mode: "errors", around: 1 }, /around is only valid with mode "around"/],
		[{ mode: "errors", question: "why?" }, /question cannot be combined/],
	];
	for (const [extra, pattern] of conflicts) {
		const res = await callTool("spool-query", { id, ...extra });
		assert.equal(res.isError, true);
		assert.match(textOf(res), pattern);
	}
	assert.match(JSON.stringify(tools.get("spool-query").parameters), /"errors"/);
});

test("spool-query LLM mode reports accurate selection policy for all lines, subsets, filters, and capped capture", async () => {
	const small = await callTool("spool-execute", { command: "printf 'alpha\\nbeta\\ngamma\\n'" });
	const smallCtx = makeCtx(env.pi);
	const all = await callTool("spool-query", { id: small.details.id, question: "Summarize" }, smallCtx.ctx);
	assert.equal(all.details.selectionNote, "all 3 stored lines provided");
	assert.match(textOf(all), /all 3 stored lines provided/);
	assert.match(smallCtx.completeCalls[0].context.messages[0].content, /selection_policy: all 3 stored lines provided/);

	const big = await callTool("spool-execute", {
		command: "i=1; while [ \"$i\" -le 300 ]; do echo \"row$i padding\"; i=$((i+1)); done",
	});
	assert.equal(big.details.stdoutLines, 300);
	const subsetCtx = makeCtx(env.pi, { model: { provider: "local", id: "small-model", contextWindow: 2000 } });
	const subset = await callTool("spool-query", { id: big.details.id, question: "Summarize" }, subsetCtx.ctx);
	assert.equal(subset.details.ephemeral, true);
	assert.ok(subset.details.linesProvided < 300);
	assert.match(
		subset.details.selectionNote,
		/^ephemeral selection: \d+ of 300 lines \(stderr and error-like lines prioritized, plus stdout head\/tail\); not all stored lines were shown; line text was clipped to fit the character budget; ephemeral budget: 1600 chars \(40% of 2000-token context, ~2 chars\/token\)$/,
	);
	assert.match(textOf(subset), /not all stored lines were shown/);
	assert.match(
		subsetCtx.completeCalls[0].context.messages[0].content,
		/selection_policy: ephemeral selection: \d+ of 300 lines/,
	);

	const filterCtx = makeCtx(env.pi);
	const filtered = await callTool(
		"spool-query",
		{ id: big.details.id, question: "Find row7", pattern: "^row7 padding$" },
		filterCtx.ctx,
	);
	assert.equal(filtered.details.linesProvided, 1);
	assert.match(
		filtered.details.selectionNote,
		/ephemeral selection: 1 of 300 lines.*; pattern\/stream filter matched 1 of 300 stored lines/,
	);

	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_LINES = "3";
	const capped = await callTool("spool-execute", { command: "seq 1 20" });
	assert.equal(capped.details.truncated, true);
	const cappedCtx = makeCtx(env.pi);
	const cappedAnswer = await callTool("spool-query", { id: capped.details.id, question: "Summarize" }, cappedCtx.ctx);
	assert.equal(
		cappedAnswer.details.selectionNote,
		"all 3 stored lines provided; stored output was capped during capture (incomplete)",
	);
});

test("spool-execute default tail shows the last 2 stored lines in arrival order without duplication", async () => {
	const res = await callTool("spool-execute", {
		command:
			'i=1; while [ "$i" -le 6 ]; do echo "o$i"; i=$((i+1)); done; ' +
			'i=1; while [ "$i" -le 8 ]; do echo "e$i" >&2; i=$((i+1)); done; exit 1',
		purpose: "ux-tail-arrival-order",
	});
	assert.equal(res.details.matched, false);
	assert.equal(res.details.inline, false);
	assert.equal(res.details.outputLines, 2);
	assert.equal(res.details.outputLinesLimited, true);
	const text = textOf(res);
	assert.deepEqual(numberedLines(text), ["[stderr:7] e7", "[stderr:8] e8"]);
	assert.match(text, /showing last 2 of 14 lines \(default tail\); full output in SQLite/);
	assert.match(text, new RegExp(`next: spool-query id ${res.details.id} start_line=5 end_line=6 \\(earlier lines, mode lines\\)`));
	const seen = new Set(numberedLines(text));
	assert.equal(seen.size, numberedLines(text).length, "no duplicate numbered lines");

	// output_lines: "all" delivers every stored line once. Mixed-stream arrival order depends on
	// which pipe event arrives first, so assert exact order only for a single stream.
	const all = await callTool("spool-execute", {
		command: "printf 'a\\n'; echo b >&2; printf 'c\\n'",
		output_lines: "all",
	});
	const allLines = numberedLines(textOf(all));
	assert.deepEqual([...allLines].sort(), ["[stderr:1] b", "[stdout:1] a", "[stdout:2] c"]);
	assert.equal(new Set(allLines).size, allLines.length);
	const sequential = await callTool("spool-execute", {
		command: "printf 'x\\ny\\nz\\n'",
		output_lines: "all",
	});
	assert.deepEqual(numberedLines(textOf(sequential)), ["[stdout:1] x", "[stdout:2] y", "[stdout:3] z"]);
});

test("spool-query mode errors states actual policy for huge stderr, limits, and stream/pattern filters", async () => {
	const seeded = await callTool("spool-execute", {
		command:
			'i=1; while [ "$i" -le 300 ]; do echo "err$i" >&2; i=$((i+1)); done; ' +
			'i=1; while [ "$i" -le 40 ]; do echo "out$i"; i=$((i+1)); done; exit 1',
		expected_ec: 1,
		purpose: "ux-errors-huge-stderr",
	});
	const id = seeded.details.id;
	assert.equal(seeded.details.matched, true);

	const errors = await callTool("spool-query", { id, mode: "errors" });
	const errText = textOf(errors);
	assert.equal(errors.details.showing, 200);
	assert.match(
		errText,
		/showing 200 lines \(180 of 300 stderr; 20 of 20 stdout head\/tail\) of 340 matched \(340 total\); stderr capped \(first 90 and last 90 of 300 shown; middle omitted\); truncated/,
	);
	assert.equal(errText.includes("all stderr +"), false);
	const errLines = numberedLines(errText);
	assert.ok(errLines.includes("[stderr:1] err1"), "first stderr line must be preserved");
	assert.ok(errLines.includes("[stderr:90] err90"), "first half of stderr cap ends at 90");
	assert.ok(errLines.includes("[stderr:211] err211"), "last half of stderr cap starts at 211");
	assert.ok(errLines.includes("[stderr:300] err300"), "last stderr line must be preserved");
	assert.equal(errLines.includes("[stderr:150] err150"), false, "middle stderr must be omitted");
	assert.ok(errLines.includes("[stdout:1] out1"));
	assert.ok(errLines.includes("[stdout:40] out40"));

	const limited = await callTool("spool-query", { id, mode: "errors", limit: 10 });
	const limitedText = textOf(limited);
	assert.equal(limited.details.showing, 10);
	assert.match(
		limitedText,
		/showing 10 lines \(5 of 300 stderr; 5 of 20 stdout head\/tail\) of 340 matched \(340 total\); stderr capped \(first 2 and last 3 of 300 shown; middle omitted\); stdout head\/tail partly omitted due to line cap; truncated/,
	);
	assert.ok(numberedLines(limitedText).includes("[stderr:1] err1"));
	assert.ok(numberedLines(limitedText).includes("[stderr:300] err300"));

	const stderrOnly = await callTool("spool-query", { id, mode: "errors", stream: "stderr" });
	const stderrOnlyText = textOf(stderrOnly);
	assert.equal(stderrOnly.details.showing, 200);
	assert.match(
		stderrOnlyText,
		/showing 200 lines \(200 of 300 stderr\) of 300 matched \(340 total\); stderr capped \(first 100 and last 100 of 300 shown; middle omitted\); truncated/,
	);
	assert.equal(stderrOnlyText.includes("stdout head/tail"), false);

	const filtered = await callTool("spool-query", { id, mode: "errors", stream: "stderr", pattern: "^err(1|300)$" });
	assert.equal(filtered.details.showing, 2);
	assert.match(
		textOf(filtered),
		/showing 2 lines \(2 of 2 stderr\) of 2 matched \(340 total\)/,
	);
});

function assertBoundedResult(text) {
	assert.ok(text.length <= 10 * 1024, `result exceeds maxContextChars: ${text.length}`);
	for (const line of text.split("\n")) {
		assert.ok(line.length <= 8 * 1024, `line exceeds 8192 chars: ${line.length}`);
	}
}

test("spool-query mode errors keeps recent tail stderr and reports truthful counts under display budget", async () => {
	const seeded = await callTool("spool-execute", {
		command:
			'node -e \'for (let i=1;i<=301;i++) console.error("err"+i+" "+"x".repeat(275)+(i===301?" FATAL_FINAL":""))\'',
		expected_ec: 0,
		purpose: "ux-errors-display-budget",
	});
	const id = seeded.details.id;
	assert.equal(seeded.details.stderrLines, 301);

	const stderrOnly = await callTool("spool-query", { id, mode: "errors", stream: "stderr" });
	const errText = textOf(stderrOnly);
	assertBoundedResult(errText);
	const errLines = numberedLines(errText);
	const errHeader = errText.split("\n")[1];
	assert.ok(errText.includes("FATAL_FINAL"), "recent tail stderr line must survive display clipping");
	assert.ok(errText.includes('Hint: on id "'), "hint must be present");
	assert.ok(errText.indexOf("Hint:") < errText.indexOf(errLines[0]), "hint must precede rendered body");
	assert.equal(stderrOnly.details.showing, errLines.length);
	assert.equal(stderrOnly.details.truncated, true);
	assert.equal(stderrOnly.details.displayClipped, true);
	assert.match(
		errHeader,
		new RegExp(`^showing ${errLines.length} lines \\(${errLines.length} of 301 stderr\\) of 301 matched \\(301 total\\); display clipped:`),
	);
	assert.match(errHeader, /head stderr \d+\/\d+, tail stderr \d+\/\d+/);
	assert.match(errHeader, /tail group clipped .*recent tail lines kept/);
	assert.equal(errHeader.includes("showing 200 lines"), false, "header must not claim DB-selected lines that were not rendered");
	assert.ok(errLines.some((line) => line.startsWith("[stderr:1] err1")), "first stderr line must be preserved");
	assert.ok(errLines[errLines.length - 1].includes("FATAL_FINAL"), "FATAL_FINAL must be the last rendered line");

	const mixed = await callTool("spool-query", { id, mode: "errors" });
	const mixedText = textOf(mixed);
	assertBoundedResult(mixedText);
	const mixedLines = numberedLines(mixedText);
	const shownStderr = mixedLines.filter((line) => line.startsWith("[stderr:")).length;
	const shownStdout = mixedLines.filter((line) => line.startsWith("[stdout:")).length;
	assert.ok(mixedText.includes("FATAL_FINAL"), "recent tail stderr must get room even with long stdout");
	assert.ok(mixedText.indexOf("Hint:") < mixedText.indexOf(mixedLines[0]));
	assert.equal(mixed.details.showing, mixedLines.length);
	assert.equal(mixed.details.displayClipped, true);
	assert.match(
		mixedText.split("\n")[1],
		new RegExp(`^showing ${mixedLines.length} lines \\(${shownStderr} of 301 stderr; ${shownStdout} of 0 stdout head/tail\\) of 301 matched \\(301 total\\); display clipped:`),
	);
});

test("spool-query mode errors balances long stdout and 301 long stderr lines with truthful header", async () => {
	const seeded = await callTool("spool-execute", {
		command:
			'node -e \'for (let i=1;i<=40;i++) console.log("out"+i+" "+"o".repeat(275)); for (let i=1;i<=301;i++) console.error("err"+i+" "+"x".repeat(275)+(i===301?" FATAL_FINAL":""))\'',
		expected_ec: 0,
		purpose: "ux-errors-display-budget-mixed",
	});
	const id = seeded.details.id;
	assert.equal(seeded.details.stdoutLines, 40);
	assert.equal(seeded.details.stderrLines, 301);

	const result = await callTool("spool-query", { id, mode: "errors" });
	const text = textOf(result);
	assertBoundedResult(text);
	const lines = numberedLines(text);
	const shownStderr = lines.filter((line) => line.startsWith("[stderr:")).length;
	const shownStdout = lines.filter((line) => line.startsWith("[stdout:")).length;
	const header = text.split("\n")[1];
	assert.ok(text.includes("FATAL_FINAL"), "recent tail stderr line must survive with long stdout present");
	assert.ok(text.includes('Hint: on id "'));
	assert.ok(text.indexOf("Hint:") < text.indexOf(lines[0]));
	assert.equal(result.details.showing, lines.length);
	assert.equal(result.details.truncated, true);
	assert.equal(result.details.displayClipped, true);
	assert.match(
		header,
		new RegExp(`^showing ${lines.length} lines \\(${shownStderr} of 301 stderr; ${shownStdout} of 20 stdout head/tail\\) of 341 matched \\(341 total\\); display clipped: showing ${lines.length} of 200 selected lines`),
	);
	assert.match(header, /tail group clipped .*recent tail lines kept/);
	assert.equal(header.includes("showing 200 lines"), false);
	assert.ok(lines.some((line) => line.startsWith("[stdout:1] out1")));
	assert.ok(lines.some((line) => line.startsWith("[stdout:40] out40")));
	assert.ok(lines[lines.length - 1].includes("FATAL_FINAL"));
});

test("deterministic spool-query headers disclose display clipping and keep hint before body", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'for (let i=1;i<=60;i++) console.log(\"row\"+i+\" \"+\"z\".repeat(4000))'",
		purpose: "ux-display-clipping",
	});
	const id = seeded.details.id;

	const head = await callTool("spool-query", { id, mode: "lines", limit: 60 });
	const headText = textOf(head);
	assertBoundedResult(headText);
	const headLines = numberedLines(headText);
	assert.ok(headLines.length < 60);
	assert.ok(headText.includes('Hint: on id "'));
	assert.ok(headText.indexOf("Hint:") < headText.indexOf(headLines[0]));
	assert.equal(head.details.showing, headLines.length);
	assert.equal(head.details.displayClipped, true);
	assert.match(
		headText.split("\n")[1],
		new RegExp(`^showing ${headLines.length} lines \\(${headLines.length} displayed of 60 matched; 0 stderr, ${headLines.length} stdout displayed\\) of 60 total; display clipped: showing first ${headLines.length} of 60 selected lines; tail omitted`),
	);
	assert.match(headText, /… \[result clipped\]/);

	const tailSeed = await callTool("spool-execute", {
		command: 'node -e \'for (let i=1;i<=200;i++) console.log("line"+i+" "+"t".repeat(280)+(i===200?" TAIL_FINAL":""))\'',
		purpose: "ux-tail-display-clipping",
	});
	const tail = await callTool("spool-query", { id: tailSeed.details.id, mode: "tail", limit: 200 });
	const tailText = textOf(tail);
	assertBoundedResult(tailText);
	const tailLines = numberedLines(tailText);
	assert.ok(tailLines.length < 200);
	assert.ok(tailText.includes("TAIL_FINAL"), "tail mode must keep the last line under display clipping");
	assert.ok(tailText.indexOf("Hint:") < tailText.indexOf(tailLines[0]));
	assert.equal(tail.details.showing, tailLines.length);
	assert.equal(tail.details.displayClipped, true);
	assert.match(
		tailText.split("\n")[1],
		new RegExp(`display clipped: showing last ${tailLines.length} of 200 selected lines; head omitted`),
	);
	assert.ok(tailLines[tailLines.length - 1].includes("TAIL_FINAL"));
});

test("spool-execute no-match note ignores # comments and respects ;/&&/|| boundaries", async () => {
	const noNote = [
		"false # | grep",
		"false #grep | grep nomatch",
		"grep nomatch; echo done; exit 3",
		"echo 'a # | grep'; exit 2",
	];
	for (const command of noNote) {
		const res = await callTool("spool-execute", { command });
		assert.equal(res.details.matched, false, `expected mismatch for ${command}`);
		assert.equal(textOf(res).includes("final pipeline stage"), false, `false note for ${command}`);
	}

	const withNote = [
		["false; echo hi | grep nomatch", "grep"],
		["false && grep nomatch", "grep"],
		["false || grep nomatch", "grep"],
		["echo foo#bar | grep nomatch", "grep"],
	];
	for (const [command, stage] of withNote) {
		const res = await callTool("spool-execute", { command });
		assert.equal(res.details.matched, false, `expected mismatch for ${command}`);
		assert.match(
			textOf(res),
			new RegExp(`Note: final pipeline stage is ${stage}; a nonzero EC can mean "no match" rather than an error\\.`),
		);
	}
});

test("bug: grep no-match note is suppressed on timed-out or killed pipelines", async () => {
	const timedOut = await callTool("spool-execute", {
		command: '(sleep 4; echo "match-me") | grep match-me',
		expected_ec: 0,
		timeout_ms: 300,
		purpose: "ux-timeout-grep",
	});
	const text = textOf(timedOut);
	assert.equal(timedOut.details.matched, false);
	assert.equal(timedOut.details.timedOut, true);
	assert.equal(timedOut.details.killed, true);
	assert.match(text, /; timed out/);
	assert.equal(text.includes("final pipeline stage"), false, "timeout must not suggest a mere no-match");

	// Capture truncation alone does not change grep's exit code, so the note still applies.
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_LINES = "3";
	try {
		const capped = await callTool("spool-execute", {
			command: "seq 1 20 | grep nomatch",
			expected_ec: 0,
		});
		assert.equal(capped.details.timedOut, false);
		assert.equal(capped.details.killed, false);
		assert.match(textOf(capped), /Note: final pipeline stage is grep;/);
	} finally {
		delete process.env.PI_SPOOL_MAX_LINES;
	}
});

test("bug: line-text-only clipping does not claim omitted lines or truncated", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(\"a\".repeat(9000) + \"\\n\")'",
		purpose: "ux-line-clip-only",
	});
	const res = await callTool("spool-query", { id: seeded.details.id, mode: "head", limit: 3 });
	const text = textOf(res);
	assert.match(text, /line text clipped to 8192 chars/);
	assert.equal(text.includes("tail omitted"), false);
	assert.equal(text.includes("; truncated"), false);
	assert.equal(res.details.truncated, false);
	assert.equal(res.details.displayClipped, true);
	assert.equal(res.details.showing, 1);
	assert.equal(numberedLines(text).length, 1);
});

test("bug: zero-line output never claims full output included inline", async () => {
	const res = await callTool("spool-execute", { command: "printf 'hello\\nworld\\n' | grep nomatch" });
	const text = textOf(res);
	assert.equal(res.details.matched, false);
	assert.equal(res.details.stdoutLines, 0);
	assert.equal(res.details.stderrLines, 0);
	assert.equal(res.details.inline, false);
	assert.equal(text.includes("full output included inline"), false);
	assert.match(text, /stderr: \(empty\)/);
	assert.match(text, /Note: final pipeline stage is grep;/);
});

test("bug: around header counts matched vs context lines without a broken ratio", async () => {
	const seeded = await callTool("spool-execute", {
		command: "seq 1 301",
		purpose: "ux-around-header",
	});
	const res = await callTool("spool-query", { id: seeded.details.id, mode: "around", pattern: "^50$", around: 2 });
	const text = textOf(res);
	assert.match(text, /showing 5 lines \(1 of 1 matched \+ 4 context lines; 0 stderr, 5 stdout displayed\) of 301 total/);
	assert.equal(text.includes("5 of 1 matched lines"), false);
	assert.equal(res.details.showing, 5);
	assert.equal(res.details.matched, 1);
	assert.equal(res.details.total, 301);
});

test("PI_SPOOL_MAX_CONTEXT_CHARS clamps spool-execute and spool-query results", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "4096";
	process.env.PI_SPOOL_INLINE_LINES = "20";
	process.env.PI_SPOOL_INLINE_BYTES = "200000";
	try {
		const seeded = await callTool("spool-execute", {
			command: "node -e 'for (let i=1;i<=20;i++) console.log(\"row\"+i+\" \"+\"x\".repeat(1000))'",
			output_lines: "all",
			purpose: "ux-max-context-chars",
		});
		const stub = textOf(seeded);
		assert.ok(stub.length <= 4096, `execute result exceeds 4096: ${stub.length}`);
		assert.match(stub, /… \[result clipped\]/);
		assert.equal(seeded.details.inline, false);

		const query = await callTool("spool-query", { id: seeded.details.id, limit: 20 });
		const body = textOf(query);
		assert.ok(body.length <= 4096, `query result exceeds 4096: ${body.length}`);
		assert.match(body, /… \[result clipped\]/);
		assert.ok(query.details.displayClipped, true);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		delete process.env.PI_SPOOL_INLINE_LINES;
		delete process.env.PI_SPOOL_INLINE_BYTES;
		await fire("session_shutdown");
	}
});

test("spool-query mode summary states its selection policy and char-clipped disclosure", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'console.log(\"FATAL startup\"); for (let i=1;i<=30;i++) console.log(\"row\"+i+\" \"+\"x\".repeat(9000))'",
		purpose: "ux-summary-policy",
	});
	const summary = await callTool("spool-query", { id: seeded.details.id, mode: "summary" });
	const text = textOf(summary);
	assertBoundedResult(text);
	const header = text.split("\n")[1];
	assert.match(
		header,
		/^showing \d+ of 31 matched lines \(31 total\); summary selection: stderr\/error-like lines prioritized plus stdout head\/tail, bounded by \d+ lines \/ 8192 chars; line text clipped to 8192 chars; truncated$/,
	);
	assert.equal((text.match(/line text clipped to \d+ chars/g) ?? []).length, 1, "clip disclosure must not repeat");
	assert.equal(text.includes("; next:"), false, "non-contiguous summary mode must not emit a paging pointer");
	assert.ok(text.includes("FATAL startup"), "error-like lines must be prioritized");
	assert.equal(summary.details.truncated, true);
	assert.equal(summary.details.displayClipped, false, "char clipping happened in selection, not display");
	assert.equal(summary.details.next_offset, undefined);
	assert.equal(summary.structuredContent.next_offset, undefined);

	// Under a tighter cap the summary header also discloses display clipping without duplicating notes.
	const mediumSeed = await callTool("spool-execute", {
		command: "node -e 'for (let i=1;i<=10;i++) console.log(\"row\"+i+\" \"+\"y\".repeat(1500))'",
		purpose: "ux-summary-display-clip",
	});
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "4096";
	try {
		const tighter = await callTool("spool-query", { id: mediumSeed.details.id, mode: "summary" });
		const tighterText = textOf(tighter);
		assert.ok(tighterText.length <= 4096);
		assert.match(
			tighterText.split("\n")[1],
			/display clipped: showing first \d+ of \d+ selected lines; tail omitted/,
		);
		assert.equal((tighterText.match(/line text clipped to \d+ chars/g) ?? []).length, 1);
		assert.equal((tighterText.match(/; truncated/g) ?? []).length, 1);
		assert.equal(tighter.details.displayClipped, true);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("spool-list output_pattern snippets stay bounded under the main-context cap", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "4096";
	const seedDb = new dbModule.ToolCallsDB(dbPath);
	try {
		for (let i = 1; i <= 30; i++) {
			const id = `20260201_000000_${String(i).padStart(3, "0")}_${String(i).padStart(8, "0")}`;
			seedDb.createCall({
				id,
				pi_session_id: "session-ux",
				cwd: dir,
				command: `echo seed-${i}`,
				expected_ec: 0,
				purpose: `ux-list-output-${i}`,
				started_at: `2026-02-01T00:00:${String(i).padStart(2, "0")}.000Z`,
			});
			seedDb.appendLines(id, [
				{ seq: 1, stream: "stdout", line_no: 1, text: `prefix UX-CANARY ${"y".repeat(600)}` },
			]);
		}
	} finally {
		seedDb.close();
	}
	try {
		const res = await callTool("spool-list", { output_pattern: "UX-CANARY" });
		const text = textOf(res);
		assert.equal(res.isError, undefined);
		assert.ok(text.length <= 4096, `list result exceeds 4096: ${text.length}`);
		assert.match(text.split("\n")[0], /^id \| ec \| lines \(out\/err\) \| purpose/);
		assert.equal(text.includes("[scan capped]"), false);
		assert.ok(text.includes("UX-CANARY"), "matching snippet must be visible");
		assert.match(text, /… \[result clipped\]/);
		for (const row of text.split("\n")) assert.ok(row.length <= 8 * 1024);
		for (const row of text.split("\n").filter((line) => line.includes("| match [stdout:1] "))) {
			const snippet = row.split("| match [stdout:1] ")[1];
			assert.ok(snippet.length <= 120, `snippet exceeds 120 chars: ${snippet.length}`);
		}
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("spool-execute script_path composes with a written script and resolves relative to cwd", async () => {
	const scriptsDir = join(dir, "ux-scripts");
	mkdirSync(scriptsDir, { recursive: true });
	writeFileSync(
		join(scriptsDir, "multi.sh"),
		[
			"#!/bin/sh",
			`printf 'single %s\\n' '$HOME "quotes" & | ; # not a pipeline'`,
			'printf \'expanded %s\\n\' "$HOME"',
			"cat <<'LITERAL'",
			"raw $UNEXPANDED 'quoted' \"double\"",
			"LITERAL",
		].join("\n") + "\n",
	);
	const res = await callTool("spool-execute", {
		cwd: "ux-scripts",
		script_path: "multi.sh",
		output_lines: "all",
	});
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.matched, true);
	assert.equal(res.details.inline, true);
	assert.match(text, /\[stdout:1\] single \$HOME "quotes" & \| ; # not a pipeline/);
	assert.ok(text.includes(`[stdout:2] expanded ${process.env.HOME}`));
	assert.match(text, /\[stdout:3\] raw \$UNEXPANDED 'quoted' "double"/);
	assert.equal(text.includes("final pipeline stage"), false);

	const check = new dbModule.ToolCallsDB(dbPath);
	try {
		const row = check.getCall(res.details.id);
		assert.equal(row.command, `[script:${join(scriptsDir, "multi.sh")}]`);
		assert.equal(row.purpose, "script: multi.sh");
	} finally {
		check.close();
	}

	const both = await callTool("spool-execute", { command: "echo hi", script_path: "multi.sh", cwd: "ux-scripts" });
	assert.equal(both.isError, true);
	assert.match(textOf(both), /exactly one of command or script_path/);

	const executeTool = tools.get("spool-execute");
	const scriptProp = executeTool.parameters.properties.script_path;
	assert.match(scriptProp.description, /realpath/);
	assert.match(scriptProp.description, /1 MiB/);
	assert.match(scriptProp.description, /symlinks escaping cwd/);
});

test("spool-query structuredContent reports accurate line numbers under display clipping and in llm mode", async () => {
	const seeded = await callTool("spool-execute", {
		command: 'node -e \'for (let i=1;i<=20;i++) console.log("row"+i+" "+"z".repeat(4000)+(i===20?" TAIL_MARKER":""))\'',
		purpose: "ux-structured-content",
	});
	const id = seeded.details.id;
	const clipped = await callTool("spool-query", { id, limit: 20 });
	const clippedText = textOf(clipped);
	assertBoundedResult(clippedText);
	assert.ok(clippedText.includes("TAIL_MARKER") === false, "tail line cannot fit under display budget");
	assert.equal(clipped.structuredContent.id, id);
	assert.equal(clipped.structuredContent.mode, "lines");
	assert.equal(clipped.structuredContent.matched, 20);
	assert.equal(clipped.structuredContent.total, 20);
	assert.equal(clipped.structuredContent.truncated, true);
	assert.equal(clipped.structuredContent.matched_line_nos.length, 20);
	assert.equal(clipped.structuredContent.shown_line_nos.length, clipped.details.showing);
	assert.ok(clipped.structuredContent.shown_line_nos.length < 20);
	assert.equal(clipped.structuredContent.shown_line_nos[0], 1);

	const schema = tools.get("spool-query").outputSchema;
	assert.ok(schema && schema.properties.matched_line_nos && schema.properties.shown_line_nos);
	assert.ok(schema.properties.answer, "outputSchema must declare answer");
	assert.equal(schema.required.includes("answer"), false);
	assert.ok(schema.properties.regexFallback && schema.properties.budgetExceeded);
	assert.equal(schema.properties.inputTruncated, undefined);

	const llmCtx = makeCtx(env.pi);
	const llm = await callTool("spool-query", { id, question: "Summarize" }, llmCtx.ctx);
	assert.equal(llm.structuredContent.id, id);
	assert.equal(llm.structuredContent.mode, "llm");
	assert.deepEqual(llm.structuredContent.matched_line_nos, []);
	assert.deepEqual(llm.structuredContent.shown_line_nos, []);
	assert.equal(llm.structuredContent.matched, llm.details.linesProvided);
	assert.equal(llm.structuredContent.total, 20);
	// Long lines exceed the LLM char budget, so the model saw only part of the call.
	assert.ok(llm.details.linesProvided < 20);
	assert.equal(llm.structuredContent.truncated, true);
	assert.equal(llm.structuredContent.ephemeral, true);
	assert.equal(llm.structuredContent.answer, "ephemeral answer");
});

test("spool-query LLM mode discloses regex fallback in stub text, details, and structuredContent", async () => {
	const seeded = await callTool("spool-execute", {
		command: "printf 'foo[ literal\\n'",
		purpose: "ux-llm-fallback",
	});
	const llmCtx = makeCtx(env.pi);
	const res = await callTool("spool-query", { id: seeded.details.id, question: "What happened?", pattern: "foo[" }, llmCtx.ctx);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.regexFallback, true);
	assert.equal(res.structuredContent.regexFallback, true);
	assert.equal(res.structuredContent.answer, "ephemeral answer");
	assert.match(textOf(res).split("\n")[0], /invalid regex treated as literal substring/);
});

test("spool-list header discloses degradation flags alongside [scan capped]", async () => {
	const seeded = await callTool("spool-execute", { command: "printf 'needle\\n'", purpose: "ux-degraded-list" });
	assert.ok(seeded.details.id);
	const original = dbModule.ToolCallsDB.prototype.listCallsWithMatches;
	dbModule.ToolCallsDB.prototype.listCallsWithMatches = function (opts) {
		return {
			...original.call(this, opts),
			scanCapped: true,
			scannedCalls: 3,
			scannedLines: 5000,
			regexFallback: true,
			budgetExceeded: true,
		};
	};
	try {
		const res = await callTool("spool-list", { output_pattern: "needle" });
		assert.equal(res.isError, undefined);
		const header = textOf(res).split("\n")[0];
		assert.match(header, /\[scan capped\]/);
		assert.match(header, /invalid regex treated as literal substring/);
		assert.match(header, /regex budget exceeded — partial results/);
		assert.equal(header.includes("input truncated"), false);
		assert.equal(res.details.regexFallback, true);
		assert.equal(res.details.budgetExceeded, true);
		assert.equal(res.structuredContent.scanCapped, true);
		assert.equal(res.structuredContent.scannedCalls, 3);
		assert.equal(res.structuredContent.scannedLines, 5000);
		assert.equal(res.structuredContent.regexFallback, true);
		assert.equal(res.structuredContent.budgetExceeded, true);
		assert.equal(res.structuredContent.inputTruncated, undefined);
	} finally {
		dbModule.ToolCallsDB.prototype.listCallsWithMatches = original;
	}
});

test("spool-list declares outputSchema and returns structuredContent rows matching text and snippet fields", async () => {
	const seeded = await callTool("spool-execute", {
		command: "printf 'first STDOUT_CANARY line\\n'; echo 'std ERR_CANARY' >&2",
		purpose: "ux-list-structured",
	});
	const schema = tools.get("spool-list").outputSchema;
	assert.ok(schema && schema.properties.rows && schema.properties.count && schema.properties.scannedCalls);
	assert.ok(schema.properties.rows.items.properties.id);
	assert.ok(schema.properties.rows.items.properties.ec);
	assert.ok(schema.properties.rows.items.properties.expected_ec);
	assert.ok(schema.properties.rows.items.properties.purpose);
	assert.ok(schema.properties.rows.items.properties.stdout_lines);
	assert.ok(schema.properties.rows.items.properties.stderr_lines);
	for (const key of ["snippet", "snippet_stream", "snippet_line_no", "scanCapped", "scannedLines", "snippetErrors", "regexFallback", "budgetExceeded"]) {
		assert.ok(schema.properties[key] ?? schema.properties.rows.items.properties[key], `outputSchema must declare ${key}`);
	}
	assert.match(tools.get("spool-list").description, /structuredContent/);
	assert.ok(tools.get("spool-list").promptGuidelines.some((rule) => /structuredContent/.test(rule)));

	const plain = await callTool("spool-list", { filter: "ux-list-structured" });
	assert.equal(plain.isError, undefined);
	const plainTextRow = textOf(plain).split("\n")[1];
	assert.equal(plainTextRow, `${seeded.details.id} | 0 (exp 0) | 1/1 | ux-list-structured`);
	assert.equal(plain.structuredContent.count, 1);
	assert.equal(plain.structuredContent.scannedCalls, plain.details.scannedCalls);
	assert.equal(plain.structuredContent.scanCapped, undefined);
	assert.equal(plain.structuredContent.scannedLines, undefined);
	assert.equal(plain.structuredContent.rows.length, 1);
	assert.deepEqual(plain.structuredContent.rows[0], {
		id: seeded.details.id,
		ec: 0,
		expected_ec: 0,
		purpose: "ux-list-structured",
		stdout_lines: 1,
		stderr_lines: 1,
	});

	const matched = await callTool("spool-list", { filter: "ux-list-structured", output_pattern: "CANARY" });
	assert.equal(matched.isError, undefined);
	const matchedTextRow = textOf(matched).split("\n")[1];
	const sRow = matched.structuredContent.rows[0];
	assert.equal(matchedTextRow, `${matchedTextRow.split(" | match ")[0]} | match [${sRow.snippet_stream}:${sRow.snippet_line_no}] ${sRow.snippet}`);
	assert.equal(matched.structuredContent.count, 1);
	assert.equal(matched.structuredContent.scannedCalls, matched.details.scannedCalls);
	assert.equal(matched.structuredContent.scannedLines, matched.details.scannedLines);
	assert.equal(matched.structuredContent.scanCapped, matched.details.scanCapped);
	assert.equal(sRow.id, seeded.details.id);
	assert.equal(sRow.ec, 0);
	assert.equal(sRow.expected_ec, 0);
	assert.equal(sRow.stdout_lines, 1);
	assert.equal(sRow.stderr_lines, 1);
	assert.equal(sRow.snippet, "first STDOUT_CANARY line");
	assert.equal(sRow.snippet_stream, "stdout");
	assert.equal(sRow.snippet_line_no, 1);

	// Unfinished calls expose null ec (text shows "?") while matching the text row.
	const unfinishedId = "20260201_000000_099_99999999";
	const seedDb = new dbModule.ToolCallsDB(dbPath);
	try {
		seedDb.createCall({
			id: unfinishedId,
			pi_session_id: "session-ux",
			cwd: dir,
			command: "echo unfinished",
			expected_ec: 0,
			purpose: "ux-list-unfinished",
			started_at: "2026-02-01T00:00:00.000Z",
		});
	} finally {
		seedDb.close();
	}
	const unfinished = await callTool("spool-list", { filter: "ux-list-unfinished" });
	assert.equal(textOf(unfinished).split("\n")[1], `${unfinishedId} | ? (exp 0) | 0/0 | ux-list-unfinished`);
	assert.equal(unfinished.structuredContent.rows[0].ec, null);
	assert.equal(unfinished.structuredContent.rows[0].expected_ec, 0);
	assert.equal(unfinished.structuredContent.rows[0].snippet, undefined);
});

test("LLM budget expiry and spool-list degradation stay loudly disclosed within the context cap", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(\"a\".repeat(2048)+\"\\n\")'",
		purpose: "ux-budget-disclosure",
	});
	assert.equal(seeded.isError, undefined);
	const realNow = Date.now;
	let ticks = 0;
	Date.now = () => realNow() + ++ticks * 1000;
	try {
		const llmCtx = makeCtx(env.pi);
		const answered = await callTool(
			"spool-query",
			{ id: seeded.details.id, question: "What happened?", pattern: "(?:a|aa){400}b" },
			llmCtx.ctx,
		);
		assert.equal(answered.isError, undefined);
		assert.equal(answered.details.budgetExceeded, true);
		assert.equal(answered.structuredContent.budgetExceeded, true);
		assert.match(textOf(answered).split("\n")[0], /regex budget exceeded — partial results/);
		assert.match(llmCtx.completeCalls[0].context.messages[0].content, /regex_budget_exceeded: true/);
		assertBoundedResult(textOf(answered));

		const listed = await callTool("spool-list", { output_pattern: "a+", filter: "ux-budget-disclosure" });
		assert.equal(listed.isError, undefined);
		assert.equal(listed.details.budgetExceeded, true);
		assert.match(textOf(listed).split("\n")[0], /regex budget exceeded — partial results/);
		assertBoundedResult(textOf(listed));
	} finally {
		Date.now = realNow;
	}
});

test("spool-investigate main-context degradation disclosure stays within the context cap", async () => {
	const scripts = [
		{ content: [{ type: "toolCall", id: "tc1", name: "read_lines", arguments: { limit: 200 } }], stopReason: "toolUse" },
		{ content: [{ type: "text", text: "ephemeral answer" }], stopReason: "stop" },
	];
	const streamCalls = [];
	const local = makeCtx(env.pi, {
		modelRegistry: {
			find: () => undefined,
			complete: async () => ({}),
			streamSimple: (model, context, options) => {
				const index = streamCalls.length;
				streamCalls.push({ model, context, options });
				const script = scripts[index];
				if (!script) throw new Error(`Unexpected streamSimple turn ${index + 1}`);
				return {
					async result() {
						return {
							role: "assistant",
							provider: model.provider,
							model: model.id,
							content: script.content,
							usage: { input: 10, output: 5 },
							stopReason: script.stopReason,
						};
					},
				};
			},
		},
	});
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	await fire("session_shutdown");
	try {
		const small = await callTool("spool-execute", { command: "printf 'alpha\\nbeta\\n'" });
		const fallback = await callTool(
			"spool-investigate",
			{ id: small.details.id, question: "Inspect", pattern: "[unclosed" },
			local.ctx,
		);
		assert.equal(fallback.isError, undefined);
		assertBoundedResult(textOf(fallback));
		assert.match(textOf(fallback), /; invalid regex treated as literal substring/);

		streamCalls.length = 0;
		const large = await callTool("spool-execute", {
			command: "i=1; while [ \"$i\" -le 200 ]; do printf '%0100d\\n' \"$i\"; i=$((i+1)); done",
		});
		const omitted = await callTool(
			"spool-investigate",
			{ id: large.details.id, question: "Summarize", max_lines_per_turn: 200 },
			local.ctx,
		);
		assert.equal(omitted.isError, undefined);
		assertBoundedResult(textOf(omitted));
		assert.ok(omitted.details.linesOmittedByCharBudget > 0);
		assert.match(textOf(omitted), /; \d+ lines omitted by char budget/);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("line-labeled range summary stays compact and bounded in stub and header", async () => {
	const stub = await callTool("spool-execute", { command: "seq 1 1200" });
	assert.equal(stub.details.inline, false);
	assertBoundedResult(textOf(stub));
	assert.match(textOf(stub), /lines: 1200 total \(arrival positions: stdout 1200 \[1-1200\], stderr 0 \[\]\); bytes:/);
	assert.equal(stub.details.lineRanges.streams.stdout.omittedRanges, 0);

	const header = await callTool("spool-query", { id: stub.details.id, limit: 5 });
	assertBoundedResult(textOf(header));
	assert.match(textOf(header).split("\n")[0], /lines: 1200 total \(arrival positions: stdout 1200 \[1-1200\], stderr 0 \[\]\)/);

	// Pathological range counts must not blow up the main-context line or hide truncation.
	const ranges = Array.from({ length: 300 }, (_, i) => [100000 + i * 2, 100000 + i * 2]);
	const pathological = dbModule.formatRangeSummary({
		totalLines: 600,
		streams: {
			stdout: { count: 300, ranges: ranges.slice(0, 10), omittedRanges: 290, firstLine: 100000, lastLine: 159998 },
			stderr: { count: 300, ranges: ranges.slice(0, 10), omittedRanges: 290, firstLine: 100001, lastLine: 159999 },
		},
	});
	assert.ok(pathological.length <= 240, `range summary too long: ${pathological.length}`);
	assert.match(pathological, /more ranges/);
});

test("display-clipped spool-query results stay bounded and include a matching next: pointer", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'for (let i=1;i<=60;i++) console.log(\"row\"+i+\" \"+\"z\".repeat(4000))'",
		purpose: "ux-paging-display-clip",
	});
	const id = seeded.details.id;

	const head = await callTool("spool-query", { id, mode: "lines", limit: 60 });
	const text = textOf(head);
	assertBoundedResult(text);
	const shown = numberedLines(text).length;
	assert.ok(shown < 60);
	assert.match(text, new RegExp(`; next: offset=${shown} \\(${60 - shown} more matched\\)`));
	assert.equal(head.details.next_offset, shown);
	assert.equal(head.details.remaining, 60 - shown);
	assert.equal(head.structuredContent.next_offset, shown);
	assert.equal(head.structuredContent.remaining, 60 - shown);
	assert.match(text, /mode=lines\|errors\|head\|tail\|around\|summary\|count\|exists/, "deterministic query keeps the full query menu");

	const singleStream = await callTool("spool-query", { id, stream: "stdout", limit: 60 });
	const singleText = textOf(singleStream);
	assertBoundedResult(singleText);
	const singleShown = numberedLines(singleText).length;
	assert.match(singleText, new RegExp(`; next: offset=${singleShown} \\(${60 - singleShown} more matched\\); start_line=${singleShown + 1}`));
	assert.equal(singleStream.details.next_start_line, singleShown + 1);
	assert.equal(singleStream.structuredContent.next_start_line, singleStream.details.next_start_line);
});

test("default tail advertises an accurate earlier-lines next: pointer within the context cap", async () => {
	const stub = await callTool("spool-execute", { command: "seq 1 1200", purpose: "ux-stub-next" });
	const text = textOf(stub);
	assertBoundedResult(text);
	assert.match(text, new RegExp(`next: spool-query id ${stub.details.id} start_line=1197 end_line=1198 \\(earlier lines, mode lines\\)`));
	assert.equal(text.includes("mode=lines|errors|head|tail|around|summary|count|exists"), false);
});

test("default tail caps text to 256 chars and points to earlier lines under a tight context cap", async () => {
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	await fire("session_shutdown");
	try {
		const stub = await callTool("spool-execute", {
			command: 'node -e \'for (let i=1;i<=8;i++) console.log("row"+i+" "+"x".repeat(1200))\'',
			purpose: "ux-stub-clipped-preview-pointer",
		});
		const text = textOf(stub);
		assertBoundedResult(text);
		assert.equal(stub.details.inline, false);
		assert.equal(stub.details.outputLines, 1);
		assert.equal(stub.details.outputLinesLimited, true);
		const tailLine = numberedLines(text)[0];
		assert.ok(tailLine.startsWith("[stdout:8] row8"));
		assert.ok(tailLine.length <= 256, `tail line exceeds 256 chars: ${tailLine.length}`);
		assert.match(text, /showing last 1 of 8 lines \(default tail\); full output in SQLite; tail text clipped to 256 chars/);
		assert.match(text, /… \[clip\]/);
		assert.match(
			text,
			new RegExp(`next: spool-query id ${stub.details.id} start_line=6 end_line=7 \\(earlier lines, mode lines\\)`),
			"pointer must continue to earlier lines, not raw preview line 5",
		);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("CONTRACT.md and README.md document paging, flexible expected_ec, hints, and WAL durability", () => {
	const root = join(dirname(new URL(import.meta.url).pathname), "..");
	const contract = readFileSync(join(root, "CONTRACT.md"), "utf8");
	const readme = readFileSync(join(root, "README.md"), "utf8");
	for (const [label, doc] of [["CONTRACT.md", contract], ["README.md", readme]]) {
		for (const token of [
			"next_offset",
			"remaining",
			"next_start_line",
			'"any"',
			"[0,1]",
			"shell syntax error",
			"WAL",
			"output_lines",
			"outputLines",
		]) {
			assert.ok(doc.includes(token), `${label} should document ${token}`);
		}
	}
	assert.match(contract, /formatExpectedEc/);
	assert.match(contract, /Hint: full output above \(also in SQLite\); call spool-query for exact lines or question="\.\.\." \(clean bounded LLM\)\./);
	assert.match(readme, /Hint: full output above \(also in SQLite\); call spool-query for exact lines or question="\.\.\." \(clean bounded LLM\)\./);
	for (const [label, doc] of [["CONTRACT.md", contract], ["README.md", readme]]) {
		assert.match(doc, /default tail/, `${label} should document the short-tail default`);
		assert.match(doc, /tail text clipped to 256 chars/, `${label} should disclose the 256-char cap`);
		assert.match(doc, /output_lines: "all"/, `${label} should document opting into full inline output`);
		assert.match(doc, /survey\/read commands/, `${label} should explain the survey-command trade-off`);
	}
	assert.match(readme, /exp any/);
	for (const [label, doc] of [["CONTRACT.md", contract], ["README.md", readme]]) {
		assert.match(doc, /more lines may remain \(scan capped\/budget exceeded\)/, `${label} should document capped-scan disclosure`);
		assert.match(doc, /end_line=<[^>]+> \(use mode lines\)/, `${label} should document tail pointer mode`);
		assert.match(doc, /non-contiguous/, `${label} should document restricted paging modes`);
		assert.match(doc, /one-step/i, `${label} should document the one-step backward pointer`);
		assert.match(doc, /not.*endless backward chain/i, `${label} should reject endless backward chaining`);
		assert.match(doc, /start_line.*end_line/, `${label} should document explicit start_line/end_line paging`);
		assert.match(doc, /mode: "count"/, `${label} should document count mode`);
		assert.match(doc, /mode: "exists"/, `${label} should document exists mode`);
		assert.match(doc, /count\?: number/, `${label} should document count in outputSchema`);
		assert.match(doc, /exists\?: boolean/, `${label} should document exists in outputSchema`);
		assert.match(doc, /SPOOL STORAGE ERROR — STOP AND REPORT TO USER/, `${label} should document the storage STOP banner`);
		assert.match(doc, /do NOT re-run side-effecting commands/, `${label} should forbid blind retries`);
		assert.match(doc, /Doctor \(auto\):/, `${label} should document the embedded auto-diagnosis`);
		assert.match(doc, /\/spool doctor/, `${label} should document /spool doctor`);
		assert.match(doc, /10-entry ring|capped at 10/, `${label} should document the recent-error ring cap`);
		assert.match(doc, /recent storage errors/, `${label} should use "recent storage errors" wording`);
		assert.match(doc, /createCall/, `${label} should document pre-command createCall storage failures`);
		assert.match(doc, /The command did NOT start/, `${label} should document truthful did-NOT-start wording`);
		assert.match(doc, /unavailable: DB could not open/, `${label} should document doctor without an open DB`);
		assert.match(doc, /streamError/, `${label} should document streamError separately from dbError`);
		assert.match(doc, /stored output may be incomplete/, `${label} should document the streamError Note`);
		assert.match(doc, /1s exit-drain backstop|EXIT_DRAIN_GRACE_MS = 1000/, `${label} should document the 1s exit-drain backstop`);
		assert.match(doc, /SIGKILL.*destroy|destroy.*SIGKILL|KILL_FALLBACK_MS = 2250/, `${label} should document the post-SIGKILL stdio fallback`);
	}
	assert.match(contract, /LineQueryResult\.scanCapped/);
	assert.match(contract, /LineFilter\.output_max_lines/);
	assert.doesNotMatch(contract, /read via a cast/);
	assert.match(contract, /record\(\).*BEFORE[\s\S]*?appendUsage/);
	assert.match(contract, /appendUsage\(\).*exceptions are swallowed/);
	assert.match(contract, /Math\.min\(effectiveRequestedLimit, maxLinesPerTurn\)/);
	assert.match(contract, /dbError` is strictly SQLite\/filesystem/);
	const agents = readFileSync(join(root, "AGENTS.md"), "utf8");
	assert.match(agents, /\| `doctor\.ts` \|/, "AGENTS.md layout should include doctor.ts");
});

test("CONTRACT.md and README.md document token-limit, investigate error-path, and timeout invariants", () => {
	const root = join(dirname(new URL(import.meta.url).pathname), "..");
	const contract = readFileSync(join(root, "CONTRACT.md"), "utf8");
	const readme = readFileSync(join(root, "README.md"), "utf8");
	for (const [label, doc] of [["CONTRACT.md", contract], ["README.md", readme]]) {
		for (const token of [
			"tokenLimitHit",
			"; stopped at token limit",
			"Invalid read_lines JSON arguments; expected a JSON object",
			"read_lines failed",
			"; aborted",
			"onStorageError",
			"recentStorageErrors",
			"2147483647",
			"timeoutMs",
			"ring buffer",
			"duplicateReads",
		]) {
			assert.ok(doc.includes(token), `${label} should document ${token}`);
		}
		assert.match(doc, /synthesiz/i, `${label} should document synthesized unique toolCallIds`);
		assert.match(doc, /genuinely complete reads|only fully delivered reads|fully delivered reads are deduplicated|complete read|delivered everything requested/i, `${label} should restrict dedup to complete reads`);
		assert.match(doc, /non-empty `?toolResult`?/i, `${label} should guarantee a non-empty toolResult per tool call`);
		assert.match(doc, /telemetry[\s\S]{0,80}?guarded|guarded[\s\S]{0,80}?telemetry/i, `${label} should document guarded success telemetry`);
	}
	assert.match(contract, /effectiveEphemeralBudget\(config, model\.contextWindow\)/);
	assert.match(contract, /model\.contextWindow \?\? ctx\.model\.contextWindow/);
	assert.match(contract, /stopReason === "length"/);
	assert.match(contract, /tokenLimitHit\?: boolean/);
	assert.match(contract, /investigateOutputSchema[\s\S]*?aborted\?/);
	assert.match(contract, /onStorageError\?: \(message: string\) => void/);
	assert.match(contract, /onStorageError: \(message\) => recordStorageError\(message\)/);
	assert.match(contract, /MIN_TOOL_RESULT_CHARS = 16/);
	assert.match(contract, /non-positive values|parsePositiveNumber/);
	assert.match(contract, /SELECT \.\.\. LIMIT 2/);
	assert.match(contract, /three aggregate statements/);
	assert.match(contract, /Also deletes `ephemeral_queries` rows/);
});

test("CONTRACT.md and README.md document read-path storage failures and dbError classification", () => {
	const root = join(dirname(new URL(import.meta.url).pathname), "..");
	const contract = readFileSync(join(root, "CONTRACT.md"), "utf8");
	const readme = readFileSync(join(root, "README.md"), "utf8");
	for (const [label, doc] of [["CONTRACT.md", contract], ["README.md", readme]]) {
		assert.match(doc, /Stored output could not be read; no command was executed; fix storage\s+and retry the query\./, `${label} should document read-failure banner wording`);
		assert.match(doc, /readFailure: true/, `${label} should document the readFailure flag`);
		assert.match(doc, /spool-query[\s\S]{0,400}?spool-list[\s\S]{0,300}?spool-investigate/, `${label} should cover all read-path tools`);
		assert.match(doc, /Note: dbError:/, `${label} should document non-storage dbError notes`);
		assert.match(doc, /isStorageError/, `${label} should document storage classification`);
		assert.match(doc, /recentStorageErrors/, `${label} should document the doctor ring`);
	}
	assert.match(contract, /isStorageError\(new Error\(dbErrorMessage\)\)/);
	assert.match(contract, /freeBytes` is `null`/);
});

test("CONTRACT.md stays a timeless spec and documents every exported symbol", () => {
	const root = join(dirname(new URL(import.meta.url).pathname), "..");
	const contract = readFileSync(join(root, "CONTRACT.md"), "utf8");
	const historyPatterns = [
		/\b(?:previously|formerly)\b/i,
		/\b(?:was|were)\s+(?:fixed|added|changed|removed|replaced|updated|simplified|verified|measured)\b/i,
		/\b(?:fixed|addressed|resolved)\s+in\s+(?:(?:this|that|the)\s+(?:commit|change|PR|patch)|(?:commit\s+)?[0-9a-f]{7,})\b/i,
		/\b(?:in|by|from|with|part of)\s+(?:this|that|the)\s+(?:commit|change|fix|PR|patch)\b/i,
		/\b(?:this|that)\s+(?:commit|PR|patch)\b/i,
		/\b(?:this|that)\s+change\s+(?:fixes|adds|removes|changes|replaces|updates|simplifies|makes)\b/i,
		/\bused to\s+(?:be|do|have|return|emit|support|accept|use|exist|work|run)\b/i,
		/\b(?:we|reviewer)\s+(?:verified|measured)\b/i,
	];
	// The guard should reject history, not legitimate present-tense spec prose.
	for (const sentence of [
		"A regression suite must stay green.",
		"The change flag makes paging non-contiguous.",
		"The cap is measured in bytes, not characters.",
		"The path is verified to be inside cwd.",
		"The value used to compute seq is rounded.",
		"After the cap, further lines no longer append.",
	]) {
		for (const pattern of historyPatterns) {
			assert.doesNotMatch(sentence, pattern, `history guard too broad for: ${sentence}`);
		}
	}
	// Canonical diary/changelog phrasings must still be caught.
	for (const example of [
		"Previously this returned a string.",
		"The bug was fixed in the parser.",
		"Fixed in commit 2278bcf.",
		"Resolved in commit 1a2b3c4.",
		"Fixed in 2278bcf.",
		"Fixed in this commit.",
		"Introduced by this change.",
		"This commit fixes it.",
		"This change adds input validation.",
		"This used to return null.",
		"We verified the behavior.",
	]) {
		assert.ok(
			historyPatterns.some((pattern) => pattern.test(example)),
			`history guard should catch: ${example}`,
		);
	}
	for (const pattern of historyPatterns) {
		assert.doesNotMatch(contract, pattern, `CONTRACT.md should stay a timeless spec (matched ${pattern})`);
	}

	const moduleFiles = readdirSync(root).filter((file) => file.endsWith(".ts")).sort();
	const missing = [];
	for (const file of moduleFiles) {
		const source = readFileSync(join(root, file), "utf8");
		const names = new Set();
		for (const match of source.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|interface|type)\s+([A-Za-z0-9_]+)/gm)) {
			names.add(match[1]);
		}
		for (const match of source.matchAll(/^export\s+(?:type\s+)?\{([^}]+)\}/gm)) {
			for (const part of match[1].split(",")) {
				const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop().trim();
				if (name) names.add(name);
			}
		}
		for (const name of names) {
			if (!contract.includes(name)) missing.push(`${file}: ${name}`);
		}
	}
	assert.deepEqual(missing, [], `CONTRACT.md should document every exported symbol; missing: ${missing.join(", ")}`);
	for (const file of moduleFiles.filter((file) => file !== "types.ts")) {
		assert.match(contract, new RegExp(`^## ${file.replace(".", "\\.")}$`, "m"), `CONTRACT.md should have a section for ${file}`);
	}
});

test("CONTRACT.md keeps lines short enough to scan", () => {
	const root = join(dirname(new URL(import.meta.url).pathname), "..");
	const contract = readFileSync(join(root, "CONTRACT.md"), "utf8");
	// Export coverage and the history guard both pass on a 10k-char paragraph, so line width is
	// checked separately: facts stay one-per-bullet or the spec stops being scannable. Lower the
	// cap as prose is reflowed; it only ever ratchets down.
	const MAX_CONTRACT_LINE_CHARS = 1000;
	const overCap = (text) => text.split("\n").filter((line) => line.length > MAX_CONTRACT_LINE_CHARS);
	// The check must not be vacuous: it has to reject exactly the case it exists to prevent.
	assert.equal(overCap(`short\n${"x".repeat(MAX_CONTRACT_LINE_CHARS + 1)}`).length, 1, "over-cap line should be flagged");
	assert.equal(overCap(`short\n${"x".repeat(MAX_CONTRACT_LINE_CHARS)}`).length, 0, "line exactly at the cap should pass");
	const offenders = contract
		.split("\n")
		.map((line, index) => ({ lineNo: index + 1, chars: line.length }))
		.filter((entry) => entry.chars > MAX_CONTRACT_LINE_CHARS);
	assert.deepEqual(
		offenders,
		[],
		`CONTRACT.md lines must stay <= ${MAX_CONTRACT_LINE_CHARS} chars; split them into sub-bullets: ` +
			offenders.map((entry) => `line ${entry.lineNo} (${entry.chars} chars)`).join(", "),
	);
});
