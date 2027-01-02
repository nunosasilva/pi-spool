import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { config as configMod, db as dbMod, findJiti, runner as runnerMod, tempDir, cleanupDir } from "./harness.mjs";

const { createJiti } = createRequire(import.meta.url)(findJiti());
const safeRegexMod = await createJiti(import.meta.url, { interopDefault: true }).import("../safe-regex.ts");
const { compileSafeRegex, isNativeSafeRegex, requiredLiteral, requiredLiterals } = safeRegexMod;
const sharedMod = await createJiti(import.meta.url, { interopDefault: true }).import("../shared.ts");
const { isStorageError, storageErrorMessage } = sharedMod;

const { loadConfig } = configMod;
const { ToolCallsDB, formatRangeSummary, encodeExpectedEcSpec, expectedEcFromSpec } = dbMod;
const { generateCallId, runCommand, matchesExpectedEc, formatExpectedEc, resolveShellConfig } = runnerMod;

function withTemp(t, prefix = "pi-spool-") {
	const dir = tempDir(prefix);
	t.after(() => cleanupDir(dir));
	return dir;
}

function newDB(t) {
	const dir = withTemp(t);
	const database = new ToolCallsDB(join(dir, "nested", "calls.sqlite"));
	t.after(() => database.close());
	return { database, dir };
}

function runOpts(database, cwd, overrides = {}) {
	return {
		db: database,
		id: generateCallId(),
		command: "true",
		cwd,
		piSessionId: "session-1",
		expectedEc: 0,
		purpose: "test command",
		timeoutMs: 10000,
		maxBytesPerStream: 1024 * 1024,
		maxLinesPerStream: 10000,
		...overrides,
	};
}

function callRec(id, overrides = {}) {
	return {
		id,
		pi_session_id: "session-1",
		cwd: "/tmp",
		command: "echo hi",
		expected_ec: 0,
		expected_ec_spec: null,
		purpose: "example",
		started_at: "2026-01-10T10:00:00.000Z",
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// config.ts
// ---------------------------------------------------------------------------

test("config: defaults with isolated agentDir and cwd", () => {
	const agentDir = join(tempDir("cfg-defaults-"), "agent");
	const cwd = tempDir("cfg-cwd-");
	try {
		const cfg = loadConfig({ agentDir, cwd, env: {} });
		assert.equal(cfg.dbPath, join(agentDir, "pi-spool", "calls.sqlite"));
		assert.equal(cfg.timeoutMs, 120000);
		assert.equal(cfg.maxBytesPerStream, 5 * 1024 * 1024);
		assert.equal(cfg.maxLinesPerStream, 50000);
		assert.equal(cfg.previewLines, 5);
		assert.equal(cfg.inlineLineThreshold, 1000);
		assert.equal(cfg.inlineByteThreshold, 8192);
		assert.equal(cfg.maxContextChars, 10 * 1024);
		assert.equal(cfg.maxQueryLines, 200);
		assert.equal(cfg.llmInputLines, 160);
		assert.equal(cfg.llmInputChars, 16000);
		assert.equal(cfg.ephemeralModel, undefined);
		assert.deepEqual(cfg.ephemeralHeader, { "x-session-ephemeral": "1" });
		assert.equal(cfg.ephemeralMaxTokens, 2048);
		assert.equal(cfg.deleteEnabled, true);
		assert.equal(cfg.replaceBash, true);
	} finally {
		cleanupDir(agentDir);
		cleanupDir(cwd);
	}
});

test("config: global < project < env precedence and value parsing", (t) => {
	const dir = withTemp(t);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "pi-spool.json"),
		JSON.stringify({ timeoutMs: 1000, previewLines: 9, maxContextChars: 6000, ephemeralModel: "global/model" }),
	);
	writeFileSync(
		join(cwd, ".pi", "pi-spool.json"),
		JSON.stringify({ timeoutMs: 2000, deleteEnabled: false, dbPath: join(dir, "project.sqlite") }),
	);

	const fromFiles = loadConfig({ agentDir, cwd, env: {} });
	assert.equal(fromFiles.timeoutMs, 2000);
	assert.equal(fromFiles.previewLines, 9);
	assert.equal(fromFiles.maxContextChars, 6000);
	assert.equal(fromFiles.ephemeralModel, "global/model");
	assert.equal(fromFiles.deleteEnabled, false);
	assert.equal(fromFiles.dbPath, join(dir, "project.sqlite"));

	const fromEnv = loadConfig({ agentDir, cwd, env: {
		PI_SPOOL_DB_PATH: join(dir, "env.sqlite"),
		PI_SPOOL_TIMEOUT_MS: "4500",
		PI_SPOOL_MAX_BYTES: "1234",
		PI_SPOOL_MAX_LINES: "77",
		PI_SPOOL_MAX_CONTEXT_CHARS: "4096",
		PI_SPOOL_MODEL: "env/model",
		PI_SPOOL_EPHEMERAL_HEADER: '{"x-session-ephemeral":"1","x-local":"yes"}',
		PI_SPOOL_DELETE_ENABLED: "true",
		PI_SPOOL_REPLACE_BASH: "0",
	} });
	assert.equal(fromEnv.dbPath, join(dir, "env.sqlite"));
	assert.equal(fromEnv.timeoutMs, 4500);
	assert.equal(fromEnv.maxBytesPerStream, 1234);
	assert.equal(fromEnv.maxLinesPerStream, 77);
	assert.equal(fromEnv.maxContextChars, 4096);
	assert.equal(fromEnv.ephemeralModel, "env/model");
	assert.deepEqual(fromEnv.ephemeralHeader, { "x-session-ephemeral": "1", "x-local": "yes" });
	assert.equal(fromEnv.deleteEnabled, true);
	assert.equal(fromEnv.replaceBash, false);
});

test("config: ephemeral context fractions parse from env/file and respect hard caps", (t) => {
	const dir = withTemp(t);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "pi-spool.json"),
		JSON.stringify({ ephemeralInputFraction: 0.35, ephemeralOutputFraction: 0.2, ephemeralCharsPerToken: 4 }),
	);
	const fromFile = loadConfig({ agentDir, cwd, env: {} });
	assert.equal(fromFile.ephemeralInputFraction, 0.35);
	assert.equal(fromFile.ephemeralOutputFraction, 0.2);
	assert.equal(fromFile.ephemeralCharsPerToken, 4);
	const fromEnv = loadConfig({ agentDir, cwd, env: {
		PI_SPOOL_EPHEMERAL_INPUT_FRACTION: "0.9",
		PI_SPOOL_EPHEMERAL_OUTPUT_FRACTION: "0.75",
		PI_SPOOL_EPHEMERAL_CHARS_PER_TOKEN: "2",
	} });
	assert.equal(fromEnv.ephemeralInputFraction, 0.5, "input fraction hard-capped at 50%");
	assert.equal(fromEnv.ephemeralOutputFraction, 0.5, "output fraction hard-capped at 50%");
	assert.equal(fromEnv.ephemeralCharsPerToken, 2);
});

test("config: malformed JSON, unknown keys, and bad env values are ignored", (t) => {
	const dir = withTemp(t);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(agentDir, "pi-spool.json"), "{not json");
	writeFileSync(
		join(cwd, ".pi", "pi-spool.json"),
		JSON.stringify({ timeoutMs: 3333, unknownKey: "ignored", replaceBash: "false" }),
	);
	const cfg = loadConfig({
		agentDir,
		cwd,
		env: {
			PI_SPOOL_TIMEOUT_MS: "not-a-number",
			PI_SPOOL_MAX_BYTES: "-5",
			PI_SPOOL_DELETE_ENABLED: "maybe",
			PI_SPOOL_EPHEMERAL_HEADER: "{broken",
		},
	});
	assert.equal(cfg.timeoutMs, 3333);
	assert.equal(cfg.maxBytesPerStream, 5 * 1024 * 1024);
	assert.equal(cfg.deleteEnabled, true);
	assert.equal(cfg.replaceBash, false);
	assert.deepEqual(cfg.ephemeralHeader, { "x-session-ephemeral": "1" });
	assert.equal("unknownKey" in cfg, false);
});

test("config: non-positive timeoutMs is invalid and falls back to the default", (t) => {
	const dir = withTemp(t);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });

	assert.equal(loadConfig({ agentDir, cwd, env: { PI_SPOOL_TIMEOUT_MS: "0" } }).timeoutMs, 120000);
	assert.equal(loadConfig({ agentDir, cwd, env: { PI_SPOOL_TIMEOUT_MS: "-5" } }).timeoutMs, 120000);
	writeFileSync(join(cwd, ".pi", "pi-spool.json"), JSON.stringify({ timeoutMs: 0 }));
	assert.equal(loadConfig({ agentDir, cwd, env: {} }).timeoutMs, 120000);
	writeFileSync(join(cwd, ".pi", "pi-spool.json"), JSON.stringify({ timeoutMs: -100 }));
	assert.equal(loadConfig({ agentDir, cwd, env: {} }).timeoutMs, 120000);

	// Valid values still take precedence, and large finite timeouts are preserved for runner clamping.
	writeFileSync(join(cwd, ".pi", "pi-spool.json"), JSON.stringify({ timeoutMs: 5000 }));
	assert.equal(loadConfig({ agentDir, cwd, env: { PI_SPOOL_TIMEOUT_MS: "0" } }).timeoutMs, 5000);
	assert.equal(loadConfig({ agentDir, cwd, env: { PI_SPOOL_TIMEOUT_MS: "99999999999" } }).timeoutMs, 99999999999);
});

test("config: ephemeralHeader always forces x-session-ephemeral: 1", (t) => {
	const dir = withTemp(t);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "pi-spool.json"),
		JSON.stringify({ ephemeralHeader: { "X-Session-Ephemeral": "0", "x-custom": "global" } }),
	);
	writeFileSync(
		join(cwd, ".pi", "pi-spool.json"),
		JSON.stringify({ ephemeralHeader: { "x-session-ephemeral": "0", "x-custom": "project" } }),
	);

	const fromFiles = loadConfig({ agentDir, cwd, env: {} });
	assert.equal(fromFiles.ephemeralHeader["x-session-ephemeral"], "1");
	assert.equal(fromFiles.ephemeralHeader["x-custom"], "project");
	assert.equal("X-Session-Ephemeral" in fromFiles.ephemeralHeader, false);

	const fromEnv = loadConfig({
		agentDir,
		cwd,
		env: { PI_SPOOL_EPHEMERAL_HEADER: '{"x-session-ephemeral":"0","x-env":"yes"}' },
	});
	assert.equal(fromEnv.ephemeralHeader["x-session-ephemeral"], "1");
	assert.equal(fromEnv.ephemeralHeader["x-env"], "yes");

	const emptyMap = loadConfig({
		agentDir: join(dir, "empty-agent"),
		cwd: join(dir, "empty-cwd"),
		env: { PI_SPOOL_EPHEMERAL_HEADER: "{}" },
	});
	assert.deepEqual(emptyMap.ephemeralHeader, { "x-session-ephemeral": "1" });
});

test("config: legacy PI_TOOL_CALLS_* env, tool-calls-db.json, and old default DB are ignored", (t) => {
	const dir = withTemp(t);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	const defaultDbPath = join(agentDir, "pi-spool", "calls.sqlite");
	mkdirSync(join(agentDir, "tool-calls-db"), { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(
		join(agentDir, "tool-calls-db.json"),
		JSON.stringify({ dbPath: join(dir, "old-file.sqlite"), timeoutMs: 1000 }),
	);
	writeFileSync(
		join(cwd, ".pi", "tool-calls-db.json"),
		JSON.stringify({ deleteEnabled: false }),
	);
	writeFileSync(join(agentDir, "tool-calls-db", "calls.sqlite"), "");

	const cfg = loadConfig({ agentDir, cwd, env: {
		PI_TOOL_CALLS_DB_PATH: join(dir, "old-env.sqlite"),
		PI_TOOL_CALLS_TIMEOUT_MS: "4500",
		PI_TOOL_CALLS_MODEL: "old/model",
		PI_TOOL_CALLS_DELETE_ENABLED: "false",
	} });
	assert.equal(cfg.dbPath, defaultDbPath);
	assert.equal(cfg.timeoutMs, 120000);
	assert.equal(cfg.ephemeralModel, undefined);
	assert.equal(cfg.deleteEnabled, true);
});

// ---------------------------------------------------------------------------
// db.ts
// ---------------------------------------------------------------------------

test("db: CRUD, seq ordering, per-stream line_no, and stats", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_aaaa1111";
	database.createCall(callRec(id));
	assert.equal(database.getCall(id).actual_ec, null);
	assert.deepEqual(database.getLines(id), {
		lines: [],
		matched_count: 0,
		total_lines: 0,
		truncated: false,
		scanCapped: false,
		regexFallback: false,
		budgetExceeded: false,
	});

	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "out1" },
		{ seq: 2, stream: "stderr", line_no: 1, text: "err1" },
		{ seq: 3, stream: "stdout", line_no: 2, text: "out2" },
	]);
	database.finishCall(id, {
		actual_ec: 0,
		ended_at: "2026-01-10T10:00:01.000Z",
		duration_ms: 1000,
		stdout_lines: 2,
		stderr_lines: 1,
		stdout_bytes: 9,
		stderr_bytes: 5,
		truncated: 0,
		killed: 0,
		timed_out: 0,
		expected_ec_matched: 1,
	});

	const call = database.getCall(id);
	assert.equal(call.actual_ec, 0);
	assert.equal(call.duration_ms, 1000);
	assert.equal(call.expected_ec_matched, 1);

	const result = database.getLines(id);
	assert.deepEqual(
		result.lines.map((l) => [l.seq, l.stream, l.line_no, l.text]),
		[
			[1, "stdout", 1, "out1"],
			[2, "stderr", 1, "err1"],
			[3, "stdout", 2, "out2"],
		],
	);
	assert.equal(result.matched_count, 3);
	assert.equal(result.total_lines, 3);
	assert.equal(result.truncated, false);

	const stats = database.stats();
	assert.equal(stats.calls, 1);
	assert.equal(stats.lines, 3);
	assert.equal(stats.ephemeral_queries, 0);
	assert.equal(stats.dbPath, database.dbPath);

	database.recordEphemeralQuery({
		id: "eq-1",
		call_id: id,
		pi_session_id: "session-1",
		question: "what failed?",
		mode: "llm",
		model: "local/model",
		lines_provided: 3,
		header_sent: JSON.stringify({ "x-session-ephemeral": "1" }),
		created_at: "2026-01-10T10:00:02.000Z",
		response_chars: 42,
	});
	assert.equal(database.stats().ephemeral_queries, 1);
});

test("db: expected_ec_spec persists and decodes plain, any, list, and nonzero numbers", (t) => {
	const { database } = newDB(t);
	const cases = [
		{ id: "20260101_000000_000_plain00", spec: 0, fallback: 0, encoded: null },
		{ id: "20260101_000000_001_any0000", spec: "any", fallback: 0, encoded: "any" },
		{ id: "20260101_000000_002_list01", spec: [0, 1], fallback: 0, encoded: "[0,1]" },
		{ id: "20260101_000000_003_list07", spec: [7, 126], fallback: 0, encoded: "[7,126]" },
		{ id: "20260101_000000_004_num007", spec: 7, fallback: 7, encoded: "7" },
	];
	for (const { id, spec, fallback, encoded } of cases) {
		assert.equal(encodeExpectedEcSpec(spec), encoded, `encode ${JSON.stringify(spec)}`);
		database.createCall(callRec(id, { expected_ec: spec, started_at: "2026-01-01T00:00:00.000Z" }));
		const call = database.getCall(id);
		assert.equal(call.expected_ec, fallback, `numeric fallback for ${id}`);
		assert.equal(call.expected_ec_spec, encoded, `encoded spec for ${id}`);
		assert.deepEqual(expectedEcFromSpec(call.expected_ec_spec), spec, `decode ${id}`);
	}
	const listed = database.listCalls({});
	assert.equal(listed.length, cases.length);
	for (const { id, spec } of cases) {
		const row = listed.find((c) => c.id === id);
		assert.deepEqual(expectedEcFromSpec(row.expected_ec_spec), spec);
	}
	database.finishCall(cases[2].id, { expected_ec_matched: 1 });
	assert.equal(database.getCall(cases[2].id).expected_ec_matched, 1);
	assert.equal(database.getCall(cases[2].id).expected_ec_spec, "[0,1]");
	assert.equal(expectedEcFromSpec(null), 0);
	assert.equal(expectedEcFromSpec(""), 0);
	assert.equal(expectedEcFromSpec("not json"), 0);
	assert.equal(expectedEcFromSpec('{"bad":1}'), 0);
	assert.deepEqual(expectedEcFromSpec("[0,1]"), [0, 1]);
});

test("db: idempotent migration adds expected_ec_spec to an existing legacy DB", (t) => {
	const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
	const dir = withTemp(t);
	const dbPath = join(dir, "legacy-upgrade.sqlite");
	const zeroId = "20260101_000000_000_legacy0";
	const nonzeroId = "20260101_000000_001_legacy7";

	const seed = new ToolCallsDB(dbPath);
	seed.createCall(callRec(zeroId, { started_at: "2026-01-01T00:00:00.000Z" }));
	seed.createCall(callRec(nonzeroId, { expected_ec: 7, started_at: "2026-01-01T00:00:01.000Z" }));
	seed.appendLines(nonzeroId, [{ seq: 1, stream: "stdout", line_no: 1, text: "legacy output" }]);
	seed.close();

	// Simulate a DB created before expected_ec_spec existed.
	const raw = new DatabaseSync(dbPath);
	raw.exec("ALTER TABLE calls DROP COLUMN expected_ec_spec");
	raw.close();

	// Opening twice proves the migration is idempotent and preserves existing data.
	for (let pass = 0; pass < 2; pass++) {
		const migrated = new ToolCallsDB(dbPath);
		const probe = new DatabaseSync(dbPath);
		const columns = probe.prepare("PRAGMA table_info(calls)").all();
		probe.close();
		assert.equal(columns.filter((c) => c.name === "expected_ec_spec").length, 1);
		assert.equal(migrated.getCall(zeroId).expected_ec_spec, null);
		assert.deepEqual(expectedEcFromSpec(migrated.getCall(zeroId).expected_ec_spec), 0);
		assert.equal(migrated.getCall(nonzeroId).expected_ec, 7);
		assert.equal(migrated.getCall(nonzeroId).expected_ec_spec, "7");
		assert.deepEqual(expectedEcFromSpec(migrated.getCall(nonzeroId).expected_ec_spec), 7);
		assert.deepEqual(
			migrated.getLines(nonzeroId).lines.map((l) => l.text),
			["legacy output"],
		);
		if (pass === 0) {
			migrated.createCall(callRec("20260102_000000_000_newany", { expected_ec: "any" }));
			migrated.createCall(callRec("20260102_000000_001_newlist", { expected_ec: [0, 1] }));
		} else {
			assert.equal(migrated.getCall("20260102_000000_000_newany").expected_ec_spec, "any");
			assert.equal(migrated.getCall("20260102_000000_001_newlist").expected_ec_spec, "[0,1]");
		}
		migrated.close();
	}
});

