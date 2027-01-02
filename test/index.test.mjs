import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import {
	closeSync,
	existsSync,
	ftruncateSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const tempRoot = existsSync("/tmp/opencode") ? "/tmp/opencode" : undefined;
const dir = mkdtempSync(join(tempRoot ?? homedir(), tempRoot ? "pi-spool-index-" : "pi-spool-index-"));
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
const dbModule = await jiti.import("../db.ts");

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
		getActiveTools: () => [...activeTools],
	};
}

function makeCtx(pi, overrides = {}) {
	const notifications = [];
	const completeCalls = [];
	return {
		ctx: {
			cwd: dir,
			ui: { notify: (message, level) => notifications.push({ message, level }) },
			sessionManager: { getSessionId: () => "session-A" },
			model: { provider: "local", id: "active-model" },
			modelRegistry: {
				find: () => undefined,
				complete: async (model, context, options) => {
					completeCalls.push({ model, context, options });
					return {
						content: [{ type: "text", text: "ephemeral answer: ERROR one" }],
						usage: { input: 10, output: 5 },
						provider: model.provider,
						model: model.id,
						stopReason: "stop",
					};
				},
			},
			...overrides,
		},
		notifications,
		completeCalls,
	};
}

const env = makePi();
extension(env.pi);
const { tools, commands, handlers, usage } = env;
const { ctx } = makeCtx(env.pi);

function callTool(name, params, toolCtx = ctx) {
	return tools.get(name).execute(`call-${name}`, params, undefined, () => {}, toolCtx);
}

function textOf(result) {
	return result.content.map((part) => part.text).join("\n");
}

const numberedLines = (text) => text.split("\n").filter((line) => /^\[(stdout|stderr):\d+\] /.test(line));

async function fire(event, eventData = {}, eventCtx = ctx) {
	for (const handler of handlers.get(event) ?? []) await handler(eventData, eventCtx);
}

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

test("registers 5 tools and /spool command", () => {
	assert.deepEqual([...tools.keys()], ["spool-execute", "spool-query", "spool-list", "spool-delete", "spool-investigate"]);
	assert.ok(commands.has("spool"));
	for (const tool of tools.values()) {
		assert.ok(tool.description);
		assert.ok(tool.parameters);
		assert.ok(tool.promptSnippet);
		assert.ok(Array.isArray(tool.promptGuidelines) && tool.promptGuidelines.length > 0);
	}
	const execute = tools.get("spool-execute");
	assert.ok(execute.parameters.properties.expected_ec);
	assert.ok(execute.promptGuidelines.some((rule) => rule.includes("expected_ec")));
	assert.match(execute.description, /Pi's Bash settings/);
});

test("session_start removes bash, preserves read/edit/write, and adds our 5 tools", async () => {
	await fire("session_start");
	const active = env.getActiveTools();
	assert.equal(active.includes("bash"), false);
	for (const name of ["read", "edit", "write", "spool-execute", "spool-query", "spool-investigate", "spool-list", "spool-delete"]) {
		assert.ok(active.includes(name), `${name} should be active`);
	}
});

test("session_shutdown closes the loaded DB and clears state", async () => {
	const originalClose = dbModule.ToolCallsDB.prototype.close;
	let closes = 0;
	dbModule.ToolCallsDB.prototype.close = function () {
		closes++;
		return originalClose.call(this);
	};
	try {
		await fire("session_start");
		const res = await callTool("spool-execute", { command: "echo hello" });
		assert.ok(res.details.id);
		assert.equal(closes, 0);
		await fire("session_shutdown");
		assert.equal(closes, 1);
		// Next tool call must lazily reopen a fresh DB handle.
		const reopened = await callTool("spool-execute", { command: "echo reopened" });
		assert.ok(reopened.details.id);
		assert.match(textOf(reopened), /reopened/);
		await fire("session_shutdown");
		assert.equal(closes, 2);
	} finally {
		dbModule.ToolCallsDB.prototype.close = originalClose;
	}
});

test("spool-execute returns a short-tail result with ID and EC mismatch indicator", async () => {
	const ok = await callTool("spool-execute", { command: "printf 'alpha\\nbeta\\n'" });
	assert.equal(ok.isError, undefined);
	assert.match(textOf(ok), /id: \d{8}_\d{6}_\d{3}_[0-9a-f]{8}/);
	assert.match(textOf(ok), /ec: 0 \(expected 0\) OK/);
	assert.match(textOf(ok), /showing last 2 of 2 lines \(default tail\); full output in SQLite/);
	assert.match(textOf(ok), /\[stdout:1\] alpha/);
	assert.match(textOf(ok), /\[stdout:2\] beta/);
	assert.match(textOf(ok), new RegExp(`Hint: full output in SQLite as ${ok.details.id}; call spool-query for exact lines or question="..." \\(clean bounded LLM\\)\\.`));
	assert.equal(ok.details.matched, true);

	const mismatch = await callTool("spool-execute", {
		command: "printf 'out\\n'; echo 'boom failed' >&2; exit 3",
		purpose: "intentional failure",
	});
	assert.equal(mismatch.details.matched, false);
	assert.equal(mismatch.details.actualEc, 3);
	assert.match(textOf(mismatch), /ec: 3 \(expected 0\) MISMATCH/);
	assert.match(textOf(mismatch), /\[stderr:1\] boom failed/);

	const capped = await callTool("spool-execute", { command: "true", timeout_ms: 600001 });
	assert.equal(capped.isError, true);
	assert.match(textOf(capped), /timeout_ms must be <= 600000/);
});

test("spool-execute stub reports line-labeled ranges in text and details.lineRanges", async () => {
	const mixed = await callTool("spool-execute", {
		command: "printf 'a\\nb\\nc\\nd\\n'; echo boom >&2",
	});
	assert.equal(mixed.isError, undefined);
	assert.match(textOf(mixed), /lines: 5 total \(arrival positions: stdout 4 \[1-4\], stderr 1 \[5\]\); bytes: stdout \d+, stderr \d+/);
	assert.deepEqual(mixed.details.lineRanges, {
		totalLines: 5,
		positionBasis: "global_arrival_position",
		streams: {
			stdout: { count: 4, ranges: [[1, 4]], omittedRanges: 0, firstLine: 1, lastLine: 4 },
			stderr: { count: 1, ranges: [[5, 5]], omittedRanges: 0, firstLine: 5, lastLine: 5 },
		},
	});

	await fire("session_shutdown");
	process.env.PI_SPOOL_INLINE_LINES = "5";
	try {
		const compact = await callTool("spool-execute", { command: "seq 1 40" });
		assert.equal(compact.details.inline, false);
		assert.match(textOf(compact), /lines: 40 total \(arrival positions: stdout 40 \[1-40\], stderr 0 \[\]\); bytes:/);
		assert.deepEqual(compact.details.lineRanges.streams.stdout, {
			count: 40, ranges: [[1, 40]], omittedRanges: 0, firstLine: 1, lastLine: 40,
		});
	} finally {
		delete process.env.PI_SPOOL_INLINE_LINES;
		await fire("session_shutdown");
	}
});

test("spool-query deterministic header includes range summary and capped-range disclosure", async () => {
	const run = await callTool("spool-execute", {
		command: "printf 'a\\nb\\nc\\n'; echo err >&2",
	});
	const id = run.details.id;
	const queried = await callTool("spool-query", { id, limit: 2 });
	assert.equal(queried.isError, undefined);
	assert.match(
		textOf(queried).split("\n")[0],
		new RegExp(`id: ${id}  ec: 0 \\(expected 0\\)  lines: 4 total \\(arrival positions: stdout 3 \\[1-3\\], stderr 1 \\[4\\]\\)`),
	);
	assert.deepEqual(queried.details.lineRanges, run.details.lineRanges);
	assert.deepEqual(queried.structuredContent.lineRanges, run.details.lineRanges);

	// Seed sparse per-stream line numbers so >10 ranges trigger capping and disclosure.
	const seedDb = new dbModule.ToolCallsDB(dbPath);
	const sparseId = "20260110_100000_000_sparse1";
	try {
		seedDb.createCall({
			id: sparseId,
			pi_session_id: "session-A",
			cwd: dir,
			command: "sparse seed",
			expected_ec: 0,
			purpose: "sparse-seed",
			started_at: "2026-01-10T10:00:00.000Z",
		});
		const lines = [];
		let seq = 1;
		for (let i = 0; i < 30; i++) {
			lines.push({ seq: seq++, stream: "stdout", line_no: 1 + i * 2, text: `out${i}` });
			if (i < 15) lines.push({ seq: seq++, stream: "stderr", line_no: 2 + i * 2, text: `err${i}` });
		}
		seedDb.appendLines(sparseId, lines);
	} finally {
		seedDb.close();
	}
	const capped = await callTool("spool-query", { id: sparseId, limit: 3 });
	const header = textOf(capped).split("\n")[0];
	assert.match(header, /lines: 45 total \(arrival positions: stdout 30 \[.*\+6 more ranges \(first=1, last=45\)/);
	assert.equal(capped.details.lineRanges.streams.stdout.omittedRanges, 6);
	assert.equal(capped.details.lineRanges.streams.stdout.lastLine, 45);
	assert.equal(capped.structuredContent.lineRanges.streams.stderr.omittedRanges, 5);
});

test("spool-query deterministic modes: lines, pattern, head, tail, offset, around, summary", async () => {
	const run = await callTool("spool-execute", {
		command: "printf 'a.b\\naxb\\nERROR one\\nplain\\nERROR two\\nlast\\n'",
		purpose: "query-modes-seed",
	});
	const id = run.details.id;

	const lines = await callTool("spool-query", { id, mode: "lines", start_line: 2, end_line: 3 });
	assert.equal(lines.isError, undefined);
	assert.match(textOf(lines), /\[stdout:2\] axb/);
	assert.match(textOf(lines), /\[stdout:3\] ERROR one/);
	assert.equal(textOf(lines).includes("[stdout:1]"), false);

	const literal = await callTool("spool-query", { id, pattern: "a.b", regex: false });
	assert.deepEqual(literal.details.showing, 1);
	assert.match(textOf(literal), /\[stdout:1\] a\.b/);

	const regex = await callTool("spool-query", { id, pattern: "a.b", regex: true });
	assert.equal(regex.details.showing, 2);
	assert.match(textOf(regex), /\[stdout:2\] axb/);

	const head = await callTool("spool-query", { id, mode: "head", limit: 2 });
	assert.match(textOf(head), /\[stdout:1\] a\.b/);
	assert.match(textOf(head), /\[stdout:2\] axb/);
	assert.equal(textOf(head).includes("[stdout:3]"), false);

	const headOffset = await callTool("spool-query", { id, mode: "head", limit: 2, offset: 1 });
	assert.match(textOf(headOffset), /\[stdout:2\] axb/);
	assert.match(textOf(headOffset), /\[stdout:3\] ERROR one/);

	const tail = await callTool("spool-query", { id, mode: "tail", limit: 2 });
	assert.match(textOf(tail), /\[stdout:5\] ERROR two/);
	assert.match(textOf(tail), /\[stdout:6\] last/);

	const tailOffset = await callTool("spool-query", { id, mode: "tail", limit: 2, offset: 5 });
	assert.match(textOf(tailOffset), /\[stdout:6\] last/);
	assert.equal(textOf(tailOffset).includes("[stdout:5] ERROR two"), false);

	const originalGetLines = dbModule.ToolCallsDB.prototype.getLines;
	let selectCount = 0;
	dbModule.ToolCallsDB.prototype.getLines = function (...args) {
		selectCount++;
		return originalGetLines.apply(this, args);
	};
	let around;
	try {
		around = await callTool("spool-query", { id, mode: "around", pattern: "ERROR", around: 1 });
	} finally {
		dbModule.ToolCallsDB.prototype.getLines = originalGetLines;
	}
	assert.equal(selectCount, 1, "around mode must fetch all lines once");
	assert.equal(around.details.matched, 2);
	assert.match(textOf(around), /\[stdout:2\] axb/);
	assert.match(textOf(around), /\[stdout:3\] ERROR one/);
	assert.match(textOf(around), /\[stdout:4\] plain/);
	assert.match(textOf(around), /\[stdout:6\] last/);

	const summary = await callTool("spool-query", { id, mode: "summary", limit: 2 });
	assert.equal(summary.details.truncated, true);
	assert.match(textOf(summary), /showing 2 of 6 matched lines/);

	const conflicts = [
		[{ id, mode: "around", around: 1, start_line: 1 }, /start_line\/end_line cannot be combined/],
		[{ id, mode: "around", around: 1, offset: 1 }, /offset cannot be combined/],
		[{ id, mode: "lines", question: "what?" }, /question cannot be combined/],
		[{ id, mode: "head", start_line: 1 }, /start_line\/end_line cannot be combined/],
	];
	for (const [params, pattern] of conflicts) {
		const result = await callTool("spool-query", params);
		assert.equal(result.isError, true);
		assert.match(textOf(result), pattern);
	}
});

test("spool-query LLM mode sends x-session-ephemeral: 1 and appends usage", async () => {
	const run = await callTool("spool-execute", { command: "printf 'ERROR one\\nERROR two\\n'" });
	const id = run.details.id;
	const local = makeCtx(env.pi);
	const result = await callTool("spool-query", { id, question: "What failed?" }, local.ctx);
	assert.equal(result.isError, undefined);
	assert.equal(result.details.ephemeral, true);
	assert.match(textOf(result), /ephemeral answer: ERROR one/);
	assert.equal(local.completeCalls.length, 1);
	assert.equal(local.completeCalls[0].options.headers["x-session-ephemeral"], "1");
	assert.equal(local.completeCalls[0].model.provider, "local");
	assert.equal(local.completeCalls[0].context.messages[0].role, "user");
	assert.ok(usage.some((rec) => rec.kind === "ephemeral"));

	const explicitLlm = await callTool("spool-query", { id, mode: "llm" }, local.ctx);
	assert.equal(explicitLlm.details.ephemeral, true);
	assert.equal(local.completeCalls.length, 2);
	assert.equal(local.completeCalls[1].options.headers["x-session-ephemeral"], "1");
});

test("spool-query LLM mode propagates tokenLimitHit and discloses stopped at token limit", async () => {
	const run = await callTool("spool-execute", { command: "printf 'ERROR one\\n'" });
	const id = run.details.id;
	const schema = tools.get("spool-query").outputSchema;
	assert.ok(schema.properties.tokenLimitHit, "outputSchema should declare tokenLimitHit");
	assert.equal(schema.required.includes("tokenLimitHit"), false);
	assert.equal(schema.properties.tokenLimitHit.type, "boolean");

	const lengthCtx = makeCtx(env.pi, {
		modelRegistry: {
			find: () => undefined,
			complete: async (model) => ({
				content: [{ type: "text", text: "partial answer" }],
				usage: { input: 10, output: 5 },
				provider: model.provider,
				model: model.id,
				stopReason: "length",
			}),
		},
	});
	const limited = await callTool("spool-query", { id, question: "What failed?" }, lengthCtx.ctx);
	assert.equal(limited.isError, undefined);
	assert.equal(limited.details.tokenLimitHit, true);
	assert.equal(limited.structuredContent.tokenLimitHit, true);
	assert.match(textOf(limited), /; stopped at token limit/);

	// The index layer must disclose tokenLimitHit even when queryLlm text/selectionNote omit the note.
	const queryCache = jiti.cache[jiti.resolve("../query.ts")];
	const originalQueryLlm = queryCache.exports.queryLlm;
	const indexCachePath = jiti.resolve("../index.ts");
	const indexCache = jiti.cache[indexCachePath];
	queryCache.exports.queryLlm = async () => ({
		text: "partial answer",
		linesProvided: 1,
		model: "local/active-model",
		selectionNote: "all 1 stored lines provided",
		tokenLimitHit: true,
	});
	delete jiti.cache[indexCachePath];
	try {
		const freshExtension = (await jiti.import("../index.ts")).default;
		const freshEnv = makePi();
		freshExtension(freshEnv.pi);
		const bare = await freshEnv.tools.get("spool-query").execute(
			"call-bare",
			{ id, question: "What failed?" },
			undefined,
			() => {},
			makeCtx(freshEnv.pi).ctx,
		);
		assert.equal(bare.details.tokenLimitHit, true);
		assert.equal(bare.structuredContent.tokenLimitHit, true);
		assert.match(textOf(bare), /; stopped at token limit/);
	} finally {
		queryCache.exports.queryLlm = originalQueryLlm;
		jiti.cache[indexCachePath] = indexCache;
	}
});

test("spool-list filters by purpose, current session, and EC mismatch", async () => {
	const first = await callTool("spool-execute", { command: "printf 'ok\\n'", purpose: "seed-alpha" });
	const second = await callTool("spool-execute", {
		command: "exit 2",
		purpose: "seed-beta",
	});
	assert.equal(first.details.matched, true);
	assert.equal(second.details.matched, false);

	const filtered = await callTool("spool-list", { filter: "seed-alpha" });
	assert.equal(filtered.details.count, 1);
	assert.equal(filtered.details.scannedCalls, 1);
	assert.match(textOf(filtered).split("\n")[0], /\[scanned 1 calls\]/);
	assert.match(textOf(filtered), new RegExp(first.details.id));
	assert.equal(textOf(filtered).includes(second.details.id), false);

	const mismatches = await callTool("spool-list", { filter: "seed-", ec_mismatch_only: true });
	assert.equal(mismatches.details.count, 1);
	assert.match(textOf(mismatches), new RegExp(second.details.id));

	const otherSession = makeCtx(env.pi, {
		sessionManager: { getSessionId: () => "session-B" },
	});
	await callTool("spool-execute", { command: "printf 'ok\\n'", purpose: "seed-gamma" }, otherSession.ctx);
	const currentOnly = await callTool("spool-list", { filter: "seed-", current_session_only: true });
	assert.equal(currentOnly.details.count, 2);
	assert.equal(textOf(currentOnly).includes("seed-gamma"), false);
});

test("spool-delete rejects older_than_days <= 0 instead of deleting everything", async () => {
	const otherSession = makeCtx(env.pi, {
		sessionManager: { getSessionId: () => "session-delete-zero" },
	});
	const other = await callTool(
		"spool-execute",
		{ command: "printf 'keep\\n'", purpose: "delete-zero-keep" },
		otherSession.ctx,
	);
	const id = other.details.id;
	for (const older_than_days of [0, -1]) {
		const res = await callTool("spool-delete", {
			confirm: true,
			older_than_days,
			include_current: true,
		});
		assert.equal(res.isError, true, `older_than_days=${older_than_days} must be rejected`);
		assert.equal(res.details.reason, "invalid_older_than_days");
		assert.match(textOf(res), /older_than_days must be > 0/);
	}
	const stillThere = await callTool("spool-query", { id });
	assert.equal(stillThere.isError, undefined, "rejected delete must not remove calls");
});

test("spool-delete guardrails: confirm and current-session protection", async () => {
	const current = await callTool("spool-execute", { command: "printf 'keep\\n'", purpose: "delete-current" });
	const unconfirmed = await callTool("spool-delete", { id: current.details.id, confirm: false });
	assert.equal(unconfirmed.isError, true);
	assert.match(textOf(unconfirmed), /confirm: true/);

	const protectedCall = await callTool("spool-delete", { id: current.details.id, confirm: true });
	assert.equal(protectedCall.isError, true);
	assert.match(textOf(protectedCall), /current session/);

	const otherSession = makeCtx(env.pi, {
		sessionManager: { getSessionId: () => "session-B" },
	});
	const other = await callTool("spool-execute", { command: "printf 'bye\\n'", purpose: "delete-other" }, otherSession.ctx);
	const deleted = await callTool("spool-delete", { id: other.details.id, confirm: true });
	assert.equal(deleted.isError, undefined);
	assert.equal(deleted.details.deleted_calls, 1);

	const forced = await callTool("spool-delete", {
		id: current.details.id,
		confirm: true,
		include_current: true,
	});
	assert.equal(forced.details.deleted_calls, 1);
});

test("spool-execute surfaces runCommand dbError as an error result", async () => {
	const runnerModule = await jiti.import("../runner.ts");
	const jitiWithDbError = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: runnerModule.formatExpectedEc,
				generateCallId: runnerModule.generateCallId,
				resolveShellConfig: runnerModule.resolveShellConfig,
				runCommand: async (opts) => ({
					...(await runnerModule.runCommand(opts)),
					dbError: "appendLines: SQLITE_FULL: database or disk is full; finishCall: database closed",
				}),
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
		...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
	});
	const extensionWithDbError = (await jitiWithDbError.import("../index.ts")).default;
	const isolated = makePi();
	extensionWithDbError(isolated.pi);
	try {
		const result = await isolated.tools.get("spool-execute").execute(
			"call-db-error",
			{ command: "printf 'partial\\n'" },
			undefined,
			() => {},
			ctx,
		);
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /dbError: appendLines: SQLITE_FULL: database or disk is full/);
		assert.match(text, /The command ran \(ec: 0 above\); do NOT re-run side-effecting commands just to recover output\./);
		assert.match(text, /^Doctor \(auto\):/m);
		assert.match(text, /Fix storage \(free space \/ permissions \/ \/spool prune days=7 --yes\)/);
		assert.match(result.details.dbError, /finishCall: database closed/);
		assert.equal(result.details.doctor.quickCheck, "ok");
		assert.equal(typeof result.details.doctor.freeBytes, "number");
		assert.equal(typeof result.details.doctor.calls, "number");
		assert.equal(typeof result.details.doctor.lines, "number");
		assert.equal(typeof result.details.doctor.ephemeralQueries, "number");
	} finally {
		for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
	}
});

