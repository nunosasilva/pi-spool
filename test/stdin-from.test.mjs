import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const tempBase = existsSync("/tmp/opencode") ? "/tmp/opencode" : homedir();
const dir = mkdtempSync(join(tempBase, "pi-spool-stdin-"));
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
	Integer: (options) => ({ type: "integer", ...options }),
	Boolean: (options) => ({ type: "boolean", ...options }),
	Optional: (schema) => schema,
	Union: (anyOf) => ({ anyOf }),
	Literal: (constValue) => ({ type: "literal", const: constValue }),
	Array: (items) => ({ type: "array", items }),
};

const { createJiti } = require(jitiPath);
const jitiOptions = {
	interopDefault: true,
	virtualModules: {
		"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
		...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
	},
	...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
};
const jiti = createJiti(import.meta.url, jitiOptions);

const extension = (await jiti.import("../index.ts")).default;
const { ToolCallsDB } = await jiti.import("../db.ts");
const { generateCallId, runCommand } = await jiti.import("../runner.ts");

function makePi() {
	const tools = new Map();
	const handlers = new Map();
	return {
		pi: {
			registerTool: (def) => tools.set(def.name, def),
			registerCommand: () => {},
			on: (event, handler) => {
				if (!handlers.has(event)) handlers.set(event, []);
				handlers.get(event).push(handler);
			},
			getActiveTools: () => [],
			setActiveTools: () => {},
			appendUsage: () => {},
		},
		tools,
		handlers,
	};
}

function makeCtx(env, overrides = {}) {
	return {
		cwd: dir,
		ui: { notify: () => {} },
		sessionManager: { getSessionId: () => "stdin-session-A" },
		...overrides,
	};
}

const env = makePi();
extension(env.pi);
const { tools, handlers } = env;
const ctx = makeCtx(env);

function callTool(name, params, toolCtx = ctx) {
	return tools.get(name).execute(`call-${name}`, params, undefined, () => {}, toolCtx);
}

function textOf(result) {
	return result.content.map((part) => part.text).join("\n");
}

function numberedLines(text) {
	return text.split("\n").filter((line) => /^\[(stdout|stderr):\d+\] /.test(line));
}

process.on("exit", () => {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup.
	}
});

test("spool-execute declares stdin_from and stdin_stream parameters", () => {
	const props = tools.get("spool-execute").parameters.properties;
	assert.equal(props.stdin_from.type, "string");
	assert.match(props.stdin_from.description, /Call ID\/unique prefix \(or 'last'\)/);
	const streamTypes = props.stdin_stream.anyOf.map((entry) => entry.const);
	assert.deepEqual(streamTypes, ["stdout", "stderr", "both"]);
	assert.match(props.stdin_stream.description, /default stdout/);
});

test("stdin_from pipes stored stdout into a real grep/sort/uniq/wc pipeline without rerunning the source", async () => {
	const source = await callTool("spool-execute", {
		command: "printf 'alpha.ts\\nbeta.js\\nalpha.ts\\ngamma.ts\\n'",
		purpose: "stdin-source-files",
		output_lines: 0,
	});
	assert.equal(source.isError, undefined);
	const id = source.details.id;

	const pipeline = await callTool("spool-execute", {
		command: "grep '\\.ts$' | sort | uniq -c | awk '{print $1, $2}'",
		stdin_from: id,
	});
	assert.equal(pipeline.isError, undefined);
	assert.notEqual(pipeline.details.id, id);
	assert.equal(pipeline.details.stdinFrom, id);
	assert.equal(pipeline.details.stdinStream, "stdout");
	assert.equal(pipeline.details.actualEc, 0);
	assert.match(textOf(pipeline), /\[stdout:1\] 2 alpha\.ts/);
	assert.match(textOf(pipeline), /\[stdout:2\] 1 gamma\.ts/);
	assert.match(textOf(pipeline), /Note: stdin reconstructed from sanitized stored lines/);
	const storedPurpose = new ToolCallsDB(dbPath).getCall(pipeline.details.id)?.purpose;
	assert.match(storedPurpose, new RegExp(`stdin from ${id}`));

	// Unique prefix resolves to the same full source ID.
	const byPrefix = await callTool("spool-execute", {
		command: "wc -l",
		stdin_from: id.slice(0, 25),
		output_lines: "all",
	});
	assert.equal(byPrefix.isError, undefined);
	assert.equal(byPrefix.details.stdinFrom, id);
	assert.match(textOf(byPrefix), /4/);
});