test("db: migration backfills NULL expected_ec_spec on nonzero rows when the column already exists", (t) => {
	const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
	const dir = withTemp(t);
	const dbPath = join(dir, "partial-migration.sqlite");
	const zeroId = "20260101_000000_000_zero0000";
	const legacyNonzeroId = "20260101_000000_001_legacy07";
	const listId = "20260101_000000_002_list0101";
	const explicitNonzeroId = "20260101_000000_003_list7126";
	const anyId = "20260101_000000_004_any00000";

	const seed = new ToolCallsDB(dbPath);
	seed.createCall(callRec(zeroId, { started_at: "2026-01-01T00:00:00.000Z" }));
	seed.createCall(callRec(legacyNonzeroId, { expected_ec: 7, started_at: "2026-01-01T00:00:01.000Z" }));
	seed.createCall(callRec(listId, { expected_ec: [0, 1], started_at: "2026-01-01T00:00:02.000Z" }));
	seed.createCall(callRec(explicitNonzeroId, { expected_ec: [7, 126], started_at: "2026-01-01T00:00:03.000Z" }));
	seed.createCall(callRec(anyId, { expected_ec: "any", started_at: "2026-01-01T00:00:04.000Z" }));
	seed.close();

	// Simulate a crash between ALTER TABLE and the backfill UPDATE (or a concurrent process
	// that already added the column): column present, legacy nonzero rows still NULL.
	const raw = new DatabaseSync(dbPath);
	raw.prepare("UPDATE calls SET expected_ec_spec = NULL WHERE id = ?").run(legacyNonzeroId);
	raw.close();

	for (let pass = 0; pass < 2; pass++) {
		const migrated = new ToolCallsDB(dbPath);
		assert.equal(migrated.getCall(zeroId).expected_ec_spec, null);
		assert.equal(migrated.getCall(legacyNonzeroId).expected_ec, 7);
		assert.equal(migrated.getCall(legacyNonzeroId).expected_ec_spec, "7");
		assert.deepEqual(expectedEcFromSpec(migrated.getCall(legacyNonzeroId).expected_ec_spec), 7);
		assert.equal(migrated.getCall(listId).expected_ec_spec, "[0,1]");
		assert.equal(migrated.getCall(explicitNonzeroId).expected_ec_spec, "[7,126]");
		assert.equal(migrated.getCall(anyId).expected_ec_spec, "any");
		migrated.close();
	}
});

test("db: exact match and unique vs ambiguous prefix resolution", (t) => {
	const { database } = newDB(t);
	const ids = [
		"20260101_000000_000_aaaa1111",
		"20260101_000000_000_aaaa2222",
		"20260102_000000_000_bbbb1111",
	];
	for (const id of ids) database.createCall(callRec(id));
	assert.equal(database.getCall(ids[0]).id, ids[0]);
	assert.equal(database.getCall("20260102_000000_000_bbbb").id, ids[2]);
	assert.equal(database.getLines("bbbb1111").total_lines, 0);
	assert.throws(() => database.getCall("20260101"), /Ambiguous/);
	assert.throws(() => database.getLines("20260101_000000_000_aaaa"), /Ambiguous/);
	assert.equal(database.getCall("20260103"), undefined);
});

test("db: getLines stream, pattern, line range, tail, limit, offset", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_filter01";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "Alpha one" },
		{ seq: 2, stream: "stderr", line_no: 1, text: "WARN: alpha failed" },
		{ seq: 3, stream: "stdout", line_no: 2, text: "beta two" },
		{ seq: 4, stream: "stdout", line_no: 3, text: "alpha[broken three" },
		{ seq: 5, stream: "stderr", line_no: 2, text: "ERROR: disk full" },
	]);

	const texts = (filter) => database.getLines(id, filter).lines.map((l) => l.text);
	assert.deepEqual(texts({ stream: "stderr" }), ["WARN: alpha failed", "ERROR: disk full"]);
	assert.deepEqual(texts({ stream: "both" }), [
		"Alpha one",
		"WARN: alpha failed",
		"beta two",
		"alpha[broken three",
		"ERROR: disk full",
	]);
	// Case-insensitive regex first.
	assert.deepEqual(texts({ pattern: "ALPHA" }), ["Alpha one", "WARN: alpha failed", "alpha[broken three"]);
	// Invalid regex falls back to literal substring.
	assert.deepEqual(texts({ pattern: "alpha[" }), ["alpha[broken three"]);
	assert.deepEqual(texts({ pattern: "alpha[", regex: false }), ["alpha[broken three"]);
	// Ranges apply to each line's own per-stream line_no.
	assert.deepEqual(texts({ stream: "stdout", start_line: 2, end_line: 3 }), ["beta two", "alpha[broken three"]);
	assert.deepEqual(texts({ start_line: 1, end_line: 1 }), ["Alpha one", "WARN: alpha failed"]);

	const limited = database.getLines(id, { limit: 2 });
	assert.equal(limited.lines.length, 2);
	assert.equal(limited.matched_count, 5);
	assert.equal(limited.truncated, true);
	assert.deepEqual(texts({ offset: 3 }), ["alpha[broken three", "ERROR: disk full"]);
	assert.deepEqual(texts({ tail: 2 }), ["alpha[broken three", "ERROR: disk full"]);
	assert.equal(database.getLines(id, { tail: 2 }).truncated, true);
	assert.equal(database.getLines(id, { limit: 5 }).truncated, false);
});

test("db: getStreamRanges produces exact contiguous ranges for a stdout gap and interleaved streams", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_ranges01";
	database.createCall(callRec(id));
	const lines = [];
	let seq = 1;
	for (const n of Array.from({ length: 78 }, (_, i) => i + 1)) {
		if (n === 26 || n === 78) {
			lines.push({ seq: seq++, stream: "stderr", line_no: n, text: `err${n}` });
		} else {
			lines.push({ seq: seq++, stream: "stdout", line_no: n, text: `out${n}` });
		}
	}
	database.appendLines(id, lines);

	const summary = database.getStreamRanges(id);
	assert.deepEqual(summary, {
		totalLines: 78,
		positionBasis: "global_arrival_position",
		streams: {
			stdout: { count: 76, ranges: [[1, 25], [27, 77]], omittedRanges: 0, firstLine: 1, lastLine: 77 },
			stderr: { count: 2, ranges: [[26, 26], [78, 78]], omittedRanges: 0, firstLine: 26, lastLine: 78 },
		},
	});
	assert.deepEqual(database.getStreamRanges(id.slice(0, -1)), summary, "prefix resolution works");
	assert.equal(
		formatRangeSummary(summary),
		"lines: 78 total (arrival positions: stdout 76 [1-25, 27-77], stderr 2 [26, 78])",
	);

	// Global 1-based arrival positions reveal interleaving (not per-stream line_no).
	const mixedId = "20260111_100000_000_mixed02";
	database.createCall(callRec(mixedId));
	database.appendLines(mixedId, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "a" },
		{ seq: 2, stream: "stderr", line_no: 1, text: "e1" },
		{ seq: 3, stream: "stdout", line_no: 2, text: "b" },
		{ seq: 4, stream: "stderr", line_no: 2, text: "e2" },
		{ seq: 5, stream: "stdout", line_no: 4, text: "d" },
		{ seq: 6, stream: "stderr", line_no: 3, text: "e3" },
	]);
	const mixed = database.getStreamRanges(mixedId);
	assert.deepEqual(mixed.streams.stdout, {
		count: 3, ranges: [[1, 1], [3, 3], [5, 5]], omittedRanges: 0, firstLine: 1, lastLine: 5,
	});
	assert.deepEqual(mixed.streams.stderr, {
		count: 3, ranges: [[2, 2], [4, 4], [6, 6]], omittedRanges: 0, firstLine: 2, lastLine: 6,
	});
	assert.equal(mixed.totalLines, 6);
	assert.equal(
		formatRangeSummary(mixed),
		"lines: 6 total (arrival positions: stdout 3 [1, 3, 5], stderr 3 [2, 4, 6])",
	);
});

test("db: getStreamRanges caps ranges with omittedRanges, first/last anchors, and compact disclosure", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_ranges03";
	database.createCall(callRec(id));
	const lines = [];
	let seq = 1;
	for (let i = 0; i < 30; i++) {
		lines.push({ seq: seq++, stream: "stdout", line_no: 1 + i * 2, text: `out${i}` });
		if (i < 15) lines.push({ seq: seq++, stream: "stderr", line_no: 2 + i * 2, text: `err${i}` });
	}
	database.appendLines(id, lines);

	const capped = database.getStreamRanges(id, 3);
	assert.equal(capped.totalLines, 45);
	assert.deepEqual(capped.streams.stdout, {
		count: 30, ranges: [[1, 1], [3, 3], [5, 5]], omittedRanges: 13, firstLine: 1, lastLine: 45,
	});
	assert.deepEqual(capped.streams.stderr, {
		count: 15, ranges: [[2, 2], [4, 4], [6, 6]], omittedRanges: 12, firstLine: 2, lastLine: 30,
	});
	const text = formatRangeSummary(capped);
	assert.match(text, /\+13 more ranges \(first=1, last=45\)/);
	assert.match(text, /\+12 more ranges \(first=2, last=30\)/);
	assert.ok(text.length <= 240, `summary exceeds 240 chars: ${text.length}`);

	const def = database.getStreamRanges(id);
	assert.equal(def.streams.stdout.omittedRanges, 6);
	assert.equal(def.streams.stderr.omittedRanges, 5);
	const defText = formatRangeSummary(def);
	assert.match(defText, /more ranges \(first=1, last=45\)/);
	assert.ok(defText.length <= 240, `summary exceeds 240 chars: ${defText.length}`);

	// Even with pathological numbers of ranges, the rendered summary stays compact and truthful.
	const zero = database.getStreamRanges(id, 0);
	assert.deepEqual(zero.streams.stdout.ranges, []);
	assert.equal(zero.streams.stdout.omittedRanges, 16);
	assert.equal(zero.streams.stderr.omittedRanges, 15);
	assert.equal(zero.streams.stdout.firstLine, 1);
	assert.equal(zero.streams.stdout.lastLine, 45);
	const zeroText = formatRangeSummary(zero);
	assert.match(zeroText, /\+16 more ranges \(first=1, last=45\)/);
	assert.ok(zeroText.length <= 240);
});

test("db: getStreamRanges and formatRangeSummary handle zero-line and unknown calls", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_empty01";
	database.createCall(callRec(id));
	const empty = {
		totalLines: 0,
		positionBasis: "global_arrival_position",
		streams: {
			stdout: { count: 0, ranges: [], omittedRanges: 0 },
			stderr: { count: 0, ranges: [], omittedRanges: 0 },
		},
	};
	assert.deepEqual(database.getStreamRanges(id), empty);
	assert.deepEqual(database.getStreamRanges("does-not-exist"), empty);
	assert.equal(formatRangeSummary(empty), "lines: 0 total (arrival positions: stdout 0 [], stderr 0 [])");
});

test("db: listCalls filters and newest-first ordering", (t) => {
	const { database } = newDB(t);
	database.createCall(callRec("20260101_000000_000_aaaa1111", {
		purpose: "build assets",
		command: "make build",
		started_at: "2026-01-01T00:00:00.000Z",
	}));
	database.finishCall("20260101_000000_000_aaaa1111", { expected_ec_matched: 0 });
	database.createCall(callRec("20260102_000000_000_bbbb2222", {
		pi_session_id: "session-2",
		purpose: "run tests",
		command: "npm test",
		started_at: "2026-01-02T00:00:00.000Z",
	}));
	database.finishCall("20260102_000000_000_bbbb2222", { expected_ec_matched: 1 });
	database.createCall(callRec("20260103_000000_000_cccc3333", {
		purpose: "check tests",
		command: "grep TODO .",
		started_at: "2026-01-03T00:00:00.000Z",
	}));
	database.finishCall("20260103_000000_000_cccc3333", { expected_ec_matched: 0 });

	assert.deepEqual(
		database.listCalls({}).map((c) => c.id),
		["20260103_000000_000_cccc3333", "20260102_000000_000_bbbb2222", "20260101_000000_000_aaaa1111"],
	);
	assert.deepEqual(database.listCalls({ limit: 1 }).map((c) => c.id), ["20260103_000000_000_cccc3333"]);
	assert.equal(database.listCalls({ filter: "TESTS" }).length, 2);
	assert.equal(database.listCalls({ filter: "npm test" }).length, 1);
	assert.equal(database.listCalls({ filter: "bbbb2222" }).length, 1);
	assert.equal(database.listCalls({ session_id: "session-2" }).length, 1);
	assert.equal(database.listCalls({ since: "2026-01-02" }).length, 2);
	assert.equal(database.listCalls({ until: "2026-01-02T23:59:59Z" }).length, 2);
	assert.deepEqual(
		database.listCalls({ ec_mismatch_only: true }).map((c) => c.id),
		["20260103_000000_000_cccc3333", "20260101_000000_000_aaaa1111"],
	);
});

test("db: listCallsWithMatches searches output content with regex, literal fallback, and call filters", (t) => {
	const { database } = newDB(t);
	const ids = {
		purposeOnly: "20260101_000000_000_aaaa1111",
		stderrCanary: "20260102_000000_000_bbbb2222",
		brokenRegex: "20260103_000000_000_cccc3333",
		regexWild: "20260104_000000_000_dddd4444",
		literalDot: "20260105_000000_000_eeee5555",
	};
	database.createCall(callRec(ids.purposeOnly, {
		purpose: "canary in purpose only",
		command: "echo canary",
		started_at: "2026-01-01T00:00:00.000Z",
	}));
	database.finishCall(ids.purposeOnly, { expected_ec_matched: 0 });
	database.createCall(callRec(ids.stderrCanary, {
		pi_session_id: "session-2",
		purpose: "plain",
		command: "run b",
		started_at: "2026-01-02T00:00:00.000Z",
	}));
	database.finishCall(ids.stderrCanary, { expected_ec_matched: 1 });
	database.createCall(callRec(ids.brokenRegex, {
		purpose: "plain",
		command: "run c",
		started_at: "2026-01-03T00:00:00.000Z",
	}));
	database.finishCall(ids.brokenRegex, { expected_ec_matched: 0 });
	database.createCall(callRec(ids.regexWild, {
		purpose: "plain",
		command: "run d",
		started_at: "2026-01-04T00:00:00.000Z",
	}));
	database.finishCall(ids.regexWild, { expected_ec_matched: 1 });
	database.createCall(callRec(ids.literalDot, {
		purpose: "plain",
		command: "run e",
		started_at: "2026-01-05T00:00:00.000Z",
	}));
	database.finishCall(ids.literalDot, { expected_ec_matched: 1 });

	database.appendLines(ids.purposeOnly, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "nothing here" },
	]);
	database.appendLines(ids.stderrCanary, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "hello" },
		{ seq: 2, stream: "stderr", line_no: 1, text: "SENTINEL-42 detected" },
	]);
	database.appendLines(ids.brokenRegex, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "canary[broken three" },
	]);
	database.appendLines(ids.regexWild, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "axb" },
	]);
	database.appendLines(ids.literalDot, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "a.b literal" },
	]);

	// Only output lines match, never purpose/command; case-insensitive by default.
	assert.deepEqual(database.listCallsWithMatches({ output_pattern: "SENTINEL" }), {
		calls: [database.getCall(ids.stderrCanary)],
		scanCapped: false,
		scannedCalls: 5,
		scannedLines: 6,
		regexFallback: false,
		budgetExceeded: false,
	});
	assert.deepEqual(database.listCalls({ output_pattern: "SENTINEL" }).map((c) => c.id), [ids.stderrCanary]);

	// Regex mode, plus literal fallback when the regex is invalid.
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "sentinel-[0-9]+", output_regex: true }).calls.map((c) => c.id),
		[ids.stderrCanary],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "canary[" }).calls.map((c) => c.id),
		[ids.brokenRegex],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "canary[", output_regex: false }).calls.map((c) => c.id),
		[ids.brokenRegex],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "a.b" }).calls.map((c) => c.id),
		[ids.literalDot, ids.regexWild],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "a.b", output_regex: false }).calls.map((c) => c.id),
		[ids.literalDot],
	);

	// Call-level filters and newest-first ordering still apply, and limit stops early.
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "a.b", limit: 1 }),
		{
			calls: [database.getCall(ids.literalDot)],
			scanCapped: false,
			scannedCalls: 1,
			scannedLines: 1,
			regexFallback: false,
			budgetExceeded: false,
			},
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "SENTINEL", session_id: "session-2" }).calls.map((c) => c.id),
		[ids.stderrCanary],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "SENTINEL", ec_mismatch_only: true }).calls,
		[],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "SENTINEL", filter: "run b", since: "2026-01-02" }).calls.map((c) => c.id),
		[ids.stderrCanary],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "SENTINEL", until: "2026-01-01T23:59:59Z" }).calls,
		[],
	);
	assert.deepEqual(
		database.listCallsWithMatches({ output_pattern: "SENTINEL", limit: 0 }),
		{
			calls: [],
			scanCapped: false,
			scannedCalls: 0,
			scannedLines: 0,
			regexFallback: false,
			budgetExceeded: false,
			},
	);

	assert.throws(() => database.listCallsWithMatches({ output_pattern: "x".repeat(501) }), /500/);
	assert.throws(() => database.listCallsWithMatches({ output_pattern: "x".repeat(501), output_regex: false }), /500/);
});

test("db: listCallsWithMatches caps the output scan without hanging on a large seeded DB", (t) => {
	const { database } = newDB(t);
	const callCount = 30;
	const linesPerCall = 400; // 12,000 stored lines
	for (let c = 0; c < callCount; c++) {
		const id = `20260101_000000_${String(c).padStart(3, "0")}_${String(c).padStart(8, "0")}`;
		database.createCall(callRec(id, {
			started_at: new Date(Date.UTC(2026, 0, 1, 0, 0, c)).toISOString(),
		}));
		const lines = [];
		for (let i = 0; i < linesPerCall; i++) {
			lines.push({
				seq: i + 1,
				stream: "stdout",
				line_no: i + 1,
				text: i === 350 && c === 0
					? "NEEDLE_LATE"
					: i === 350 && c === callCount - 1
						? "NEEDLE_FAST"
						: `call${c} line${i}`,
			});
		}
		database.appendLines(id, lines);
	}
	assert.equal(database.stats().lines, callCount * linesPerCall);

	const started = Date.now();
	const capped = database.listCallsWithMatches({
		output_pattern: "NEEDLE_LATE",
		output_max_lines: 1000,
		output_max_lines_per_call: 500,
	});
	assert.equal(capped.scanCapped, true);
	assert.deepEqual(capped.calls, []);
	assert.equal(capped.scannedLines, 1000);
	assert.ok(capped.scannedCalls <= 3);
	assert.ok(Date.now() - started < 5000, "capped output scan took too long");

	// Per-call cap stops before a late canary even with a large global budget.
	const perCallCapped = database.listCallsWithMatches({
		output_pattern: "NEEDLE_LATE",
		output_max_lines: 100000,
		output_max_lines_per_call: 50,
	});
	assert.equal(perCallCapped.scanCapped, true);
	assert.deepEqual(perCallCapped.calls, []);
	assert.equal(perCallCapped.scannedCalls, callCount);
	assert.equal(perCallCapped.scannedLines, callCount * 50);

	// Within caps the canary is found, and limit stops without scanning the whole DB.
	const found = database.listCallsWithMatches({
		output_pattern: "NEEDLE_FAST",
		output_max_lines_per_call: 400,
		limit: 1,
	});
	assert.equal(found.scanCapped, false);
	assert.equal(found.calls.length, 1);
	assert.equal(found.calls[0].id, "20260101_000000_029_00000029");
	assert.equal(found.scannedCalls, 1);
});