test("spool-execute classifies non-storage runCommand dbError as a plain Note without storage advice", async () => {
	const runnerModule = await jiti.import("../runner.ts");
	const nonStorageDbError =
		'[pi-spool] appendLines failed (1 lines lost for id): appendLines: line 0 has invalid stream (expected "stdout" or "stderr", got undefined)';
	const jitiWithNonStorageDbError = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: runnerModule.formatExpectedEc,
				generateCallId: runnerModule.generateCallId,
				resolveShellConfig: runnerModule.resolveShellConfig,
				runCommand: async (opts) => ({
					...(await runnerModule.runCommand(opts)),
					dbError: nonStorageDbError,
				}),
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
		...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
	});
	const extensionWithNonStorage = (await jitiWithNonStorageDbError.import("../index.ts")).default;
	const isolated = makePi();
	extensionWithNonStorage(isolated.pi);
	const doctorCtx = makeCtx(isolated.pi);
	try {
		const result = await isolated.tools.get("spool-execute").execute(
			"call-non-storage-db-error",
			{ command: "printf 'partial\\n'" },
			undefined,
			() => {},
			doctorCtx.ctx,
		);
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /Note: dbError: /);
		assert.match(text, /appendLines: line 0 has invalid stream/);
		assert.match(text, /do NOT re-run side-effecting commands just to recover output\./);
		assert.equal(text.includes("SPOOL STORAGE ERROR"), false);
		assert.equal(text.includes("Doctor (auto):"), false);
		assert.equal(text.includes("free disk space"), false);
		assert.equal(text.includes("permissions"), false);
		assert.ok(text.length <= 10 * 1024);
		assert.equal(result.details.dbError, nonStorageDbError);
		assert.equal(result.details.doctor, undefined);

		// Non-storage dbError does not enter the recentStorageErrors ring.
		await isolated.commands.get("spool").handler("doctor", doctorCtx.ctx);
		assert.ok(doctorCtx.notifications.length > 0);
		assert.equal(doctorCtx.notifications[0].message.includes("invalid stream"), false);
		assert.match(doctorCtx.notifications[0].message, /recent storage errors \(0\):/);
	} finally {
		for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, doctorCtx.ctx);
	}
});

test("spool-execute reports runCommand streamError as a Note, not a storage STOP banner", async () => {
	const runnerModule = await jiti.import("../runner.ts");
	let streamErrorText = null;
	let dbErrorText = null;
	const jitiWithStreamError = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: runnerModule.formatExpectedEc,
				generateCallId: runnerModule.generateCallId,
				resolveShellConfig: runnerModule.resolveShellConfig,
				runCommand: async (opts) => ({
					...(await runnerModule.runCommand(opts)),
					...(streamErrorText !== null ? { streamError: streamErrorText } : {}),
					...(dbErrorText !== null ? { dbError: dbErrorText } : {}),
				}),
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
		...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
	});
	const extensionWithStreamError = (await jitiWithStreamError.import("../index.ts")).default;
	const isolated = makePi();
	extensionWithStreamError(isolated.pi);
	try {
		streamErrorText = "stdout stream failed: stdout pipe exploded; stderr stream failed: stderr pipe exploded";
		const result = await isolated.tools.get("spool-execute").execute(
			"call-stream-error",
			{ command: "printf 'partial\\n'" },
			undefined,
			() => {},
			ctx,
		);
		const text = textOf(result);
		assert.equal(result.isError, undefined, "a stream error is not a storage failure");
		assert.doesNotMatch(text, /SPOOL STORAGE ERROR/);
		assert.doesNotMatch(text, /Doctor \(auto\):/);
		assert.equal(result.details.dbError, undefined);
		assert.equal(result.details.doctor, undefined);
		assert.match(
			text,
			/^Note: stdout stream failed: stdout pipe exploded; stderr stream failed: stderr pipe exploded \(stored output may be incomplete\)$/m,
		);
		assert.equal(result.details.streamError, streamErrorText);

		// When both occur, the storage banner wins and the stream error is disclosed as a note.
		dbErrorText = "appendLines: SQLITE_FULL: database or disk is full";
		const both = await isolated.tools.get("spool-execute").execute(
			"call-stream-and-db-error",
			{ command: "printf 'partial\\n'" },
			undefined,
			() => {},
			ctx,
		);
		const bothText = textOf(both);
		assert.equal(both.isError, true);
		assert.match(bothText, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(bothText, /dbError: appendLines: SQLITE_FULL: database or disk is full/);
		assert.match(
			bothText,
			/^Note: stdout stream failed: stdout pipe exploded; stderr stream failed: stderr pipe exploded \(stored output may be incomplete\)$/m,
		);
		assert.equal(both.details.streamError, streamErrorText);
	} finally {
		for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
	}
});

test("spool-query LLM mode rejects slice parameters with guidance", async () => {
	const run = await callTool("spool-execute", { command: "printf 'ERROR one\\nERROR two\\n'" });
	const id = run.details.id;
	const local = makeCtx(env.pi);
	const sliceParams = [
		{ start_line: 1 },
		{ end_line: 2 },
		{ limit: 1 },
		{ offset: 1 },
		{ around: 1 },
	];
	for (const slice of sliceParams) {
		for (const modeParams of [{ mode: "llm" }, { question: "What failed?" }]) {
			const result = await callTool("spool-query", { id, ...modeParams, ...slice }, local.ctx);
			assert.equal(result.isError, true, `expected rejection for ${JSON.stringify({ ...modeParams, ...slice })}`);
			const text = textOf(result);
			assert.match(text, /deterministic mode/);
			assert.match(text, /pattern\/stream/);
		}
	}
	assert.equal(local.completeCalls.length, 0, "no ephemeral LLM call should be made");
});

test("around mode rejects oversized patterns using the shared db.ts cap", async () => {
	const run = await callTool("spool-execute", { command: "printf 'alpha one\\nbeta two\\n'" });
	const id = run.details.id;
	const oversized = await callTool("spool-query", { id, mode: "around", pattern: "a".repeat(501) });
	assert.equal(oversized.isError, true);
	assert.match(textOf(oversized), /pattern exceeds 500 characters/);
	const atCap = await callTool("spool-query", { id, mode: "around", pattern: "a".repeat(500) });
	assert.equal(atCap.isError, undefined);
	assert.equal(atCap.details.matched, 0);
});

test("tool parameter descriptions document matcher semantics, UTC cutoffs, and precedence", () => {
	const queryProps = tools.get("spool-query").parameters.properties;
	assert.match(queryProps.pattern.description, /prefilters lines in both deterministic and llm modes/);
	assert.match(queryProps.regex.description, /linear-time Thompson NFA/);
	assert.match(queryProps.regex.description, /full-line testing/);
	assert.match(queryProps.regex.description, /falls back to literal substring with loud disclosure if invalid/);
	assert.match(queryProps.regex.description, /false forces literal substring/);
	assert.equal(queryProps.regex.description.includes("2048"), false);

	const listProps = tools.get("spool-list").parameters.properties;
	assert.match(listProps.filter.description, /Case-insensitive literal substring over purpose, command, or id/);
	assert.match(listProps.current_session_only.description, /takes precedence over session_id/);
	assert.match(listProps.session_id.description, /ignored when current_session_only is true/);

	const deleteProps = tools.get("spool-delete").parameters.properties;
	assert.match(deleteProps.id.description, /takes precedence over older_than_days and before/);
	assert.match(deleteProps.before.description, /UTC \(Z\)/);
});

test("session_shutdown recovers when close() throws", async () => {
	const originalClose = dbModule.ToolCallsDB.prototype.close;
	let closes = 0;
	let failNextClose = true;
	dbModule.ToolCallsDB.prototype.close = function () {
		closes++;
		if (failNextClose) {
			failNextClose = false;
			throw new Error("close: simulated failure");
		}
		return originalClose.call(this);
	};
	const origError = console.error;
	const errors = [];
	console.error = (...args) => errors.push(args.join(" "));
	try {
		await fire("session_start");
		const first = await callTool("spool-execute", { command: "echo before-close-failure" });
		assert.ok(first.details.id);
		await fire("session_shutdown");
		assert.equal(closes, 1);
		assert.ok(errors.some((e) => e.includes("close: simulated failure")));

		// State was cleared in finally, so the next tool call reopens a fresh DB handle.
		const reopened = await callTool("spool-execute", { command: "echo after-close-failure" });
		assert.equal(reopened.isError, undefined);
		assert.match(textOf(reopened), /after-close-failure/);
		await fire("session_shutdown");
		assert.equal(closes, 2);
	} finally {
		dbModule.ToolCallsDB.prototype.close = originalClose;
		console.error = origError;
	}
});

test("spool-execute bounds final dbError text and error catch messages", async () => {
	const runnerModule = await jiti.import("../runner.ts");
	let dbErrorText = null;
	let thrownError = null;
	const jitiBoundErrors = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: runnerModule.formatExpectedEc,
				generateCallId: runnerModule.generateCallId,
				resolveShellConfig: runnerModule.resolveShellConfig,
				runCommand: async (opts) => {
					if (thrownError) throw new Error(thrownError);
					return {
						...(await runnerModule.runCommand(opts)),
						...(dbErrorText !== null ? { dbError: dbErrorText } : {}),
					};
				},
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
		...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
	});
	const extensionWithBoundErrors = (await jitiBoundErrors.import("../index.ts")).default;
	const isolated = makePi();
	extensionWithBoundErrors(isolated.pi);
	const origError = console.error;
	console.error = () => {};
	try {
		dbErrorText = ["SQLITE_FULL: database or disk is full", ...Array.from({ length: 40 }, (_, i) => `dbError line ${i}: ${"q".repeat(700)}`)].join("\n");
		const dbErrorRes = await isolated.tools.get("spool-execute").execute(
			"call-huge-db-error",
			{ command: "printf 'partial\\n'" },
			undefined,
			() => {},
			ctx,
		);
		const text = textOf(dbErrorRes);
		assert.equal(dbErrorRes.isError, true);
		assert.ok(text.length <= 10 * 1024, `dbError result too large: ${text.length}`);
		for (const line of text.split("\n")) assert.ok(line.length <= 800, `dbError line too long: ${line.length}`);
		assert.match(text, /dbError: SQLITE_FULL: database or disk is full/);
		assert.match(text, /dbError line 0/);
		assert.match(text, /… \[result clipped\]/);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /do NOT re-run side-effecting commands/);
		assert.match(text, /^Doctor \(auto\):/m);
		assert.match(dbErrorRes.details.dbError, /dbError line 39/);

		dbErrorText = null;
		thrownError = "E".repeat(30000);
		const catchRes = await isolated.tools.get("spool-execute").execute(
			"call-huge-catch",
			{ command: "true" },
			undefined,
			() => {},
			ctx,
		);
		const catchText = textOf(catchRes);
		assert.equal(catchRes.isError, true);
		assert.match(catchText, /spool-execute failed:/);
		assert.ok(catchText.length <= 10 * 1024, `catch result too large: ${catchText.length}`);
		for (const line of catchText.split("\n")) assert.ok(line.length <= 8 * 1024, `catch line too long: ${line.length}`);
	} finally {
		console.error = origError;
		for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
	}
});

test("main-context output clips long lines and total characters", async () => {
	const run = await callTool("spool-execute", {
		command: "node -e 'for (let i = 0; i < 60; i++) console.log(\"z\".repeat(10000))'",
		purpose: "huge-lines",
	});
	const stub = textOf(run);
	const stubLines = stub.split("\n");
	assert.ok(stubLines.length <= 50);
	for (const line of stubLines) assert.ok(line.length <= 8 * 1024, "execute line exceeds 8192 chars");
	assert.match(stub, /… \[clip\]/);
	assert.ok(stub.length <= 10 * 1024);
	assert.equal(run.isError, undefined);

	const query = await callTool("spool-query", { id: run.details.id, limit: 60 });
	const body = textOf(query);
	for (const line of body.split("\n")) {
		assert.ok(line.length <= 8 * 1024, `query line exceeds 8192 chars: ${line.length}`);
	}
	assert.match(body, /… \[clip\]/);
	assert.match(body, /… \[result clipped\]/);
	assert.ok(body.length <= 10 * 1024, `query result too large: ${body.length}`);
});

test("spool-execute output_lines: \"all\" discloses per-line and total bounder clipping", async () => {
	const longLine = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(\"x\".repeat(9000) + \"\\n\")'",
		output_lines: "all",
		purpose: "inline-line-clip",
	});
	assert.equal(longLine.details.inline, false);
	const longText = textOf(longLine);
	assert.match(longText, /output clipped to context cap/);
	assert.match(longText, /… \[clip\]/);
	assert.equal(longText.includes("full output included inline"), false);

	const totalClip = await callTool("spool-execute", {
		command: "node -e 'for (let i = 0; i < 100; i++) console.log(\"row\" + i + \" \" + \"a\".repeat(300))'",
		output_lines: "all",
		purpose: "inline-total-clip",
	});
	assert.equal(totalClip.details.inline, false);
	const clipText = textOf(totalClip);
	assert.match(clipText, /output clipped to context cap/);
	assert.match(clipText, /… \[result clipped\]/);
	assert.equal(clipText.includes("full output included inline"), false);
});

test("spool-query mode errors header reflects explicit limit and stderr/stdout omissions", async () => {
	const seeded = await callTool("spool-execute", {
		command:
			'i=1; while [ "$i" -le 50 ]; do echo "err$i" >&2; i=$((i+1)); done; ' +
			'i=1; while [ "$i" -le 5 ]; do echo "out$i"; i=$((i+1)); done; exit 1',
		expected_ec: 1,
	});
	const result = await callTool("spool-query", { id: seeded.details.id, mode: "errors", limit: 3 });
	assert.equal(result.details.showing, 3);
	assert.match(
		textOf(result),
		/showing 3 lines \(2 of 50 stderr; 1 of 5 stdout head\/tail\) of 55 matched \(55 total\); stderr capped \(first 1 and last 1 of 50 shown; middle omitted\); stdout head\/tail partly omitted due to line cap; truncated/,
	);
	assert.ok(numberedLines(textOf(result)).includes("[stderr:1] err1"));
	assert.ok(numberedLines(textOf(result)).includes("[stderr:50] err50"));
});

test("spool-execute no-match hint does not treat a # comment as a pipeline", async () => {
	const result = await callTool("spool-execute", { command: "false # | grep" });
	assert.equal(result.details.matched, false);
	assert.equal(textOf(result).includes("final pipeline stage"), false);
	assert.match(textOf(result), /stderr: \(empty\)/);
});

test("spool-execute warns about escaped binary bytes and stripped ANSI sequences within the context cap", async () => {
	const binary = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(Buffer.from([0x61,0x00,0x62,0xff,0x63,0x0a]))'",
		purpose: "binary-note",
	});
	assert.equal(binary.isError, undefined);
	assert.equal(binary.details.binaryDetected, true);
	const binaryText = textOf(binary);
	assert.match(
		binaryText,
		/Note: binary\/invalid UTF-8 bytes detected; NUL and invalid sequences were escaped in stored lines\./,
	);
	assert.ok(binaryText.length <= 10 * 1024);
	const binaryStored = await callTool("spool-query", { id: binary.details.id, mode: "lines" });
	assert.match(textOf(binaryStored), /\[stdout:1\] a\\0b\\uFFFDc/);

	const payload = "\x1b[31mred\x1b[0m \x1b]0;title\x07ok\n";
	const ansi = await callTool("spool-execute", {
		command: `node -e 'process.stdout.write(${JSON.stringify(payload)})'`,
		purpose: "ansi-note",
	});
	assert.equal(ansi.isError, undefined);
	assert.equal(ansi.details.ansiStripped, true);
	const ansiText = textOf(ansi);
	assert.match(ansiText, /Note: ANSI escape sequences were stripped from stored lines\./);
	assert.match(ansiText, /\[stdout:1\] red ok/);
	assert.equal(ansiText.includes("\x1b"), false);
	assert.ok(ansiText.length <= 10 * 1024);
});