test("stdin_from runs a real grep/sort/uniq/wc pipeline over seq 1 100 stored output", async () => {
	const source = await callTool("spool-execute", {
		command: "seq 1 100",
		purpose: "stdin-seq-100",
		output_lines: 0,
	});
	const res = await callTool("spool-execute", {
		command: "grep -E '^[0-9]+$' | sort | uniq | wc -l",
		stdin_from: source.details.id,
	});
	assert.equal(res.isError, undefined);
	assert.equal(res.details.actualEc, 0);
	assert.match(textOf(res), /\[stdout:1\] 100/);
	assert.equal(res.details.stdinFrom, source.details.id);
});

test("stdin_from: 'last' uses the latest completed call in the current session only", async () => {
	const seed = await callTool("spool-execute", {
		command: "printf 'one\\ntwo\\nthree\\n'",
		purpose: "stdin-last-seed",
		output_lines: 0,
	});
	const otherSession = makeCtx(env, { sessionManager: { getSessionId: () => "stdin-session-B" } });
	await callTool("spool-execute", { command: "printf 'OTHER\\n'", output_lines: 0 }, otherSession);

	const piped = await callTool("spool-execute", {
		command: "grep two",
		stdin_from: "last",
	});
	assert.equal(piped.isError, undefined);
	assert.equal(piped.details.stdinFrom, seed.details.id);
	assert.match(textOf(piped), /\[stdout:1\] two/);
	assert.doesNotMatch(textOf(piped), /OTHER/);

	// An empty session has no "last" call.
	const emptySession = makeCtx(env, { sessionManager: { getSessionId: () => "stdin-session-empty" } });
	const missing = await callTool("spool-execute", { command: "cat", stdin_from: "last" }, emptySession);
	assert.equal(missing.isError, true);
	assert.match(textOf(missing), /stdin_from: 'last' has no completed call/);
	assert.equal(missing.details.reason, "no_completed_calls");
});

test("stdin_stream selects stdout (default), stderr, and both in arrival order", async () => {
	const source = await callTool("spool-execute", {
		command: "printf 'OUT1\\nOUT2\\n'; printf 'ERR1\\n' >&2",
		purpose: "stdin-streams-seed",
		output_lines: 0,
	});
	const id = source.details.id;

	const out = await callTool("spool-execute", { command: "cat", stdin_from: id, output_lines: "all" });
	assert.match(textOf(out), /\[stdout:1\] OUT1/);
	assert.match(textOf(out), /\[stdout:2\] OUT2/);
	assert.doesNotMatch(textOf(out), /ERR1/);
	assert.equal(out.details.stdinStream, "stdout");

	const err = await callTool("spool-execute", {
		command: "cat",
		stdin_from: id,
		stdin_stream: "stderr",
		output_lines: "all",
	});
	assert.match(textOf(err), /\[stdout:1\] ERR1/);
	assert.doesNotMatch(textOf(err), /OUT1/);
	assert.equal(err.details.stdinStream, "stderr");

	const both = await callTool("spool-execute", {
		command: "cat -n",
		stdin_from: id,
		stdin_stream: "both",
		output_lines: "all",
	});
	assert.equal(both.details.stdinStream, "both");
	const body = numberedLines(textOf(both)).map((line) => line.replace(/^\[stdout:\d+\] /, ""));
	assert.match(body.join("\n"), /OUT1[\s\S]*OUT2[\s\S]*ERR1|OUT1[\s\S]*ERR1[\s\S]*OUT2/);
});

test("stdin_from rejects unknown, blank, and ambiguous IDs with structured errors and creates no call", async () => {
	const db = new ToolCallsDB(dbPath);
	const before = db.stats().calls;

	const unknown = await callTool("spool-execute", { command: "cat", stdin_from: "20260101_000000_000_deadbeef" });
	assert.equal(unknown.isError, true);
	assert.match(textOf(unknown), /stdin_from call not found/);
	assert.equal(unknown.details.reason, "not_found");

	const blank = await callTool("spool-execute", { command: "cat", stdin_from: "   " });
	assert.equal(blank.isError, true);
	assert.match(textOf(blank), /stdin_from failed: Invalid call ID/);
	assert.equal(blank.details.reason, "invalid_id");

	// Derive a prefix shared by at least two stored calls instead of hardcoding a year.
	const byYear = new Map();
	let ambiguousPrefix;
	for (const call of db.listCalls({})) {
		const prefix = call.id.slice(0, 4);
		const count = (byYear.get(prefix) ?? 0) + 1;
		byYear.set(prefix, count);
		if (count >= 2) {
			ambiguousPrefix = prefix;
			break;
		}
	}
	assert.ok(ambiguousPrefix, "expected at least two stored calls sharing a year prefix");
	const ambiguous = await callTool("spool-execute", { command: "cat", stdin_from: ambiguousPrefix });
	assert.equal(ambiguous.isError, true);
	assert.match(textOf(ambiguous), /Ambiguous call ID prefix/);
	assert.equal(ambiguous.details.reason, "ambiguous");

	assert.equal(db.stats().calls, before);
});