test("db: listCallsWithMatches continues past a per-call cap to find older matches", (t) => {
	const { database } = newDB(t);
	const ids = {
		olderMatch: "20260101_000000_000_aaaaaaaa",
		hugeMiddle: "20260102_000000_000_bbbbbbbb",
		newerNoMatch: "20260103_000000_000_cccccccc",
	};
	database.createCall(callRec(ids.olderMatch, { started_at: "2026-01-01T00:00:00.000Z" }));
	database.createCall(callRec(ids.hugeMiddle, { started_at: "2026-01-02T00:00:00.000Z" }));
	database.createCall(callRec(ids.newerNoMatch, { started_at: "2026-01-03T00:00:00.000Z" }));
	database.appendLines(ids.olderMatch, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "no match" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "OLD_NEEDLE" },
	]);
	database.appendLines(ids.newerNoMatch, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "no match" },
	]);
	const huge = [];
	for (let i = 0; i < 5001; i++) {
		huge.push({ seq: i + 1, stream: "stdout", line_no: i + 1, text: `huge line ${i}` });
	}
	database.appendLines(ids.hugeMiddle, huge);

	const result = database.listCallsWithMatches({ output_pattern: "OLD_NEEDLE" });
	assert.equal(result.scanCapped, true);
	assert.deepEqual(result.calls.map((c) => c.id), [ids.olderMatch]);
	assert.equal(result.scannedCalls, 3);
	assert.equal(result.scannedLines, 1 + 5000 + 2);
});

test("db: listCallsWithMatches stops immediately on zero global or per-call caps", (t) => {
	const { database } = newDB(t);
	for (const id of ["20260101_000000_000_aaaaaaaa", "20260102_000000_000_bbbbbbbb"]) {
		database.createCall(callRec(id));
		database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: "NEEDLE" }]);
	}
	for (const opts of [{ output_max_lines: 0 }, { output_max_lines_per_call: 0 }]) {
		const result = database.listCallsWithMatches({ output_pattern: "NEEDLE", ...opts });
		assert.equal(result.scanCapped, true);
		assert.equal(result.scannedCalls, 1);
		assert.equal(result.scannedLines, 0);
		assert.deepEqual(result.calls, []);
	}
});

test("db: deleteCalls guardrails (confirm, current session, id, age, before)", (t) => {
	const { database } = newDB(t);
	const ids = {
		old: "20260101_000000_000_aaaa1111",
		aged: "20260202_000000_000_bbbb2222",
		mid: "20260303_000000_000_cccc3333",
		recent: generateCallId(),
		current: generateCallId(),
	};
	const now = Date.now();
	database.createCall(callRec(ids.old, {
		started_at: new Date(now - 10 * 86400000).toISOString(),
		pi_session_id: "other-session",
	}));
	database.createCall(callRec(ids.aged, {
		started_at: new Date(now - 5 * 86400000).toISOString(),
		pi_session_id: "other-session",
	}));
	database.createCall(callRec(ids.mid, {
		started_at: new Date(now - 2 * 86400000).toISOString(),
		pi_session_id: "other-session",
	}));
	database.createCall(callRec(ids.recent, {
		started_at: new Date(now - 60000).toISOString(),
		pi_session_id: "other-session",
	}));
	database.createCall(callRec(ids.current, {
		started_at: new Date(now - 6 * 86400000).toISOString(),
		pi_session_id: "current-session",
	}));
	for (const id of Object.values(ids)) {
		database.appendLines(id, [
			{ seq: 1, stream: "stdout", line_no: 1, text: "a" },
			{ seq: 2, stream: "stdout", line_no: 2, text: "b" },
		]);
	}

	assert.throws(() => database.deleteCalls({ confirm: false, id: ids.old }), /confirm/);
	assert.throws(() => database.deleteCalls({ confirm: true }), /requires/);
	assert.throws(
		() => database.deleteCalls({ confirm: true, id: ids.current, current_session_id: "current-session" }),
		/current session/i,
	);
	assert.equal(database.getCall(ids.current).id, ids.current);

	// Single call by prefix, regardless of age, with FK cascade.
	const single = database.deleteCalls({
		confirm: true,
		id: "20260101_000000_000_aaaa",
		current_session_id: "current-session",
	});
	assert.deepEqual(single, { deleted_calls: 1, deleted_lines: 2, deleted_ephemeral_queries: 0 });
	assert.equal(database.getCall(ids.old), undefined);
	assert.equal(database.getLines(ids.old).total_lines, 0);

	// older_than_days excludes current session by default.
	const byAge = database.deleteCalls({
		confirm: true,
		older_than_days: 3,
		current_session_id: "current-session",
	});
	assert.deepEqual(byAge, { deleted_calls: 1, deleted_lines: 2, deleted_ephemeral_queries: 0 });
	assert.equal(database.getCall(ids.aged), undefined);
	assert.equal(database.getCall(ids.current).id, ids.current);
	assert.equal(database.getCall(ids.recent).id, ids.recent);

	// before with ISO date does not delete calls in the same year after that date.
	const byIso = database.deleteCalls({
		confirm: true,
		before: new Date(now - 86400000).toISOString().slice(0, 10),
		current_session_id: "current-session",
	});
	assert.equal(byIso.deleted_calls, 1);
	assert.equal(database.getCall(ids.mid), undefined);
	assert.equal(database.getCall(ids.recent).id, ids.recent);

	// include_current allows deleting current-session calls when explicitly requested.
	const withCurrent = database.deleteCalls({
		confirm: true,
		older_than_days: 0,
		current_session_id: "current-session",
		include_current: true,
	});
	assert.equal(withCurrent.deleted_calls, 2);
	assert.equal(database.stats().calls, 0);
	assert.equal(database.stats().lines, 0);
});

test("db: before accepts call IDs and compact date prefixes", (t) => {
	const { database } = newDB(t);
	database.createCall(callRec("20260101_000000_000_aaaa1111", { started_at: "2026-01-01T00:00:00.000Z" }));
	database.createCall(callRec("20260105_000000_000_bbbb2222", { started_at: "2026-01-05T00:00:00.000Z" }));
	database.createCall(callRec("20260110_000000_000_cccc3333", { started_at: "2026-01-10T00:00:00.000Z" }));
	const byCompact = database.deleteCalls({ confirm: true, before: "20260105" });
	assert.equal(byCompact.deleted_calls, 1);
	assert.equal(database.getCall("20260101_000000_000_aaaa1111"), undefined);
	assert.equal(database.getCall("20260105_000000_000_bbbb2222").id, "20260105_000000_000_bbbb2222");
	const byId = database.deleteCalls({ confirm: true, before: "20260110_000000_000_cccc" });
	assert.equal(byId.deleted_calls, 1);
	assert.equal(database.stats().calls, 1);
	assert.equal(database.getCall("20260110_000000_000_cccc3333").id, "20260110_000000_000_cccc3333");
});

test("db: malformed before cutoffs throw and delete nothing", (t) => {
	const { database } = newDB(t);
	const ids = [
		"20260101_000000_000_aaaa1111",
		"20260105_000000_000_bbbb2222",
		"20260110_000000_000_cccc3333",
	];
	for (const id of ids) database.createCall(callRec(id));
	database.appendLines(ids[0], [{ seq: 1, stream: "stdout", line_no: 1, text: "keep" }]);

	const bad = [
		"yesterday",
		"2026_01_05",
		"2026-01-05 garbage",
		"2026-01-05T12:00:00 trailing",
		"20260105 garbage",
		"20261301",
		"2026-02-30",
		"20260105_250000",
		"20260101_000000_000_zzzzzzzz",
		"",
		"; DROP TABLE calls; --",
	];
	for (const before of bad) {
		assert.throws(
			() => database.deleteCalls({ confirm: true, before }),
			/before/i,
			`expected before=${JSON.stringify(before)} to be rejected`,
		);
	}
	assert.equal(database.stats().calls, 3);
	assert.equal(database.stats().lines, 1);
	assert.equal(database.getCall(ids[0]).id, ids[0]);
});

test("db: previewDelete and deleteCalls count many calls without N+1 line COUNT queries", (t) => {
	const { database } = newDB(t);
	const callCount = 200;
	const linesPerCall = 10;
	for (let c = 0; c < callCount; c++) {
		const id = `20260101_000000_${String(c).padStart(3, "0")}_${String(c).padStart(8, "0")}`;
		database.createCall(callRec(id, {
			pi_session_id: "old-session",
			started_at: new Date(Date.UTC(2026, 0, 1, 0, 0, c)).toISOString(),
		}));
		database.appendLines(id, Array.from({ length: linesPerCall }, (_, i) => ({
			seq: i + 1,
			stream: "stdout",
			line_no: i + 1,
			text: `call${c} line${i}`,
		})));
	}
	const currentId = generateCallId();
	database.createCall(callRec(currentId, {
		pi_session_id: "current-session",
		started_at: "2026-01-02T00:00:00.000Z",
	}));
	database.appendLines(currentId, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "keep" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "keep" },
		{ seq: 3, stream: "stdout", line_no: 3, text: "keep" },
	]);

	const realPrepare = database.db.prepare.bind(database.db);
	let perCallCounts = 0;
	database.db.prepare = (sql, ...args) => {
		const stmt = realPrepare(sql, ...args);
		if (/FROM lines WHERE call_id = \?/i.test(String(sql))) {
			const realGet = stmt.get.bind(stmt);
			stmt.get = (...getArgs) => {
				perCallCounts++;
				return realGet(...getArgs);
			};
		}
		return stmt;
	};
	const selection = { older_than_days: 0, current_session_id: "current-session" };
	try {
		assert.deepEqual(database.previewDelete(selection), {
			deleted_calls: callCount,
			deleted_lines: callCount * linesPerCall,
			deleted_ephemeral_queries: 0,
		});
		assert.equal(perCallCounts, 0, "selection counting must not issue one COUNT per call");
		const started = Date.now();
		const deleted = database.deleteCalls({ ...selection, confirm: true });
		const elapsed = Date.now() - started;
		assert.deepEqual(deleted, {
			deleted_calls: callCount,
			deleted_lines: callCount * linesPerCall,
			deleted_ephemeral_queries: 0,
		});
		assert.ok(elapsed < 1000, `multi-call delete took ${elapsed}ms`);
		assert.equal(perCallCounts, 0);
		assert.equal(database.stats().calls, 1);
		assert.equal(database.stats().lines, 3);
		assert.equal(database.getCall(currentId).id, currentId);
	} finally {
		database.db.prepare = realPrepare;
	}
});

test("db: getLines SQL pushdown parity across all filters", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_pushdown";
	database.createCall(callRec(id));
	const all = [];
	let seq = 0;
	const perStream = { stdout: 0, stderr: 0 };
	for (let i = 0; i < 40; i++) {
		const stream = i % 3 === 0 ? "stderr" : "stdout";
		const lineNo = ++perStream[stream];
		const text = i % 4 === 0
			? `WARN alpha ${i}`
			: i % 5 === 0
				? "beta[broken"
				: `plain line ${i}`;
		all.push({ seq: ++seq, stream, line_no: lineNo, text, id: seq, call_id: id });
	}
	database.appendLines(id, all.map(({ seq, stream, line_no, text }) => ({ seq, stream, line_no, text })));

	const reference = (filter = {}) => {
		const matcher = filter.pattern
			? filter.regex === false
				? (text) => text.toLowerCase().includes(filter.pattern.toLowerCase())
				: (() => {
					try {
						const re = new RegExp(filter.pattern, "i");
						return (text) => re.test(text);
					} catch {
						const needle = filter.pattern.toLowerCase();
						return (text) => text.toLowerCase().includes(needle);
					}
				})()
			: undefined;
		const matched = all.map((l) => ({ ...l })).filter((l) => {
			if (filter.stream && filter.stream !== "both" && l.stream !== filter.stream) return false;
			if (filter.start_line !== undefined && l.line_no < filter.start_line) return false;
			if (filter.end_line !== undefined && l.line_no > filter.end_line) return false;
			if (matcher && !matcher(l.text)) return false;
			return true;
		});
		let out = matched;
		if (filter.offset) out = out.slice(filter.offset);
		if (filter.tail !== undefined) out = out.slice(Math.max(0, out.length - filter.tail));
		if (filter.limit !== undefined) out = out.slice(0, filter.limit);
		return {
			lines: out,
			matched_count: matched.length,
			total_lines: all.length,
			truncated: out.length < matched.length,
			scanCapped: false,
			regexFallback: false,
			budgetExceeded: false,
			};
	};

	const filters = [
		{},
		{ stream: "stderr" },
		{ stream: "stdout", start_line: 2, end_line: 8 },
		{ start_line: 3, end_line: 3 },
		{ start_line: 100 },
		{ pattern: "alpha" },
		{ pattern: "alpha[", regex: false },
		{ pattern: "BETA\\[" },
		{ pattern: "nevermatches" },
		{ limit: 7 },
		{ offset: 5 },
		{ tail: 6 },
		{ limit: 0 },
		{ tail: 0 },
		{ offset: 5, tail: 6 },
		{ offset: 5, tail: 6, limit: 3 },
		{ offset: 5, limit: 4 },
		{ tail: 6, limit: 2 },
		{ offset: 100, tail: 3, limit: 2 },
		{ stream: "stdout", pattern: "line", start_line: 2, offset: 2, tail: 4, limit: 2 },
		{ stream: "stderr", pattern: "alpha", tail: 2, limit: 1 },
	];
	const normalize = (result) => ({ ...result, lines: result.lines.map((l) => ({ ...l })) });
	for (const filter of filters) {
		assert.deepEqual(
			normalize(database.getLines(id, filter)),
			normalize(reference(filter)),
			`parity failed for ${JSON.stringify(filter)}`,
		);
	}

	assert.throws(
		() => database.getLines(id, { pattern: "a".repeat(501) }),
		/500/,
	);
	assert.throws(
		() => database.getLines(id, { pattern: "a".repeat(501), regex: false }),
		/500/,
	);
});

test("db: makePatternMatcher exposes engine and degradation metadata", () => {
	const { makePatternMatcher, MAX_PATTERN_CHARS } = dbMod;
	assert.equal(MAX_PATTERN_CHARS, 500);
	assert.equal("MAX_REGEX_INPUT_CHARS" in dbMod, false, "2048-char regex input cap must be removed");
	const regex = makePatternMatcher({ pattern: "a.b" });
	assert.equal(regex("AXB"), true);
	assert.equal(regex("axxb"), false);
	assert.equal(regex.engine, "native");
	assert.equal(regex.regexFallback, false);
	const literal = makePatternMatcher({ pattern: "a.b", regex: false });
	assert.equal(literal("A.B"), true);
	assert.equal(literal("AXB"), false);
	assert.equal(literal.engine, "literal");
	assert.equal(literal.regexFallback, false);
	const fallback = makePatternMatcher({ pattern: "a[broken" });
	assert.equal(fallback("A[BROKEN"), true);
	assert.equal(fallback.engine, "literal");
	assert.equal(fallback.regexFallback, true);
	assert.equal(makePatternMatcher({ pattern: "" }), undefined);
	assert.equal(makePatternMatcher(), undefined);
	assert.throws(() => makePatternMatcher({ pattern: "x".repeat(MAX_PATTERN_CHARS + 1) }), /500/);
	assert.throws(
		() => makePatternMatcher({ pattern: "x".repeat(MAX_PATTERN_CHARS + 1), regex: false }),
		/500/,
	);
	// Full lines are tested, with no 2048-char input cap.
	const fullLine = makePatternMatcher({ pattern: "^a+$" });
	assert.equal(fullLine.engine, "native");
	assert.equal(fullLine("a".repeat(100 * 1024)), true);
	assert.equal(fullLine("short"), false);
});

test("db: isNativeSafeRegex screens common patterns and rejects catastrophic ones", () => {
	const { isNativeSafeRegex, makePatternMatcher } = dbMod;
	const approved = [
		"INFO", "\\bERROR\\b", "status=ok", "module=svc_(3|17)\\b", "(?:foo|bar)+",
		"(?:\\d{2}:){2}\\d{2}", "(\\d{1,3}\\.){3}\\d{1,3}", "CANARY-[0-9]{3}",
		"a.b", "^50$",
	];
	const rejected = [
		"(a+)+b", ".*.*.*b", "a+a+a+a+a+a+a+a+b", "a{1,100}a{1,100}.*b",
		"(?:(a|aa))+b", "(a|aa)+b",
		"^([A-z]|[\\-`])+b", "^([A-\u0130]|[j-z])+b",
		"a.*b|c", "$|(?:a|b)[^b].*\\s",
	];
	for (const pattern of approved) {
		assert.equal(isNativeSafeRegex(pattern), true, `should approve ${pattern}`);
		assert.equal(makePatternMatcher({ pattern }).engine, "native", pattern);
	}
	for (const pattern of rejected) {
		assert.equal(isNativeSafeRegex(pattern), false, `should reject ${pattern}`);
		assert.equal(makePatternMatcher({ pattern }).engine, "nfa", pattern);
	}
});

test("db: native screen over-approximates class first sets for ranges and non-ASCII atoms", (t) => {
	const { createRegexBudget, isNativeSafeRegex, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_class_first";
	database.createCall(callRec(id));
	const line = "_".repeat(65000);
	database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: line }]);
	const patterns = ["^([A-z]|[\\-`])+b", "^([A-\u0130]|[j-z])+b"];
	for (const pattern of patterns) {
		assert.equal(isNativeSafeRegex(pattern), false, pattern);
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.equal(matcher.engine, "nfa", pattern);
		const started = Date.now();
		assert.equal(matcher(line), false, pattern);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 3000, `${pattern} on a 65k adversarial line took ${elapsed}ms`);
		assert.deepEqual(database.getLines(id, { pattern, regex_budget: createRegexBudget(10000) }).lines, [], pattern);
		assert.equal(matcher("___b"), true, pattern);
	}
	// Common ASCII range classes that are not ambiguous still stay on the native fast path.
	assert.equal(makePatternMatcher({ pattern: "CANARY-[0-9]{3}" }).engine, "native");
	assert.equal(makePatternMatcher({ pattern: "[A-z]" }).engine, "native");
});

test("db: heavy quantifiers in any top-level alternative cannot bypass the native screen", (t) => {
	const { createRegexBudget, isNativeSafeRegex, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_alt_heavy";
	database.createCall(callRec(id));
	const cases = [
		["a.*b|c", "a".repeat(60000), false],
		["$|(?:a|b)[^b].*\\s", "a".repeat(60000), true],
	];
	cases.forEach(([pattern, line], i) => {
		database.appendLines(id, [{ seq: i + 1, stream: "stdout", line_no: i + 1, text: line }]);
	});
	for (const [pattern, line, expected] of cases) {
		assert.equal(isNativeSafeRegex(pattern), false, pattern);
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.equal(matcher.engine, "nfa", pattern);
		const started = Date.now();
		assert.equal(matcher(line), expected, pattern);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 3000, `${pattern} on a 60k adversarial line took ${elapsed}ms`);
	}
	assert.deepEqual(database.getLines(id, { pattern: "a.*b|c", regex_budget: createRegexBudget(10000) }).lines, []);
	// `$` alone matches the end of every line, so both lines match (NFA agrees with JS RegExp).
	assert.equal(database.getLines(id, { pattern: "$|(?:a|b)[^b].*\\s", regex_budget: createRegexBudget(10000) }).matched_count, 2);
});