test("/spool prune supports days=N and bare days, previews first, and requires --yes", async () => {
	await fire("session_shutdown");
	const origPath = process.env.PI_SPOOL_DB_PATH;
	const pruneDbPath = join(dir, "prune.sqlite");
	process.env.PI_SPOOL_DB_PATH = pruneDbPath;
	const seed = new dbModule.ToolCallsDB(pruneDbPath);
	const daysAgo = (d) => new Date(Date.now() - d * 86400000).toISOString();
	const old = "20200101_000000_000_aaaaaaaa";
	const current = "20200101_000000_001_bbbbbbbb";
	const tenDays = "20200101_000000_002_cccccccc";
	const threeDays = "20200101_000000_003_dddddddd";
	const seedCall = (id, pi_session_id, purpose, started_at) =>
		seed.createCall({
			id,
			pi_session_id,
			cwd: dir,
			command: `echo ${purpose}`,
			expected_ec: 0,
			purpose,
			started_at,
		});
	seedCall(old, "session-OTHER", "old call", "2020-01-01T00:00:00.000Z");
	seedCall(current, "session-A", "current call", "2020-01-01T00:00:00.000Z");
	seedCall(tenDays, "session-OTHER", "ten days old", daysAgo(10));
	seedCall(threeDays, "session-OTHER", "three days old", daysAgo(3));
	seed.close();

	const command = commands.get("spool");
	assert.match(command.description, /prune \[days\|days=N\] \[--yes\]/);
	const helpCtx = makeCtx(env.pi);
	await command.handler("help", helpCtx.ctx);
	assert.ok(
		helpCtx.notifications.some(
			(n) =>
				n.message.includes("/spool prune [days|days=N] [--yes]") &&
				n.message.includes("default 7 days") &&
				n.message.includes("days must be > 0"),
		),
		JSON.stringify(helpCtx.notifications),
	);

	// Bare numeric and keyed days=14 previews both disclose the same bounded deletion without mutating.
	for (const arg of ["prune 14", "prune days=14"]) {
		const previewCtx = makeCtx(env.pi);
		await command.handler(arg, previewCtx.ctx);
		assert.ok(
			previewCtx.notifications.some(
				(n) => n.message.includes("would delete 1 calls") && n.message.includes(`${arg} --yes`),
			),
			`${arg}: ${JSON.stringify(previewCtx.notifications)}`,
		);
		const check = new dbModule.ToolCallsDB(pruneDbPath);
		assert.ok(check.getCall(old), "preview must not delete anything");
		assert.ok(check.getCall(tenDays));
		assert.ok(check.getCall(threeDays));
		assert.ok(check.getCall(current));
		check.close();
	}

	// Default remains 7 days (would delete 2020 and 10-day-old calls, but not 3-day-old).
	const defaultCtx = makeCtx(env.pi);
	await command.handler("prune", defaultCtx.ctx);
	assert.ok(
		defaultCtx.notifications.some((n) => n.message.includes("would delete 2 calls")),
		JSON.stringify(defaultCtx.notifications),
	);

	for (const badArgs of [
		"prune -1 --yes",
		"prune abc --yes",
		"prune 30d --yes",
		"prune --days=30 --yes",
		"prune 3 5 --yes",
		"prune 14 days=14 --yes",
		"prune days=7 7 --yes",
		"prune days=7 days=14 --yes",
	]) {
		const badCtx = makeCtx(env.pi);
		await command.handler(badArgs, badCtx.ctx);
		assert.ok(
			badCtx.notifications.some((n) => n.level === "error" && n.message.includes("Invalid prune argument")),
			badArgs,
		);
	}
	for (const badArgs of ["prune 0 --yes", "prune days=0 --yes", "prune 0.0 --yes", "prune days=0"]) {
		const badCtx = makeCtx(env.pi);
		await command.handler(badArgs, badCtx.ctx);
		assert.ok(
			badCtx.notifications.some(
				(n) =>
					n.level === "error" &&
					n.message === "Invalid prune days: must be > 0; use days=1 --yes to delete everything older than 1 day",
			),
			`${badArgs}: ${JSON.stringify(badCtx.notifications)}`,
		);
	}
	const checkMalformed = new dbModule.ToolCallsDB(pruneDbPath);
	for (const id of [old, tenDays, threeDays, current]) {
		assert.ok(checkMalformed.getCall(id), `invalid/conflicting prune args must never delete calls (${id})`);
	}
	checkMalformed.close();

	// Keyed days=14 --yes deletes only calls older than 14 days; current session stays protected.
	const confirmCtx = makeCtx(env.pi);
	await command.handler("prune days=14 --yes", confirmCtx.ctx);
	assert.ok(confirmCtx.notifications.some((n) => n.message.includes("pruned 1 calls")));
	const check2 = new dbModule.ToolCallsDB(pruneDbPath);
	assert.equal(check2.getCall(old), undefined);
	assert.ok(check2.getCall(tenDays));
	assert.ok(check2.getCall(threeDays));
	assert.ok(check2.getCall(current), "current session call must be protected");
	check2.close();

	// Deliberate broad cleanup with days=1 --yes (positive decimals > 0 are allowed too).
	const broadCtx = makeCtx(env.pi);
	await command.handler("prune days=1 --yes", broadCtx.ctx);
	assert.ok(broadCtx.notifications.some((n) => n.message.includes("pruned 2 calls")));
	const check3 = new dbModule.ToolCallsDB(pruneDbPath);
	assert.equal(check3.getCall(tenDays), undefined);
	assert.equal(check3.getCall(threeDays), undefined);
	assert.ok(check3.getCall(current), "current session call must never be pruned");
	check3.close();

	if (origPath === undefined) delete process.env.PI_SPOOL_DB_PATH;
	else process.env.PI_SPOOL_DB_PATH = origPath;
	await fire("session_shutdown");
});

test("unwritable DB path returns structured tool errors instead of throwing", async () => {
	await fire("session_shutdown");
	const origPath = process.env.PI_SPOOL_DB_PATH;
	// Directories cannot be opened as SQLite DBs; use an existing directory path for a deterministic failure.
	process.env.PI_SPOOL_DB_PATH = dir;
	try {
		for (const [name, params] of [
			["spool-execute", { command: "echo hi" }],
			["spool-query", { id: "20200101_000000_000_aaaaaaaa" }],
			["spool-list", {}],
			["spool-delete", { confirm: true, older_than_days: 1 }],
		]) {
			const res = await callTool(name, params);
			assert.equal(res.isError, true, `${name} should return a structured error`);
			assert.match(textOf(res), new RegExp(`${name} failed:.*\\(try /spool doctor\\)`));
		}
		const cmdCtx = makeCtx(env.pi);
		await commands.get("spool").handler("stats", cmdCtx.ctx);
		assert.ok(cmdCtx.notifications.some((n) => n.level === "error" && n.message.includes("/spool failed:")));
	} finally {
		if (origPath === undefined) delete process.env.PI_SPOOL_DB_PATH;
		else process.env.PI_SPOOL_DB_PATH = origPath;
		await fire("session_shutdown");
	}
});

test("spool-execute accepts absolute and relative cwd and stores the resolved path", async () => {
	const sub = join(dir, "sub", "nested");
	mkdirSync(sub, { recursive: true });

	const abs = await callTool("spool-execute", { command: "pwd", cwd: sub, purpose: "cwd-abs" });
	assert.equal(abs.details.matched, true);
	assert.match(textOf(abs), new RegExp(`\\[stdout:1\\] ${sub.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

	const rel = await callTool("spool-execute", { command: "pwd", cwd: "sub/nested", purpose: "cwd-rel" });
	assert.equal(rel.details.matched, true);
	assert.match(textOf(rel), new RegExp(`\\[stdout:1\\] ${sub.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));

	const missing = await callTool("spool-execute", { command: "pwd", cwd: join(dir, "does-not-exist") });
	assert.equal(missing.details.actualEc, -1);
	assert.match(textOf(missing), /spawn error/);

	await fire("session_shutdown");
	const check = new DatabaseSync(dbPath);
	try {
		for (const id of [abs.details.id, rel.details.id]) {
			const row = check.prepare("SELECT cwd FROM calls WHERE id = ?").get(id);
			assert.equal(row.cwd, sub);
		}
	} finally {
		check.close();
	}
});

test("spool-list output_pattern searches stored output text only, with bounded snippets and regex", async () => {
	const inOutput = await callTool("spool-execute", {
		command: "printf 'before\\nCANARY-789: hidden in output\\nafter\\n'",
		purpose: "plain-output-search",
	});
	const inPurposeOnly = await callTool("spool-execute", {
		command: "printf 'nothing here\\n'",
		purpose: "mentions CANARY-789 in purpose",
	});
	const found = await callTool("spool-list", { output_pattern: "CANARY-789" });
	assert.equal(found.isError, undefined);
	assert.equal(found.details.count, 1);
	assert.match(textOf(found), new RegExp(inOutput.details.id));
	assert.equal(textOf(found).includes(inPurposeOnly.details.id), false);
	assert.match(textOf(found), /\| match \[stdout:2\] CANARY-789: hidden in output/);

	const regex = await callTool("spool-list", { output_pattern: "CANARY-[0-9]{3}", output_regex: true });
	assert.equal(regex.details.count, 1);
	const literal = await callTool("spool-list", { output_pattern: "CANARY-[0-9]{3}", output_regex: false });
	assert.equal(literal.details.count, 0);
	assert.equal(literal.details.scanCapped, false);

	const longLine = await callTool("spool-execute", {
		command: 'node -e \'console.log("prefix CANARY-789 " + "x".repeat(300))\'',
		purpose: "long-canary-line",
	});
	const long = await callTool("spool-list", { output_pattern: "CANARY-789", filter: "long-canary-line" });
	assert.equal(long.details.count, 1);
	const longRow = textOf(long).split("\n").find((row) => row.startsWith(longLine.details.id));
	assert.ok(longRow);
	const matchIndex = longRow.indexOf("| match [stdout:1] ");
	assert.ok(matchIndex >= 0);
	const snippet = longRow.slice(matchIndex + "| match [stdout:1] ".length);
	assert.ok(snippet.length <= 120, `snippet too long: ${snippet.length}`);
	assert.match(snippet, /^prefix CANARY-789 /);
	assert.match(snippet, /…$/);

	const oversized = await callTool("spool-list", { output_pattern: "a".repeat(501) });
	assert.equal(oversized.isError, true);
	assert.match(textOf(oversized), /output_pattern exceeds 500 characters/);

	const listTool = tools.get("spool-list");
	assert.match(listTool.promptSnippet, /output_pattern/);
	assert.ok(listTool.promptGuidelines.some((rule) => rule.includes("output_pattern")));
	assert.match(listTool.parameters.properties.output_pattern.description, /stdout\/stderr/);
	assert.match(listTool.parameters.properties.output_regex.description, /false forces literal substring/);
});

test("spool-list output_pattern marks a bounded scan in the header and details", async () => {
	const seeded = await callTool("spool-execute", { command: "printf 'needle\\n'", purpose: "scan-capped-seed" });
	assert.ok(seeded.details.id);
	const original = dbModule.ToolCallsDB.prototype.listCallsWithMatches;
	dbModule.ToolCallsDB.prototype.listCallsWithMatches = function (opts) {
		return {
			...original.call(this, opts),
			scanCapped: true,
			scannedCalls: 7,
			scannedLines: 5000,
		};
	};
	try {
		const res = await callTool("spool-list", { output_pattern: "needle" });
		assert.equal(res.isError, undefined);
		assert.match(textOf(res).split("\n")[0], /\[scan capped\]/);
		assert.equal(res.details.scanCapped, true);
		assert.equal(res.details.scannedCalls, 7);
		assert.equal(res.details.scannedLines, 5000);
		assert.match(textOf(res), /\| match \[stdout:1\] needle/);
	} finally {
		dbModule.ToolCallsDB.prototype.listCallsWithMatches = original;
	}
});

test("spool-execute script_path runs a multi-line script file without shell quoting", async () => {
	const scriptDir = join(dir, "script-dir");
	mkdirSync(scriptDir, { recursive: true });
	const scriptRel = "script-dir/run.sh";
	const scriptAbs = join(dir, scriptRel);
	const script = [
		"#!/bin/sh",
		`printf 'single: %s\\n' '$HOME "quotes"'`,
		'printf \'double: %s\\n\' "$HOME"',
		"cat <<'EOF'",
		"heredoc $UNEXPANDED 'literal' \"quoted\"",
		"EOF",
	].join("\n") + "\n";
	writeFileSync(scriptAbs, script);

	const ok = await callTool("spool-execute", { script_path: scriptRel, purpose: "script-purpose", output_lines: "all" });
	assert.equal(ok.isError, undefined);
	assert.equal(ok.details.matched, true);
	const out = textOf(ok);
	assert.match(out, /\[stdout:1\] single: \$HOME "quotes"/);
	assert.ok(out.includes(`[stdout:2] double: ${process.env.HOME}`));
	assert.match(out, /\[stdout:3\] heredoc \$UNEXPANDED 'literal' "quoted"/);

	const defaultPurpose = await callTool("spool-execute", { script_path: scriptAbs });
	assert.equal(defaultPurpose.isError, undefined);
	assert.equal(defaultPurpose.details.matched, true);

	await fire("session_shutdown");
	const check = new DatabaseSync(dbPath);
	try {
		const row = check.prepare("SELECT command, purpose FROM calls WHERE id = ?").get(ok.details.id);
		assert.equal(row.command, `[script:${scriptAbs}]`);
		assert.equal(row.purpose, "script-purpose");
		const row2 = check.prepare("SELECT command, purpose FROM calls WHERE id = ?").get(defaultPurpose.details.id);
		assert.equal(row2.command, `[script:${scriptAbs}]`);
		assert.equal(row2.purpose, `script: ${scriptAbs}`);
	} finally {
		check.close();
	}

	for (const badPath of ["script-dir/no-such.sh", "script-dir"]) {
		const missing = await callTool("spool-execute", { script_path: badPath });
		assert.equal(missing.isError, true, `expected error for ${badPath}`);
		assert.match(textOf(missing), /script_path (not found or not readable|realpath failed)/);
	}
	for (const params of [{}, { command: "echo hi", script_path: scriptRel }]) {
		const bad = await callTool("spool-execute", params);
		assert.equal(bad.isError, true);
		assert.match(textOf(bad), /exactly one of command or script_path/);
	}
	assert.match(tools.get("spool-execute").promptGuidelines.join(" "), /script_path/);
	assert.match(tools.get("spool-execute").parameters.properties.script_path.description, /relative to cwd or absolute/);
	assert.match(tools.get("spool-execute").parameters.properties.script_path.description, /realpath/);
	assert.match(tools.get("spool-execute").parameters.properties.script_path.description, /strictly inside cwd/);
	assert.match(tools.get("spool-execute").promptGuidelines.join(" "), /1 MiB/);
	assert.match(tools.get("spool-execute").parameters.properties.script_path.description, /<= 1 MiB/);
});

test("spool-execute script_path confines symlinks to cwd, caps file size at 1 MiB, and truncates default purpose", async () => {
	const outsideDir = mkdtempSync(join(tempRoot ?? homedir(), "pi-spool-outside-"));
	const scriptsDir = join(dir, "confine-scripts");
	mkdirSync(scriptsDir, { recursive: true });
	try {
		const outsideScript = join(outsideDir, "outside.sh");
		writeFileSync(outsideScript, "echo escaped\n");
		const escapeLink = join(scriptsDir, "escape.sh");
		symlinkSync(outsideScript, escapeLink);
		const escaped = await callTool("spool-execute", { script_path: escapeLink });
		assert.equal(escaped.isError, true);
		assert.equal(escaped.details.reason, "outside_cwd");
		assert.match(textOf(escaped), /script_path must resolve inside cwd/);

		const bigPath = join(scriptsDir, "huge.sh");
		const fd = openSync(bigPath, "w");
		try {
			ftruncateSync(fd, 1024 * 1024 + 1);
		} finally {
			closeSync(fd);
		}
		const tooBig = await callTool("spool-execute", { script_path: bigPath });
		assert.equal(tooBig.isError, true);
		assert.equal(tooBig.details.reason, "too_large");
		assert.match(textOf(tooBig), /script_path exceeds 1 MiB/);

		const longScriptPath = join(scriptsDir, `${"p".repeat(180)}.sh`);
		writeFileSync(longScriptPath, "echo confined-ok\n");
		const ok = await callTool("spool-execute", { script_path: longScriptPath });
		assert.equal(ok.isError, undefined);
		assert.match(textOf(ok), /confined-ok/);
		await fire("session_shutdown");
		const check = new DatabaseSync(dbPath);
		try {
			const row = check.prepare("SELECT purpose FROM calls WHERE id = ?").get(ok.details.id);
			assert.ok(row.purpose.length <= 120, `default purpose too long: ${row.purpose.length}`);
			assert.equal(row.purpose, `script: ${longScriptPath}`.slice(0, 119) + "…");
		} finally {
			check.close();
		}
	} finally {
		rmSync(outsideDir, { recursive: true, force: true });
	}
});

test("spool-query declares outputSchema and returns structuredContent with accurate line numbers", async () => {
	const schema = tools.get("spool-query").outputSchema;
	assert.ok(schema, "query tool should declare outputSchema");
	for (const key of [
		"id", "mode", "matched_line_nos", "shown_line_nos", "matched", "total", "truncated",
		"lineRanges", "ephemeral", "answer", "regexFallback", "budgetExceeded",
	]) {
		assert.ok(schema.properties[key], `outputSchema should declare ${key}`);
	}
	assert.ok(schema.required.includes("matched_line_nos"));
	assert.equal(schema.required.includes("lineRanges"), false);
	assert.equal(schema.required.includes("ephemeral"), false);
	assert.equal(schema.required.includes("answer"), false);

	const run = await callTool("spool-execute", {
		command: "printf 'alpha\\nERROR one\\nbeta\\nERROR two\\nlast\\n'",
		purpose: "structured-query-seed",
	});
	const id = run.details.id;
	const expectedRanges = {
		totalLines: 5,
		positionBasis: "global_arrival_position",
		streams: {
			stdout: { count: 5, ranges: [[1, 5]], omittedRanges: 0, firstLine: 1, lastLine: 5 },
			stderr: { count: 0, ranges: [], omittedRanges: 0 },
		},
	};
	const lines = await callTool("spool-query", { id, pattern: "ERROR" });
	assert.deepEqual(lines.structuredContent, {
		id,
		mode: "lines",
		matched_line_nos: [2, 4],
		shown_line_nos: [2, 4],
		matched: 2,
		total: 5,
		truncated: false,
		lineRanges: expectedRanges,
	});
	assert.deepEqual(lines.details.lineRanges, expectedRanges);

	const around = await callTool("spool-query", { id, mode: "around", pattern: "ERROR", around: 1 });
	assert.deepEqual(around.structuredContent, {
		id,
		mode: "around",
		matched_line_nos: [2, 4],
		shown_line_nos: [1, 2, 3, 4, 5],
		matched: 2,
		total: 5,
		truncated: false,
		lineRanges: expectedRanges,
	});

	const head = await callTool("spool-query", { id, mode: "head", limit: 2 });
	assert.deepEqual(head.structuredContent, {
		id,
		mode: "head",
		matched_line_nos: [1, 2],
		shown_line_nos: [1, 2],
		matched: 5,
		total: 5,
		truncated: true,
		next_offset: 2,
		remaining: 3,
		lineRanges: expectedRanges,
	});

	const many = await callTool("spool-execute", { command: "seq 1 250", purpose: "structured-cap" });
	const capped = await callTool("spool-query", { id: many.details.id, limit: 200 });
	assert.equal(capped.structuredContent.matched_line_nos.length, 200);
	assert.equal(capped.structuredContent.shown_line_nos.length, 200);
	assert.equal(capped.structuredContent.matched, 250);
	assert.equal(capped.structuredContent.total, 250);
	assert.equal(capped.structuredContent.truncated, true);

	const local = makeCtx(env.pi);
	const llm = await callTool("spool-query", { id, question: "What failed?" }, local.ctx);
	assert.equal(llm.structuredContent.id, id);
	assert.equal(llm.structuredContent.mode, "llm");
	assert.deepEqual(llm.structuredContent.matched_line_nos, []);
	assert.deepEqual(llm.structuredContent.shown_line_nos, []);
	assert.equal(llm.structuredContent.matched, llm.details.linesProvided);
	assert.equal(llm.structuredContent.total, 5);
	assert.equal(llm.structuredContent.truncated, false);
	assert.equal(llm.structuredContent.ephemeral, true);
	assert.equal(llm.structuredContent.answer, "ephemeral answer: ERROR one");
});

test("spool-list output_pattern stays fast with many lines per call and accurate snippets", async () => {
	await fire("session_shutdown");
	const seedDb = new dbModule.ToolCallsDB(dbPath);
	const ids = [];
	try {
		for (let c = 1; c <= 20; c++) {
			const id = `20260301_000000_${String(c).padStart(3, "0")}_${String(c).padStart(8, "0")}`;
			ids.push(id);
			seedDb.createCall({
				id,
				pi_session_id: "session-A",
				cwd: dir,
				command: `echo bulk-${c}`,
				expected_ec: 0,
				purpose: `bulk-list-${c}`,
				started_at: `2026-03-01T00:00:${String(c).padStart(2, "0")}.000Z`,
			});
			const lines = [];
			for (let i = 1; i <= 20000; i++) {
				lines.push({
					seq: i,
					stream: "stdout",
					line_no: i,
					text: i === 1 ? `BULK-CANARY-${c} first line` : `padding-${c}-${i}`,
				});
			}
			seedDb.appendLines(id, lines);
			seedDb.finishCall(id, {
				actual_ec: 0,
				expected_ec_matched: 1,
				stdout_lines: 20000,
				stdout_bytes: lines.reduce((sum, line) => sum + line.text.length, 0),
			});
		}
	} finally {
		seedDb.close();
	}

	const started = Date.now();
	const res = await callTool("spool-list", { output_pattern: "BULK-CANARY", limit: 20 });
	const elapsed = Date.now() - started;
	assert.equal(res.isError, undefined);
	assert.equal(res.details.count, 20);
	assert.ok(elapsed < 1000, `list with output_pattern took ${elapsed}ms`);
	const text = textOf(res);
	for (let c = 1; c <= 20; c++) {
		const id = ids[c - 1];
		const expected =
			`${id} | 0 (exp 0) | 20000/0 | bulk-list-${c} | match [stdout:1] BULK-CANARY-${c} first line`;
		assert.ok(text.includes(expected), `missing accurate snippet for call ${c}`);
	}
	// Newest call appears first.
	assert.ok(text.split("\n")[1].startsWith(ids[19]));
});

test("nested-quantifier regex patterns match correctly in spool-list and spool-query", async () => {
	const run = await callTool("spool-execute", {
		command: "printf 'aaab (a+)+b\\n'",
		purpose: "nfa-regex-seed",
	});
	const id = run.details.id;
	for (const pattern of ["(a+)+b", "(\\w+)+", "(a|aa)+", "(?:a|aa)+"]) {
		const listed = await callTool("spool-list", { output_pattern: pattern, filter: "nfa-regex-seed" });
		assert.equal(listed.isError, undefined, pattern);
		assert.equal(listed.details.count, 1, pattern);
		assert.match(textOf(listed), /\| match \[stdout:1\] aaab \(a\+\)\+b/, pattern);

		const queried = await callTool("spool-query", { id, pattern });
		assert.equal(queried.isError, undefined, pattern);
		assert.equal(queried.details.matched, 1, pattern);
	}
	const literal = await callTool("spool-list", { output_pattern: "(a+)+b", output_regex: false, filter: "nfa-regex-seed" });
	assert.equal(literal.isError, undefined);
	assert.equal(literal.details.count, 1);
	assert.match(textOf(literal), /\| match \[stdout:1\] aaab \(a\+\)\+b/);
});

test("overlapping unparenthesized catastrophic quantifiers evaluate quickly in tool handlers", async () => {
	const run = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(\"a\".repeat(2000)+\"b\\n\")'",
		purpose: "nfa-redos-seed",
	});
	const id = run.details.id;
	assert.ok(id);
	for (const pattern of [
		".*.*.*b",
		".*.*.*.*.*b",
		"a+a+a+a+a+a+a+a+b",
		"a*a*a*a*a*a*a*a*b",
		"(a+)+b",
		"a{1,100}a{1,100}.*b",
	]) {
		const started = Date.now();
		const listed = await callTool("spool-list", { output_pattern: pattern, filter: "nfa-redos-seed" });
		const queried = await callTool("spool-query", { id, pattern });
		assert.ok(Date.now() - started < 250, `evaluating ${pattern} in tool handlers took too long`);
		assert.equal(listed.isError, undefined, pattern);
		assert.equal(listed.details.count, 1, pattern);
		assert.equal(queried.isError, undefined, pattern);
		assert.equal(queried.details.matched, 1, pattern);
	}
});