test("stdin_from caps input at 5 MiB with UTF-8-safe clipping and truthful disclosure", async () => {
	const db = new ToolCallsDB(dbPath);
	const sourceId = generateCallId();
	db.createCall({
		id: sourceId,
		pi_session_id: "stdin-session-A",
		cwd: dir,
		command: "seed-large-stdin",
		expected_ec: 0,
		purpose: "stdin-5mib-seed",
		started_at: new Date().toISOString(),
	});
	// 6000 lines x 1000 bytes = 6,000,000 bytes (> 5 MiB), no multibyte split inside a line.
	const line = "a".repeat(1000);
	for (let batch = 0; batch < 6; batch++) {
		db.appendLines(
			sourceId,
			Array.from({ length: 1000 }, (_, i) => ({
				seq: batch * 1000 + i + 1,
				stream: "stdout",
				line_no: batch * 1000 + i + 1,
				text: line,
			})),
		);
	}
	db.finishCall(sourceId, {
		actual_ec: 0,
		ended_at: new Date().toISOString(),
		duration_ms: 1,
		stdout_lines: 6000,
		stderr_lines: 0,
		stdout_bytes: 6_006_000,
		stderr_bytes: 0,
		truncated: 0,
		killed: 0,
		timed_out: 0,
		expected_ec_matched: 1,
	});

	const res = await callTool("spool-execute", { command: "wc -c", stdin_from: sourceId, output_lines: "all" });
	assert.equal(res.isError, undefined);
	assert.equal(res.details.stdinTruncated, true);
	assert.match(textOf(res), /Note: stdin input capped at 5 MiB; remaining lines omitted\./);
	assert.match(textOf(res), new RegExp(`\\[stdout:1\\] ${5 * 1024 * 1024}\\b`));
});

test("stdin_from discloses when the source call's capture was capped", async () => {
	const db = new ToolCallsDB(dbPath);
	const sourceId = generateCallId();
	db.createCall({
		id: sourceId,
		pi_session_id: "stdin-session-A",
		cwd: dir,
		command: "seed-capped-stdin",
		expected_ec: 0,
		purpose: "stdin-capped-source-seed",
		started_at: new Date().toISOString(),
	});
	db.appendLines(sourceId, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "first" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "second" },
	]);
	db.finishCall(sourceId, {
		actual_ec: 0,
		ended_at: new Date().toISOString(),
		duration_ms: 1,
		stdout_lines: 2,
		stderr_lines: 0,
		stdout_bytes: 13,
		stderr_bytes: 0,
		truncated: 1,
		killed: 0,
		timed_out: 0,
		expected_ec_matched: 1,
	});

	const res = await callTool("spool-execute", { command: "cat", stdin_from: sourceId, output_lines: "all" });
	assert.equal(res.isError, undefined);
	assert.equal(res.details.stdinSourceTruncated, true);
	assert.match(textOf(res), /Note: stdin source capture was capped; input may be incomplete\./);
	assert.match(textOf(res), /\[stdout:1\] first/);
	assert.match(textOf(res), /\[stdout:2\] second/);
});

test("stdin_from handles EPIPE when the command closes stdin early (head -1)", async () => {
	const source = await callTool("spool-execute", {
		command: "seq 1 200000",
		purpose: "stdin-epipe-seed",
		output_lines: 0,
	});
	const res = await callTool("spool-execute", {
		command: "head -1",
		stdin_from: source.details.id,
	});
	assert.equal(res.isError, undefined);
	assert.equal(res.details.actualEc, 0);
	assert.match(textOf(res), /\[stdout:1\] 1/);
});