test("db: non-ASCII /i canonicalization ambiguity is routed to the linear NFA", (t) => {
	const { createRegexBudget, isNativeSafeRegex, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_unicode_fold";
	database.createCall(callRec(id));
	const line = "\u03c3".repeat(60000) + "!"; // sigma, matches /i both σ and ς
	database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: line }]);
	const patterns = ["^(?:σ|ς)+b", "^(?:β|ϐ)+b", "^(?:σ|ς){40}b", "^(?:σ|ς)+b|z"];
	for (const pattern of patterns) {
		assert.equal(isNativeSafeRegex(pattern), false, pattern);
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.equal(matcher.engine, "nfa", pattern);
		const started = Date.now();
		assert.equal(matcher(line), false, pattern);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 3000, `${pattern} on a 60k adversarial line took ${elapsed}ms`);
	}
	assert.deepEqual(database.getLines(id, { pattern: "^(?:σ|ς)+b", regex_budget: createRegexBudget(10000) }).lines, []);
	// Non-ASCII /i alternation still matches correctly on short inputs.
	assert.equal(makePatternMatcher({ pattern: "^(?:σ|ς)+b" })("σςb"), true);
});

test("db: native fast path scans 50k absent-pattern lines quickly with exact JS semantics", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget, makePatternMatcher } = dbMod;
	const id = "20260110_100000_000_native_fast";
	database.createCall(callRec(id));
	const filler = "x".repeat(200);
	database.appendLines(
		id,
		Array.from({ length: 50000 }, (_, i) => ({
			seq: i + 1,
			stream: "stdout",
			line_no: i + 1,
			text: i % 1000 === 0 ? `line ${i} \u0130 [] ] [\\d-a]` : filler,
		})),
	);
	for (const pattern of ["INFO", "\\bERROR\\b", "status=ok"]) {
		assert.equal(makePatternMatcher({ pattern }).engine, "native", pattern);
		const started = Date.now();
		const result = database.getLines(id, { pattern, regex_budget: createRegexBudget(10000) });
		const elapsed = Date.now() - started;
		assert.equal(result.matched_count, 0, pattern);
		assert.equal(result.budgetExceeded, false, pattern);
		assert.ok(elapsed < 3000, `${pattern} on 50k lines took ${elapsed}ms`);
	}
	// Case-insensitive native semantics match JS RegExp exactly on Unicode and Annex B quirks.
	for (const [pattern, sample] of [
		["i", "\u0130"],
		["[]]", "]"],
		["[^]]", "a]"],
		["[\\d-a]", "a"],
		["[\\d-a]", "-"],
		["[A-z]", "["],
	]) {
		const matcher = makePatternMatcher({ pattern });
		assert.equal(matcher.engine, "native", pattern);
		assert.equal(matcher(sample), new RegExp(pattern, "i").test(sample), `${pattern} on ${JSON.stringify(sample)}`);
	}
});

test("db: regex matching is bounded on very long lines", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_longregex";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "a".repeat(100 * 1024) },
		{ seq: 2, stream: "stdout", line_no: 2, text: "short" },
	]);
	const result = database.getLines(id, { pattern: "^a+$" });
	assert.equal(result.matched_count, 1);
	assert.equal(result.total_lines, 2);
	assert.equal(result.lines[0].line_no, 1);
});

test("db: findFirstMatch streams with a bounded per-call scan and returns the first match", (t) => {
	const { database } = newDB(t);
	const early = "20260110_100000_000_firstmatch";
	const late = "20260110_100000_000_latematch";
	database.createCall(callRec(early));
	database.createCall(callRec(late));
	const earlyLines = [];
	const lateLines = [];
	for (let i = 1; i <= 6000; i++) {
		earlyLines.push({
			seq: i,
			stream: "stdout",
			line_no: i,
			text: i === 1 ? "FIRST-MATCH early" : `filler-${i}`,
		});
		lateLines.push({
			seq: i,
			stream: "stdout",
			line_no: i,
			text: i === 5500 ? "LATE-MATCH" : `filler-${i}`,
		});
	}
	database.appendLines(early, earlyLines);
	database.appendLines(late, lateLines);

	const first = database.findFirstMatch(early, { pattern: "FIRST-MATCH" });
	assert.equal(first?.line_no, 1);
	assert.equal(first?.text, "FIRST-MATCH early");
	// Prefix resolution and pushed-down stream/line range filters work identically.
	assert.equal(database.findFirstMatch("20260110_100000_000_first", { pattern: "FIRST-MATCH" })?.line_no, 1);
	assert.equal(database.findFirstMatch(early, { pattern: "^filler-1$", stream: "stderr" }), undefined);
	assert.equal(database.findFirstMatch(early, { pattern: "^filler-1$", start_line: 2 }), undefined);
	assert.equal(database.findFirstMatch(early, { pattern: "^filler-2$", start_line: 2, end_line: 3 })?.line_no, 2);
	// A pattern with no mandatory SQL literal still honors the 5000-line per-call cap.
	assert.equal(database.findFirstMatch(late, { pattern: "[A-Z]+-[M]A[T]C[H]" }), undefined);
	// A mandatory-literal SQL prefilter skips filler rows before the cap, finding a late match cheaply.
	assert.equal(database.findFirstMatch(late, { pattern: "LATE-MATCH" })?.line_no, 5500);
	assert.equal(database.findFirstMatch(early), undefined);
	assert.equal(database.findFirstMatch("missing-call", { pattern: "FIRST-MATCH" }), undefined);
});

test("db: findFirstMatch optional out reports regexFallback and budgetExceeded", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget } = dbMod;
	const id = "20260110_100000_000_firstmatch_out";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "needle in line" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "needle[ literal" },
	]);

	const normalOut = {};
	assert.equal(database.findFirstMatch(id, { pattern: "needle" }, undefined, normalOut)?.line_no, 1);
	assert.deepEqual(normalOut, { regexFallback: false, budgetExceeded: false });

	const fallbackOut = {};
	assert.equal(database.findFirstMatch(id, { pattern: "needle[" }, undefined, fallbackOut)?.line_no, 2);
	assert.deepEqual(fallbackOut, { regexFallback: true, budgetExceeded: false });

	const expired = createRegexBudget(0);
	expired.deadlineMs = Date.now() - 1;
	const expiredOut = {};
	assert.equal(database.findFirstMatch(id, { pattern: "needle" }, expired, expiredOut), undefined);
	assert.deepEqual(expiredOut, { regexFallback: false, budgetExceeded: true });
	// Existing 3-arg callers remain unaffected.
	assert.equal(database.findFirstMatch(id, { pattern: "needle" }, expired), undefined);
	assert.equal(database.findFirstMatch(id, { pattern: "needle" })?.line_no, 1);
});

test("db: nested-quantifier regex patterns evaluate quickly across matcher and DB APIs", (t) => {
	const { createRegexBudget, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_nfa_nested";
	database.createCall(callRec(id));
	const allA = "a".repeat(2000);
	const endsWithB = allA + "b";
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: allA },
		{ seq: 2, stream: "stdout", line_no: 2, text: endsWithB },
	]);
	for (const pattern of ["(a+)+b", "(\\w+)+b", "(a|aa)+b", "(?:a|aa)+b", "(a{2,3})+b"]) {
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.ok(matcher, pattern);
		assert.equal(matcher.engine, "nfa", pattern);
		const noMatchStart = Date.now();
		assert.equal(matcher(allA), false, `${pattern} should not match all-a line`);
		assert.ok(Date.now() - noMatchStart < 3000, `evaluating ${pattern} negative took too long`);
		const matchStart = Date.now();
		assert.equal(matcher(endsWithB), true, `${pattern} should match trailing b`);
		assert.ok(Date.now() - matchStart < 3000, `evaluating ${pattern} positive took too long`);
		assert.deepEqual(database.getLines(id, { pattern, regex_budget: createRegexBudget(10000) }).lines.map((l) => l.line_no), [2], pattern);
		assert.equal(database.findFirstMatch(id, { pattern })?.line_no, 2, pattern);
		assert.deepEqual(
			database.listCallsWithMatches({ output_pattern: pattern }).calls.map((c) => c.id),
			[id],
			pattern,
		);
		// Literal mode still accepts the same text.
		assert.equal(makePatternMatcher({ pattern, regex: false })(`literal ${pattern}`), true);
	}
	assert.equal(database.getLines(id, { pattern: "(a+)+b", regex: false }).matched_count, 0);
});

test("db: regex tests full 64 KiB lines with no 2048-char truncation", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_full_line";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "a".repeat(60 * 1024) + "TAILCANARY_END" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "short" },
	]);
	const started = Date.now();
	const tail = database.getLines(id, { pattern: "TAILCANARY_END" });
	assert.equal(tail.matched_count, 1);
	assert.equal(tail.lines[0].line_no, 1);
	assert.equal(tail.budgetExceeded, false);
	assert.ok(Date.now() - started < 3000, "regex on a 64 KiB line took too long");
	// Anchored patterns must see past the old 2048-char cap too.
	assert.equal(database.getLines(id, { pattern: "^a+TAILCANARY_END$" }).matched_count, 1);
	assert.equal(database.getLines(id, { pattern: "^a+$" }).matched_count, 0);
});

test("db: overlapping unparenthesized catastrophic quantifiers evaluate quickly", (t) => {
	const { createRegexBudget, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_redos";
	database.createCall(callRec(id));
	const allA = "a".repeat(2000);
	const endsWithB = allA + "b";
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: allA },
		{ seq: 2, stream: "stdout", line_no: 2, text: endsWithB },
	]);
	const patterns = [
		".*.*.*b",
		".*.*.*.*.*b",
		"a+a+a+a+a+a+a+a+b",
		"a*a*a*a*a*a*a*a*b",
		"[a]+[a]+[a]+b",
		"a{1,100}a{1,100}.*b",
		"(a|aa)+a{1,100}b",
	];
	for (const pattern of patterns) {
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.ok(matcher, pattern);
		assert.equal(matcher.engine, "nfa", pattern);
		const noMatchStart = Date.now();
		assert.equal(matcher(allA), false, pattern);
		assert.ok(Date.now() - noMatchStart < 3000, `evaluating ${pattern} negative took too long`);
		const matchStart = Date.now();
		assert.equal(matcher(endsWithB), true, pattern);
		assert.ok(Date.now() - matchStart < 3000, `evaluating ${pattern} positive took too long`);
		assert.deepEqual(database.getLines(id, { pattern, regex_budget: createRegexBudget(10000) }).lines.map((l) => l.line_no), [2], pattern);
		assert.equal(database.findFirstMatch(id, { pattern })?.line_no, 2, pattern);
		assert.deepEqual(
			database.listCallsWithMatches({ output_pattern: pattern }).calls.map((c) => c.id),
			[id],
			pattern,
		);
		// Literal mode remains available as the escape hatch.
		assert.equal(makePatternMatcher({ pattern, regex: false })("literal " + pattern), true);
	}
});

test("db: NFA adversarial patterns stay linear on 2k-20k char lines", () => {
	const { createRegexBudget, makePatternMatcher } = dbMod;
	const cases = [
		["(a+)+b", "a".repeat(20000), false],
		["(a+)+b", "a".repeat(20000) + "b", true],
		[".*.*.*b", "a".repeat(10000), false],
		[".*.*.*b", "a".repeat(10000) + "b", true],
		["a{1,100}a{1,100}.*b", "a".repeat(2000), false],
		["a{1,100}a{1,100}.*b", "a".repeat(2000) + "b", true],
		["(?:(a|aa))+b", "a".repeat(10000), false],
		["(?:(a|aa))+b", "a".repeat(10000) + "b", true],
	];
	for (const [pattern, line, expected] of cases) {
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.ok(matcher, pattern);
		assert.equal(matcher.engine, "nfa", pattern);
		const started = Date.now();
		assert.equal(matcher(line), expected, pattern);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 3000, `${pattern} on ${line.length} chars took ${elapsed}ms`);
	}
});

test("db: invalid regex falls back loudly to literal substring", (t) => {
	const { database } = newDB(t);
	const { makePatternMatcher } = dbMod;
	const id = "20260110_100000_000_invalid_regex";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "contains foo[ literal" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "unrelated line" },
	]);
	const matcher = makePatternMatcher({ pattern: "foo[" });
	assert.equal(matcher.engine, "literal");
	assert.equal(matcher.regexFallback, true);
	const lines = database.getLines(id, { pattern: "foo[" });
	assert.equal(lines.regexFallback, true);
	assert.equal(lines.budgetExceeded, false);
	assert.deepEqual(lines.lines.map((l) => l.line_no), [1]);
	const listed = database.listCallsWithMatches({ output_pattern: "foo[" });
	assert.equal(listed.regexFallback, true);
	assert.deepEqual(listed.calls.map((c) => c.id), [id]);
	assert.equal(database.getLines(id, { pattern: "foo[", regex: false }).regexFallback, false);
});

test("db: NFA matcher parity with JS RegExp on representative patterns", () => {
	const { makePatternMatcher } = dbMod;
	const samples = [
		"", "a", "A", "aa", "aaa", "b", "ab", "aab", "a.b", "axb",
		"foo and 12:34:56", "bar and 192.168.1.10", "line1\nline2", "one two three",
		"can't", "CANARY-789", "a_b", "  \t x", "\u00e9", "x\r\ny", "hello world",
		"(a+)+b", "a+a+a+a+b", "ababab", "xyz", "ALPHA", "z", "0", "_", "-",
		"a".repeat(50) + "b", "12:34", "999.999.999.999", "alpha[broken", "a]b",
		"a\0b", "a+b", "A-Z", "[]", "foo\u2028bar", "\u0130", "\u212A", "\u017F", "[]]", "a]", "[\d-a]", "[",
	];
	const patterns = [
		"^a+$", "a.b", "^[a-z]+$", "[A-Z]{3}", "[^0-9]+", "[a-f0-9]{2}",
		"\\d{2}:\\d{2}", "(?:foo|bar)+", "CANARY-\\d{3}", "\\bfoo\\b", "\\Boo",
		"^$", "^.*$", "a*?b", "a+?b", "a??b", "a{2,4}b", "a{2}b", "a{2,}b",
		"(a|aa)+b", "(\\w+)+b", "\\s+", "\\S+", "\\D+", "\\W+", "\\n|\\r",
		"\\.", "a\\+b", "a\\[b", "a\\]b", "a{1,3}?a{1,3}?b", "((a|b)+c)+d",
		"^[A-Za-z0-9_]+$", "[\\d\\s]+", "a\\0b", "\u00e9+", "a$", "[]", "[^]",
		"[A-z]", "a\\x62", "a\\u0062", "[]]", "[^]]", "[\\d-a]", "i", "\\u0130",
		"^([A-z]|[\\-`])+b", "^([A-\u0130]|[j-z])+b", "a.*b|c", "$|(?:a|b)[^b].*\\s",
	];
	for (const pattern of patterns) {
		const re = new RegExp(pattern, "i");
		const nfa = makePatternMatcher({ pattern });
		const compiled = compileSafeRegex(pattern);
		assert.ok(nfa, pattern);
		for (const sample of samples) {
			assert.equal(
				nfa(sample),
				re.test(sample),
				`parity failed for /${pattern}/i on ${JSON.stringify(sample)}`,
			);
			assert.equal(
				compiled.test(sample),
				re.test(sample),
				`NFA parity failed for /${pattern}/i on ${JSON.stringify(sample)}`,
			);
		}
	}
});

test("db: epsilon-cycle patterns terminate and compiled NFAs are cached", () => {
	const { makePatternMatcher } = dbMod;
	for (const pattern of ["(a*)*b", "(?:a?)*b", "((a*)*)*b", "(|a)*b"]) {
		const nfa = compileSafeRegex(pattern);
		assert.equal(compileSafeRegex(pattern), nfa, `cache miss for ${pattern}`);
		const matcher = makePatternMatcher({ pattern });
		assert.equal(nfa.test("a".repeat(2000)), false, pattern);
		assert.equal(nfa.test("a".repeat(2000) + "b"), true, pattern);
		assert.equal(matcher("a".repeat(2000) + "b"), true, pattern);
	}
});

test("db: unsupported NFA syntax and compilation limits fall back to literal substring", () => {
	const { makePatternMatcher } = dbMod;
	const unsupported = [
		"(a)\\1",
		"a(?=b)",
		"a(?!b)",
		"(?<=a)b",
		"(?<!a)b",
		"(?<name>a)",
		"(?i)a",
		"a**",
		"[z-a]",
		"a{1,1001}",
		"(".repeat(33) + "a" + ")".repeat(33),
		"(?:a{50}){50}", // > 4000 compiled NFA states
		"\\q",
		"a[unterminated",
	];
	for (const pattern of unsupported) {
		assert.throws(() => compileSafeRegex(pattern), SyntaxError, pattern);
		const matcher = makePatternMatcher({ pattern });
		assert.ok(matcher, pattern);
		if (dbMod.isNativeSafeRegex(pattern)) {
			// Valid JS regex that the NFA cannot compile still runs natively and exactly.
			assert.equal(matcher.engine, "native", pattern);
			assert.equal(matcher.regexFallback, false, pattern);
			assert.equal(matcher("a".repeat(1001)), new RegExp(pattern, "i").test("a".repeat(1001)), pattern);
		} else {
			assert.equal(matcher.engine, "literal", pattern);
			assert.equal(matcher.regexFallback, true, pattern);
			assert.equal(matcher(`prefix ${pattern} suffix`), true, pattern);
			assert.equal(matcher("unrelated text"), false, pattern);
		}
	}
});

test("db: group prefixes and bounded quantifiers are accepted and match correctly", (t) => {
	const { makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_safe_regex";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "foo and 12:34:56" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "bar and 192.168.1.10" },
		{ seq: 3, stream: "stdout", line_no: 3, text: "aaaab and CANARY-789 and a.b" },
	]);
	const cases = [
		["(?:foo|bar)+", [1, 2]],
		["(?:\\d{2}:){2}\\d{2}", [1]],
		["(?:a{2})+b", [3]],
		["(\\d{1,3}\\.){3}\\d{1,3}", [2]],
		["CANARY-[0-9]{3}", [3]],
		["a.b", [3]],
	];
	for (const [pattern, expectedLineNos] of cases) {
		const matcher = makePatternMatcher({ pattern });
		assert.ok(matcher, pattern);
		assert.deepEqual(
			database.getLines(id, { pattern }).lines.map((l) => l.line_no),
			expectedLineNos,
			pattern,
		);
	}
});