test("group-prefix and bounded regexes are accepted and match in spool-query and spool-list", async () => {
	const run = await callTool("spool-execute", {
		command: "printf 'foo 12:34:56\\naaaab 192.168.1.10 CANARY-789\\n'",
		purpose: "safe-regex-seed",
	});
	const id = run.details.id;
	assert.ok(id);
	for (const [pattern, expected] of [
		["(?:foo|bar)+", "foo 12:34:56"],
		["(?:\\d{2}:){2}\\d{2}", "foo 12:34:56"],
		["(?:a{2})+b", "aaaab 192.168.1.10 CANARY-789"],
		["(\\d{1,3}\\.){3}\\d{1,3}", "aaaab 192.168.1.10 CANARY-789"],
		["CANARY-[0-9]{3}", "aaaab 192.168.1.10 CANARY-789"],
		["a.b", "aaaab 192.168.1.10 CANARY-789"],
	]) {
		const queried = await callTool("spool-query", { id, pattern });
		assert.equal(queried.isError, undefined, pattern);
		assert.ok(textOf(queried).includes(expected), `${pattern}: ${textOf(queried)}`);
		const listed = await callTool("spool-list", { output_pattern: pattern, filter: "safe-regex-seed" });
		assert.equal(listed.isError, undefined, pattern);
		assert.equal(listed.details.count, 1, pattern);
	}
});

test("invalid regex fallback is loudly disclosed in spool-query (deterministic and llm) and spool-list", async () => {
	const seeded = await callTool("spool-execute", {
		command: "printf 'plain line\\ncontains foo[ literal\\n'",
		purpose: "regex-fallback-seed",
	});
	const id = seeded.details.id;
	const queried = await callTool("spool-query", { id, pattern: "foo[" });
	assert.equal(queried.isError, undefined);
	assert.equal(queried.details.regexFallback, true);
	assert.equal(queried.structuredContent.regexFallback, true);
	assert.match(textOf(queried), /invalid regex treated as literal substring/);
	assert.match(textOf(queried), /\[stdout:2\] contains foo\[ literal/);

	const around = await callTool("spool-query", { id, mode: "around", pattern: "foo[" });
	assert.equal(around.isError, undefined);
	assert.equal(around.details.regexFallback, true);
	assert.match(textOf(around), /invalid regex treated as literal substring/);

	const llmCtx = makeCtx(env.pi);
	const answered = await callTool("spool-query", { id, question: "What failed?", pattern: "foo[" }, llmCtx.ctx);
	assert.equal(answered.isError, undefined);
	assert.equal(answered.details.regexFallback, true);
	assert.equal(answered.structuredContent.regexFallback, true);
	assert.match(textOf(answered), /invalid regex treated as literal substring/);

	const listed = await callTool("spool-list", { output_pattern: "foo[", filter: "regex-fallback-seed" });
	assert.equal(listed.isError, undefined);
	assert.equal(listed.details.regexFallback, true);
	assert.match(textOf(listed).split("\n")[0], /invalid regex treated as literal substring/);
	assert.match(textOf(listed), /\| match \[stdout:2\] contains foo\[ literal/);
});

test("regex budget expiry returns loudly disclosed partial results in spool-query and spool-list", async () => {
	const seeded = await callTool("spool-execute", {
		command: "printf 'aaa\\n'",
		purpose: "regex-budget-seed",
	});
	const id = seeded.details.id;
	assert.ok(id);
	// Advance the clock between budget creation and its first check so the defensive cap trips deterministically.
	const realNow = Date.now;
	let ticks = 0;
	Date.now = () => realNow() + ++ticks * 1000;
	try {
		const queried = await callTool("spool-query", { id, pattern: "a+" });
		assert.equal(queried.isError, undefined);
		assert.equal(queried.details.budgetExceeded, true);
		assert.equal(queried.structuredContent.budgetExceeded, true);
		assert.match(textOf(queried), /regex budget exceeded — partial results/);

		const listed = await callTool("spool-list", { output_pattern: "a+", filter: "regex-budget-seed" });
		assert.equal(listed.isError, undefined);
		assert.equal(listed.details.budgetExceeded, true);
		assert.match(textOf(listed).split("\n")[0], /regex budget exceeded — partial results/);

		const around = await callTool("spool-query", { id, mode: "around", pattern: "a+", around: 1 });
		assert.equal(around.isError, undefined);
		assert.equal(around.details.budgetExceeded, true);
		assert.equal(around.structuredContent.budgetExceeded, true);
		assert.match(textOf(around), /regex budget exceeded — partial results/);
	} finally {
		Date.now = realNow;
	}
});

test("sequential paging omits exact remaining when the regex budget expires mid-scan", async () => {
	const seeded = await callTool("spool-execute", { command: "seq 1 5", purpose: "paging-budget-cap" });
	const id = seeded.details.id;
	const realNow = Date.now;
	let ticks = 0;
	// Budget created at tick 1; one matcher check succeeds at tick 2; tick 3 expires the budget.
	Date.now = () => realNow() + (++ticks > 2 ? 1000 : 0);
	try {
		const out = await callTool("spool-query", { id, mode: "lines", pattern: "^[0-9]$", limit: 5 });
		assert.equal(out.details.budgetExceeded, true);
		assert.match(textOf(out), /; more lines may remain \(scan capped\/budget exceeded\)/);
		assert.equal(textOf(out).includes("; next: offset="), false);
		for (const key of ["next_offset", "remaining", "next_start_line", "next_end_line"]) {
			assert.equal(out.details[key], undefined, `details.${key} must be omitted under a scan cap`);
			assert.equal(out.structuredContent[key], undefined, `structuredContent.${key} must be omitted under a scan cap`);
		}
	} finally {
		Date.now = realNow;
	}
});

test("regex modes test full 64 KiB lines without a 2048-char input cap", async () => {
	const seeded = await callTool("spool-execute", {
		command: 'node -e \'process.stdout.write("a".repeat(65000) + "TAILCANARY\\n")\'',
		purpose: "full-line-cap-seed",
	});
	const id = seeded.details.id;
	assert.equal(seeded.details.stdoutLines, 1);

	const queried = await callTool("spool-query", { id, pattern: "a+TAILCANARY$" });
	assert.equal(queried.isError, undefined);
	assert.equal(queried.details.matched, 1, "regex must find a match beyond 2048 chars");
	assert.equal(queried.details.regexFallback, undefined);
	assert.equal(queried.structuredContent.matched_line_nos[0], 1);

	const anchored = await callTool("spool-query", { id, pattern: "TAILCANARY$" });
	assert.equal(anchored.details.matched, 1);

	const listed = await callTool("spool-list", { output_pattern: "a+TAILCANARY$", filter: "full-line-cap-seed" });
	assert.equal(listed.isError, undefined);
	assert.equal(listed.details.count, 1);
	assert.equal(listed.details.regexFallback, undefined);
});

test("heavy NFA on long lines aborts spool-list within 2 seconds with partial results", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'for (let i=0;i<10;i++) process.stdout.write(\"a\".repeat(2048)+\"\\n\")'",
		purpose: "heavy-nfa-seed",
	});
	assert.ok(seeded.details.id);
	const started = Date.now();
	const listed = await callTool("spool-list", {
		output_pattern: "(?:a|aa){400}b",
		filter: "heavy-nfa-seed",
	});
	const elapsed = Date.now() - started;
	assert.equal(listed.isError, undefined);
	assert.ok(elapsed < 2000, `list with heavy NFA took ${elapsed}ms`);
	if (listed.details.budgetExceeded) {
		assert.match(textOf(listed), /regex budget exceeded — partial results/);
	}
});

test("spool-list ignores empty or whitespace output_pattern without fake snippets", async () => {
	const run = await callTool("spool-execute", {
		command: "printf '   hello world\\n'",
		purpose: "blank-pattern-seed",
	});
	assert.ok(run.details.id);
	for (const output_pattern of ["", "   "]) {
		const res = await callTool("spool-list", { output_pattern, filter: "blank-pattern-seed" });
		assert.equal(res.isError, undefined, `failed for ${JSON.stringify(output_pattern)}`);
		assert.equal(res.details.count, 1);
		assert.equal(res.details.scannedLines, undefined);
		assert.equal(res.details.scanCapped, undefined);
		assert.equal(textOf(res).includes("| match "), false);
	}
});

test("spool-query around mode reports up to 200 matched_line_nos", async () => {
	const run = await callTool("spool-execute", {
		command: "node -e 'for (let i=1;i<=120;i++) console.log(\"MATCH-\"+i)'",
		purpose: "around-200-matched",
	});
	const res = await callTool("spool-query", {
		id: run.details.id,
		mode: "around",
		pattern: "MATCH-",
		around: 0,
		limit: 200,
	});
	assert.equal(res.isError, undefined);
	assert.equal(res.structuredContent.matched, 120);
	assert.equal(res.structuredContent.matched_line_nos.length, 120);
	assert.deepEqual(res.structuredContent.matched_line_nos.slice(0, 3), [1, 2, 3]);
	assert.equal(res.structuredContent.shown_line_nos.length, 120);
});

test("spool-query LLM mode discloses budget expiry from a heavy NFA pattern in text, details, and structuredContent", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'process.stdout.write(\"a\".repeat(2048)+\"\\n\")'",
		purpose: "llm-budget-seed",
	});
	const id = seeded.details.id;
	// Force the getLines regex budget to expire deterministically on the heavy NFA pattern.
	const realNow = Date.now;
	let ticks = 0;
	Date.now = () => realNow() + ++ticks * 1000;
	try {
		const local = makeCtx(env.pi);
		const res = await callTool(
			"spool-query",
			{ id, question: "What failed?", pattern: "(?:a|aa){400}b" },
			local.ctx,
		);
		assert.equal(res.isError, undefined);
		assert.equal(res.details.budgetExceeded, true);
		assert.equal(res.structuredContent.budgetExceeded, true);
		assert.match(textOf(res), /regex budget exceeded — partial results/);
		assert.match(res.details.selectionNote, /regex budget exceeded — partial results/);
		assert.match(local.completeCalls[0].context.messages[0].content, /regex_budget_exceeded: true/);
	} finally {
		Date.now = realNow;
	}
});

test("spool-list discloses shared budget expiry during the snippet phase instead of silently dropping matches", async () => {
	await callTool("spool-execute", {
		command: "printf 'SNIPPET-CANARY\\n'",
		purpose: "snippet-budget-seed",
	});
	const realNow = Date.now;
	let extraMs = 0;
	Date.now = () => realNow() + extraMs;
	const originalList = dbModule.ToolCallsDB.prototype.listCallsWithMatches;
	dbModule.ToolCallsDB.prototype.listCallsWithMatches = function (opts) {
		const result = originalList.call(this, opts);
		// Scan phase succeeded within budget; expire the shared deadline before snippets run.
		assert.equal(result.budgetExceeded, false);
		assert.equal(result.calls.length, 1);
		extraMs = 1000;
		return result;
	};
	try {
		const listed = await callTool("spool-list", {
			output_pattern: "SNIPPET-CANARY",
			filter: "snippet-budget-seed",
		});
		assert.equal(listed.isError, undefined);
		assert.equal(listed.details.count, 1);
		assert.equal(listed.details.budgetExceeded, true);
		const header = textOf(listed).split("\n")[0];
		assert.match(header, /regex budget exceeded — partial results/);
		assert.match(header, /partial snippets/);
	} finally {
		dbModule.ToolCallsDB.prototype.listCallsWithMatches = originalList;
		Date.now = realNow;
	}
});

test("spool-list merges snippetFlags passed as findFirstMatch's 4th argument", async () => {
	await callTool("spool-execute", {
		command: "printf 'FLAG-CANARY\\n'",
		purpose: "snippet-flags-seed",
	});
	const originalFindFirstMatch = dbModule.ToolCallsDB.prototype.findFirstMatch;
	let passedOut;
	dbModule.ToolCallsDB.prototype.findFirstMatch = function (_callId, _filter, _budget, out) {
		passedOut = out;
		if (out) {
			out.regexFallback = true;
			out.budgetExceeded = true;
		}
		return undefined;
	};
	try {
		const listed = await callTool("spool-list", {
			output_pattern: "FLAG-CANARY",
			filter: "snippet-flags-seed",
		});
		assert.ok(passedOut && typeof passedOut === "object", "findFirstMatch must receive out as 4th arg");
		assert.equal(listed.details.count, 1);
		assert.equal(listed.details.regexFallback, true);
		assert.equal(listed.details.budgetExceeded, true);
		const header = textOf(listed).split("\n")[0];
		assert.match(header, /invalid regex treated as literal substring/);
		assert.match(header, /regex budget exceeded — partial results/);
		assert.match(header, /partial snippets/);
	} finally {
		dbModule.ToolCallsDB.prototype.findFirstMatch = originalFindFirstMatch;
	}
});

test("spool-execute script_path passes canonical realpaths to runCommand to close the TOCTOU gap", async () => {
	const runnerModule = await jiti.import("../runner.ts");
	const linkDir = join(dir, "toctou-scripts");
	mkdirSync(linkDir, { recursive: true });
	const target = join(linkDir, "target.sh");
	const link = join(linkDir, "link.sh");
	writeFileSync(target, "echo canonical-script-ok\n");
	symlinkSync(target, link);

	let captured;
	const jitiWithCapture = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: runnerModule.formatExpectedEc,
				generateCallId: runnerModule.generateCallId,
				resolveShellConfig: runnerModule.resolveShellConfig,
				runCommand: async (opts) => {
					captured = { scriptPath: opts.scriptPath, cwd: opts.cwd, command: opts.command };
					return runnerModule.runCommand(opts);
				},
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
		...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
	});
	const extensionWithCapture = (await jitiWithCapture.import("../index.ts")).default;
	const isolated = makePi();
	extensionWithCapture(isolated.pi);
	try {
		const res = await isolated.tools.get("spool-execute").execute(
			"call-toctou",
			{ script_path: link, purpose: "toctou-canonical" },
			undefined,
			() => {},
			ctx,
		);
		assert.equal(res.isError, undefined);
		assert.match(textOf(res), /canonical-script-ok/);
		assert.equal(captured.scriptPath, realpathSync(link), "runner must receive the canonical script path");
		assert.equal(captured.cwd, realpathSync(dir), "runner must receive the canonical cwd");
		assert.equal(captured.command, `[script:${link}]`, "stored display command keeps the resolved path");
		await fire("session_shutdown");
		const check = new DatabaseSync(dbPath);
		try {
			const row = check.prepare("SELECT command FROM calls WHERE id = ?").get(res.details.id);
			assert.equal(row.command, `[script:${link}]`);
		} finally {
			check.close();
		}
	} finally {
		for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
	}
	// realCwd === "/" makes containment vacuous, so reject conservatively.
	const fromRoot = await callTool("spool-execute", { cwd: "/", script_path: link });
	assert.equal(fromRoot.isError, true);
	assert.equal(fromRoot.details.reason, "outside_cwd");
	assert.match(textOf(fromRoot), /script_path must resolve inside cwd/);
});

test("spool-list with output_regex: false does not flag budgetExceeded or partial snippets for literal scans", async () => {
	await callTool("spool-execute", {
		command: "printf 'LITERAL-CANARY\\n'",
		purpose: "literal-budget-seed",
	});
	// Simulate a literal scan that takes longer than the 500ms shared deadline while
	// still finding every match and snippet (literal mode has no regex deadline).
	const realNow = Date.now;
	let extraMs = 0;
	Date.now = () => realNow() + extraMs;
	const originalList = dbModule.ToolCallsDB.prototype.listCallsWithMatches;
	dbModule.ToolCallsDB.prototype.listCallsWithMatches = function (opts) {
		const result = originalList.call(this, opts);
		assert.equal(result.budgetExceeded, false);
		assert.equal(result.calls.length, 1);
		extraMs = 1000;
		return result;
	};
	try {
		const listed = await callTool("spool-list", {
			output_pattern: "LITERAL-CANARY",
			output_regex: false,
			filter: "literal-budget-seed",
		});
		assert.equal(listed.isError, undefined);
		assert.equal(listed.details.count, 1);
		assert.equal(listed.details.budgetExceeded, undefined);
		const text = textOf(listed);
		const header = text.split("\n")[0];
		assert.match(text, /\| match \[stdout:1\] LITERAL-CANARY/);
		assert.equal(header.includes("regex budget exceeded"), false);
		assert.equal(header.includes("partial snippets"), false);
	} finally {
		dbModule.ToolCallsDB.prototype.listCallsWithMatches = originalList;
		Date.now = realNow;
	}
});