test("runCommand stdinText writes UTF-8 to stdin, handles EPIPE, and rejects stdin commandTransport", async () => {
	const db = new ToolCallsDB(dbPath);
	const opts = {
		db,
		cwd: dir,
		piSessionId: "stdin-session-A",
		expectedEc: 0,
		purpose: "runner-stdin",
		timeoutMs: 30_000,
		maxBytesPerStream: 5 * 1024 * 1024,
		maxLinesPerStream: 50_000,
	};

	const id = generateCallId();
	const ok = await runCommand({
		...opts,
		id,
		command: 'grep "café" | wc -l',
		stdinText: "alpha\ncafé\nbeta\n",
	});
	assert.equal(ok.actualEc, 0);
	assert.deepEqual(db.getLines(id).lines.map((l) => l.text), ["1"]);

	// Fast-exiting command closes stdin early; EPIPE must not produce unhandled errors.
	const epipeId = generateCallId();
	const line = "x".repeat(100);
	const epipe = await runCommand({
		...opts,
		id: epipeId,
		command: "head -1",
		// Many lines so the child can exit and close stdin while data is still being written.
		stdinText: Array.from({ length: 20_000 }, () => line).join("\n") + "\n",
	});
	assert.equal(epipe.actualEc, 0);
	assert.deepEqual(db.getLines(epipeId).lines.map((l) => l.text), [line]);

	await assert.rejects(
		runCommand({
			...opts,
			id: generateCallId(),
			command: "cat",
			stdinText: "hi",
			shellConfig: { shell: "/bin/bash", args: ["-s"], commandTransport: "stdin" },
		}),
		/stdinText cannot be combined with stdin commandTransport/,
	);
});

test("spool-execute surfaces the stdin commandTransport conflict as a structured error", async () => {
	const isolatedJiti = createJiti(import.meta.url, {
		...jitiOptions,
		moduleCache: false,
		fsCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": { getAgentDir: () => join(dir, "agent") },
			"./runner.ts": {
				formatExpectedEc: (await jiti.import("../runner.ts")).formatExpectedEc,
				generateCallId,
				resolveShellConfig: () => ({ shell: "/bin/bash", args: ["-s"], commandTransport: "stdin" }),
				runCommand,
			},
			...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
		},
	});
	const isolated = makePi();
	(await isolatedJiti.import("../index.ts")).default(isolated.pi);
	const seed = await isolated.tools.get("spool-execute").execute(
		"call-seed",
		{ command: "printf 'hello\\n'", output_lines: 0 },
		undefined,
		() => {},
		ctx,
	);
	const res = await isolated.tools.get("spool-execute").execute(
		"call-conflict",
		{ command: "cat", stdin_from: seed.details.id },
		undefined,
		() => {},
		ctx,
	);
	assert.equal(res.isError, true);
	assert.match(textOf(res), /stdinText cannot be combined with stdin commandTransport/);
	for (const handler of isolated.handlers.get("session_shutdown") ?? []) await handler({}, ctx);
});

test("stdin_from feeds sanitized stored lines (ANSI stripped, NUL escaped)", async () => {
	const source = await callTool("spool-execute", {
		command: "printf 'before\\033[31mred\\033[0m\\n'; printf 'nul\\0byte\\n'",
		purpose: "stdin-sanitized-seed",
		output_lines: 0,
	});
	const res = await callTool("spool-execute", {
		command: "cat -A",
		stdin_from: source.details.id,
		output_lines: "all",
	});
	assert.equal(res.isError, undefined);
	const body = numberedLines(textOf(res)).join("\n");
	assert.match(body, /beforered\$/);
	assert.match(body, /nul\\0byte\$/);
	assert.doesNotMatch(body, /\x1b/);
});

test("stdin_from 'last' ignores newer in-flight or stale incomplete calls", async () => {
	const fireShutdown = async () => {
		for (const handler of handlers.get("session_shutdown") ?? []) await handler({}, ctx);
	};
	await fireShutdown();
	const seed = await callTool("spool-execute", { command: "printf 'completed\\n'", purpose: "last-seed" });
	const sourceId = seed.details.id;
	// Insert a newer incomplete row in the same session (simulating a concurrent/killed run).
	const db = new ToolCallsDB(dbPath);
	db.createCall({
		id: "20261230_999999_999_inflight1",
		pi_session_id: "stdin-session-A",
		cwd: dir,
		command: "sleep 60",
		expected_ec: 0,
		purpose: "in-flight",
		started_at: "2026-12-30T23:59:59.999Z",
	});
	db.close();
	try {
		const res = await callTool("spool-execute", { command: "cat", stdin_from: "last", output_lines: "all" });
		assert.equal(res.isError, undefined);
		assert.equal(res.details.stdinFrom, sourceId);
		assert.match(textOf(res), /\[stdout:1\] completed/);
	} finally {
		await fireShutdown();
	}
});