test("db: regex wall-clock budget throws and can be shared across matchers", (t) => {
	const { makePatternMatcher, createRegexBudget, REGEX_BUDGET_ERROR } = dbMod;
	const budget = createRegexBudget(0);
	budget.deadlineMs = Date.now() - 1;
	const a = makePatternMatcher({ pattern: "a+" }, budget);
	const b = makePatternMatcher({ pattern: "b+" }, budget);
	assert.throws(() => a("aaa"), new RegExp(REGEX_BUDGET_ERROR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	assert.equal(budget.calls, 0);
	// Literal mode is not subject to the regex budget.
	const literal = makePatternMatcher({ pattern: "aaa", regex: false }, createRegexBudget(0));
	assert.equal(literal("xaaay"), true);

	// A shared budget is enforced across matchers on every call (not just every 100 calls).
	const shared = createRegexBudget(1000);
	const first = makePatternMatcher({ pattern: "a+" }, shared);
	const second = makePatternMatcher({ pattern: "b+" }, shared);
	assert.equal(first("aaa"), true);
	assert.equal(second("bbb"), true);
	shared.deadlineMs = Date.now() - 1;
	assert.throws(() => second("bbb"), /Regex scan time budget exceeded/);
	assert.equal(shared.calls, 2);
});

test("db: heavy NFA budget expiry returns partial results instead of throwing", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget } = dbMod;
	const id = "20260110_100000_000_heavy_nfa";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "a".repeat(400) + "b" },
		...Array.from({ length: 8 }, (_, i) => ({
			seq: i + 2,
			stream: "stdout",
			line_no: i + 2,
			text: "a".repeat(2048),
		})),
	]);
	const pattern = "(?:a|aa){400}b";
	const started = Date.now();
	const lines = database.getLines(id, { pattern });
	assert.equal(lines.budgetExceeded, true);
	assert.equal(lines.truncated, true);
	assert.deepEqual(lines.lines.map((l) => l.line_no), [1], "partial results before expiry");
	assert.ok(Date.now() - started < 2000, "getLines overshot the regex budget");

	// A call with no early match expires the shared list budget before finding anything.
	const listId = "20260110_100000_001_heavy_nfa";
	database.createCall(callRec(listId, { started_at: "2026-01-11T10:00:00.000Z" }));
	database.appendLines(
		listId,
		Array.from({ length: 8 }, (_, i) => ({
			seq: i + 1,
			stream: "stdout",
			line_no: i + 1,
			text: "a".repeat(2048),
		})),
	);
	const listed = database.listCallsWithMatches({
		output_pattern: pattern,
		regex_budget: createRegexBudget(150),
	});
	assert.equal(listed.budgetExceeded, true);
	assert.equal(listed.scanCapped, true);
	assert.deepEqual(listed.calls, []);
	assert.equal(database.findFirstMatch(listId, { pattern }, createRegexBudget(100)), undefined);
	assert.ok(Date.now() - started < 6000, "heavy NFA DB calls overshot the regex budget");
});

test("db: listCallsWithMatches and findFirstMatch share regex_budget", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget } = dbMod;
	const id = "20260110_100000_000_shared_budget";
	database.createCall(callRec(id));
	database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: "needle in line" }]);
	const budget = createRegexBudget(1000);
	assert.equal(
		database.listCallsWithMatches({ output_pattern: "needle", regex_budget: budget }).calls.length,
		1,
	);
	assert.equal(budget.calls, 1);
	// Expiring the same budget must abort the snippet lookup before its first test.
	budget.deadlineMs = Date.now() - 1;
	assert.equal(database.findFirstMatch(id, { pattern: "needle" }, budget), undefined);
	assert.equal(budget.calls, 1);
	assert.equal(database.findFirstMatch(id, { pattern: "needle" })?.line_no, 1);
});

test("db: getCall rejects empty and blank IDs instead of matching LIKE '%%'", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_blankcheck";
	database.createCall(callRec(id));
	database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: "only call" }]);

	for (const blank of ["", " ", "\t\n ", "   "]) {
		assert.throws(() => database.getCall(blank), /Invalid call ID/, `getCall(${JSON.stringify(blank)})`);
		assert.throws(() => database.getLines(blank, { pattern: "only" }), /Invalid call ID/);
		assert.throws(() => database.findFirstMatch(blank, { pattern: "only" }), /Invalid call ID/);
	}
	// With multiple calls, a blank ID must not trigger ambiguity either.
	database.createCall(callRec("20260111_100000_000_another1"));
	assert.throws(() => database.getCall(""), /Invalid call ID/);
	assert.equal(database.getCall(id).id, id);
});

test("db: bounded outer repetition over variable inner quantifiers is routed to the linear NFA", (t) => {
	const { createRegexBudget, isNativeSafeRegex, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_expansion";
	database.createCall(callRec(id));
	const cases = [
		["(a?){20}b", "a".repeat(5000), false],
		["(a{0,2}){12}b", "a".repeat(5000), false],
		["(a|b?){20}c", "a".repeat(5000), false],
		["^(?:(a|)a)+b", "a".repeat(100), false],
		["^(?:(a|)a)+b", "a".repeat(60 * 1024), false],
	];
	for (const [pattern, line, expected] of cases) {
		assert.equal(isNativeSafeRegex(pattern), false, `should reject ${pattern}`);
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.equal(matcher.engine, "nfa", pattern);
		const started = Date.now();
		assert.equal(matcher(line), expected, `${pattern} on ${line.length} chars`);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 3000, `${pattern} on ${line.length} chars took ${elapsed}ms`);
	}
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "a".repeat(5000) },
		{ seq: 2, stream: "stdout", line_no: 2, text: "a".repeat(5000) + "b" },
	]);
	const result = database.getLines(id, { pattern: "(a?){20}b", regex_budget: createRegexBudget(10000) });
	assert.equal(result.budgetExceeded, false);
	assert.deepEqual(result.lines.map((l) => l.line_no), [2]);

	// Fixed or absent inner quantifiers stay on the native fast path.
	for (const pattern of [
		"(?:\\d{2}:){2}\\d{2}",
		"(?:foo|bar)+",
		"(\\d{1,3}\\.){3}\\d{1,3}",
	]) {
		assert.equal(isNativeSafeRegex(pattern), true, `should approve ${pattern}`);
		assert.equal(makePatternMatcher({ pattern }).engine, "native", pattern);
	}
	// Unbounded outer repeat over a fixed-step quantified group is routed to the NFA.
	assert.equal(isNativeSafeRegex("(?:a{2})+b"), false);
	assert.equal(makePatternMatcher({ pattern: "(?:a{2})+b" }).engine, "nfa");
});

test("db: fixed-step quantified groups are routed to the linear NFA on 60 KiB adversarial lines", (t) => {
	const { createRegexBudget, isNativeSafeRegex, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_fixed_step";
	database.createCall(callRec(id));
	const line = "a".repeat(60 * 1024);
	database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: line }]);
	const cases = [
		["(?:a{2})+b", "a".repeat(10) + "b"],
		["(?:a{2})+a?b", "a".repeat(10) + "ab"],
		["(?:a{2})+a{0,16}b", "a".repeat(10) + "aaab"],
		["(?:a{50})+b", "a".repeat(50) + "b"],
		["(?:a{2})+(?:a{3})+(?:a{5})+b", "a".repeat(10) + "b"],
	];
	for (const [pattern, positive] of cases) {
		assert.equal(isNativeSafeRegex(pattern), false, `should reject ${pattern}`);
		const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
		assert.equal(matcher.engine, "nfa", pattern);
		const started = Date.now();
		assert.equal(matcher(line), false, `${pattern} on ${line.length} chars`);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 30000, `${pattern} on ${line.length} chars took ${elapsed}ms`);
		const result = database.getLines(id, { pattern, regex_budget: createRegexBudget(10000) });
		assert.equal(result.regexFallback, false, pattern);
		assert.equal(result.budgetExceeded, false, pattern);
		assert.deepEqual(result.lines, [], pattern);
		assert.equal(
			makePatternMatcher({ pattern })(positive),
			true,
			`${pattern} should match ${JSON.stringify(positive)}`,
		);
	}
	assert.equal(makePatternMatcher({ pattern: "(?:a{2})+b" })(line + "b"), true);
});

test("db: cumulative bounded-quantifier expansion is routed to the linear NFA", (t) => {
	const { createRegexBudget, isNativeSafeRegex, makePatternMatcher } = dbMod;
	const pattern = "a{0,5}b{0,5}c{0,5}d{0,5}e{0,5}f{0,5}z";
	assert.equal(isNativeSafeRegex(pattern), false, `should reject ${pattern}`);
	const matcher = makePatternMatcher({ pattern }, createRegexBudget(10000));
	assert.equal(matcher.engine, "nfa", pattern);
	const line = "a".repeat(60 * 1024);
	const started = Date.now();
	assert.equal(matcher(line), false, pattern);
	assert.ok(Date.now() - started < 3000, `${pattern} on 60k chars took too long`);
	assert.equal(matcher("aaabbbcccdddeeefffz"), true, pattern);
});

test("db: requiredLiteral ignores escaped and character-class parens inside groups", (t) => {
	const { database } = newDB(t);
	const { makePatternMatcher } = dbMod;
	const id = "20260110_100000_000_req_parens";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "ij" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "a)cdefghij" },
		{ seq: 3, stream: "stdout", line_no: 3, text: "ax)ycdefghij" },
		{ seq: 4, stream: "stdout", line_no: 4, text: "unrelated" },
		{ seq: 5, stream: "stdout", line_no: 5, text: "ijk" },
		{ seq: 6, stream: "stdout", line_no: 6, text: "a)cdefghijk" },
		{ seq: 7, stream: "stdout", line_no: 7, text: "ax)ycdefghijk" },
		{ seq: 8, stream: "stdout", line_no: 8, text: "ax)y(cdefghijk" },
	]);
	const cases = [
		["(a\\)cdefgh)?ij", [1, 2, 3, 5, 6, 7, 8]],
		["(a[)]cdefgh)?ij", [1, 2, 3, 5, 6, 7, 8]],
		["(a(?:x\\)y)cdefgh)?ij", [1, 2, 3, 5, 6, 7, 8]],
	];
	for (const [pattern, expectedLineNos] of cases) {
		assert.equal(isNativeSafeRegex(pattern), true, `should approve ${pattern}`);
		assert.equal(makePatternMatcher({ pattern }).engine, "native", pattern);
		// Optional-group text must never leak into requiredLiteral; "ij" is too short to extract.
		assert.equal(requiredLiteral(pattern), undefined, pattern);
		const result = database.getLines(id, { pattern });
		assert.equal(result.regexFallback, false, pattern);
		assert.equal(result.budgetExceeded, false, pattern);
		assert.deepEqual(result.lines.map((l) => l.line_no), expectedLineNos, pattern);
	}
	// With a >=3-char mandatory suffix, the SQL prefilter extracts exactly that suffix
	// and still finds every match (including the optional group omitted).
	for (const [pattern, expectedLineNos] of [
		["^(a\\)cdefgh)?ijk$", [5, 6]],
		["^(a[)]cdefgh)?ijk$", [5, 6]],
		["^(a(?:x\\)y)cdefgh)?ijk$", [5, 7]],
		["^(a(?:x\\)y)[(]cdefgh)?ijk$", [5, 8]],
	]) {
		assert.equal(isNativeSafeRegex(pattern), true, `should approve ${pattern}`);
		assert.equal(requiredLiteral(pattern), "ijk", pattern);
		const result = database.getLines(id, { pattern });
		assert.equal(result.regexFallback, false, pattern);
		assert.equal(result.budgetExceeded, false, pattern);
		assert.deepEqual(result.lines.map((l) => l.line_no), expectedLineNos, pattern);
	}
});

test("db: requiredLiteral never produces false negatives for native-approved patterns", (t) => {
	const { database } = newDB(t);
	const id = "20260110_100000_000_req_literal";
	database.createCall(callRec(id));
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: "ij" },
		{ seq: 2, stream: "stdout", line_no: 2, text: "ok" },
		{ seq: 3, stream: "stdout", line_no: 3, text: "a(b)cdefghij" },
		{ seq: 4, stream: "stdout", line_no: 4, text: "x(y)ERROR ok" },
	]);
	assert.deepEqual(database.getLines(id, { pattern: "(a(b)cdefgh)?ij" }).lines.map((l) => l.line_no), [1, 3]);
	assert.deepEqual(database.getLines(id, { pattern: "(x(y)ERROR)?ok" }).lines.map((l) => l.line_no), [2, 4]);
	assert.equal(database.getLines(id, { pattern: "(a(b)cdefgh)?ij" }).regexFallback, false);
	assert.equal(database.getLines(id, { pattern: "(x(y)ERROR)?ok" }).regexFallback, false);

	// Nested groups must not leak inner mandatory text into requiredLiteral.
	for (const [pattern, sample] of [
		["(a(b)cdefgh)?ij", "ij"],
		["(x(y)ERROR)?ok", "ok"],
		["(a(b(c)XYZ)?1234)?mnop", "mnop"],
		["(a(b)cdefgh)?ijklmn", "ijklmn"],
	]) {
		const literal = requiredLiteral(pattern);
		if (literal !== undefined) {
			assert.ok(sample.toLowerCase().includes(literal), `${pattern} literal ${literal} absent from ${sample}`);
		}
		assert.equal(new RegExp(pattern, "i").test(sample), true);
	}

	// Deterministic differential/fuzz check over native-approved patterns and candidate strings.
	let seed = 0x5eed1234;
	const rand = (n) => {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		return seed % n;
	};
	const atoms = [
		"abc", "def", "foo", "bar", "INFO", "ok", "ij", "a", "b", "c", "\\d", "[ab]",
		"(?:ab|cd)", "(a|b)", "(a?b)", "(a(b)cdefgh)?", "(x(y)ERROR)?", "\\.", "a\\+b", "[^x]",
		"(a\\)cdefgh)?", "(a[)]cdefgh)?", "(a(?:x\\)y)cdefgh)?", "(a\\(b\\)c)?", "[()](a(b)foo)?",
	];
	const quants = ["", "", "", "", "?", "{2}", "{1,2}", "{0,2}"];
	const alphabet = "abcdefghijko xyzINFO0123456789.+[]()|?*".split("");
	const samples = [
		"", "a", "ab", "ij", "ok", "ERROR", "cdefgh", "a(b)cdefghij", "x(y)ERROR ok",
		"a)cdefghij", "ax)ycdefghij", "a(?:x)y", "192.168.1.10", "a+b", "aab", "12:34:56",
		"foo", "bar", "ababab", "xyz",
	];
	for (let i = 0; i < 40; i++) {
		let s = "";
		const len = rand(12);
		for (let j = 0; j < len; j++) s += alphabet[rand(alphabet.length)];
		samples.push(s);
	}
	let checked = 0;
	const checkPattern = (pattern) => {
		if (!isNativeSafeRegex(pattern)) return;
		const literal = requiredLiteral(pattern);
		if (literal === undefined) return;
		checked++;
		const re = new RegExp(pattern, "i");
		for (const sample of samples) {
			if (re.test(sample)) {
				assert.ok(
					sample.toLowerCase().includes(literal),
					`false negative: /${pattern}/i matches ${JSON.stringify(sample)} but requiredLiteral=${JSON.stringify(literal)}`,
				);
			}
		}
	};
	for (const pattern of [
		"INFO", "\\bERROR\\b", "status=ok", "module=svc_(3|17)\\b", "(?:foo|bar)+",
		"(?:\\d{2}:){2}\\d{2}", "(\\d{1,3}\\.){3}\\d{1,3}", "CANARY-[0-9]{3}",
		"a.b", "^50$", "(a(b)cdefgh)?ij", "(x(y)ERROR)?ok", "(a(b(c)XYZ)?1234)?mnop",
		"(a(b)cdefgh)?ijklmn", "foo\\(bar\\)baz", "abc\\*def", "[()](a(b)foo)?bar",
		"(a\\)cdefgh)?ij", "(a[)]cdefgh)?ij", "(a(?:x\\)y)cdefgh)?ij",
	]) {
		checkPattern(pattern);
	}
	for (let i = 0; i < 600; i++) {
		const parts = [];
		const count = 1 + rand(4);
		for (let j = 0; j < count; j++) {
			parts.push(atoms[rand(atoms.length)] + quants[rand(quants.length)]);
		}
		let pattern = parts.join("");
		if (rand(5) === 0) pattern += "|" + atoms[rand(atoms.length)] + quants[rand(quants.length)];
		checkPattern(pattern);
	}
	assert.ok(checked > 50, `expected many native patterns with requiredLiteral, got ${checked}`);
});

test("db: getLines reports scanCapped under a low output_max_lines scan cap without budget expiry", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget } = dbMod;
	const id = "20260110_100000_000_scancap1";
	database.createCall(callRec(id));
	database.appendLines(id, Array.from({ length: 10 }, (_, i) => ({
		seq: i + 1,
		stream: "stdout",
		line_no: i + 1,
		text: i === 8 ? "LATE-CANARY" : `filler-${i}`,
	})));
	const result = database.getLines(id, {
		// No mandatory SQL literal (only classes/quantifiers) so all rows are scanned.
		pattern: "[A-Z]{4}-[A-Z]{6}",
		output_max_lines: 5,
		regex_budget: createRegexBudget(10000),
	});
	assert.equal(result.scanCapped, true);
	assert.equal(result.budgetExceeded, false);
	assert.equal(result.regexFallback, false);
	assert.equal(result.matched_count, 0);
	assert.equal(result.truncated, true);
	assert.equal(result.lines.length, 0);

	const complete = database.getLines(id, {
		pattern: "LATE|CANARY",
		regex_budget: createRegexBudget(10000),
	});
	assert.equal(complete.scanCapped, false);
	assert.equal(complete.budgetExceeded, false);
	assert.equal(complete.matched_count, 1);
	assert.deepEqual(complete.lines.map((l) => l.line_no), [9]);
});