function makeInvestigateCtx(scripts) {
	const streamCalls = [];
	const streamSimple = (model, context, options) => {
		const index = streamCalls.length;
		streamCalls.push({ model, context, options });
		const script = scripts[index];
		if (!script) throw new Error(`Unexpected streamSimple turn ${index + 1}`);
		return {
			async result() {
				return {
					role: "assistant",
					api: "openai-completions",
					provider: model.provider,
					model: model.id,
					content: script.content ?? [{ type: "text", text: "ephemeral answer" }],
					usage: script.usage ?? { input: 10, output: 5, totalTokens: 15 },
					stopReason: script.stopReason ?? "stop",
					errorMessage: script.errorMessage,
					timestamp: Date.now(),
				};
			},
		};
	};
	const local = makeCtx(env.pi, {
		modelRegistry: { find: () => undefined, complete: async () => ({}), streamSimple },
	});
	return { ctx: local.ctx, streamCalls };
}

test("spool-investigate discloses degradation and truncation flags in main-context text", async () => {
	const run = await callTool("spool-execute", { command: "printf 'alpha\\nbeta\\n'" });
	const id = run.details.id;

	// Invalid initial regex forces regexFallback inside read_lines and must surface in main-context text.
	const fallbackCtx = makeInvestigateCtx([
		{ content: [{ type: "toolCall", id: "tc1", name: "read_lines", arguments: {} }], stopReason: "toolUse" },
		{ content: [{ type: "text", text: "ephemeral answer" }], stopReason: "stop" },
	]);
	const fallback = await callTool(
		"spool-investigate",
		{ id, question: "What is here?", pattern: "[unclosed" },
		fallbackCtx.ctx,
	);
	assert.equal(fallback.isError, undefined);
	assert.equal(fallback.details.regexFallback, true);
	assert.equal(fallback.structuredContent.regexFallback, true);
	assert.match(textOf(fallback), /; invalid regex treated as literal substring/);

	// Token limit hit: must be visible in the main-context text, not only in details/structuredContent.
	const lengthCtx = makeInvestigateCtx([
		{ content: [{ type: "text", text: "partial ephemeral answer" }], stopReason: "length" },
	]);
	const length = await callTool("spool-investigate", { id, question: "Summarize" }, lengthCtx.ctx);
	assert.equal(length.isError, undefined);
	assert.equal(length.details.tokenLimitHit, true);
	assert.equal(length.structuredContent.tokenLimitHit, true);
	assert.match(textOf(length), /; stopped at token limit/);

	// Max turns with pending tool calls: count of unexecuted calls must reach main-context text.
	const pendingCtx = makeInvestigateCtx([
		{
			content: [
				{ type: "toolCall", id: "tc1", name: "read_lines", arguments: {} },
				{ type: "toolCall", id: "tc2", name: "read_lines", arguments: { limit: 1 } },
			],
			stopReason: "toolUse",
		},
	]);
	const pending = await callTool(
		"spool-investigate",
		{ id, question: "Inspect lines", max_turns: 1 },
		pendingCtx.ctx,
	);
	assert.equal(pending.isError, undefined);
	assert.equal(pending.details.pendingToolCalls, 2);
	assert.equal(pending.structuredContent.pendingToolCalls, 2);
	assert.match(textOf(pending), /; stopped at max turns \(1\) with 2 pending tool calls/);

	// Per-turn char budget omissions must be disclosed to the main model.
	await fire("session_shutdown");
	const large = await callTool("spool-execute", {
		command: "i=1; while [ \"$i\" -le 200 ]; do printf '%0100d\\n' \"$i\"; i=$((i+1)); done",
	});
	const omitCtx = makeInvestigateCtx([
		{ content: [{ type: "toolCall", id: "tc1", name: "read_lines", arguments: { limit: 200 } }], stopReason: "toolUse" },
		{ content: [{ type: "text", text: "ephemeral answer" }], stopReason: "stop" },
	]);
	const omitted = await callTool(
		"spool-investigate",
		{ id: large.details.id, question: "Summarize", max_lines_per_turn: 200 },
		omitCtx.ctx,
	);
	assert.equal(omitted.isError, undefined);
	assert.ok(omitted.details.linesOmittedByCharBudget > 0);
	assert.equal(omitted.structuredContent.linesOmittedByCharBudget, omitted.details.linesOmittedByCharBudget);
	assert.match(textOf(omitted), /; \d+ lines omitted by char budget/);
});

test("spool-investigate discloses line text clipping in main-context text", async () => {
	const huge = await callTool("spool-execute", { command: "printf '%020000d\\n' 0" });
	const clipCtx = makeInvestigateCtx([
		{ content: [{ type: "toolCall", id: "tc1", name: "read_lines", arguments: {} }], stopReason: "toolUse" },
		{ content: [{ type: "text", text: "ephemeral answer" }], stopReason: "stop" },
	]);
	const result = await callTool(
		"spool-investigate",
		{ id: huge.details.id, question: "Summarize" },
		clipCtx.ctx,
	);
	assert.equal(result.isError, undefined);
	assert.equal(result.details.lineTextClipped, true);
	assert.equal(result.structuredContent.lineTextClipped, true);
	assert.match(textOf(result), /; line text clipped/);
});