test("db: getLines tail + pattern scans 20k matches without N+1 hydration or unbounded buffering", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget } = dbMod;
	const id = "20260110_100000_000_big_tail";
	database.createCall(callRec(id));
	const total = 20000;
	database.appendLines(id, Array.from({ length: total }, (_, i) => ({
		seq: i + 1,
		stream: "stdout",
		line_no: i + 1,
		text: `NEEDLE line ${i}`,
	})));

	// Detect the old per-match `SELECT * FROM lines WHERE id = ?` hydration (N+1).
	const realPrepare = database.db.prepare.bind(database.db);
	let hydrations = 0;
	database.db.prepare = (sql, ...args) => {
		const stmt = realPrepare(sql, ...args);
		if (/^SELECT \* FROM lines WHERE id = \?$/i.test(String(sql).trim())) {
			const realGet = stmt.get.bind(stmt);
			stmt.get = (...getArgs) => {
				hydrations++;
				return realGet(...getArgs);
			};
		}
		return stmt;
	};
	try {
		const tailFilter = { pattern: "NEEDLE", tail: 5, regex_budget: createRegexBudget(10000) };
		database.getLines(id, tailFilter); // warm up statement cache before timing
		hydrations = 0;
		const started = Date.now();
		const result = database.getLines(id, tailFilter);
		const tailMs = Date.now() - started;
		assert.equal(hydrations, 0, "tail+pattern must not hydrate each match separately");
		assert.equal(result.matched_count, total);
		assert.equal(result.total_lines, total);
		assert.equal(result.truncated, true);
		assert.equal(result.scanCapped, false);
		assert.equal(result.budgetExceeded, false);
		assert.deepEqual(result.lines.map((l) => l.line_no), [19996, 19997, 19998, 19999, 20000]);
		assert.deepEqual(result.lines.map((l) => l.text), [
			"NEEDLE line 19995", "NEEDLE line 19996", "NEEDLE line 19997",
			"NEEDLE line 19998", "NEEDLE line 19999",
		]);

		// Bound runtime relative to one lightweight scan of the same rows, so the assertion
		// catches N+1 hydration without being sensitive to machine speed or parallel test load.
		const baseStart = Date.now();
		let scanned = 0;
		for (const _row of database.db.prepare(
			"SELECT id, seq, stream, line_no, text FROM lines WHERE call_id = ? ORDER BY seq ASC, id ASC",
		).iterate(id)) scanned++;
		const baselineMs = Date.now() - baseStart;
		assert.equal(scanned, total);
		assert.ok(
			tailMs <= Math.max(60, baselineMs * 2 + 40),
			`20k tail+pattern scan took ${tailMs}ms (lightweight baseline ${baselineMs}ms)`,
		);

		// Ring buffer + offset/tail/limit and non-tail early stop preserve exact semantics.
		const paged = database.getLines(id, {
			pattern: "NEEDLE", offset: 100, tail: 4, limit: 2,
			regex_budget: createRegexBudget(10000),
		});
		assert.equal(paged.matched_count, total);
		assert.deepEqual(paged.lines.map((l) => l.line_no), [19997, 19998]);
		assert.equal(paged.truncated, true);

		const early = database.getLines(id, {
			pattern: "NEEDLE", offset: 2, limit: 3,
			regex_budget: createRegexBudget(10000),
		});
		assert.equal(early.matched_count, 6, "stops at offset + limit + 1 matches");
		assert.equal(early.earlyExit, true, "early exit is disclosed as a lower bound");
		assert.deepEqual(early.lines.map((l) => l.line_no), [3, 4, 5]);
		assert.equal(early.truncated, true);

		// Alternation disables the SQL requiredLiteral prefilter; all 20k rows are matched in JS.
		const fullScan = database.getLines(id, {
			pattern: "NEEDLE|NOPE", tail: 3,
			regex_budget: createRegexBudget(10000),
		});
		assert.equal(fullScan.matched_count, total);
		assert.deepEqual(fullScan.lines.map((l) => l.line_no), [19998, 19999, 20000]);
		assert.equal(fullScan.scanCapped, false);
		assert.equal(hydrations, 0);
	} finally {
		database.db.prepare = realPrepare;
	}
});

test("db: hex/unicode escapes are screened and prefiltered without false negatives", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget, makePatternMatcher } = dbMod;
	const id = "20260110_100000_000_hex_esc";
	database.createCall(callRec(id));
	// node:sqlite truncates text at NUL, so use U+0001 for stored control-char escapes.
	const stored = [
		"prefix Abc suffix",
		"prefix \x01" + "41 suffix",
		"prefix \x01" + "41bc suffix",
		"unrelated",
	];
	database.appendLines(id, stored.map((text, i) => ({
		seq: i + 1,
		stream: "stdout",
		line_no: i + 1,
		text,
	})));

	const patterns = ["\\u0041bc", "\\u000141", "\\u000141bc", "\\x41bc"];
	assert.equal(isNativeSafeRegex("\\u000041"), true);
	for (const pattern of patterns) {
		assert.equal(isNativeSafeRegex(pattern), true, `should approve ${pattern}`);
		assert.equal(makePatternMatcher({ pattern }).engine, "native", pattern);
		// Conservatively disable SQL literal prefiltering on hex/unicode escapes.
		assert.equal(requiredLiteral(pattern), undefined, pattern);
		const re = new RegExp(pattern, "i");
		const expected = stored.flatMap((text, i) => (re.test(text) ? [i + 1] : []));
		assert.ok(expected.length > 0, `${pattern} has no expected matches`);
		const result = database.getLines(id, { pattern, regex_budget: createRegexBudget(10000) });
		assert.deepEqual(result.lines.map((l) => l.line_no), expected, pattern);
		assert.equal(result.regexFallback, false, pattern);
		assert.equal(result.budgetExceeded, false, pattern);
		assert.equal(result.scanCapped, false, pattern);
		// NativeScreen must advance past the full escape, matching real JS semantics.
		const matcher = makePatternMatcher({ pattern });
		for (const sample of ["Abc", "\0" + "41", "\x01" + "41", "\x01" + "41bc", "\x01" + "41x", "A", "x"]) {
			assert.equal(matcher(sample), re.test(sample), `${pattern} on ${JSON.stringify(sample)}`);
		}
	}
});

test("db: hex/unicode escapes immediately before quantifiers cannot bypass the native screen", (t) => {
	const { createRegexBudget, isNativeSafeRegex, makePatternMatcher } = dbMod;
	const { database } = newDB(t);
	const id = "20260110_100000_000_hex_quant";
	database.createCall(callRec(id));
	const allA = "A".repeat(60000);
	const allB = "B".repeat(60000);
	database.appendLines(id, [
		{ seq: 1, stream: "stdout", line_no: 1, text: allA },
		{ seq: 2, stream: "stdout", line_no: 2, text: allB },
	]);
	const cases = [
		["^\\u0041+.*b", "^A+.*b", false, "Ab"],
		["\\u0041+a", "A+a", true, "Aa"],
		["\\x41+.*b", "A+.*b", false, "AAA any b"],
	];
	for (const [escaped, literal, expectedA, positive] of cases) {
		assert.equal(isNativeSafeRegex(escaped), isNativeSafeRegex(literal), `${escaped} vs ${literal}`);
		assert.equal(isNativeSafeRegex(escaped), false, escaped);
		assert.equal(makePatternMatcher({ pattern: escaped }).engine, "nfa", escaped);
		const matcher = makePatternMatcher({ pattern: escaped }, createRegexBudget(10000));
		assert.equal(matcher.engine, "nfa", escaped);
		// Never evaluate native RegExp on the 60k adversarial line — that would itself hang.
		const started = Date.now();
		assert.equal(matcher(allA), expectedA, `${escaped} on a 60k A line`);
		assert.equal(matcher(allB), false, `${escaped} on a 60k B line`);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < 3000, `${escaped} on 60k lines took ${elapsed}ms`);
		const result = database.getLines(id, { pattern: escaped, regex_budget: createRegexBudget(10000) });
		assert.deepEqual(result.lines.map((l) => l.line_no), expectedA ? [1] : [], escaped);
		assert.equal(result.regexFallback, false, escaped);
		assert.equal(result.budgetExceeded, false, escaped);
		const re = new RegExp(escaped, "i");
		assert.equal(matcher(positive), true, `${escaped} should match positive sample`);
		assert.equal(matcher(positive), re.test(positive), escaped);
		const shortA = allA.slice(0, 20);
		assert.equal(matcher(shortA), re.test(shortA), `${escaped} NFA/RegExp parity`);
	}
});

// ---------------------------------------------------------------------------
// runner.ts
// ---------------------------------------------------------------------------

test("runner: matchesExpectedEc and formatExpectedEc for numbers, any, and lists", () => {
	assert.equal(matchesExpectedEc(0, 0), true);
	assert.equal(matchesExpectedEc(0, 7), false);
	assert.equal(matchesExpectedEc(7, 7), true);
	assert.equal(matchesExpectedEc(-1, 0), false);
	for (const ec of [-1, 0, 1, 7, 143]) {
		assert.equal(matchesExpectedEc(ec, "any"), true, `any matches ${ec}`);
	}
	assert.equal(matchesExpectedEc(0, [0, 1]), true);
	assert.equal(matchesExpectedEc(1, [0, 1]), true);
	assert.equal(matchesExpectedEc(2, [0, 1]), false);
	assert.equal(matchesExpectedEc(-1, [0, 1]), false);
	assert.equal(matchesExpectedEc(7, [7]), true);
	assert.equal(matchesExpectedEc(0, []), false);

	assert.equal(formatExpectedEc(0), "0");
	assert.equal(formatExpectedEc(7), "7");
	assert.equal(formatExpectedEc(-1), "-1");
	assert.equal(formatExpectedEc("any"), "any");
	assert.equal(formatExpectedEc([0, 1]), "0|1");
	assert.equal(formatExpectedEc([1, 2, 7]), "1|2|7");
	assert.equal(formatExpectedEc([]), "none");
});

test("runner: flexible expectedEc computes matched and persists canonical specs", async (t) => {
	const { database, dir } = newDB(t);
	const anyOk = await runCommand(runOpts(database, dir, {
		command: "true",
		expectedEc: "any",
	}));
	assert.deepEqual(anyOk.expectedEc, "any");
	assert.equal(anyOk.matched, true);
	assert.equal(database.getCall(anyOk.id).expected_ec, 0);
	assert.equal(database.getCall(anyOk.id).expected_ec_spec, "any");
	assert.equal(database.getCall(anyOk.id).expected_ec_matched, 1);

	const anyFail = await runCommand(runOpts(database, dir, {
		command: "exit 9",
		expectedEc: "any",
	}));
	assert.equal(anyFail.actualEc, 9);
	assert.equal(anyFail.matched, true);
	assert.equal(database.getCall(anyFail.id).expected_ec_matched, 1);

	const listHit = await runCommand(runOpts(database, dir, {
		command: "exit 1",
		expectedEc: [0, 1],
	}));
	assert.deepEqual(listHit.expectedEc, [0, 1]);
	assert.equal(listHit.matched, true);
	assert.equal(database.getCall(listHit.id).expected_ec, 0);
	assert.equal(database.getCall(listHit.id).expected_ec_spec, "[0,1]");
	assert.equal(database.getCall(listHit.id).expected_ec_matched, 1);
	assert.deepEqual(expectedEcFromSpec(database.getCall(listHit.id).expected_ec_spec), [0, 1]);

	const listMiss = await runCommand(runOpts(database, dir, {
		command: "exit 2",
		expectedEc: [0, 1],
	}));
	assert.equal(listMiss.matched, false);
	assert.equal(database.getCall(listMiss.id).expected_ec_matched, 0);

	const nonzero = await runCommand(runOpts(database, dir, {
		command: "exit 7",
		expectedEc: 7,
	}));
	assert.equal(nonzero.matched, true);
	assert.equal(database.getCall(nonzero.id).expected_ec, 7);
	assert.equal(database.getCall(nonzero.id).expected_ec_spec, "7");
	assert.deepEqual(expectedEcFromSpec(database.getCall(nonzero.id).expected_ec_spec), 7);
});

test("runner: generateCallId format, timestamp prefix, and uniqueness", () => {
	const fixed = new Date("2026-03-04T05:06:07.089Z");
	const id = generateCallId(fixed);
	assert.match(id, /^20260304_050607_089_[0-9a-f]{8}$/);
	const ids = new Set(Array.from({ length: 200 }, () => generateCallId()));
	assert.equal(ids.size, 200);
	for (const value of ids) assert.match(value, /^\d{8}_\d{6}_\d{3}_[0-9a-f]{8}$/);
});

test("runner: stdout/stderr separation, shared seq, and expected EC matching", async (t) => {
	const { database, dir } = newDB(t);
	const opts = runOpts(database, dir, {
		command: "printf 'out1\\n'; printf 'err1\\n' >&2; printf 'out2\\n'",
		expectedEc: 0,
	});
	const result = await runCommand(opts);
	assert.equal(result.actualEc, 0);
	assert.equal(result.matched, true);
	assert.equal(result.stdoutLines, 2);
	assert.equal(result.stderrLines, 1);
	assert.ok(result.stdoutBytes >= 10);
	assert.ok(result.stderrBytes >= 5);
	assert.equal(result.truncated, false);
	assert.equal(result.killed, false);
	assert.equal(result.timedOut, false);
	assert.ok(result.durationMs >= 0);

	const lines = database.getLines(result.id).lines;
	// Shared seq follows pipe arrival order; per-stream line_no is independent.
	assert.deepEqual(lines.map((l) => l.seq), [1, 2, 3]);
	assert.deepEqual(
		lines.filter((l) => l.stream === "stdout").map((l) => [l.line_no, l.text]),
		[[1, "out1"], [2, "out2"]],
	);
	assert.deepEqual(
		lines.filter((l) => l.stream === "stderr").map((l) => [l.line_no, l.text]),
		[[1, "err1"]],
	);
	const call = database.getCall(result.id);
	assert.equal(call.actual_ec, 0);
	assert.equal(call.expected_ec_matched, 1);
	assert.equal(call.ended_at !== null, true);
	assert.equal(call.duration_ms !== null, true);

	const mismatch = await runCommand(runOpts(database, dir, {
		command: "echo boom >&2; exit 7",
		expectedEc: 0,
	}));
	assert.equal(mismatch.actualEc, 7);
	assert.equal(mismatch.matched, false);
	assert.equal(mismatch.stderrLines, 1);
	assert.equal(database.getCall(mismatch.id).expected_ec_matched, 0);

	const expectedFail = await runCommand(runOpts(database, dir, {
		command: "exit 7",
		expectedEc: 7,
	}));
	assert.equal(expectedFail.actualEc, 7);
	assert.equal(expectedFail.matched, true);
	assert.equal(database.getCall(expectedFail.id).expected_ec_matched, 1);
});

test("runner: batches of >100 lines flush completely with contiguous seq", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		command: "i=1; while [ \"$i\" -le 250 ]; do echo \"line$i\"; i=$((i+1)); done",
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.stdoutLines, 250);
	assert.equal(database.getLines(result.id).total_lines, 250);
	const lines = database.getLines(result.id).lines;
	assert.deepEqual(lines.map((l) => l.seq), Array.from({ length: 250 }, (_, i) => i + 1));
	assert.deepEqual(lines.map((l) => l.line_no), Array.from({ length: 250 }, (_, i) => i + 1));
});

test("runner: timeout kills the whole process group (pipeline)", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		command: "sleep 30 | cat",
		timeoutMs: 250,
	}));
	assert.equal(result.timedOut, true);
	assert.equal(result.killed, true);
	assert.ok([143, 137].includes(result.actualEc), `unexpected EC ${result.actualEc}`);
	assert.ok(result.durationMs < 3000, `timeout took too long: ${result.durationMs}ms`);
	const call = database.getCall(result.id);
	assert.equal(call.timed_out, 1);
	assert.equal(call.killed, 1);
	assert.equal(call.expected_ec_matched, 0);
});

test("runner: clamps overflowing and non-positive timeouts instead of overflowing setTimeout", async (t) => {
	const { database, dir } = newDB(t);
	const warnings = [];
	const onWarning = (warning) => {
		if (warning?.name === "TimeoutOverflowWarning") warnings.push(warning);
	};
	process.on("warning", onWarning);
	try {
		const huge = await runCommand(runOpts(database, dir, {
			command: "echo still-alive",
			timeoutMs: 99999999999,
		}));
		assert.equal(huge.actualEc, 0);
		assert.equal(huge.timedOut, false);
		assert.equal(huge.killed, false);
		assert.deepEqual(warnings, [], "huge timeout must not trigger TimeoutOverflowWarning");

		const zero = await runCommand(runOpts(database, dir, {
			command: "sleep 30",
			timeoutMs: 0,
		}));
		assert.equal(zero.timedOut, true, "timeoutMs: 0 must not disable the timeout");
		assert.equal(zero.killed, true);
		assert.ok([143, 137].includes(zero.actualEc), `unexpected EC ${zero.actualEc}`);
		assert.ok(zero.durationMs < 3000, `clamped 1ms timeout took too long: ${zero.durationMs}ms`);
		assert.equal(database.getCall(zero.id).timed_out, 1);
	} finally {
		process.off("warning", onWarning);
	}
});

test("runner: SIGKILL escalation after 2s when SIGTERM is ignored", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		command: "trap '' TERM; sleep 30 | cat",
		timeoutMs: 200,
	}));
	assert.equal(result.timedOut, true);
	assert.equal(result.killed, true);
	assert.ok(result.actualEc >= 128, `expected signal-based EC, got ${result.actualEc}`);
	assert.ok(result.durationMs < 10000, `kill escalation took too long: ${result.durationMs}ms`);
});

test("runner: timeout settles even when a grandchild escapes the process group", { timeout: 8000 }, async (t) => {
	const { database, dir } = newDB(t);
	const pidFile = join(dir, "escaped.pid");
	t.after(() => {
		try {
			process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
		} catch {
			// Grandchild may already be gone.
		}
	});
	const started = Date.now();
	const result = await runCommand(runOpts(database, dir, {
		command: `setsid sh -c 'echo $$ > "${pidFile}"; exec sleep 25'`,
		timeoutMs: 500,
	}));
	assert.equal(result.timedOut, true);
	assert.equal(result.killed, true);
	// The direct shell may exit 0 as setsid forks, or be killed by the timeout signal.
	assert.ok([0, 143, 137].includes(result.actualEc), `unexpected EC ${result.actualEc}`);
	assert.ok(Date.now() - started < 5000, `runCommand hung on escaped grandchild: ${result.durationMs}ms`);
	const call = database.getCall(result.id);
	assert.equal(call.timed_out, 1);
	assert.equal(call.killed, 1);
	assert.notEqual(call.ended_at, null);
});

test("runner: exit-drain fallback discloses truncated capture when an escaped process holds a pipe open", { timeout: 8000 }, async (t) => {
	const { database, dir } = newDB(t);
	const pidFile = join(dir, "escaped-drain.pid");
	t.after(() => {
		try {
			process.kill(Number(readFileSync(pidFile, "utf8").trim()), "SIGKILL");
		} catch {
			// Grandchild may already be gone.
		}
	});
	const started = Date.now();
	const result = await runCommand(runOpts(database, dir, {
		command: `setsid sh -c 'echo $$ > "${pidFile}"; sleep 5; echo late-output'`,
		timeoutMs: 10000,
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.truncated, true, "drain fallback must disclose dropped late output");
	assert.equal(database.getCall(result.id).truncated, 1);
	assert.ok(result.durationMs >= 900, `settled too early for drain fallback: ${result.durationMs}ms`);
	assert.ok(Date.now() - started < 5000, `runCommand hung on escaped grandchild: ${result.durationMs}ms`);
});

test("runner: exit-drain backstop kills the lingering process group", { timeout: 8000 }, async (t) => {
	const { database, dir } = newDB(t);
	const pidFile = join(dir, "lingering.pid");
	const result = await runCommand(runOpts(database, dir, {
		command: `(sleep 30 & echo $! > "${pidFile}")`,
		timeoutMs: 10000,
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.truncated, true);
	assert.equal(result.killed, true);
	const pid = Number(readFileSync(pidFile, "utf8").trim());
	await new Promise((resolve) => setTimeout(resolve, 100));
	assert.throws(() => process.kill(pid, 0), /ESRCH/, "lingering grandchild was killed");
});

test("runner: piped stdout/stderr stream errors are handled instead of crashing Pi", async (t) => {
	const { database, dir } = newDB(t);
	// jiti's CJS require path reads node:child_process.spawn at call time, so wrapping it
	// gives the test access to the real child's piped stdio streams.
	const cp = createRequire(import.meta.url)("node:child_process");
	const origSpawn = cp.spawn;
	let captured;
	cp.spawn = (...args) => {
		captured = origSpawn(...args);
		return captured;
	};
	const errors = [];
	const origError = console.error;
	console.error = (...args) => errors.push(args.join(" "));
	try {
		const jitiFn = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
		const { runCommand: patchedRunCommand } = jitiFn("../runner.ts");
		const promise = patchedRunCommand(runOpts(database, dir, {
			command: "printf 'kept\\n'; sleep 0.15",
		}));
		assert.ok(captured?.stdout && captured?.stderr, "expected spawned child with piped stdio");
		captured.stdout.emit("error", new Error("stdout pipe exploded"));
		captured.stderr.emit("error", new Error("stderr pipe exploded"));
		const result = await promise;
		assert.equal(result.actualEc, 0);
		assert.equal(result.dbError, undefined, "pipe/stdio errors must not be reported as storage failures");
		assert.match(result.streamError ?? "", /stdout stream error: stdout pipe exploded/);
		assert.match(result.streamError ?? "", /stderr stream error: stderr pipe exploded/);
		assert.ok(errors.some((e) => e.includes("stdout pipe exploded")));
		assert.ok(errors.some((e) => e.includes("stderr pipe exploded")));
		const stderr = database.getLines(result.id, { stream: "stderr" }).lines.map((l) => l.text);
		assert.ok(stderr.some((text) => text.includes("[stdout stream error] stdout pipe exploded")));
		assert.ok(stderr.some((text) => text.includes("[stderr stream error] stderr pipe exploded")));
		assert.deepEqual(
			database.getLines(result.id, { stream: "stdout" }).lines.map((l) => l.text),
			["kept"],
		);
	} finally {
		cp.spawn = origSpawn;
		console.error = origError;
	}
});

test("runner: abort signal kills the process group", async (t) => {
	const { database, dir } = newDB(t);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 100);
	try {
		const result = await runCommand(runOpts(database, dir, {
			command: "sleep 30",
			signal: controller.signal,
		}));
		assert.equal(result.killed, true);
		assert.equal(result.timedOut, false);
		assert.ok([143, 137].includes(result.actualEc));
		assert.ok(result.durationMs < 3000);
		assert.equal(database.getCall(result.id).killed, 1);
	} finally {
		clearTimeout(timer);
	}
});

test("runner: pre-aborted signal still terminates cleanly", async (t) => {
	const { database, dir } = newDB(t);
	const controller = new AbortController();
	controller.abort();
	const result = await runCommand(runOpts(database, dir, {
		command: "sleep 30",
		signal: controller.signal,
	}));
	assert.equal(result.killed, true);
	assert.ok([143, 137].includes(result.actualEc));
});

test("runner: line and byte caps truncate while draining pipes", async (t) => {
	const { database, dir } = newDB(t);
	const byLines = await runCommand(runOpts(database, dir, {
		command: "i=1; while [ \"$i\" -le 5000 ]; do echo \"line$i\"; i=$((i+1)); done",
		maxLinesPerStream: 50,
		maxBytesPerStream: 100000,
	}));
	assert.equal(byLines.actualEc, 0);
	assert.equal(byLines.truncated, true);
	assert.equal(byLines.stdoutLines, 50);
	assert.ok(database.getLines(byLines.id).total_lines <= 50);
	assert.ok(byLines.durationMs < 8000, "child blocked on full pipe");

	const byBytes = await runCommand(runOpts(database, dir, {
		command: "i=1; while [ \"$i\" -le 500 ]; do echo \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa$i\"; i=$((i+1)); done",
		maxLinesPerStream: 10000,
		maxBytesPerStream: 100,
	}));
	assert.equal(byBytes.actualEc, 0);
	assert.equal(byBytes.truncated, true);
	assert.ok(byBytes.stdoutBytes <= 100);
	assert.ok(byBytes.stdoutLines < 10);
	assert.ok(byBytes.durationMs < 8000, "child blocked on full pipe");
});

test("runner: spawn error is stored as a stderr line with actualEc -1", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		cwd: join(dir, "does-not-exist"),
		command: "echo never",
	}));
	assert.equal(result.actualEc, -1);
	assert.equal(result.matched, false);
	assert.ok(result.stderrLines >= 1);
	const stderr = database.getLines(result.id, { stream: "stderr" });
	assert.match(stderr.lines[0].text, /spawn error/i);
	const call = database.getCall(result.id);
	assert.equal(call.actual_ec, -1);
	assert.equal(call.expected_ec_matched, 0);
});

test("runner: a single 1 MiB line is clipped and stored without OOM", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		command: "head -c 1048576 /dev/zero | tr '\\0' 'a'",
		maxBytesPerStream: 1024 * 1024,
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.truncated, true);
	assert.equal(result.stdoutLines, 1);
	assert.ok(result.stdoutBytes <= 64 * 1024 + 1, `stored bytes too large: ${result.stdoutBytes}`);
	const lines = database.getLines(result.id);
	assert.equal(lines.total_lines, 1);
	assert.equal(lines.lines[0].text.length, 64 * 1024);
	assert.equal(/^a+$/.test(lines.lines[0].text), true);
	assert.equal(database.getCall(result.id).truncated, 1);

	// Subsequent lines after a clipped line are still captured.
	const withTail = await runCommand(runOpts(database, dir, {
		command: "head -c 1048576 /dev/zero | tr '\\0' 'b'; echo; echo after",
		maxBytesPerStream: 1024 * 1024,
	}));
	assert.equal(withTail.actualEc, 0);
	assert.equal(withTail.truncated, true);
	assert.equal(withTail.stdoutLines, 2);
	assert.deepEqual(
		database.getLines(withTail.id).lines.map((l) => [l.line_no, l.text.length]),
		[[1, 64 * 1024], [2, 5]],
	);
	assert.equal(database.getLines(withTail.id, { start_line: 2 }).lines[0].text, "after");
});

test("runner: DB write failures are logged and reported without hanging", async (t) => {
	const { database, dir } = newDB(t);
	const errors = [];
	const origError = console.error;
	console.error = (...args) => errors.push(args.join(" "));
	try {
		const failingDb = {
			createCall: (rec) => database.createCall(rec),
			appendLines: () => { throw new Error("appendLines: disk full"); },
			finishCall: () => { throw new Error("finishCall: db closed"); },
		};
		const result = await runCommand(runOpts(failingDb, dir, {
			command: "printf 'first\\nsecond\\n'",
		}));
		assert.equal(result.actualEc, 0);
		assert.equal(result.stdoutLines, 2);
		assert.match(result.dbError, /appendLines.*disk full/);
		assert.match(result.dbError, /finishCall.*db closed/);
		assert.ok(errors.some((e) => e.includes("appendLines")));
		assert.ok(errors.some((e) => e.includes("finishCall")));
		assert.equal(database.getLines(result.id).total_lines, 0);

		// Failure in finishCall alone still leaves captured lines stored.
		const finishOnlyDb = {
			createCall: (rec) => database.createCall(rec),
			appendLines: (id, lines) => database.appendLines(id, lines),
			finishCall: () => { throw new Error("finishCall: readonly"); },
		};
		const second = await runCommand(runOpts(finishOnlyDb, dir, {
			command: "printf 'saved\\n'",
		}));
		assert.equal(second.actualEc, 0);
		assert.match(second.dbError, /finishCall.*readonly/);
		assert.equal(database.getLines(second.id).lines[0].text, "saved");
	} finally {
		console.error = origError;
	}
});

test("runner: scriptPath executes a multi-line script file without shell quoting", async (t) => {
	const { database, dir } = newDB(t);
	const scriptPath = join(dir, "task.sh");
	writeFileSync(scriptPath, [
		"#!/bin/sh",
		"NAME='world of $HOME \"quotes\"'",
		"printf 'single: %s\\n' \"$NAME\"",
		"printf \"double: $HOME\\n\"",
		"cat <<'EOF'",
		"heredoc $UNEXPANDED 'literal' \"quoted\"",
		"EOF",
		"printf 'oops %s\\n' \"$NAME\" >&2",
		"exit 7",
		"",
	].join("\n"));
	const command = `[script:${scriptPath}]`;
	const result = await runCommand(runOpts(database, dir, {
		command,
		scriptPath,
		expectedEc: 7,
		env: { ...process.env, HOME: "/fake/home" },
	}));
	assert.equal(result.actualEc, 7);
	assert.equal(result.matched, true);
	assert.equal(result.stdoutLines, 3);
	assert.equal(result.stderrLines, 1);
	assert.equal(database.getCall(result.id).command, command);
	assert.deepEqual(
		database.getLines(result.id, { stream: "stdout" }).lines.map((l) => l.text),
		[
			'single: world of $HOME "quotes"',
			"double: /fake/home",
			'heredoc $UNEXPANDED \'literal\' "quoted"',
		],
	);
	assert.deepEqual(
		database.getLines(result.id, { stream: "stderr" }).lines.map((l) => l.text),
		['oops world of $HOME "quotes"'],
	);
});

test("runner: timeout kills the process group started from scriptPath", async (t) => {
	const { database, dir } = newDB(t);
	const scriptPath = join(dir, "hang.sh");
	writeFileSync(scriptPath, "sleep 30 | cat\n");
	const result = await runCommand(runOpts(database, dir, {
		command: `[script:${scriptPath}]`,
		scriptPath,
		timeoutMs: 250,
	}));
	assert.equal(result.timedOut, true);
	assert.equal(result.killed, true);
	assert.ok([143, 137].includes(result.actualEc), `unexpected EC ${result.actualEc}`);
	assert.ok(result.durationMs < 3000, `timeout took too long: ${result.durationMs}ms`);
	assert.equal(database.getCall(result.id).timed_out, 1);
	assert.equal(database.getCall(result.id).killed, 1);
});

test("runner: resolveShellConfig defaults to Bash and applies shellPath and commandPrefix", (t) => {
	const dir = withTemp(t);
	const def = resolveShellConfig();
	assert.match(def.shell, /bash$/);
	assert.deepEqual(def.args, ["-c"]);
	assert.equal(def.commandPrefix, undefined);

	const custom = resolveShellConfig("/bin/bash", "export PI_SPOOL_PREFIX_CANARY=1");
	assert.equal(custom.shell, "/bin/bash");
	assert.deepEqual(custom.args, ["-c"]);
	assert.equal(custom.commandPrefix, "export PI_SPOOL_PREFIX_CANARY=1");

	assert.throws(
		() => resolveShellConfig(join(dir, "missing-shell")),
		/Custom shell path not found/,
	);
});

test("runner: resolveShellConfig delegates to Pi's getShellConfig(shellPath) when available", async () => {
	const calls = [];
	const isolatedJiti = createJiti(import.meta.url, {
		interopDefault: true,
		moduleCache: false,
		virtualModules: {
			"@earendil-works/pi-coding-agent": {
				getShellConfig: (shellPath) => {
					calls.push(shellPath);
					return { shell: "/opt/custom/bash", args: ["-c"] };
				},
			},
		},
	});
	const { resolveShellConfig: isolatedResolve } = await isolatedJiti.import("../runner.ts");
	assert.deepEqual(
		isolatedResolve("/opt/custom/bash", "source /tmp/setup.sh"),
		{ shell: "/opt/custom/bash", args: ["-c"], commandPrefix: "source /tmp/setup.sh" },
	);
	assert.deepEqual(isolatedResolve(), { shell: "/opt/custom/bash", args: ["-c"] });
	assert.deepEqual(calls, ["/opt/custom/bash", undefined]);
});

test("runner: default shell supports [[ ]], brace expansion, and brace path expansion", async (t) => {
	const { database, dir } = newDB(t);
	writeFileSync(join(dir, "package.json"), "{}\n");
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(join(dir, "src", "api.ts"), "export const api = 1;\n");
	writeFileSync(join(dir, "src", "auth.ts"), "export const auth = 1;\n");

	const testCmd = await runCommand(runOpts(database, dir, {
		command: "[[ -f package.json ]] && echo bash-test-ok",
	}));
	assert.equal(testCmd.actualEc, 0);
	assert.deepEqual(database.getLines(testCmd.id).lines.map((l) => l.text), ["bash-test-ok"]);

	const braces = await runCommand(runOpts(database, dir, {
		command: "printf '%s\\n' {1..3}",
	}));
	assert.equal(braces.actualEc, 0);
	assert.deepEqual(database.getLines(braces.id).lines.map((l) => l.text), ["1", "2", "3"]);

	const paths = await runCommand(runOpts(database, dir, {
		command: "printf '%s\\n' src/{api,auth}.ts",
	}));
	assert.equal(paths.actualEc, 0);
	assert.deepEqual(database.getLines(paths.id).lines.map((l) => l.text), ["src/api.ts", "src/auth.ts"]);
});

test("runner: shellConfig commandPrefix is prepended in command mode but not scriptPath mode", async (t) => {
	const { database, dir } = newDB(t);
	const shellConfig = {
		shell: "/bin/bash",
		args: ["-c"],
		commandPrefix: "export PI_SPOOL_PREFIX_CANARY=from-prefix",
	};
	const command = await runCommand(runOpts(database, dir, {
		command: "printf '%s\\n' \"$PI_SPOOL_PREFIX_CANARY\"",
		shellConfig,
	}));
	assert.equal(command.actualEc, 0);
	assert.deepEqual(database.getLines(command.id).lines.map((l) => l.text), ["from-prefix"]);

	const scriptPath = join(dir, "no-prefix.sh");
	writeFileSync(scriptPath, "printf '%s\\n' \"${PI_SPOOL_PREFIX_CANARY-unset}\"\n");
	const script = await runCommand(runOpts(database, dir, {
		command: `[script:${scriptPath}]`,
		scriptPath,
		shellConfig,
	}));
	assert.equal(script.actualEc, 0);
	assert.deepEqual(database.getLines(script.id).lines.map((l) => l.text), ["unset"]);
});

test("runner: commandTransport env passes command via PI_BASH_COMMAND without appending args", async (t) => {
	const { database, dir } = newDB(t);
	const argLog = join(dir, "env-args.txt");
	const wrapper = join(dir, "env-shell.sh");
	writeFileSync(wrapper, [
		"#!/bin/bash",
		`printf '%s\\n' "$@" >> "${argLog}"`,
		': "${PI_BASH_COMMAND?missing PI_BASH_COMMAND}"',
		'eval -- "unset PI_BASH_COMMAND; $PI_BASH_COMMAND"',
		"",
	].join("\n"));
	chmodSync(wrapper, 0o755);
	const shellConfig = {
		shell: wrapper,
		args: ["-c", "pi-env-runner"],
		commandTransport: "env",
		commandPrefix: "export PI_SPOOL_ENV_PREFIX=from-env",
	};
	const result = await runCommand(runOpts(database, dir, {
		command: 'printf "%s\\n" "$PI_SPOOL_ENV_PREFIX" "${PI_BASH_COMMAND-unset}"',
		shellConfig,
		env: { ...process.env, ARG_LOG: argLog },
	}));
	assert.equal(result.actualEc, 0);
	assert.deepEqual(database.getLines(result.id).lines.map((l) => l.text), ["from-env", "unset"]);
	assert.deepEqual(readFileSync(argLog, "utf8").trimEnd().split("\n"), ["-c", "pi-env-runner"]);
});

test("runner: commandTransport stdin writes command to shell stdin and ignores EPIPE", async (t) => {
	const { database, dir } = newDB(t);
	const argLog = join(dir, "stdin-args.txt");
	const wrapper = join(dir, "stdin-shell.sh");
	writeFileSync(wrapper, [
		"#!/bin/bash",
		`printf '%s\\n' "$@" >> "${argLog}"`,
		'exec /bin/bash "$@"',
		"",
	].join("\n"));
	chmodSync(wrapper, 0o755);
	const shellConfig = {
		shell: wrapper,
		args: ["-s"],
		commandTransport: "stdin",
		commandPrefix: "export PI_SPOOL_STDIN_PREFIX=from-stdin",
	};
	const result = await runCommand(runOpts(database, dir, {
		command: 'printf "%s\\n" "$PI_SPOOL_STDIN_PREFIX"',
		shellConfig,
		env: { ...process.env, ARG_LOG: argLog },
	}));
	assert.equal(result.actualEc, 0);
	assert.deepEqual(database.getLines(result.id).lines.map((l) => l.text), ["from-stdin"]);
	assert.deepEqual(readFileSync(argLog, "utf8").trimEnd().split("\n"), ["-s"]);

	// A shell that exits before reading stdin must not produce an unhandled EPIPE error.
	const early = await runCommand(runOpts(database, dir, {
		command: "x=".repeat(200_000),
		shellConfig: { shell: "/bin/bash", args: ["-c", "printf 'early\\n'"], commandTransport: "stdin" },
	}));
	assert.equal(early.actualEc, 0);
	assert.deepEqual(database.getLines(early.id).lines.map((l) => l.text), ["early"]);
});

test("runner: resolveShellConfig normalizes shellPath (~ and file://) and preserves commandTransport", async (t) => {
	const dir = withTemp(t, "pi-spool-shellpath-");
	const shellDir = join(dir, "bin");
	mkdirSync(shellDir, { recursive: true });
	const script = join(shellDir, "custom-bash.sh");
	writeFileSync(script, '#!/bin/bash\nexec /bin/bash "$@"\n');
	chmodSync(script, 0o755);

	const previousHome = process.env.HOME;
	process.env.HOME = dir;
	try {
		const tilde = resolveShellConfig("~/bin/custom-bash.sh", "export PI_SPOOL_TILDE=1");
		assert.equal(tilde.shell, script);
		assert.equal(tilde.commandPrefix, "export PI_SPOOL_TILDE=1");
		const fileUrl = resolveShellConfig(pathToFileURL(script).href);
		assert.equal(fileUrl.shell, script);

		const { database } = newDB(t);
		for (const shellConfig of [tilde, fileUrl]) {
			const res = await runCommand(runOpts(database, dir, {
				command: 'printf "%s\\n" "${PI_SPOOL_TILDE-unset}"',
				shellConfig,
			}));
			assert.equal(res.actualEc, 0);
			assert.deepEqual(database.getLines(res.id).lines.map((l) => l.text), [shellConfig.commandPrefix ? "1" : "unset"]);
		}

		// Pi's getShellConfig must receive the normalized path and its commandTransport must survive.
		const seen = [];
		const isolatedJiti = createJiti(import.meta.url, {
			interopDefault: true,
			moduleCache: false,
			virtualModules: {
				"@earendil-works/pi-coding-agent": {
					getShellConfig: (shellPath) => {
						seen.push(shellPath);
						return { shell: shellPath, args: ["-c", "runner"], commandTransport: "env" };
					},
				},
			},
		});
		const { resolveShellConfig: isolatedResolve } = await isolatedJiti.import("../runner.ts");
		const tildeCfg = isolatedResolve("~/bin/custom-bash.sh");
		assert.equal(tildeCfg.commandTransport, "env");
		const urlCfg = isolatedResolve(pathToFileURL(script).href, "source setup.sh");
		assert.equal(urlCfg.commandTransport, "env");
		assert.equal(urlCfg.commandPrefix, "source setup.sh");
		assert.deepEqual(seen, [script, script]);
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

test("db: appendLines validates LineInput fields with actionable errors", (t) => {
	const { database } = newDB(t);
	const id = "20260101_000000_000_appendvals";
	database.createCall(callRec(id));
	assert.throws(
		() => database.appendLines(id, [{ seq: undefined, stream: "stdout", line_no: 1, text: "x" }]),
		/line 0 has invalid seq \(expected a finite number, got undefined\)/,
	);
	assert.throws(
		() => database.appendLines(id, [{ seq: 1, stream: "bogus", line_no: 1, text: "x" }]),
		/line 0 has invalid stream/,
	);
	assert.throws(
		() => database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: undefined, text: "x" }]),
		/line 0 has invalid line_no/,
	);
	assert.throws(
		() => database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: undefined }]),
		/line 0 has invalid text/,
	);
	// Failed batches leave no partial rows behind.
	assert.equal(database.getLines(id).total_lines, 0);
	database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: "ok" }]);
	assert.equal(database.getLines(id).total_lines, 1);
});