test("spool-investigate describes read_lines defaults and relaxed caps", () => {
	const invProps = tools.get("spool-investigate").parameters.properties;
	assert.match(invProps.stream.description, /Default stream for read_lines.*may override/);
	assert.match(invProps.pattern.description, /Default regex\/substring filter.*may change/);
	assert.match(invProps.pattern.description, /max 500 chars/);
	assert.match(invProps.regex.description, /Default regex vs literal substring/);
	assert.match(invProps.max_lines_per_turn.description, /default 300, max 1000/);
	assert.match(invProps.max_turns.description, /default 6, max 16/);

	const queryProps = tools.get("spool-query").outputSchema.properties;
	const stdoutRange = queryProps.lineRanges.properties.streams.properties.stdout.properties;
	assert.match(stdoutRange.ranges.description, /global 1-based arrival position ranges \(seq order/);
	assert.match(stdoutRange.ranges.description, /query result labels \[stream:line_no\] are per-stream/);
	assert.match(stdoutRange.firstLine.description, /First global arrival position/);
	assert.match(stdoutRange.lastLine.description, /Last global arrival position/);
});

test("spool-investigate validates pattern length before calling investigate", async () => {
	const run = await callTool("spool-execute", { command: "printf 'alpha\\nbeta\\n'" });
	const id = run.details.id;
	const { ctx: investigateCtx, streamCalls } = makeInvestigateCtx([
		{ content: [{ type: "text", text: "ephemeral answer" }], stopReason: "stop" },
	]);
	const oversized = await callTool(
		"spool-investigate",
		{ id, question: "Inspect", pattern: "a".repeat(501) },
		investigateCtx,
	);
	assert.equal(oversized.isError, true);
	assert.equal(oversized.details.reason, "pattern_too_long");
	assert.equal(oversized.details.maxChars, 500);
	assert.match(textOf(oversized), /pattern exceeds 500 characters/);
	assert.equal(streamCalls.length, 0, "investigate must not be called for an oversized pattern");

	const atCap = await callTool(
		"spool-investigate",
		{ id, question: "Inspect", pattern: "a".repeat(500) },
		investigateCtx,
	);
	assert.equal(atCap.isError, undefined);
	assert.equal(streamCalls.length, 1);
});

test("spool-investigate routes per-call storage errors to the doctor ring", async () => {
	const run = await callTool("spool-execute", { command: "printf 'alpha\\n'" });
	const id = run.details.id;
	const originalGetLines = dbModule.ToolCallsDB.prototype.getLines;
	let threw = false;
	dbModule.ToolCallsDB.prototype.getLines = function (...args) {
		if (!threw) {
			threw = true;
			throw Object.assign(new Error("SQLITE_IOERR: simulated investigate read failure"), { code: "SQLITE_IOERR" });
		}
		return originalGetLines.apply(this, args);
	};
	try {
		const { ctx: investigateCtx } = makeInvestigateCtx([
			{ content: [{ type: "toolCall", id: "tc1", name: "read_lines", arguments: {} }], stopReason: "toolUse" },
			{ content: [{ type: "text", text: "recovered answer" }], stopReason: "stop" },
		]);
		const res = await callTool("spool-investigate", { id, question: "Summarize" }, investigateCtx);
		assert.equal(res.isError, undefined);
		assert.match(textOf(res), /recovered answer/);
		assert.equal(res.details.linesProvided, 0);
		const doctorCtx = makeCtx(env.pi);
		await commands.get("spool").handler("doctor", doctorCtx.ctx);
		assert.ok(
			doctorCtx.notifications.some((n) => n.message.includes("SQLITE_IOERR: simulated investigate read failure")),
			"investigate storage error should be recorded in the /spool doctor ring",
		);
	} finally {
		dbModule.ToolCallsDB.prototype.getLines = originalGetLines;
	}
});

test("spool-delete rejects blank id instead of letting it bypass age selectors", async () => {
	await fire("session_shutdown");
	const origPath = process.env.PI_SPOOL_DB_PATH;
	const blankIdDbPath = join(dir, "blank-id.sqlite");
	process.env.PI_SPOOL_DB_PATH = blankIdDbPath;
	try {
		const seeded = await callTool("spool-execute", {
			command: "printf 'recent\\n'",
			purpose: "blank-id-seed",
		});
		assert.ok(seeded.details.id);
		for (const id of ["", "   "]) {
			const res = await callTool("spool-delete", { id, confirm: true, older_than_days: 30 });
			assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(id)}`);
			assert.equal(res.details.reason, "blank_id");
			assert.match(textOf(res), /spool-delete id must not be blank/);
		}
		await fire("session_shutdown");
		const check = new dbModule.ToolCallsDB(blankIdDbPath);
		try {
			assert.ok(check.getCall(seeded.details.id), "blank id must never select a single call for deletion");
		} finally {
			check.close();
		}
	} finally {
		if (origPath === undefined) delete process.env.PI_SPOOL_DB_PATH;
		else process.env.PI_SPOOL_DB_PATH = origPath;
		await fire("session_shutdown");
	}
});

test("spool-query clipped results advertise next_offset, remaining, start_line, and tail end_line", async () => {
	const seeded = await callTool("spool-execute", { command: "seq 1 10", purpose: "paging-seed" });
	const id = seeded.details.id;
	const schema = tools.get("spool-query").outputSchema;
	for (const key of ["next_offset", "remaining", "next_start_line", "next_end_line"]) {
		assert.ok(schema.properties[key], `outputSchema should declare ${key}`);
		assert.equal(schema.required.includes(key), false, `${key} must be optional`);
	}
	assert.match(
		schema.properties.next_end_line.description,
		/mode: lines/,
		"next_end_line must point to a mode: lines query (end_line is rejected with mode: tail)",
	);

	const limited = await callTool("spool-query", { id, limit: 3 });
	const limitedText = textOf(limited);
	assert.match(limitedText, /; next: offset=3 \(7 more matched\)/);
	assert.equal(limited.details.next_offset, 3);
	assert.equal(limited.details.remaining, 7);
	assert.equal(limited.structuredContent.next_offset, 3);
	assert.equal(limited.structuredContent.remaining, 7);
	assert.equal(limited.details.next_start_line, undefined);

	const offset = await callTool("spool-query", { id, limit: 3, offset: 2 });
	assert.match(textOf(offset), /; next: offset=5 \(5 more matched\)/);
	assert.equal(offset.details.next_offset, 5);
	assert.equal(offset.details.remaining, 5);
	assert.match(textOf(offset), /\[stdout:3\] 3/);

	// getLines caps its scan at offset + limit + 1 matches, so matched_count is 4 here
	// and the remaining count is disclosed as an approximate lower bound.
	const pattern = await callTool("spool-query", { id, pattern: "^[0-9]$", limit: 3 });
	assert.match(textOf(pattern), /; next: offset=3 \(at least 1 more matched; count approximate\)/);
	assert.match(textOf(pattern), /; matched count approximate/);
	assert.equal(pattern.details.next_offset, 3);
	assert.equal(pattern.details.remaining, 1);
	assert.equal(pattern.details.matchedApproximate, true);
	assert.equal(pattern.structuredContent.matchedApproximate, true);
	assert.equal(pattern.details.next_start_line, undefined);

	const singleStream = await callTool("spool-query", { id, stream: "stdout", limit: 3 });
	assert.match(textOf(singleStream), /; next: offset=3 \(7 more matched\); start_line=4/);
	assert.equal(singleStream.details.next_offset, 3);
	assert.equal(singleStream.details.remaining, 7);
	assert.equal(singleStream.details.next_start_line, 4);
	assert.equal(singleStream.structuredContent.next_start_line, 4);
	const nextPage = await callTool("spool-query", { id, stream: "stdout", start_line: 4, limit: 3 });
	assert.match(textOf(nextPage), /\[stdout:4\] 4/);
	assert.match(textOf(nextPage), /\[stdout:6\] 6/);

	// start_line/end_line slices prefer next_start_line because offset is slice-relative.
	const sliced = await callTool("spool-query", { id, stream: "stdout", start_line: 2, end_line: 10, limit: 3 });
	assert.match(textOf(sliced), /; next: start_line=5/);
	assert.equal(sliced.details.next_start_line, 5);
	assert.equal(sliced.details.next_offset, undefined);
	assert.equal(sliced.details.remaining, undefined);
	assert.equal(sliced.structuredContent.next_offset, undefined);
	assert.equal(sliced.structuredContent.remaining, undefined);

	const tail = await callTool("spool-query", { id, mode: "tail", limit: 3 });
	assert.match(textOf(tail), /; next: end_line=7 \(use mode lines\)/);
	assert.equal(tail.details.next_offset, undefined);
	assert.equal(tail.details.remaining, undefined);
	assert.equal(tail.structuredContent.next_offset, undefined);
	assert.equal(tail.structuredContent.remaining, undefined);
	assert.equal(tail.details.next_end_line, 7);
	assert.equal(tail.structuredContent.next_end_line, 7);
	const earlier = await callTool("spool-query", { id, start_line: 1, end_line: 7 });
	assert.match(textOf(earlier), /\[stdout:1\] 1/);
	assert.match(textOf(earlier), /\[stdout:7\] 7/);
	assert.equal(textOf(earlier).includes("; next:"), false);

	const complete = await callTool("spool-query", { id });
	assert.equal(textOf(complete).includes("; next:"), false);
	assert.equal(complete.details.next_offset, undefined);
	assert.equal(complete.structuredContent.remaining, undefined);
});

test("non-contiguous spool-query modes emit no paging pointer when clipped", async () => {
	const seeded = await callTool("spool-execute", { command: "seq 1 40", purpose: "non-contiguous-paging" });
	const id = seeded.details.id;
	for (const args of [
		{ id, mode: "around", pattern: "^[0-9]$", around: 2, limit: 5 },
		{ id, mode: "errors", limit: 5 },
		{ id, mode: "summary", limit: 5 },
	]) {
		const out = await callTool("spool-query", args);
		const text = textOf(out);
		assert.equal(text.includes("; next:"), false, `${args.mode} clipped result must not emit a next: pointer`);
		assert.match(text, /; truncated/, `${args.mode} must keep its honest ; truncated disclosure`);
		for (const key of ["next_offset", "remaining", "next_start_line", "next_end_line"]) {
			assert.equal(out.details[key], undefined, `${args.mode} details.${key} must be absent`);
			assert.equal(out.structuredContent[key], undefined, `${args.mode} structuredContent.${key} must be absent`);
		}
	}
});

test("text-only line clipping produces no paging pointer", async () => {
	const seeded = await callTool("spool-execute", {
		command: "node -e 'console.log(\"x\".repeat(9000))'",
		purpose: "text-only-clip-paging",
	});
	const out = await callTool("spool-query", { id: seeded.details.id, limit: 1 });
	const text = textOf(out);
	assert.match(text, /; line text clipped to 8192 chars/);
	assert.equal(text.includes("; next:"), false, "char-only clipping omitted no lines");
	assert.equal(out.details.next_offset, undefined);
	assert.equal(out.details.remaining, undefined);
	assert.equal(out.structuredContent.next_offset, undefined);
});

test("spool-query next_offset advances past display-skipped lines instead of duplicating them", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		const seeded = await callTool("spool-execute", {
			command: "node -e 'console.log(\"x\".repeat(9000)); for (let i=2;i<=12;i++) console.log(\"row\"+i)'",
			purpose: "skip-large-line-paging",
		});
		const id = seeded.details.id;
		const page1 = await callTool("spool-query", { id, mode: "lines", limit: 10 });
		const page1Lines = numberedLines(textOf(page1));
		assert.equal(page1Lines.some((line) => line.includes("[stdout:1] ")), false);
		assert.match(page1Lines[0], /\[stdout:2\] row2/);
		assert.match(page1Lines.at(-1), /\[stdout:10\] row10/);
		assert.match(textOf(page1), /display clipped: showing last 9 of 10 selected lines; head omitted/);
		assert.equal(page1.details.next_offset, 10);
		assert.equal(page1.details.remaining, 2);
		assert.match(textOf(page1), /; next: offset=10 \(2 more matched\)/);

		const page2 = await callTool("spool-query", { id, mode: "lines", offset: 10, limit: 10 });
		const page2Lines = numberedLines(textOf(page2));
		assert.deepEqual(
			page2Lines.map((line) => line.replace(/^\[stdout:\d+\] /, "")),
			["row11", "row12"],
		);
		assert.equal(page2.details.next_offset, undefined);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("spool-query mixed-stream tail omits end_line pointer while single-stream tails keep it", async () => {
	await fire("session_shutdown");
	const seedDb = new dbModule.ToolCallsDB(dbPath);
	const mixedId = "20260110_110000_000_mixedstr";
	try {
		seedDb.createCall({
			id: mixedId,
			pi_session_id: "session-A",
			cwd: dir,
			command: "mixed stream seed",
			expected_ec: 0,
			purpose: "mixed-stream-tail",
			started_at: "2026-01-10T11:00:00.000Z",
		});
		seedDb.appendLines(mixedId, [
			{ seq: 1, stream: "stdout", line_no: 1, text: "O1" },
			{ seq: 2, stream: "stdout", line_no: 2, text: "O2" },
			{ seq: 3, stream: "stderr", line_no: 1, text: "E1" },
			{ seq: 4, stream: "stderr", line_no: 2, text: "E2" },
			{ seq: 5, stream: "stdout", line_no: 3, text: "O3" },
			{ seq: 6, stream: "stdout", line_no: 4, text: "O4" },
			{ seq: 7, stream: "stderr", line_no: 3, text: "E3" },
			{ seq: 8, stream: "stderr", line_no: 4, text: "E4" },
			{ seq: 9, stream: "stdout", line_no: 5, text: "O5" },
			{ seq: 10, stream: "stdout", line_no: 6, text: "O6" },
			{ seq: 11, stream: "stderr", line_no: 5, text: "E5" },
			{ seq: 12, stream: "stderr", line_no: 6, text: "E6" },
		]);
	} finally {
		seedDb.close();
	}

	const mixedTail = await callTool("spool-query", { id: mixedId, mode: "tail", limit: 2 });
	assert.match(textOf(mixedTail), /\[stderr:5\] E5/);
	assert.match(textOf(mixedTail), /\[stderr:6\] E6/);
	assert.match(textOf(mixedTail), /; truncated/);
	assert.equal(textOf(mixedTail).includes("; next:"), false);
	assert.equal(mixedTail.details.next_end_line, undefined);
	assert.equal(mixedTail.structuredContent.next_end_line, undefined);

	const stderrTail = await callTool("spool-query", { id: mixedId, mode: "tail", stream: "stderr", limit: 2 });
	assert.match(textOf(stderrTail), /; next: end_line=4 \(use mode lines\)/);
	assert.equal(stderrTail.details.next_end_line, 4);
	const earlierStderr = await callTool("spool-query", { id: mixedId, mode: "lines", stream: "stderr", end_line: 4 });
	assert.match(textOf(earlierStderr), /\[stderr:4\] E4/);
});

test("spool-execute default tail points to spool-query with start_line/end_line for earlier lines", async () => {
	const stub = await callTool("spool-execute", { command: "seq 1 20", purpose: "stub-next-pointer" });
	assert.equal(stub.details.inline, false);
	assert.equal(stub.details.outputLines, 2);
	assert.equal(stub.details.outputLinesLimited, true);
	const text = textOf(stub);
	assert.match(text, new RegExp(`next: spool-query id ${stub.details.id} start_line=17 end_line=18 \\(earlier lines, mode lines\\)`));
	assert.match(text, new RegExp(`Hint: full output in SQLite as ${stub.details.id}; call spool-query for exact lines or question="..." \\(clean bounded LLM\\)\\.`));
	assert.equal(text.includes("mode=lines|errors|head|tail|around|summary|count|exists"), false);
});

test("flexible expected_ec accepts any and [0,1] across execute, query, and list", async () => {
	const executeProps = tools.get("spool-execute").parameters.properties.expected_ec;
	assert.ok(Array.isArray(executeProps.anyOf), "expected_ec must be a union");
	assert.ok(executeProps.anyOf.some((option) => option.const === "any"));
	assert.ok(executeProps.anyOf.some((option) => option.type === "array"));
	assert.match(executeProps.description, /"any"/);
	assert.match(executeProps.description, /\[0,1\]/);
	assert.ok(tools.get("spool-execute").promptGuidelines.some((rule) => rule.includes('"any"') && rule.includes("[0,1]")));

	const anyExit = await callTool("spool-execute", {
		command: "exit 7",
		expected_ec: "any",
		purpose: "ux-expected-ec-any",
	});
	assert.equal(anyExit.isError, undefined);
	assert.equal(anyExit.details.matched, true);
	assert.equal(anyExit.details.expectedEc, "any");
	assert.match(textOf(anyExit), /ec: 7 \(expected any\) OK/);

	const matchZero = await callTool("spool-execute", {
		command: "printf 'alpha\\n' | grep alpha",
		expected_ec: [0, 1],
		purpose: "ux-expected-ec-list-zero",
	});
	assert.equal(matchZero.details.matched, true);
	assert.match(textOf(matchZero), /ec: 0 \(expected 0\|1\) OK/);

	const matchOne = await callTool("spool-execute", {
		command: "printf 'alpha\\n' | grep missing",
		expected_ec: [0, 1],
		purpose: "ux-expected-ec-list-one",
	});
	assert.equal(matchOne.details.matched, true);
	assert.match(textOf(matchOne), /ec: 1 \(expected 0\|1\) OK/);

	const mismatch = await callTool("spool-execute", {
		command: "exit 2",
		expected_ec: [0, 1],
		purpose: "ux-expected-ec-list-mismatch",
	});
	assert.equal(mismatch.details.matched, false);
	assert.deepEqual(mismatch.details.expectedEc, [0, 1]);
	assert.match(textOf(mismatch), /ec: 2 \(expected 0\|1\) MISMATCH/);

	const queried = await callTool("spool-query", { id: anyExit.details.id, limit: 1 });
	assert.match(textOf(queried).split("\n")[0], /ec: 7 \(expected any\)/);
	const queriedList = await callTool("spool-query", { id: matchZero.details.id, limit: 1 });
	assert.match(textOf(queriedList).split("\n")[0], /ec: 0 \(expected 0\|1\)/);

	const listed = await callTool("spool-list", { filter: "ux-expected-ec-" });
	assert.match(textOf(listed), new RegExp(`${anyExit.details.id} \\| 7 \\(exp any\\)`));
	assert.match(textOf(listed), new RegExp(`${matchOne.details.id} \\| 1 \\(exp 0\\|1\\)`));
	assert.match(textOf(listed), new RegExp(`${mismatch.details.id} \\| 2 \\(exp 0\\|1\\)`));
	const rows = new Map(listed.structuredContent.rows.map((row) => [row.id, row]));
	assert.deepEqual(rows.get(anyExit.details.id).expected_ec, "any");
	assert.deepEqual(rows.get(matchOne.details.id).expected_ec, [0, 1]);
	assert.deepEqual(rows.get(mismatch.details.id).expected_ec, [0, 1]);
});

test("inline hint is short, shell syntax errors suggest script_path, and normal stderr does not", async () => {
	const small = await callTool("spool-execute", { command: "printf 'ok\\n'", output_lines: "all", purpose: "short-hint-seed" });
	const smallText = textOf(small);
	assert.match(smallText, /Hint: full output above \(also in SQLite\); call spool-query for exact lines or question="\.\.\." \(clean bounded LLM\)\./);
	assert.equal(smallText.includes("mode=lines|errors|head|tail|around|summary|count|exists"), false);

	for (const command of ["if true; then", "echo >", 'echo "unclosed']) {
		const res = await callTool("spool-execute", { command, purpose: "shell-syntax-seed" });
		assert.equal(res.isError, undefined);
		assert.equal(res.details.matched, false);
		assert.match(
			textOf(res),
			/Note: shell syntax error; use script_path with write for multi-line or complex commands\./,
			command,
		);
	}
	const ordinaryFailure = await callTool("spool-execute", {
		command: "echo 'plain runtime error' >&2; exit 1",
		purpose: "ordinary-stderr-seed",
	});
	assert.equal(textOf(ordinaryFailure).includes("shell syntax error"), false);
});

test("spool-execute default tail next pointer points to earlier lines, never past unrendered middle lines", async () => {
	const res = await callTool("spool-execute", {
		command: "seq 1 100; echo BOOM >&2; exit 2",
		purpose: "stub-tail-pointer",
	});
	const text = textOf(res);
	assert.deepEqual(numberedLines(text), ["[stdout:100] 100", "[stderr:1] BOOM"]);
	assert.match(text, /next: spool-query id .* mode=errors, or spool-investigate for earlier lines/);
	assert.equal(text.includes("preview stdout"), false);
	assert.equal(text.includes("start_line=101"), false, "must not jump past unrendered middle lines");
});

test("paging pointer is emitted when lines are omitted AND a line is text-clipped", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		const seeded = await callTool("spool-execute", {
			command: "node -e 'for(let i=1;i<=6;i++) console.log(\"row\"+i+\" \"+\"x\".repeat(2000))'",
			purpose: "clip-and-omit",
		});
		const q = await callTool("spool-query", { id: seeded.details.id, mode: "lines", limit: 6 });
		assert.match(textOf(q), /tail omitted/);
		assert.match(textOf(q), /line text clipped/);
		assert.ok(q.details.next_offset !== undefined || q.details.next_start_line !== undefined, "paging pointer present");
		assert.match(textOf(q), /; next: /);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("spool-execute declares output_lines and documents the 0 | N | \"all\" protocol", () => {
	const execute = tools.get("spool-execute");
	const schema = execute.parameters.properties.output_lines;
	assert.ok(schema, "output_lines parameter must be declared");
	assert.ok(Array.isArray(schema.anyOf), "output_lines must be a union");
	assert.ok(schema.anyOf.some((option) => option.type === "integer" && option.minimum === 0));
	assert.ok(schema.anyOf.some((option) => option.const === "all"));
	assert.match(schema.description, /All options preserve captured output for subsequent queries/);
	assert.match(execute.description, /output_lines/);
	assert.match(execute.promptSnippet, /output_lines/);
	assert.ok(execute.promptGuidelines.some((rule) => rule.includes("output_lines") && rule.includes("spool-query")));
});

test("spool-execute default shows a short tail and reports outputLines details", async () => {
	const res = await callTool("spool-execute", { command: "printf 'one\\ntwo\\n'", purpose: "default-output-lines" });
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.inline, false);
	assert.equal(res.details.outputLines, 2);
	assert.equal(res.details.outputLinesLimited, false);
	assert.match(text, /showing last 2 of 2 lines \(default tail\); full output in SQLite/);
	assert.deepEqual(numberedLines(text), ["[stdout:1] one", "[stdout:2] two"]);
	assert.match(text, new RegExp(`Hint: full output in SQLite as ${res.details.id}; call spool-query for exact lines or question="..." \\(clean bounded LLM\\)\\.`));
	assert.equal(text.includes("output_lines="), false);
	assert.equal(text.includes("mode=lines|errors|head|tail|around|summary|count|exists"), false);
});

test("spool-execute output_lines: 0 shows zero line text but keeps EC, range summary, notes, hint, and pointer", async () => {
	const res = await callTool("spool-execute", {
		command: "seq 1 40; echo BOOM >&2; exit 3",
		output_lines: 0,
		purpose: "zero-output-lines",
	});
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.outputLines, 0);
	assert.equal(res.details.outputLinesLimited, true);
	assert.equal(res.details.inline, false);
	assert.equal(res.details.actualEc, 3);
	assert.match(text, new RegExp(`id: ${res.details.id}`));
	assert.match(text, /ec: 3 \(expected 0\) MISMATCH/);
	assert.match(text, /lines: 41 total/);
	assert.match(text, /duration: \d+ms/);
	assert.match(text, /showing last 0 of 41 lines \(output_lines=0\); full output in SQLite/);
	assert.match(text, new RegExp(`next: spool-query id ${res.details.id} mode=errors, or start_line=1`));
	assert.match(text, /Hint: stored output is in SQLite as .*mode=lines\|errors/);
	assert.equal(numberedLines(text).length, 0, "no inline or preview line text");
	assert.equal(text.includes("preview stdout"), false);
	assert.equal(text.includes("preview stderr"), false);
	assert.equal(text.includes("full output included inline"), false);

	// Full output remains retrievable in SQLite.
	const stored = await callTool("spool-query", { id: res.details.id, mode: "lines", limit: 200 });
	assert.equal(stored.details.total, 41);
	assert.match(textOf(stored), /\[stdout:40\] 40/);
	assert.match(textOf(stored), /\[stderr:1\] BOOM/);

	// Mismatch notes still appear with output_lines: 0.
	const emptyStderr = await callTool("spool-execute", {
		command: "printf 'alpha\\n'; grep nomatch",
		output_lines: 0,
		purpose: "zero-lines-no-match",
	});
	const emptyText = textOf(emptyStderr);
	assert.equal(emptyStderr.details.outputLines, 0);
	assert.equal(numberedLines(emptyText).length, 0);
	assert.match(emptyText, /ec: 1 \(expected 0\) MISMATCH/);
	assert.match(emptyText, /stderr: \(empty\)/);
	assert.match(emptyText, /Note: final pipeline stage is grep/);
});

test("spool-execute output_lines: N renders last N stored lines with arrival-seq labels and accurate next pointer", async () => {
	const res = await callTool("spool-execute", {
		command: "printf 'a\\nb\\nc\\nd\\ne\\n'; echo E1 >&2; echo E2 >&2",
		output_lines: 3,
		purpose: "tail-three-lines",
	});
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.inline, false);
	assert.equal(res.details.outputLines, 3);
	assert.equal(res.details.outputLinesLimited, true);
	assert.deepEqual(numberedLines(text), ["[stdout:5] e", "[stderr:1] E1", "[stderr:2] E2"]);
	assert.match(text, /showing last 3 of 7 lines \(output_lines=3\); full output in SQLite/);
	assert.match(text, new RegExp(`next: spool-query id ${res.details.id} mode=errors, or spool-investigate for earlier lines`));
	// Small output: a short hint avoids spending ~280 chars on the full query menu.
	assert.match(text, new RegExp(`Hint: stored as ${res.details.id}; spool-query for output\\.`));
	assert.equal(text.includes("mode=lines|errors"), false);
	assert.equal(text.includes("preview stdout"), false);
	assert.equal(text.includes("preview stderr"), false);

	// N larger than the stored line count shows all lines without a stale next pointer.
	const all = await callTool("spool-execute", {
		command: "printf 'x\\ny\\n'",
		output_lines: 100,
		purpose: "tail-n-exceeds-total",
	});
	assert.equal(all.details.outputLines, 2);
	assert.equal(all.details.outputLinesLimited, false);
	assert.match(textOf(all), /showing last 2 of 2 lines \(output_lines=100\); full output in SQLite/);
	assert.equal(textOf(all).includes("next: spool-query"), false);
});

test("spool-execute output_lines: \"all\" forces full inline output beyond normal inline thresholds", async () => {
	const res = await callTool("spool-execute", {
		command: "i=1; while [ \"$i\" -le 105 ]; do printf '%079d\\n' \"$i\"; i=$((i+1)); done",
		output_lines: "all",
		purpose: "force-all-inline",
	});
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.inline, true);
	assert.equal(res.details.outputLines, 105);
	assert.equal(res.details.outputLinesLimited, false);
	assert.equal(numberedLines(text).length, 105);
	assert.match(text, /full output included inline/);
	assert.match(text, /\[stdout:105\]/);
	assert.equal(text.includes("preview stdout"), false);
});

test("spool-execute output_lines: N and \"all\" disclose bounder clipping within maxContextChars", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		const tail = await callTool("spool-execute", {
			command: 'node -e \'for (let i=1;i<=100;i++) console.log("row"+i+" "+"x".repeat(120))\'',
			output_lines: 100,
			purpose: "output-lines-bounder-clip",
		});
		const tailText = textOf(tail);
		assert.ok(tailText.length <= 2048, "result stays within the context cap");
		assert.equal(tail.details.outputLines, numberedLines(tailText).length);
		assert.ok(tail.details.outputLines > 0 && tail.details.outputLines < 100);
		assert.equal(tail.details.outputLinesLimited, true);
		assert.match(
			tailText,
			new RegExp(`showing last ${tail.details.outputLines} of 100 lines \\(output_lines=100\\); full output in SQLite`),
		);
		assert.match(tailText, /; display clipped/);
		assert.match(tailText, /… \[result clipped\]/);
		const firstShown = Number(/^\[stdout:(\d+)\]/.exec(numberedLines(tailText)[0])[1]);
		assert.match(
			tailText,
			new RegExp(`next: spool-query id ${tail.details.id} start_line=${Math.max(1, firstShown - 100)} end_line=${firstShown - 1} \\(earlier lines, mode lines\\)`),
		);

		const forced = await callTool("spool-execute", {
			command: 'node -e \'for (let i=1;i<=100;i++) console.log("row"+i+" "+"x".repeat(120))\'',
			output_lines: "all",
			purpose: "output-lines-all-bounder-clip",
		});
		const forcedText = textOf(forced);
		assert.ok(forcedText.length <= 2048, "forced inline result stays within the context cap");
		assert.equal(forced.details.inline, false, "clipped all-mode output is not full inline");
		assert.equal(forced.details.outputLines, numberedLines(forcedText).length);
		assert.ok(forced.details.outputLines < 100);
		assert.equal(forced.details.outputLinesLimited, true);
		assert.match(forcedText, /output clipped to context cap/);
		assert.match(forcedText, /… \[result clipped\]/);
		assert.equal(forcedText.includes("preview stdout"), false);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("spool-execute output_lines: N clips individual long lines with a truthful disclosure", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "20000";
	try {
		const res = await callTool("spool-execute", {
			command: 'node -e \'for (let i=1;i<=3;i++) console.log("row"+i+" "+"x".repeat(9000))\'',
			output_lines: 2,
			purpose: "output-lines-line-clip",
		});
		const text = textOf(res);
		assert.equal(res.details.outputLines, 2);
		assert.equal(res.details.outputLinesLimited, true);
		assert.deepEqual(numberedLines(text).map((line) => line.slice(0, 10)), ["[stdout:2]", "[stdout:3]"]);
		assert.match(text, /showing last 2 of 3 lines \(output_lines=2\); full output in SQLite; line text clipped/);
		assert.match(text, /… \[clip\]/);
		assert.match(text, /next: spool-query id .* start_line=1 end_line=1 \(earlier lines, mode lines\)/);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("spool-execute default tail shows last 2 of 5 lines with an earlier-lines next pointer", async () => {
	const res = await callTool("spool-execute", {
		command: "printf 'l1\\nl2\\nl3\\nl4\\nl5\\n'",
		purpose: "default-five-lines",
	});
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.inline, false);
	assert.equal(res.details.outputLines, 2);
	assert.equal(res.details.outputLinesLimited, true);
	assert.deepEqual(numberedLines(text), ["[stdout:4] l4", "[stdout:5] l5"]);
	assert.match(text, /showing last 2 of 5 lines \(default tail\); full output in SQLite/);
	assert.match(text, new RegExp(`next: spool-query id ${res.details.id} start_line=2 end_line=3 \\(earlier lines, mode lines\\)`));
	assert.match(text, new RegExp(`Hint: full output in SQLite as ${res.details.id}; call spool-query for exact lines or question="..." \\(clean bounded LLM\\)\\.`));
	assert.equal(text.includes("preview stdout"), false);
	assert.equal(text.includes("mode=lines|errors|head|tail|around|summary|count|exists"), false);
	assert.match(text, /lines: 5 total \(arrival positions: stdout 5 \[1-5\], stderr 0 \[\]\); bytes:/);
	assert.match(text, /duration: \d+ms/);

	// The earlier 3 lines are still in SQLite and reachable via the pointer.
	const earlier = await callTool("spool-query", { id: res.details.id, start_line: 2, end_line: 3, mode: "lines" });
	assert.deepEqual(numberedLines(textOf(earlier)), ["[stdout:2] l2", "[stdout:3] l3"]);
});

test("following the default tail and output_lines=N pointer returns the immediately preceding lines", async () => {
	for (const outputLines of [undefined, 2]) {
		const res = await callTool("spool-execute", {
			command: "seq 1 10",
			...(outputLines !== undefined ? { output_lines: outputLines } : {}),
			purpose: "pointer-immediately-preceding",
		});
		const text = textOf(res);
		assert.deepEqual(numberedLines(text), ["[stdout:9] 9", "[stdout:10] 10"]);
		const pointer = /next: spool-query id \S+ start_line=(\d+) end_line=(\d+) \(earlier lines, mode lines\)/.exec(text);
		assert.ok(pointer, "single-stream stub must emit an explicit start_line/end_line pointer");
		assert.equal(pointer[1], "7", "pointer must reach back before lines 7-8, not line 1");
		assert.equal(pointer[2], "8");
		const earlier = await callTool("spool-query", {
			id: res.details.id,
			start_line: Number(pointer[1]),
			end_line: Number(pointer[2]),
			mode: "lines",
		});
		assert.deepEqual(numberedLines(textOf(earlier)), ["[stdout:7] 7", "[stdout:8] 8"]);
	}
});

test("near-cap stub shrink never skips preview lines and recomputes the pointer from surviving lines", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		// 30 lines x 350 chars near the 2048 cap: shrink drops whole earlier body lines
		// and must recompute the continuation pointer from the lines actually shown.
		const res = await callTool("spool-execute", {
			command: 'node -e \'for(let i=1;i<=30;i++) console.log("row"+i+" "+"x".repeat(344))\'; printf \'a\\n\' | grep nomatch',
			purpose: "near-cap-shrink-350",
		});
		const text = textOf(res);
		assert.ok(text.length <= 2048);
		assert.match(text, /… \[clip\]/);
		assert.match(text, /Hint: full output in SQLite as /);
		assert.match(text, /Note: final pipeline stage is grep/);
		const shown = numberedLines(text);
		const pointer = text.split("\n").find((line) => line.startsWith("next: spool-query"));
		assert.ok(pointer, "pointer must survive near-cap shrink");
		if (shown.length === 0) {
			assert.match(pointer, /mode=errors, or start_line=1/, "with no surviving line, point to line 1");
		} else {
			const earliest = Number(/^\[stdout:(\d+)\]/.exec(shown[0])[1]);
			const match = /start_line=(\d+) end_line=(\d+) \(earlier lines, mode lines\)/.exec(pointer);
			assert.ok(match, pointer);
			assert.equal(Number(match[2]), earliest - 1, "pointer must end right before the first shown line (no dropped lines skipped)");
			assert.ok(Number(match[1]) <= Number(match[2]));
			const retrievable = await callTool("spool-query", {
				id: res.details.id,
				start_line: Number(match[1]),
				end_line: Number(match[2]),
				mode: "lines",
			});
			assert.match(textOf(retrievable), new RegExp(`\\[stdout:${earliest - 1}\\]`), "dropped line is retrievable via pointer");
		}

		// With a surviving tail line, the pointer must cover the line that shrink dropped.
		const surviving = await callTool("spool-execute", {
			command: 'node -e \'for(let i=1;i<=30;i++) console.log("row"+i+" "+"x".repeat(94))\'; printf \'a\\n\' | grep nomatch',
			purpose: "near-cap-shrink-surviving-line",
		});
		const survivingText = textOf(surviving);
		assert.ok(survivingText.length <= 2048);
		assert.deepEqual(numberedLines(survivingText).map((line) => line.slice(0, 13)), ["[stdout:29] r", "[stdout:30] r"]);
		assert.match(survivingText, /start_line=27 end_line=28 \(earlier lines, mode lines\)/, "pointer must include dropped lines 27-28");
		assert.match(survivingText, /Hint: full output in SQLite as /);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("near-cap stub shrink preserves Hint and Note when the pointer itself fits", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		// 30 lines x 300 chars: the pointer fits in boundedFinal but trailing disclosures
		// would be cut; shrink must make room for every Hint:/Note:/dbError: line.
		const res = await callTool("spool-execute", {
			command: 'node -e \'for(let i=1;i<=30;i++) console.log("row"+i+" "+"x".repeat(294))\'; printf \'a\\n\' | grep nomatch',
			purpose: "near-cap-shrink-300-hint",
		});
		const text = textOf(res);
		assert.ok(text.length <= 2048);
		assert.match(text, /… \[clip\]/);
		assert.match(text, /Hint: full output in SQLite as /, "Hint must survive unconditionally");
		assert.match(text, /Note: final pipeline stage is grep/, "Note must survive unconditionally");
		assert.equal(res.details.outputLines, numberedLines(text).length);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("near-cap output_lines: \"all\" shrink preserves Hint and diagnostic notes within maxContextChars", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		// Deepseek repro: 30 x 350-char lines clipped by the context cap must keep Hint:
		// instead of dropping every trailing disclosure with the tail of the body.
		const plain = await callTool("spool-execute", {
			command: 'node -e \'for(let i=1;i<=30;i++) console.log("row"+i+" "+"x".repeat(344))\';',
			output_lines: "all",
			purpose: "near-cap-all-shrink-350",
		});
		const plainText = textOf(plain);
		assert.ok(plainText.length <= 2048, "clipped all result stays within the context cap");
		assert.match(plainText, /output clipped to context cap/);
		assert.match(plainText, /… \[result clipped\]/);
		assert.match(plainText, /Hint: output was clipped; call spool-query with this id for exact lines or question="\.\.\." \(clean bounded LLM\)\./);
		assert.equal(plainText.includes("full output above"), false, "clipped all result must not claim full output above");
		assert.equal(plainText.includes("next: spool-query"), false, "all-mode shrink adds no preview pointer");
		assert.equal(plain.details.inline, false);
		assert.equal(plain.details.outputLines, numberedLines(plainText).length);
		assert.ok(plain.details.outputLines > 0 && plain.details.outputLines < 30);
		assert.equal(plain.details.outputLinesLimited, true);

		// Diagnostic Note: must survive the same shrink.
		const noted = await callTool("spool-execute", {
			command: 'node -e \'for(let i=1;i<=30;i++) console.log("row"+i+" "+"x".repeat(344))\'; printf \'a\\n\' | grep nomatch',
			output_lines: "all",
			purpose: "near-cap-all-shrink-350-notes",
		});
		const notedText = textOf(noted);
		assert.ok(notedText.length <= 2048);
		assert.match(notedText, /output clipped to context cap/);
		assert.match(notedText, /… \[result clipped\]/);
		assert.match(notedText, /Hint: output was clipped; call spool-query with this id for exact lines or question="\.\.\." \(clean bounded LLM\)\./);
		assert.equal(notedText.includes("full output above"), false);
		assert.match(notedText, /Note: final pipeline stage is grep/);
		assert.equal(notedText.includes("next: spool-query"), false);
		assert.equal(noted.details.outputLines, numberedLines(notedText).length);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("near-cap stub shrink preserves stderr: (empty) on an EC mismatch", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		const res = await callTool("spool-execute", {
			command: 'node -e \'for(let i=1;i<=30;i++) console.log("row"+i+" "+"x".repeat(294))\'; exit 1',
			purpose: "near-cap-shrink-empty-stderr",
		});
		const text = textOf(res);
		assert.ok(text.length <= 2048);
		assert.match(text, /ec: 1 \(expected 0\) MISMATCH/);
		assert.match(text, /… \[clip\]/);
		assert.match(text, /stderr: \(empty\)/, "stderr: (empty) must survive near-cap shrink");
		assert.match(text, /Hint: full output in SQLite as /);
		assert.equal(res.details.outputLines, numberedLines(text).length);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("spool-execute default tail caps line text at 256 chars with truthful disclosure", async () => {
	const res = await callTool("spool-execute", {
		command: 'node -e \'console.log("A".repeat(100)); console.log("B".repeat(600))\'',
		purpose: "default-256-char-cap",
	});
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.inline, false);
	assert.equal(res.details.outputLines, 1, "only the last line fits within the 256-char default cap");
	assert.equal(res.details.outputLinesLimited, true);
	assert.match(text, /showing last 1 of 2 lines \(default tail\); full output in SQLite; tail text clipped to 256 chars/);
	const lines = numberedLines(text);
	assert.equal(lines.length, 1);
	assert.ok(lines[0].startsWith("[stdout:2] B"));
	assert.ok(lines[0].endsWith("… [clip]"));
	assert.ok(lines[0].length <= 256, `clipped tail line exceeds 256 chars: ${lines[0].length}`);
	assert.equal(text.includes("[stdout:1] A"), false, "earlier line was dropped to respect the cap");
	assert.equal(numberedLines(textOf(await callTool("spool-query", { id: res.details.id, mode: "lines" }))).length, 2);
});

test("spool-execute default tail keeps diagnostic notes, range summary, and duration on zero-line output", async () => {
	const res = await callTool("spool-execute", {
		command: "printf 'hello\\n' | grep nomatch",
		purpose: "default-zero-lines",
	});
	const text = textOf(res);
	assert.equal(res.isError, undefined);
	assert.equal(res.details.inline, false);
	assert.equal(res.details.outputLines, 0);
	assert.equal(res.details.outputLinesLimited, false);
	assert.match(text, /showing last 0 of 0 lines \(default tail\); full output in SQLite/);
	assert.equal(text.includes("tail text clipped"), false);
	assert.equal(text.includes("next: spool-query"), false);
	assert.match(text, /lines: 0 total/);
	assert.match(text, /duration: \d+ms/);
	assert.match(text, /stderr: \(empty\)/);
	assert.match(text, /Note: final pipeline stage is grep;/);
	assert.match(text, new RegExp(`Hint: full output in SQLite as ${res.details.id}; call spool-query for exact lines or question="..." \\(clean bounded LLM\\)\\.`));
});

test("spool-execute model-facing description, snippet, and guidelines stay concise and teach context economy", () => {
	const execute = tools.get("spool-execute");
	assert.ok(execute.description.length <= 450, `description should be concise: ${execute.description.length}`);
	assert.match(execute.description, /Execute a shell command and store its stdout\/stderr/);
	assert.match(execute.description, /Pi's Bash settings/);
	assert.match(execute.description, /last 2 lines, ≤256 chars/);
	assert.match(execute.description, /spool-query/);
	assert.match(execute.description, /output_lines/);
	assert.match(execute.description, /stdin_from/);
	assert.match(execute.promptSnippet, /call ID/);
	assert.match(execute.promptSnippet, /output_lines: 0\|N\|'all'/);
	assert.ok(execute.promptGuidelines.length <= 5, "keep guidelines to 4-5 crisp rules");
	const joined = execute.promptGuidelines.join(" ");
	assert.equal(joined.includes("Always pass expected_ec"), false);
	assert.equal(joined.includes("Include a short purpose"), false);
	assert.ok(
		execute.promptGuidelines.some((rule) =>
			rule.includes("Omit `expected_ec` for ordinary commands") &&
			rule.includes('use `[0,1]` or `"any"`') &&
			rule.includes("Add a short `purpose` only when")),
		"guidelines should make expected_ec and purpose optional",
	);
	assert.ok(
		execute.promptGuidelines.some((rule) =>
			rule.includes("spool-query") &&
			rule.includes("next: pointer") &&
			rule.includes("stdin_from")),
		"guidelines should keep spool-query and stdin_from guidance",
	);
	const outDesc = execute.parameters.properties.output_lines.description;
	assert.match(outDesc, /Controls how much captured output enters your context/);
	assert.match(outDesc, /"all": complete result \(subject to the context cap\)/);
	assert.match(outDesc, /directory listings, git status, file searches/);
	assert.match(outDesc, /0: only exit code, output size and line counts/);
	assert.match(outDesc, /N: last N lines/);
	assert.match(outDesc, /Omitted: short preview/);
	assert.match(outDesc, /All options preserve captured output for subsequent queries/);
});

test("spool-execute guidelines teach explicit output-vs-exit-status choice and avoid head/tail/wc pipes", () => {
	const joined = tools.get("spool-execute").promptGuidelines.join(" ");
	assert.ok(joined.includes('output_lines: "all"'), 'guidelines must mention output_lines: "all"');
	assert.ok(joined.includes("output_lines: 0"), "guidelines must mention output_lines: 0");
	assert.ok(joined.includes("head, tail or wc"), "guidelines must warn against head, tail or wc for context control");
	assert.match(joined, /output, its exit status, or both/);
	assert.match(joined, /prevents Spool from capturing the original output/);
});

test("query menu is conditional: short hints for small results, full menu when output was omitted or truncated", async () => {
	const menuToken = "mode=lines|errors|head|tail|around|summary|count|exists";
	const small = await callTool("spool-execute", { command: "printf 'one\\ntwo\\n'", output_lines: 0 });
	const smallText = textOf(small);
	assert.equal(small.details.outputLines, 0);
	assert.ok(smallText.length < 400, `small output_lines: 0 stub should stay compact: ${smallText.length}`);
	assert.equal(smallText.includes(menuToken), false);
	assert.match(smallText, /Hint: stored as .*; spool-query for output\./);

	const large = await callTool("spool-execute", { command: "seq 1 60", output_lines: 0 });
	const largeText = textOf(large);
	assert.equal(large.details.outputLines, 0);
	assert.match(largeText, /Hint: stored output is in SQLite as .*mode=lines\|errors/);
	assert.ok(largeText.includes(menuToken), "omitted large output should get the full query menu");

	const completeQuery = await callTool("spool-query", { id: small.details.id });
	assert.equal(completeQuery.isError, undefined);
	assert.equal(textOf(completeQuery).includes(menuToken), false, "complete query uses a short hint");
	assert.match(textOf(completeQuery), /Hint: on id "[^"]+", spool-query can filter exact lines or answer question="\.\.\." in a clean bounded LLM call\./);

	const truncatedQuery = await callTool("spool-query", { id: large.details.id, limit: 5 });
	assert.match(textOf(truncatedQuery), new RegExp(menuToken), "truncated query keeps the full query menu");
});

test("spool-query guidelines route deterministic vs question= and explain the clean bounded context", () => {
	const query = tools.get("spool-query");
	const joined = query.promptGuidelines.join(" ");
	assert.match(joined, /exact text to quote, edit, or verify/);
	assert.match(joined, /question="\.\.\." \(or mode llm;/);
	assert.match(joined, /summarize failures, find the first root cause/);
	assert.match(joined, /more than ~50 lines/);
	assert.match(joined, /active model by default/);
	assert.match(joined, /short fixed system prompt, small metadata header with call id, command, purpose, and selection policy, selected lines, and your question/);
	assert.match(joined, /optionally with pattern\/stream/);
	assert.match(query.description, /clean bounded context/);
	assert.match(query.description, /active model by default/);
	assert.match(query.promptSnippet, /question=/);
	const questionDesc = query.parameters.properties.question.description;
	assert.match(questionDesc, /clean bounded call/);
	assert.match(questionDesc, /active by default/);
	assert.match(questionDesc, /metadata header/);
	assert.match(questionDesc, /pattern\/stream prefilter/);
	assert.match(questionDesc, /Implies mode llm/);
	assert.match(
		tools.get("spool-execute").promptGuidelines.join(" "),
		/without loading them into your context, pass question=.*clean bounded LLM call, same model by default/,
	);
	const investigate = tools.get("spool-investigate");
	assert.match(investigate.description, /clean bounded context/);
	assert.match(investigate.description, /active model by default/);
	assert.match(investigate.promptGuidelines.join(" "), /clean separate context/);
});

test('spool-execute output_lines: "all" never claims full output inline when capture was truncated', async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_LINES = "3";
	try {
		const res = await callTool("spool-execute", { command: "seq 1 20", output_lines: "all" });
		const text = textOf(res);
		assert.equal(res.details.truncated, true);
		assert.equal(res.details.inline, false);
		assert.equal(text.includes("full output included inline"), false);
		assert.equal(text.includes("full output above"), false);
		assert.equal(text.includes("full output in SQLite"), false);
		assert.match(text, /captured output included inline; stored output was capped during capture; SQLite ID/);
		assert.match(text, /Hint: captured output above \(SQLite copy was capped\)/);
	} finally {
		delete process.env.PI_SPOOL_MAX_LINES;
		await fire("session_shutdown");
	}
});

test('clipped output_lines: "all" hint contradicts clipping (PI_SPOOL_MAX_CONTEXT_CHARS=1200, seq 1 300)', async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "1200";
	try {
		const res = await callTool("spool-execute", { command: "seq 1 300", output_lines: "all" });
		const text = textOf(res);
		assert.equal(res.isError, undefined);
		assert.equal(res.details.inline, false);
		assert.equal(res.details.truncated, false, "capture was complete; only display clipping occurred");
		assert.match(text, /output clipped to context cap/);
		assert.match(text, /… \[result clipped\]/);
		assert.match(text, /Hint: output was clipped; call spool-query with this id for exact lines or question="\.\.\." \(clean bounded LLM\)\./);
		assert.equal(text.includes("full output above"), false, "clipped all result must never claim full output above");
		const stored = await callTool("spool-query", { id: res.details.id, limit: 1, offset: 299 });
		assert.deepEqual(numberedLines(textOf(stored)), ["[stdout:300] 300"]);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("capture-truncated default-tail, output_lines: N, and output_lines: 0 results never claim full output in SQLite", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_LINES = "12";
	try {
		const capturedNote = "captured output in SQLite \\(capture was capped during recording\\)";
		const defaultTail = await callTool("spool-execute", { command: "seq 1 100" });
		assert.equal(defaultTail.details.truncated, true);
		assert.match(textOf(defaultTail), new RegExp(`showing last 2 of 12 lines \\(default tail\\); ${capturedNote}`));
		assert.match(textOf(defaultTail), new RegExp(`Hint: captured output in SQLite as ${defaultTail.details.id} \\(capture was capped during recording\\); call spool-query`));
		assert.equal(textOf(defaultTail).includes("full output in SQLite"), false);

		const limited = await callTool("spool-execute", { command: "seq 1 100", output_lines: 3 });
		assert.equal(limited.details.truncated, true);
		assert.match(textOf(limited), new RegExp(`showing last 3 of 12 lines \\(output_lines=3\\); ${capturedNote}`));
		assert.equal(textOf(limited).includes("full output in SQLite"), false);

		const none = await callTool("spool-execute", { command: "seq 1 100", output_lines: 0 });
		assert.equal(none.details.truncated, true);
		assert.match(textOf(none), new RegExp(`showing last 0 of 12 lines \\(output_lines=0\\); ${capturedNote}`));
		assert.equal(textOf(none).includes("full output in SQLite"), false);
	} finally {
		delete process.env.PI_SPOOL_MAX_LINES;
		await fire("session_shutdown");
	}
});

test("pattern limit early-exit discloses matchedApproximate and an approximate remaining lower bound", async () => {
	const seeded = await callTool("spool-execute", {
		command: "i=1; while [ $i -le 4000 ]; do if [ $((i % 4)) -eq 0 ]; then echo needle; else echo filler; fi; i=$((i+1)); done",
		purpose: "early-exit-approx",
		output_lines: 0,
	});
	const id = seeded.details.id;
	const res = await callTool("spool-query", { id, pattern: "needle", limit: 200 });
	assert.equal(res.isError, undefined);
	assert.equal(res.details.matched, 201, "offset + limit + 1 probe match");
	assert.equal(res.details.matchedApproximate, true);
	assert.equal(res.structuredContent.matchedApproximate, true);
	assert.equal(res.details.next_offset, 200);
	assert.equal(res.details.remaining, 1, "lower bound, not the true 800 remaining");
	const text = textOf(res);
	assert.match(text, /; matched count approximate/);
	assert.match(text, /; next: offset=200 \(at least 1 more matched; count approximate\)/);
	assert.doesNotMatch(text, /\(1 more matched\)/);
	assert.equal(text.match(/; matched count approximate/g)?.length, 1, "no duplicate approximate disclosure");
});

test("display-clipped pattern limit with start_line/end_line still discloses earlyExit", async () => {
	const seeded = await callTool("spool-execute", {
		command: "i=1; while [ $i -le 500 ]; do printf 'needle %0100d PADDING_PADDING_PADDING_PADDING\\n' $i; i=$((i+1)); done",
		purpose: "early-exit-display-clip",
		output_lines: 0,
	});
	const id = seeded.details.id;
	const res = await callTool("spool-query", {
		id, pattern: "needle", limit: 200, start_line: 1, end_line: 500,
	});
	assert.equal(res.isError, undefined);
	assert.equal(res.details.matchedApproximate, true);
	assert.equal(res.structuredContent.matchedApproximate, true);
	const header = textOf(res).split("\n").find((l) => l.startsWith("showing ")) ?? "";
	assert.match(header, /display clipped/);
	assert.match(header, /; matched count approximate/);
	assert.equal(header.match(/; matched count approximate/g)?.length, 1);
});

test("matchedApproximate is disclosed in header, details, and structuredContent when a scan is capped", async () => {
	const seeded = await callTool("spool-execute", { command: "printf 'needle\\n'", purpose: "approx-flags" });
	assert.ok(tools.get("spool-query").outputSchema.properties.matchedApproximate);
	assert.ok(tools.get("spool-list").outputSchema.properties.matchedApproximate);
	assert.equal(seeded.details.truncated, false);

	const originalGetLines = dbModule.ToolCallsDB.prototype.getLines;
	dbModule.ToolCallsDB.prototype.getLines = function (id, filter) {
		return { ...originalGetLines.call(this, id, filter), scanCapped: true };
	};
	try {
		const q = await callTool("spool-query", { id: seeded.details.id, pattern: "needle" });
		assert.equal(q.isError, undefined);
		assert.equal(q.details.budgetExceeded, undefined, "scan cap alone must not set budgetExceeded");
		assert.match(textOf(q), /; matched count approximate/);
		assert.equal(q.details.matchedApproximate, true);
		assert.equal(q.structuredContent.matchedApproximate, true);

		const many = await callTool("spool-execute", { command: "seq 1 5", purpose: "approx-paging" });
		const limited = await callTool("spool-query", { id: many.details.id, limit: 1 });
		assert.equal(limited.isError, undefined);
		assert.equal(limited.details.budgetExceeded, undefined);
		assert.match(textOf(limited), /; matched count approximate/);
		assert.match(textOf(limited), /; more lines may remain \(scan capped\/budget exceeded\)/);
		assert.equal(limited.details.matchedApproximate, true);
		assert.equal(limited.structuredContent.matchedApproximate, true);
	} finally {
		dbModule.ToolCallsDB.prototype.getLines = originalGetLines;
	}

	const originalList = dbModule.ToolCallsDB.prototype.listCallsWithMatches;
	dbModule.ToolCallsDB.prototype.listCallsWithMatches = function (opts) {
		return { ...originalList.call(this, opts), scanCapped: true, scannedCalls: 2, scannedLines: 5000 };
	};
	try {
		const l = await callTool("spool-list", { output_pattern: "needle" });
		assert.equal(l.isError, undefined);
		assert.match(textOf(l).split("\n")[0], /; matched count approximate/);
		assert.equal(l.details.matchedApproximate, true);
		assert.equal(l.structuredContent.matchedApproximate, true);
	} finally {
		dbModule.ToolCallsDB.prototype.listCallsWithMatches = originalList;
	}
});

test("spool-query around=<N> implies mode around when mode is omitted", async () => {
	const seeded = await callTool("spool-execute", { command: "seq 1 10", purpose: "around-auto" });
	const auto = await callTool("spool-query", { id: seeded.details.id, pattern: "^5$", around: 1 });
	assert.equal(auto.isError, undefined);
	assert.equal(auto.details.mode, "around");
	assert.deepEqual(numberedLines(textOf(auto)), ["[stdout:4] 4", "[stdout:5] 5", "[stdout:6] 6"]);
	assert.match(textOf(auto), /showing 3 lines \(1 of 1 matched \+ 2 context lines/);

	const conflict = await callTool("spool-query", { id: seeded.details.id, mode: "lines", pattern: "^5$", around: 1 });
	assert.equal(conflict.isError, true);
	assert.match(textOf(conflict), /around is only valid with mode "around"/);
});

test("spool-execute passes Pi Bash settings (shellPath, shellCommandPrefix) into runCommand", async () => {
	const runnerModule = await jiti.import("../runner.ts");
	let captured;
	const jitiCapture = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: runnerModule.formatExpectedEc,
				generateCallId: runnerModule.generateCallId,
				resolveShellConfig: (shellPath, commandPrefix) => {
					captured = { shellPath, commandPrefix };
					return runnerModule.resolveShellConfig(shellPath, commandPrefix);
				},
				runCommand: async (opts) => {
					captured.shellConfig = opts.shellConfig;
					return runnerModule.runCommand(opts);
				},
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
		...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
	});
	const isolated = makePi();
	(await jitiCapture.import("../index.ts")).default(isolated.pi);
	const settingsCtx = makeCtx(isolated.pi, {
		getSettings: () => ({ shellPath: "/bin/bash", shellCommandPrefix: "export PI_SPOOL_SETTINGS_TEST=ok" }),
	});
	try {
		const res = await isolated.tools.get("spool-execute").execute(
			"call-settings", { command: "printf '%s\\n' \"$PI_SPOOL_SETTINGS_TEST\"" }, undefined, () => {}, settingsCtx.ctx,
		);
		assert.equal(res.isError, undefined);
		assert.equal(captured.shellPath, "/bin/bash");
		assert.equal(captured.commandPrefix, "export PI_SPOOL_SETTINGS_TEST=ok");
		assert.equal(captured.shellConfig.shell, "/bin/bash");
		assert.equal(captured.shellConfig.commandPrefix, "export PI_SPOOL_SETTINGS_TEST=ok");
	} finally {
		for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, settingsCtx.ctx);
	}
});

test("spool-query mode count counts matching lines by pattern, stream, and line range without dumping lines", async () => {
	const seeded = await callTool("spool-execute", {
		command: "printf 'ERROR one\\nok\\nERROR two\\n'; printf 'ERROR err\\nok2\\n' >&2",
		purpose: "count-mode-seed",
	});
	const id = seeded.details.id;
	const all = await callTool("spool-query", { id, mode: "count", pattern: "ERROR" });
	assert.equal(all.isError, undefined);
	assert.equal(textOf(all), `id: ${id}  ec: 0 (expected 0)\ncount: 3 matching lines (of 5 stored)`);
	assert.deepEqual(numberedLines(textOf(all)), []);
	assert.equal(textOf(all).includes("Hint:"), false);
	assert.deepEqual(all.structuredContent, {
		id,
		mode: "count",
		matched_line_nos: [],
		shown_line_nos: [],
		matched: 3,
		total: 5,
		truncated: false,
		count: 3,
		exists: true,
	});
	assert.deepEqual(all.details, all.structuredContent);

	const stderrOnly = await callTool("spool-query", { id, mode: "count", pattern: "ERROR", stream: "stderr" });
	assert.equal(stderrOnly.isError, undefined);
	assert.equal(textOf(stderrOnly), `id: ${id}  ec: 0 (expected 0)\ncount: 1 matching lines (of 5 stored)`);
	assert.equal(stderrOnly.structuredContent.count, 1);
	assert.equal(stderrOnly.structuredContent.total, 5);

	const ranged = await callTool("spool-query", {
		id, mode: "count", pattern: "ERROR", stream: "stdout", start_line: 3, end_line: 3,
	});
	assert.equal(ranged.structuredContent.count, 1);
	const noPattern = await callTool("spool-query", { id, mode: "count" });
	assert.equal(noPattern.structuredContent.count, 5);
	const literal = await callTool("spool-query", { id, mode: "count", pattern: "error", regex: false });
	assert.equal(literal.structuredContent.count, 3);
});

test("spool-query mode exists reports true/false with match count and compact text", async () => {
	const seeded = await callTool("spool-execute", {
		command: "printf 'alpha\\nERROR one\\nbeta\\n'",
		purpose: "exists-mode-seed",
	});
	const id = seeded.details.id;
	const yes = await callTool("spool-query", { id, mode: "exists", pattern: "ERROR" });
	assert.equal(yes.isError, undefined);
	assert.equal(textOf(yes), `id: ${id}  ec: 0 (expected 0)\nexists: true (1 matching lines)`);
	assert.deepEqual(yes.structuredContent, {
		id,
		mode: "exists",
		matched_line_nos: [],
		shown_line_nos: [],
		matched: 1,
		total: 3,
		truncated: false,
		count: 1,
		exists: true,
	});
	assert.deepEqual(yes.details, yes.structuredContent);

	const no = await callTool("spool-query", { id, mode: "exists", pattern: "NEVER_PRESENT" });
	assert.equal(no.isError, undefined);
	assert.equal(textOf(no), `id: ${id}  ec: 0 (expected 0)\nexists: false (0 matching lines)`);
	assert.deepEqual(no.structuredContent, {
		id,
		mode: "exists",
		matched_line_nos: [],
		shown_line_nos: [],
		matched: 0,
		total: 3,
		truncated: false,
		count: 0,
		exists: false,
	});
	assert.deepEqual(numberedLines(textOf(no)), []);
});

test("count/exists disclose matchedApproximate under a scan cap and degradation flags", async () => {
	const seeded = await callTool("spool-execute", { command: "printf 'needle\\n'", purpose: "count-approx" });
	const id = seeded.details.id;
	const originalGetLines = dbModule.ToolCallsDB.prototype.getLines;
	dbModule.ToolCallsDB.prototype.getLines = function (callId, filter) {
		return { ...originalGetLines.call(this, callId, filter), scanCapped: true };
	};
	try {
		for (const mode of ["count", "exists"]) {
			const res = await callTool("spool-query", { id, mode, pattern: "needle" });
			assert.equal(res.isError, undefined);
			assert.match(textOf(res), /; matched count approximate/);
			assert.equal(res.details.budgetExceeded, undefined);
			assert.equal(res.details.matchedApproximate, true);
			assert.equal(res.structuredContent.matchedApproximate, true);
			assert.equal(res.structuredContent.count, 1);
			assert.equal(res.structuredContent.exists, true);
		}
	} finally {
		dbModule.ToolCallsDB.prototype.getLines = originalGetLines;
	}

	dbModule.ToolCallsDB.prototype.getLines = function (callId, filter) {
		return { ...originalGetLines.call(this, callId, filter), budgetExceeded: true };
	};
	try {
		const res = await callTool("spool-query", { id, mode: "count", pattern: "needle" });
		assert.equal(res.isError, undefined);
		assert.match(textOf(res), /; matched count approximate/);
		assert.match(textOf(res), /; regex budget exceeded — partial results/);
		assert.equal(res.details.budgetExceeded, true);
		assert.equal(res.structuredContent.budgetExceeded, true);
		assert.equal(res.structuredContent.matchedApproximate, true);
	} finally {
		dbModule.ToolCallsDB.prototype.getLines = originalGetLines;
	}
});

test("count/exists reject limit, offset, around, and question with clear errors", async () => {
	const seeded = await callTool("spool-execute", { command: "printf 'alpha\\nbeta\\n'", purpose: "count-conflicts" });
	const id = seeded.details.id;
	for (const mode of ["count", "exists"]) {
		for (const [key, value] of [["limit", 1], ["offset", 1], ["around", 1], ["question", "How many?"]]) {
			const res = await callTool("spool-query", { id, mode, [key]: value });
			assert.equal(res.isError, true, `${mode} should reject ${key}`);
			assert.match(textOf(res), new RegExp(`${mode} mode does not support ${key}`));
			assert.match(textOf(res), /stream, pattern, regex, start_line, or end_line/);
		}
		const ok = await callTool("spool-query", {
			id, mode, pattern: "beta", regex: false, stream: "stdout", start_line: 2, end_line: 2,
		});
		assert.equal(ok.isError, undefined);
		assert.equal(ok.structuredContent.count, 1);
	}
	const badRange = await callTool("spool-query", { id, mode: "count", start_line: 3, end_line: 1 });
	assert.equal(badRange.isError, true);
	assert.match(textOf(badRange), /start_line must be <= end_line/);
});

test("count/exists declare schema fields and keep large outputs compact within the context cap", async () => {
	const schema = tools.get("spool-query").outputSchema;
	for (const key of ["count", "exists"]) {
		assert.ok(schema.properties[key], `outputSchema should declare ${key}`);
		assert.equal(schema.required.includes(key), false);
	}
	assert.equal(schema.properties.count.type, "integer");
	assert.equal(schema.properties.exists.type, "boolean");

	const seeded = await callTool("spool-execute", {
		command: "for i in $(seq 1 600); do printf 'LINE_%03d needle\\n' \"$i\"; done",
		purpose: "count-compact",
	});
	const id = seeded.details.id;
	const res = await callTool("spool-query", { id, mode: "count", pattern: "needle" });
	assert.equal(res.isError, undefined);
	assert.equal(res.structuredContent.count, 600);
	assert.equal(res.structuredContent.matched, 600);
	assert.equal(res.structuredContent.total, 600);
	assert.equal(res.structuredContent.exists, true);
	for (const [key, value] of Object.entries(res.structuredContent)) {
		assert.ok(schema.properties[key], `structuredContent.${key} should be declared in outputSchema`);
		const expectedType = Array.isArray(value) ? "array" : typeof value === "number" ? "integer" : typeof value;
		assert.equal(expectedType, schema.properties[key].type);
	}
	const text = textOf(res);
	assert.equal(text, `id: ${id}  ec: 0 (expected 0)\ncount: 600 matching lines (of 600 stored)`);
	assert.ok(text.length < 200, "count text should stay compact");
	assert.deepEqual(numberedLines(text), []);
	assert.equal(text.includes("LINE_"), false);

	const linesMode = await callTool("spool-query", { id, mode: "lines", limit: 2 });
	assert.equal("count" in linesMode.structuredContent, false);
	assert.equal("exists" in linesMode.structuredContent, false);

	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		const tight = await callTool("spool-query", { id, mode: "exists", pattern: "needle" });
		assert.ok(textOf(tight).length <= 2048);
		assert.match(textOf(tight), /exists: true \(600 matching lines\)/);
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
	}
});

test("session_shutdown defers closing the DB until an in-flight spool-execute drains", async () => {
	const runnerModule = await jiti.import("../runner.ts");
	const jitiDelayed = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: runnerModule.formatExpectedEc,
				generateCallId: runnerModule.generateCallId,
				resolveShellConfig: runnerModule.resolveShellConfig,
				runCommand: async (opts) => {
					await new Promise((resolve) => setTimeout(resolve, 120));
					return runnerModule.runCommand(opts);
				},
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
		...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
	});
	const isolatedExtension = (await jitiDelayed.import("../index.ts")).default;
	const isolated = makePi();
	isolatedExtension(isolated.pi);
	const isolatedCtx = makeCtx(isolated.pi).ctx;
	const pending = isolated.tools.get("spool-execute").execute(
		"call-shutdown-inflight",
		{ command: "printf 'no-db-error\\n'", output_lines: "all" },
		undefined,
		() => {},
		isolatedCtx,
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, isolatedCtx);
	const result = await pending;
	assert.equal(result.isError, undefined);
	assert.match(textOf(result), /no-db-error/);
	assert.doesNotMatch(textOf(result), /database is not open/);
	// Once drained, the deferred close has released the handle.
	for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, isolatedCtx);
});

test("spool-list trims output_pattern once for both blank check and search", async () => {
	const seeded = await callTool("spool-execute", { command: "printf 'needle line\\n'", purpose: "list-trim-pattern" });
	const id = seeded.details.id;
	const trimmed = await callTool("spool-list", { output_pattern: "  needle  " });
	assert.equal(trimmed.isError, undefined);
	assert.match(textOf(trimmed), new RegExp(`${id} .*\\| match \\[stdout:1\\] needle line`));
	const blank = await callTool("spool-list", { output_pattern: "   " });
	assert.equal(blank.isError, undefined);
	assert.equal(blank.details.regexFallback, undefined);
	assert.equal(blank.structuredContent.rows[0].snippet, undefined);
});

test("spool-query count/exists modes use count_only without hydrating lines", async () => {
	const seeded = await callTool("spool-execute", { command: "printf 'a\\nb\\nc\\n'", purpose: "count-only-mode" });
	const id = seeded.details.id;
	const original = dbModule.ToolCallsDB.prototype.getLines;
	const filters = [];
	dbModule.ToolCallsDB.prototype.getLines = function (callId, filter) {
		filters.push(filter);
		return original.call(this, callId, filter);
	};
	try {
		const count = await callTool("spool-query", { id, mode: "count", pattern: "b" });
		assert.equal(count.details.count, 1);
		const exists = await callTool("spool-query", { id, mode: "exists" });
		assert.equal(exists.details.exists, true);
		assert.equal(filters.length, 2);
		assert.equal(filters.every((f) => f?.count_only === true), true);
	} finally {
		dbModule.ToolCallsDB.prototype.getLines = original;
	}
});

test("session_shutdown defers DB close until spool-query LLM and spool-investigate drain", async () => {
	const run = await callTool("spool-execute", { command: "printf 'drain line\\n'", output_lines: 0 });
	const id = run.details.id;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const queryCtx = makeCtx(env.pi, {
		modelRegistry: {
			find: () => undefined,
			complete: async () => {
				await gate;
				return {
					content: [{ type: "text", text: "query answer" }],
					usage: { input: 1, output: 1 },
					provider: "local",
					model: "active-model",
					stopReason: "stop",
				};
			},
			streamSimple: () => ({
				async result() {
					await gate;
					return {
						role: "assistant",
						api: "openai-completions",
						provider: "local",
						model: "active-model",
						content: [{ type: "text", text: "investigate answer" }],
						usage: { input: 1, output: 1 },
						stopReason: "stop",
						timestamp: Date.now(),
					};
				},
			}),
		},
	});
	const pendingQuery = tools.get("spool-query").execute(
		"call-shutdown-query", { id, question: "What?" }, undefined, () => {}, queryCtx.ctx,
	);
	const pendingInvestigate = tools.get("spool-investigate").execute(
		"call-shutdown-inv", { id, question: "What?" }, undefined, () => {}, queryCtx.ctx,
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, queryCtx.ctx);
	const during = await tools.get("spool-list").execute(
		"call-shutdown-during", {}, undefined, () => {}, queryCtx.ctx,
	);
	assert.equal(during.isError, true);
	assert.match(textOf(during), /pi-spool is shutting down/);
	assert.doesNotMatch(textOf(during), /SPOOL STORAGE ERROR/);
	release();
	const [queryResult, invResult] = await Promise.all([pendingQuery, pendingInvestigate]);
	assert.equal(queryResult.isError, undefined);
	assert.match(textOf(queryResult), /query answer/);
	assert.equal(invResult.isError, undefined);
	assert.match(textOf(invResult), /investigate answer/);
	const doctorCtx = makeCtx(env.pi);
	await commands.get("spool").handler("doctor", doctorCtx.ctx);
	assert.equal(
		doctorCtx.notifications.some((n) =>
			n.message.includes("database is not open") || n.message.includes("pi-spool is shutting down")),
		false,
		"shutdown lifecycle must not pollute the doctor ring",
	);
});

test("session_start during shutdown drain defers tool setup without a false storage STOP", async () => {
	const run = await callTool("spool-execute", { command: "printf 'start drain\\n'", output_lines: 0 });
	const id = run.details.id;
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const startCtx = makeCtx(env.pi, {
		modelRegistry: {
			find: () => undefined,
			complete: async () => {
				await gate;
				return {
					content: [{ type: "text", text: "answer" }],
					usage: { input: 1, output: 1 },
					provider: "local",
					model: "active-model",
					stopReason: "stop",
				};
			},
		},
	});
	const pending = tools.get("spool-query").execute(
		"call-start-drain", { id, question: "What?" }, undefined, () => {}, startCtx.ctx,
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, startCtx.ctx);
	env.pi.setActiveTools(["bash", "read", "edit", "write"]);
	for (const handler of handlers.get("session_start") ?? []) await handler({}, startCtx.ctx);
	assert.equal(startCtx.notifications.length, 0, "no false STOP banner during drain");
	release();
	assert.equal((await pending).isError, undefined);
	const active = env.getActiveTools();
	assert.equal(active.includes("bash"), false, "deferred session_start applied the tool swap");
	assert.equal(active.includes("spool-execute"), true);
});