// ---------------------------------------------------------------------------
// Nit regressions: config trimming, handle cleanup, recency, prefilters, ranges
// ---------------------------------------------------------------------------

test("config: string env and file values are trimmed", (t) => {
	const dir = withTemp(t);
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(agentDir, "pi-spool.json"), JSON.stringify({ ephemeralModel: "  global/model  " }));
	writeFileSync(join(cwd, ".pi", "pi-spool.json"), JSON.stringify({ dbPath: `  ${join(dir, "project.sqlite")}  ` }));
	const fromFiles = loadConfig({ agentDir, cwd, env: {} });
	assert.equal(fromFiles.dbPath, join(dir, "project.sqlite"));
	assert.equal(fromFiles.ephemeralModel, "global/model");
	const fromEnv = loadConfig({ agentDir, cwd, env: {
		PI_SPOOL_DB_PATH: `  ${join(dir, "env.sqlite")}  `,
		PI_SPOOL_MODEL: " \t env/model \n ",
	} });
	assert.equal(fromEnv.dbPath, join(dir, "env.sqlite"));
	assert.equal(fromEnv.ephemeralModel, "env/model");
	const blank = loadConfig({ agentDir, cwd, env: { PI_SPOOL_MODEL: "   " } });
	assert.equal(blank.ephemeralModel, "global/model", "whitespace-only override is ignored");
});

test("db: constructor closes the SQLite handle when migration fails", (t) => {
	const dir = withTemp(t);
	const dbPath = join(dir, "calls.sqlite");
	const before = readdirSync("/proc/self/fd").length;
	const original = ToolCallsDB.prototype.migrateCalls;
	ToolCallsDB.prototype.migrateCalls = function () {
		throw new Error("migration boom");
	};
	try {
		assert.throws(() => new ToolCallsDB(dbPath), /migration boom/);
	} finally {
		ToolCallsDB.prototype.migrateCalls = original;
	}
	assert.equal(readdirSync("/proc/self/fd").length, before, "no SQLite fd leaked on failed setup");
	// Reopening the same file works (no stale WAL lock from the failed constructor).
	const database = new ToolCallsDB(dbPath);
	t.after(() => database.close());
	assert.equal(database.stats().calls, 0);
});

test("db: latestCompletedCall orders by completion recency with rowid tie-break", (t) => {
	const { database } = newDB(t);
	const sid = "recency-session";
	const olderId = "20260101_000000_000_zzzz9999";
	const newerId = "20260101_000000_000_aaaa0001";
	database.createCall(callRec(olderId, { pi_session_id: sid, started_at: "2026-01-01T00:00:00.000Z" }));
	database.finishCall(olderId, { ended_at: "2026-01-01T00:00:05.000Z", actual_ec: 0 });
	database.createCall(callRec(newerId, { pi_session_id: sid, started_at: "2026-01-01T00:00:01.000Z" }));
	database.finishCall(newerId, { ended_at: "2026-01-01T00:00:04.000Z", actual_ec: 0 });
	// `newerId` started later but `olderId` finished later; completion recency wins over id DESC.
	assert.equal(database.latestCompletedCall(sid)?.id, olderId);
	// Same ended_at: insertion order (rowid) breaks the tie, not the random id suffix.
	const tiedId = "20260101_000000_000_bbbb0002";
	database.createCall(callRec(tiedId, { pi_session_id: sid, started_at: "2026-01-01T00:00:02.000Z" }));
	database.finishCall(tiedId, { ended_at: "2026-01-01T00:00:05.000Z", actual_ec: 0 });
	assert.equal(database.latestCompletedCall(sid)?.id, tiedId);
});

test("safe-regex: \\u{...} and invalid hex escapes follow non-unicode JS semantics", (t) => {
	const safePatterns = ["\\u{41}", "\\u{1F600}", "[\\u{41}]", "\\u{2,4}", "\\xZZ", "\\u12"];
	const nfaPatterns = ["(a+)+\\u{41}b", "(a+)+\\u{1F600}b"];
	const samples = [
		"u{41}", "u{1F600}", "A", "u".repeat(41), "u".repeat(2), "uuu", "u", "u12", "xZZ",
		"{", "4", "1", "aaab", "aau{41}b", "aau{1F600}b",
	];
	for (const pattern of [...safePatterns, ...nfaPatterns]) {
		const re = new RegExp(pattern, "i");
		const nfa = compileSafeRegex(pattern);
		for (const sample of samples) {
			assert.equal(
				nfa.test(sample),
				re.test(sample),
				`NFA parity for /${pattern}/i on ${JSON.stringify(sample)}`,
			);
		}
	}
	// Never run native RegExp on adversarial lines for NFA-only patterns.
	const long = "a".repeat(60) + "u{41}b";
	for (const pattern of nfaPatterns) assert.equal(compileSafeRegex(pattern).test(long), false, pattern);
	// `\u{1F600}` is conservatively routed to the NFA, which still matches native semantics.
	assert.equal(isNativeSafeRegex("\\u{1F600}"), false);
	for (const pattern of safePatterns.filter((p) => p !== "\\u{1F600}")) {
		assert.equal(isNativeSafeRegex(pattern), true, pattern);
	}
	for (const pattern of nfaPatterns) assert.equal(isNativeSafeRegex(pattern), false, pattern);
});

test("safe-regex: NFA agrees with native RegExp on screen-approved patterns", (t) => {
	const patterns = [
		"ERROR|WARN", "^foo\\d+bar$", "prefix-[a-z]{2,4}", "\\bcase\\b",
		"a.{1,3}b", "\\x41|\\u0042", "file\\.txt$", "needle[^\\s]{1,3}x",
	];
	const samples = [
		"ERROR", "warn", "foo123bar", "xfoo123bar", "ab-CD", "case", "cases",
		"axxxb", "Ab", "file.txt", "fileXtxt", "needle_abcx", "unrelated",
	];
	for (const pattern of patterns) {
		assert.equal(isNativeSafeRegex(pattern), true, `screen should approve ${pattern}`);
		const re = new RegExp(pattern, "i");
		const nfa = compileSafeRegex(pattern);
		for (const sample of samples) {
			assert.equal(
				nfa.test(sample),
				re.test(sample),
				`NFA/native parity for /${pattern}/i on ${JSON.stringify(sample)}`,
			);
		}
	}
});

test("safe-regex: requiredLiterals prefilters top-level alternations soundly", (t) => {
	assert.deepEqual(requiredLiterals("ERROR|WARN|FAIL"), ["error", "warn", "fail"]);
	assert.deepEqual(requiredLiterals("NEEDLE|NOPE"), ["needle", "nope"]);
	assert.deepEqual(requiredLiterals("LATE|CANARY"), ["late", "canary"], "NFA-safe disjunction is prefiltered");
	assert.equal(requiredLiterals("ERROR|\\d+"), undefined, "literal-free branch disables disjunction");
	assert.deepEqual(requiredLiterals("(a+)+ERROR"), ["error"], "NFA patterns can be prefiltered soundly");
	assert.equal(requiredLiteral("ERROR|WARN"), undefined, "single-literal export still rejects alternations");
	const patterns = ["ERROR|WARN", "foo\\d+|bar\\w+", "abc|def|ghi", "prefix-(alpha|beta)"];
	const samples = ["ERROR", "warn", "foo123", "BAR_x", "abc", "def", "ghi", "prefix-alpha", "prefix-beta", "unrelated"];
	for (const pattern of patterns) {
		const literals = requiredLiterals(pattern);
		assert.ok(literals && literals.length > 0, `expected prefilter for ${pattern}`);
		const re = new RegExp(pattern, "i");
		for (const sample of samples) {
			if (re.test(sample)) {
				assert.ok(
					literals.some((lit) => sample.toLowerCase().includes(lit)),
					`false negative for /${pattern}/i on ${sample}`,
				);
			}
		}
	}
});

test("db: pattern+tail and findFirstMatch use the multi-literal SQL prefilter", (t) => {
	const { database } = newDB(t);
	const { createRegexBudget } = dbMod;
	const id = "20260101_000000_000_prefilter_alt";
	database.createCall(callRec(id));
	const total = 20000;
	database.appendLines(id, Array.from({ length: total }, (_, i) => ({
		seq: i + 1,
		stream: "stdout",
		line_no: i + 1,
		text: i % 2 === 0 ? `NEEDLE line ${i}` : `NOPE line ${i}`,
	})));
	const filter = { pattern: "NEEDLE|NOPE", tail: 5, regex_budget: createRegexBudget(10000) };
	const realPrepare = database.db.prepare.bind(database.db);
	let prefiltered = 0;
	database.db.prepare = (sql, ...args) => {
		const stmt = realPrepare(sql, ...args);
		if (/instr\(lower\(text\), \?\) > 0 OR instr\(lower\(text\), \?\) > 0/.test(String(sql))) {
			const realIterate = stmt.iterate.bind(stmt);
			stmt.iterate = (...itArgs) => {
				prefiltered++;
				return realIterate(...itArgs);
			};
		}
		return stmt;
	};
	try {
		const tail = database.getLines(id, filter);
		assert.equal(tail.matched_count, total, "exact count preserved");
		assert.equal(tail.scanCapped, false);
		assert.deepEqual(tail.lines.map((l) => l.line_no), [19996, 19997, 19998, 19999, 20000]);
		assert.ok(prefiltered > 0, "alternation prefilter pushed into SQL");
		// findFirstMatch shares the prefilter and finds matches beyond the 5000-line cap.
		assert.equal(database.findFirstMatch(id, { pattern: "NEEDLE line 19998" })?.line_no, 19999);
	} finally {
		database.db.prepare = realPrepare;
	}
});

test("shared: classifies Node node:sqlite I/O errors without flagging SQL logic errors", (t) => {
	const ioError = Object.assign(new Error("disk I/O error"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 10,
		errstr: "disk I/O error",
	});
	assert.equal(isStorageError(ioError), true);
	assert.match(storageErrorMessage(ioError), /disk I\/O error/);
	const shortRead = Object.assign(new Error("disk I/O error"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 10 | (6 << 8),
	});
	assert.equal(isStorageError(shortRead), true, "extended IOERR codes share primary code 10");
	const full = Object.assign(new Error("database or disk is full"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 13,
		errstr: "database or disk is full",
	});
	assert.equal(isStorageError(full), true);
	const logic = Object.assign(new Error("near \"SELEC\": syntax error"), {
		code: "ERR_SQLITE_ERROR",
		errcode: 1,
		errstr: "SQL logic error",
	});
	assert.equal(isStorageError(logic), false, "ERR_SQLITE_ERROR alone is not a storage failure");
});

test("db: count_only counts matches without hydrating LineRecords", (t) => {
	const { createRegexBudget } = dbMod;
	const { database } = newDB(t);
	const id = "20260101_000000_000_countonly";
	database.createCall(callRec(id));
	const total = 20000;
	database.appendLines(id, Array.from({ length: total }, (_, i) => ({
		seq: i + 1,
		stream: "stdout",
		line_no: i + 1,
		text: i % 2 === 0 ? `MATCH line ${i}` : `filler ${i}`,
	})));
	const counted = database.getLines(id, {
		pattern: "MATCH",
		count_only: true,
		regex_budget: createRegexBudget(10000),
	});
	assert.equal(counted.matched_count, total / 2);
	assert.deepEqual(counted.lines, []);
	assert.equal(counted.truncated, false);
	assert.equal(counted.scanCapped, false);
	const plain = database.getLines(id, { count_only: true });
	assert.equal(plain.matched_count, total);
	assert.deepEqual(plain.lines, []);
	const capped = database.getLines(id, {
		pattern: "MATCH",
		count_only: true,
		output_max_lines: 100,
		regex_budget: createRegexBudget(10000),
	});
	assert.equal(capped.matched_count, 100, "SQL prefilter leaves only matching candidates under the scan cap");
	assert.equal(capped.scanCapped, true);
	assert.equal(capped.truncated, true);
});

test("db: appendLines and deleteCalls use BEGIN IMMEDIATE to avoid lock-upgrade SQLITE_BUSY", (t) => {
	const { database } = newDB(t);
	const id = "20260101_000000_000_beginimmediate";
	database.createCall(callRec(id));
	const begins = [];
	const original = database.db.exec.bind(database.db);
	database.db.exec = (sql, ...args) => {
		if (typeof sql === "string" && /^BEGIN/i.test(sql.trim())) begins.push(sql.trim());
		return original(sql, ...args);
	};
	try {
		database.appendLines(id, [{ seq: 1, stream: "stdout", line_no: 1, text: "ok" }]);
		assert.deepEqual(begins, ["BEGIN IMMEDIATE"]);
		begins.length = 0;
		database.deleteCalls({ id, confirm: true, include_current: true });
		assert.deepEqual(begins, ["BEGIN IMMEDIATE"]);
	} finally {
		database.db.exec = original;
	}
});

test("db: huge older_than_days is clamped instead of overflowing Date", (t) => {
	const { database } = newDB(t);
	const id = "20260101_000000_000_hugedays";
	database.createCall(callRec(id));
	// A 1e300-day cutoff is far in the past, so no modern call qualifies — but it must
	// not crash with RangeError from Date(-Infinity).toISOString().
	const result = database.deleteCalls({ older_than_days: 1e300, include_current: true, confirm: true });
	assert.equal(result.deleted_calls, 0);
	assert.ok(database.getCall(id));
});

test("db: deleteCalls also removes ephemeral_queries audit rows for deleted calls", (t) => {
	const { database } = newDB(t);
	const id = "20260101_000000_000_ephemeral_del";
	database.createCall(callRec(id));
	database.recordEphemeralQuery({
		id: "eq-1",
		call_id: id,
		pi_session_id: "session-1",
		question: "secret question?",
		mode: "llm",
		model: "active-model",
		lines_provided: 1,
		header_sent: JSON.stringify({ "x-session-ephemeral": "1" }),
		created_at: "2026-01-01T00:00:00.000Z",
		response_chars: 5,
	});
	assert.equal(database.previewDelete({ id }).deleted_ephemeral_queries, 1);
	const result = database.deleteCalls({ id, confirm: true });
	assert.equal(result.deleted_ephemeral_queries, 1);
	assert.equal(database.stats().ephemeral_queries, 0, "audit rows do not outlive their call");
	assert.equal(database.db.prepare("SELECT COUNT(*) AS n FROM ephemeral_queries").get().n, 0);
});

test("db: getCall prefix lookup is case-sensitive", (t) => {
	const { database } = newDB(t);
	database.createCall(callRec("20260101_000000_000_ABBB1111"));
	database.createCall(callRec("20260101_000000_000_abbb2222"));
	assert.equal(database.getCall("20260101_000000_000_ABBB")?.id, "20260101_000000_000_ABBB1111");
	assert.equal(database.getCall("20260101_000000_000_abbb")?.id, "20260101_000000_000_abbb2222");
	assert.equal(database.getCall("20260101_000000_000_ABBB1111")?.id, "20260101_000000_000_ABBB1111");
});

test("safe-regex: NativeScreen bounds brace quantifiers symmetrically with the Parser", (t) => {
	assert.equal(isNativeSafeRegex("a{1001}"), false, "excessive repeat is rejected by the screen too");
	assert.throws(() => compileSafeRegex("a{1001}"), /quantifier exceeds 1000/);
	assert.equal(isNativeSafeRegex("a{1000}"), true);
	assert.equal(isNativeSafeRegex("a{2,}"), true, "unbounded brace repeat stays on the native fast path");
	assert.equal(isNativeSafeRegex("a{1001,}"), false, "min bound above MAX_REPEAT is rejected");
});

test("runner: non-finite and negative stream caps are sanitized", async (t) => {
	const { database, dir } = newDB(t);
	const defaults = await runCommand(runOpts(database, dir, {
		command: "printf 'a\\nb\\n'",
		maxBytesPerStream: NaN,
		maxLinesPerStream: Infinity,
	}));
	assert.equal(defaults.stdoutLines, 2);
	const zero = await runCommand(runOpts(database, dir, {
		command: "printf 'a\\nb\\n'",
		maxBytesPerStream: -1,
		maxLinesPerStream: 0,
	}));
	assert.equal(zero.stdoutLines, 0);
	assert.equal(zero.truncated, true);
});

test("runner: an unterminated clipped line does not add a phantom newline byte", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		command: "head -c 70000 /dev/zero | tr '\\0' 'x'",
		maxBytesPerStream: 1024 * 1024,
		maxLinesPerStream: 10000,
	}));
	assert.equal(result.stdoutLines, 1);
	assert.equal(result.stdoutBytes, 64 * 1024, "no phantom newline byte for an unterminated clipped line");
	assert.equal(result.truncated, true);
});

test("db: getStreamRanges uses an incremental cache and detects external appends", (t) => {
	const dir = withTemp(t);
	const dbPath = join(dir, "calls.sqlite");
	const database = new ToolCallsDB(dbPath);
	t.after(() => database.close());
	const id = "20260101_000000_000_rangecache";
	database.createCall(callRec(id));
	for (let batch = 0; batch < 20; batch++) {
		const lines = [];
		for (let i = 0; i < 1000; i++) {
			const seq = batch * 1000 + i + 1;
			lines.push({ seq, stream: seq % 500 === 0 ? "stderr" : "stdout", line_no: seq, text: `line ${seq}` });
		}
		database.appendLines(id, lines);
	}
	const realPrepare = database.db.prepare.bind(database.db);
	let fullScans = 0;
	database.db.prepare = (sql, ...args) => {
		if (/^SELECT (seq, )?stream FROM lines WHERE call_id = \? ORDER BY seq ASC, id ASC$/i.test(String(sql).trim())) {
			fullScans++;
		}
		return realPrepare(sql, ...args);
	};
	try {
		const summary = database.getStreamRanges(id);
		assert.equal(summary.totalLines, 20000);
		assert.equal(summary.streams.stdout.count, 19960);
		assert.equal(summary.streams.stderr.count, 40);
		assert.equal(fullScans, 0, "incremental append cache avoids the full JS scan entirely");
		const fresh = new ToolCallsDB(dbPath);
		try {
			assert.deepEqual(summary, fresh.getStreamRanges(id), "cached summary matches an uncached DB");
		} finally {
			fresh.close();
		}
		assert.deepEqual(database.getStreamRanges(id), summary);
		const capped = database.getStreamRanges(id, 3);
		assert.equal(capped.streams.stdout.ranges.length, 3);
		assert.equal(capped.streams.stderr.omittedRanges, 37);
		assert.equal(fullScans, 0, "repeat and custom-cap reads avoid full JS scan");
		// Cross-process append invalidates the cache via cheap COUNT/MAX(seq) validation.
		const other = new ToolCallsDB(dbPath);
		other.appendLines(id, [{ seq: 20001, stream: "stderr", line_no: 41, text: "external" }]);
		other.close();
		const afterExternal = database.getStreamRanges(id);
		assert.equal(fullScans, 1, "external append forces one rebuild");
		assert.equal(afterExternal.totalLines, 20001);
		assert.equal(afterExternal.streams.stderr.count, 41);
		assert.deepEqual(database.getStreamRanges(id), afterExternal);
		assert.equal(fullScans, 1);
	} finally {
		database.db.prepare = realPrepare;
	}
});
