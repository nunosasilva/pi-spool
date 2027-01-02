import assert from "node:assert/strict";
import test, { after, beforeEach } from "node:test";
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { cleanupDir, findJiti, tempDir } from "./harness.mjs";

const require = createRequire(import.meta.url);
const dir = tempDir("pi-spool-doctor-");
const agentDir = join(dir, "agent");
mkdirSync(agentDir, { recursive: true });
const dbPath = join(dir, "calls.sqlite");
process.env.PI_SPOOL_DB_PATH = dbPath;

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
		"@earendil-works/pi-coding-agent": { getAgentDir: () => agentDir },
		...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
	},
	...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
});

const extension = (await jiti.import("../index.ts")).default;
const dbModule = await jiti.import("../db.ts");
const doctor = await jiti.import("../doctor.ts");

function makePi() {
	const tools = new Map();
	const commands = new Map();
	const handlers = new Map();
	return {
		pi: {
			registerTool: (def) => tools.set(def.name, def),
			registerCommand: (name, def) => commands.set(name, def),
			on: (event, handler) => {
				if (!handlers.has(event)) handlers.set(event, []);
				handlers.get(event).push(handler);
			},
			getActiveTools: () => ["bash", "read", "edit", "write"],
			setActiveTools: () => {},
			appendUsage: () => {},
		},
		tools,
		commands,
		handlers,
	};
}

function makeCtx(ui) {
	return {
		cwd: dir,
		ui,
		sessionManager: { getSessionId: () => "session-doctor" },
		model: { provider: "local", id: "active-model" },
		modelRegistry: { find: () => undefined },
	};
}

const env = makePi();
extension(env.pi);
const { tools, commands, handlers } = env;
let notifications = [];
const ctx = makeCtx({
	notify: (message, level) => notifications.push({ message, level }),
});

function textOf(result) {
	return result.content.map((part) => part.text).join("\n");
}

async function fire(event) {
	for (const handler of handlers.get(event) ?? []) await handler({}, ctx);
}

async function execute(params) {
	return tools.get("spool-execute").execute("call-doctor", params, undefined, () => {}, ctx);
}

async function doctorCommand(args = "doctor") {
	notifications = [];
	await commands.get("spool").handler(args, ctx);
	return notifications;
}

/** Patch appendLines to simulate a SQLite disk-full write failure, restoring in finally. */
async function withAppendLinesFailure(message, fn) {
	const original = dbModule.ToolCallsDB.prototype.appendLines;
	dbModule.ToolCallsDB.prototype.appendLines = function () {
		throw new Error(message);
	};
	try {
		return await fn();
	} finally {
		dbModule.ToolCallsDB.prototype.appendLines = original;
	}
}

beforeEach(async () => {
	await fire("session_shutdown");
	notifications = [];
});

after(async () => {
	await fire("session_shutdown");
	cleanupDir(dir);
});

test("db: diagnostic helpers report quick_check, integrity_check, file sizes, and free disk bytes", () => {
	const db = new dbModule.ToolCallsDB(dbPath);
	try {
		assert.equal(db.quickCheck(), "ok");
		assert.equal(db.integrityCheck(), "ok");
		const sizes = db.fileSizes();
		assert.ok(sizes.db > 0);
		assert.ok(sizes.wal >= 0);
		assert.ok(sizes.shm >= 0);
		const free = db.freeDiskBytes();
		assert.equal(typeof free, "number");
		assert.ok(free > 0);
	} finally {
		db.close();
	}
});

test("db: diagnostic helpers never throw on a closed database", () => {
	const db = new dbModule.ToolCallsDB(dbPath);
	db.close();
	assert.match(db.quickCheck(), /^unavailable: /);
	assert.match(db.integrityCheck(), /^unavailable: /);
	const free = db.freeDiskBytes();
	assert.ok(free === null || free > 0);
});

test("doctor: diagnoseStorage never throws and formats summary and report", () => {
	const errors = [
		{ at: "2026-12-30T00:00:00.000Z", message: "SQLITE_FULL: database or disk is full" },
	];
	const live = new dbModule.ToolCallsDB(dbPath);
	const diag = doctor.diagnoseStorage(live, errors, { full: true });
	assert.equal(diag.dbPath, dbPath);
	assert.equal(diag.dbExists, true);
	assert.ok(diag.dbBytes > 0);
	assert.equal(diag.quickCheck, "ok");
	assert.equal(diag.integrityCheck, "ok");
	assert.ok(typeof diag.freeBytes === "number" || diag.freeBytes === null);
	assert.deepEqual(diag.errors, errors);
	assert.equal(doctor.diagnoseStorage(live, errors).integrityCheck, undefined);

	const summary = doctor.formatDoctorSummary(diag);
	assert.ok(summary.split("\n").length <= 2);
	assert.match(summary, /^Doctor \(auto\): db=.*\(\d+(?:\.\d+)? (?:B|KiB|MiB|GiB)\), wal=\d+(?:\.\d+)? (?:B|KiB|MiB|GiB), free=.* on .*, quick_check=ok, \d+ calls \/ \d+ lines, 1 recent storage errors\.$/);

	const report = doctor.formatDoctorReport(diag);
	assert.match(report, /quick_check: ok/);
	assert.match(report, /integrity_check: ok/);
	assert.match(report, /2026-12-30T00:00:00\.000Z SQLITE_FULL: database or disk is full/);
	assert.match(report, /Free disk space/);
	assert.match(report, /permissions/);
	assert.match(report, /\/spool prune days=7 --yes/);
	live.close();

	// Closed DB: diagnostics degrade instead of throwing.
	const broken = doctor.diagnoseStorage(live, errors, { full: true });
	assert.match(broken.quickCheck, /^unavailable: /);
	assert.match(broken.integrityCheck, /^unavailable: /);
	assert.match(doctor.formatDoctorSummary(broken), /quick_check=unavailable:/);
	assert.match(doctor.formatDoctorReport(broken), /integrity_check: unavailable:/);
});

test("doctor: /spool doctor reports healthy state and /spool help mentions doctor", async () => {
	const notes = await doctorCommand("doctor");
	assert.match(notes[0].message, /recent storage errors \(0\):\n  \(none\)/);
	const help = await doctorCommand("help");
	assert.match(help[0].message, /\/spool doctor/);
});

test("doctor: SQLITE_FULL on appendLines produces a loud STOP banner with auto-diagnosis", async () => {
	await withAppendLinesFailure("SQLITE_FULL: database or disk is full", async () => {
		const result = await execute({ command: "printf 'side effect\\n'; exit 7" });
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /dbError: .*appendLines.*SQLITE_FULL: database or disk is full/);
		assert.match(text, /ec: 7 \(expected 0\) MISMATCH/);
		assert.match(text, /The command ran \(ec: 7 above\); do NOT re-run side-effecting commands just to recover output\./);
		assert.match(text, /^Doctor \(auto\):/m);
		assert.match(text, /quick_check=ok/);
		assert.match(text, /Fix storage \(free space \/ permissions \/ \/spool prune days=7 --yes\) and decide with the user whether the command is safe to repeat\./);
		assert.match(result.details.dbError, /SQLITE_FULL: database or disk is full/);
		assert.equal(result.details.doctor.quickCheck, "ok");
		assert.equal(typeof result.details.doctor.freeBytes, "number");
		assert.equal(typeof result.details.doctor.calls, "number");
		assert.equal(typeof result.details.doctor.lines, "number");
		assert.equal(typeof result.details.doctor.ephemeralQueries, "number");

		const notes = await doctorCommand("doctor");
		assert.equal(notes.length, 1);
		assert.equal(notes[0].level, "info");
		const report = notes[0].message;
		assert.match(report, /quick_check: ok/);
		assert.match(report, /integrity_check: ok/);
		assert.match(report, /sizes: db=/);
		assert.match(report, /free space on /);
		assert.match(report, /counts: \d+ calls, \d+ lines, \d+ ephemeral queries/);
		assert.match(report, /recent storage errors \(1\):/);
		assert.match(report, /SQLITE_FULL: database or disk is full/);
		assert.match(report, /\/spool prune days=7 --yes/);
	});
});

test("doctor: recent-error ring caps at 10 newest entries", async () => {
	await withAppendLinesFailure("SQLITE_FULL", async () => {
		for (let i = 1; i <= 12; i++) {
			dbModule.ToolCallsDB.prototype.appendLines = function () {
				throw new Error(`SQLITE_FULL attempt #${i}`);
			};
			const result = await execute({ command: "printf 'x\\n'" });
			assert.equal(result.isError, true);
			assert.match(textOf(result), /SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		}
	});
	const notes = await doctorCommand("doctor");
	const report = notes[0].message;
	assert.match(report, /recent storage errors \(10\):/);
	assert.equal(report.includes("attempt #1 "), false, "oldest error evicted from ring");
	assert.match(report, /attempt #12/);
	assert.match(report, /attempt #3/);
});

test("doctor: failing diagnostics never throw or mask the original storage error", async () => {
	const original = {
		quickCheck: dbModule.ToolCallsDB.prototype.quickCheck,
		integrityCheck: dbModule.ToolCallsDB.prototype.integrityCheck,
		stats: dbModule.ToolCallsDB.prototype.stats,
		freeDiskBytes: dbModule.ToolCallsDB.prototype.freeDiskBytes,
	};
	for (const key of Object.keys(original)) {
		dbModule.ToolCallsDB.prototype[key] = function () {
			throw new Error("diagnostics exploded");
		};
	}
	try {
		await withAppendLinesFailure("SQLITE_FULL: disk full", async () => {
			const result = await execute({ command: "printf 'x\\n'" });
			assert.equal(result.isError, true);
			const text = textOf(result);
			assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
			assert.match(text, /SQLITE_FULL: disk full/);
			assert.match(text, /quick_check=unavailable:/);
			assert.match(text, /do NOT re-run side-effecting commands/);
			assert.match(result.details.doctor.quickCheck, /^unavailable: /);
			assert.equal(result.details.doctor.freeBytes, null);
			const notes = await doctorCommand("doctor");
			assert.match(notes[0].message, /integrity_check: unavailable:/);
			assert.match(notes[0].message, /SQLITE_FULL: disk full/);
		});
	} finally {
		for (const [key, fn] of Object.entries(original)) dbModule.ToolCallsDB.prototype[key] = fn;
	}
});

test("doctor: STOP banner survives near-cap bounding without dropping required lines or the SQLite error", async () => {
	await fire("session_shutdown");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		await withAppendLinesFailure("SQLITE_FULL: " + "x".repeat(6000), async () => {
			const result = await execute({ command: "printf 'x\\n'" });
			const text = textOf(result);
			assert.ok(text.length <= 2048);
			assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
			assert.match(text, /dbError: .*SQLITE_FULL: xxxx/);
			assert.match(text, /do NOT re-run side-effecting commands/);
			assert.match(text, /^Doctor \(auto\):/m);
			assert.match(text, /Fix storage \(free space/);
			assert.match(result.details.dbError, /SQLITE_FULL: xxxx/);
		});
	} finally {
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

test("doctor: a very long dbPath cannot push required lines or the SQLite error out of near-cap text", async () => {
	await fire("session_shutdown");
	const origPath = process.env.PI_SPOOL_DB_PATH;
	process.env.PI_SPOOL_DB_PATH = join(dir, ...Array.from({ length: 8 }, () => "p".repeat(40)), "calls.sqlite");
	process.env.PI_SPOOL_MAX_CONTEXT_CHARS = "2048";
	try {
		await withAppendLinesFailure("SQLITE_FULL: database or disk is full " + "y".repeat(6000), async () => {
			const result = await execute({ command: "printf 'x\\n'" });
			const text = textOf(result);
			assert.ok(text.length <= 2048, `text too long (${text.length}): ${text.slice(0, 400)}`);
			assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
			assert.match(text, /dbError: .*SQLITE_FULL: database or disk is full/);
			assert.match(text, /do NOT re-run side-effecting commands/);
			assert.match(text, /^Doctor \(auto\):/m);
			assert.match(text, /Fix storage \(free space/);
		});
	} finally {
		if (origPath === undefined) delete process.env.PI_SPOOL_DB_PATH;
		else process.env.PI_SPOOL_DB_PATH = origPath;
		delete process.env.PI_SPOOL_MAX_CONTEXT_CHARS;
		await fire("session_shutdown");
	}
});

/** Patch one ToolCallsDB method to throw a storage error, restoring in finally. */
async function withDbMethodFailure(method, message, fn) {
	const original = dbModule.ToolCallsDB.prototype[method];
	dbModule.ToolCallsDB.prototype[method] = function () {
		throw new Error(message);
	};
	try {
		return await fn();
	} finally {
		dbModule.ToolCallsDB.prototype[method] = original;
	}
}

test("doctor: counts and checks are never undefined when stats() is missing or throws", async () => {
	await fire("session_shutdown");
	const fakeDb = (stats, quickCheck, integrityCheck) => ({
		dbPath,
		stats,
		quickCheck,
		integrityCheck,
		fileSizes: () => ({ db: 0, wal: 0, shm: 0 }),
		freeDiskBytes: () => null,
	});
	const cases = [
		["no DB handle", undefined, {}],
		["throwing stats()", fakeDb(() => { throw new Error("stats exploded"); }, () => "ok", () => "ok"), {}],
		[
			"undefined stats fields",
			fakeDb(() => ({}), () => undefined, () => undefined),
			{ full: true },
		],
	];
	for (const [label, db, opts] of cases) {
		const diag = doctor.diagnoseStorage(db, [], { ...opts, dbPath });
		for (const key of ["calls", "lines", "ephemeralQueries"]) {
			assert.equal(typeof diag[key], "number", `${label}: ${key} must be a number`);
		}
		assert.equal(typeof diag.quickCheck, "string", `${label}: quickCheck must be a string`);
		if (opts.full) assert.equal(typeof diag.integrityCheck, "string", `${label}: integrityCheck must be a string`);
		const summary = doctor.formatDoctorSummary(diag);
		const report = doctor.formatDoctorReport(diag);
		assert.equal(summary.includes("undefined"), false, `${label}: summary must not contain undefined: ${summary}`);
		assert.equal(report.includes("undefined"), false, `${label}: report must not contain undefined`);
		assert.match(summary, /\d+ calls \/ \d+ lines/);
		if (db !== undefined) assert.match(report, /counts: \d+ calls, \d+ lines, \d+ ephemeral queries/);
	}
});

test("doctor: summary dirname uses the full dbPath when it fits and agrees with formatDoctorReport", async () => {
	await fire("session_shutdown");
	const longDir = join(dir, `long-${"d".repeat(130)}`);
	mkdirSync(longDir, { recursive: true });
	const longDbPath = join(longDir, "calls.sqlite");
	process.env.PI_SPOOL_DB_PATH = longDbPath;
	try {
		const live = new dbModule.ToolCallsDB(longDbPath);
		try {
			const diag = doctor.diagnoseStorage(live, []);
			const summary = doctor.formatDoctorSummary(diag);
			const report = doctor.formatDoctorReport(diag);
			const expectedDir = dirname(longDbPath);
			assert.ok(longDbPath.length > 120);
			assert.ok(report.includes(`free space on ${expectedDir}:`), "report uses full dirname");
			assert.ok(summary.includes(` on ${expectedDir},`), `summary must use the full dirname: ${summary}`);
			assert.ok(summary.length <= 360);
			assert.match(summary, /quick_check=ok, \d+ calls \/ \d+ lines, 0 recent storage errors\.$/);
		} finally {
			live.close();
		}
	} finally {
		delete process.env.PI_SPOOL_DB_PATH;
		await fire("session_shutdown");
		rmSync(longDir, { recursive: true, force: true });
	}
});

test("doctor: summary preserves counts clause with a long dirname and verbose quick_check", () => {
	const longDir = join(dir, `long-${"q".repeat(80)}`);
	const diag = {
		dbPath: join(longDir, "calls.sqlite"),
		dbExists: true,
		dbBytes: 2048,
		walBytes: 0,
		shmBytes: 0,
		freeBytes: 1024,
		quickCheck: `row 1 missing from index ${"details ".repeat(30)}`,
		calls: 7,
		lines: 42,
		ephemeralQueries: 0,
		errors: [{ at: "2027-01-02T00:00:00.000Z", message: "SQLITE_FULL: disk full" }],
	};
	const summary = doctor.formatDoctorSummary(diag);
	assert.ok(summary.length <= 360, `summary too long: ${summary.length}`);
	assert.match(summary, /quick_check=/);
	assert.match(summary, /7 calls \/ 42 lines, 1 recent storage errors\.$/);
	assert.ok(summary.startsWith("Doctor (auto): db="));
});

test("doctor: an empty dbPath reports freeBytes null instead of CWD free space", () => {
	const cwdStats = statfsSync(process.cwd());
	const cwdFree = cwdStats.bsize * cwdStats.bavail;
	const diag = doctor.diagnoseStorage(undefined, [], { dbPath: "" });
	assert.equal(diag.freeBytes, null);
	assert.notEqual(diag.freeBytes, cwdFree);
	assert.match(doctor.formatDoctorSummary(diag), /free=unknown on \(unknown\)/);
	assert.match(doctor.formatDoctorReport(diag), /free space on \(unknown\): unknown/);
});

test("doctor: spool-query read-path storage failure reaches STOP banner and doctor ring", async () => {
	const run = await execute({ command: "printf 'query target\\n'" });
	const id = run.details.id;
	await withDbMethodFailure("getLines", "SQLITE_IOERR: read failed", async () => {
		const result = await tools.get("spool-query").execute("call-query-read-fail", { id }, undefined, () => {}, ctx);
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /dbError: .*spool-query failed: SQLITE_IOERR: read failed/);
		assert.match(text, /Stored output could not be read; no command was executed; fix storage and retry the query\./);
		assert.match(text, /^Doctor \(auto\):/m);
		assert.match(text, /Fix storage \(free space/);
		assert.equal(result.details.readFailure, true);
		assert.match(result.details.dbError, /SQLITE_IOERR: read failed/);
		assert.equal(result.details.doctor.quickCheck, "ok");
		assert.equal(typeof result.details.doctor.calls, "number");
		const notes = await doctorCommand("doctor");
		assert.match(notes[0].message, /spool-query failed: SQLITE_IOERR: read failed/);
	});
});

test("doctor: spool-list read-path storage failure reaches STOP banner and doctor ring", async () => {
	await execute({ command: "printf 'list target\\n'", purpose: "list-read-failure" });
	await withDbMethodFailure("listCalls", "SQLITE_FULL: database or disk is full", async () => {
		const result = await tools.get("spool-list").execute("call-list-read-fail", {}, undefined, () => {}, ctx);
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /dbError: .*spool-list failed: SQLITE_FULL: database or disk is full/);
		assert.match(text, /Stored output could not be read; no command was executed; fix storage and retry the query\./);
		assert.match(text, /^Doctor \(auto\):/m);
		assert.equal(result.details.readFailure, true);
		assert.match(result.details.dbError, /SQLITE_FULL: database or disk is full/);
		assert.equal(result.details.doctor.quickCheck, "ok");
		const notes = await doctorCommand("doctor");
		assert.match(notes[0].message, /spool-list failed: SQLITE_FULL: database or disk is full/);
	});
	await withDbMethodFailure("findFirstMatch", "SQLITE_IOERR: read failed on snippet", async () => {
		const result = await tools.get("spool-list").execute(
			"call-list-snippet-fail",
			{ output_pattern: "list target" },
			undefined,
			() => {},
			ctx,
		);
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /dbError: .*spool-list failed: SQLITE_IOERR: read failed on snippet/);
		assert.match(text, /Stored output could not be read; no command was executed/);
		assert.equal(result.details.readFailure, true);
		const notes = await doctorCommand("doctor");
		assert.match(notes[0].message, /spool-list failed: SQLITE_IOERR: read failed on snippet/);
	});
});

test("doctor: post-run DB read failure produces the STOP banner with actual ec and no-rerun warning", async () => {
	await withDbMethodFailure("getStreamRanges", "SQLITE_IOERR: read failed after command", async () => {
		const result = await execute({ command: "printf 'side effect\\n'; exit 7" });
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /dbError: .*SQLITE_IOERR: read failed after command/);
		assert.match(text, /ec: 7 \(expected 0\) MISMATCH/);
		assert.match(text, /The command ran \(ec: 7 above\); do NOT re-run side-effecting commands just to recover output\./);
		assert.match(text, /^Doctor \(auto\):/m);
		assert.match(text, /Fix storage \(free space/);
		assert.match(result.details.dbError, /SQLITE_IOERR: read failed after command/);
		assert.equal(result.details.actualEc, 7);
		assert.equal(result.details.doctor.quickCheck, "ok");

		const notes = await doctorCommand("doctor");
		assert.match(notes[0].message, /recent storage errors \([1-9][0-9]*\):/);
		assert.match(notes[0].message, /SQLITE_IOERR: read failed after command/);
	});
});

test("doctor: createCall failure produces the STOP banner with truthful did-NOT-start wording", async () => {
	await withDbMethodFailure("createCall", "SQLITE_FULL: database or disk is full", async () => {
		const result = await execute({ command: "printf 'side effect\\n'" });
		assert.equal(result.isError, true);
		const text = textOf(result);
		assert.match(text, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(text, /dbError: .*SQLITE_FULL: database or disk is full/);
		assert.match(text, /The command did NOT start; after fixing storage you may retry\./);
		assert.equal(text.includes("do NOT re-run side-effecting commands just to recover output"), false);
		assert.match(text, /^Doctor \(auto\):/m);
		assert.match(text, /Fix storage \(free space/);
		assert.match(result.details.dbError, /SQLITE_FULL: database or disk is full/);
		assert.equal(result.details.actualEc, undefined);
		assert.equal(result.details.doctor.quickCheck, "ok");

		const notes = await doctorCommand("doctor");
		assert.match(notes[0].message, /recent storage errors \([1-9][0-9]*\):/);
		assert.match(notes[0].message, /SQLITE_FULL: database or disk is full/);
	});
});

test("doctor: safeEnsureState failures are recorded in the recent-error ring", async () => {
	await fire("session_shutdown");
	const unwritable = join(dir, "readonly-dir", "calls.sqlite");
	process.env.PI_SPOOL_DB_PATH = unwritable;
	// Create a regular file at the intended parent directory so mkdirSync fails deterministically.
	writeFileSync(dirname(unwritable), "not a directory");
	try {
		const result = await tools.get("spool-query").execute("call-init", {}, undefined, () => {}, ctx);
		assert.equal(result.isError, true);
		assert.match(textOf(result), /spool-query failed:.*\(try \/spool doctor\)/);
	} finally {
		delete process.env.PI_SPOOL_DB_PATH;
		await fire("session_shutdown");
		rmSync(dirname(unwritable), { force: true });
	}
	const notes = await doctorCommand("doctor");
	assert.match(notes[0].message, /recent storage errors \([1-9][0-9]*\):/);
	assert.match(notes[0].message, /spool-query:/);
});

test("doctor: /spool doctor works when DB initialization fails", async () => {
	await fire("session_shutdown");
	const origPath = process.env.PI_SPOOL_DB_PATH;
	const unwritable = join(dir, "doctor-no-db", "calls.sqlite");
	process.env.PI_SPOOL_DB_PATH = unwritable;
	// A regular file at the intended parent directory makes mkdirSync fail deterministically.
	writeFileSync(dirname(unwritable), "not a directory");
	try {
		const notes = await doctorCommand("doctor");
		assert.equal(notes.length, 1);
		assert.equal(notes[0].level, "info");
		const report = notes[0].message;
		assert.match(report, /^pi-spool storage doctor/);
		assert.match(report, new RegExp(`db: ${unwritable.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(exists: false\\)`));
		assert.match(report, /sizes: db=/);
		assert.match(report, /free space on /);
		assert.match(report, /db open error:/);
		assert.match(report, /quick_check: unavailable: DB could not open/);
		assert.match(report, /integrity_check: unavailable: DB could not open/);
		assert.match(report, /counts: unavailable: DB could not open/);
		assert.match(report, /recent storage errors \([1-9][0-9]*\):/);
		assert.match(report, /\/spool prune days=7 --yes/);
		assert.equal(report.includes("/spool failed:"), false);

		// diagnoseStorage also works directly with no DB handle.
		const diag = doctor.diagnoseStorage(undefined, [{ at: "2026-12-30T00:00:00.000Z", message: "EACCES: permission denied" }], {
			full: true,
			dbPath: unwritable,
			openError: "EACCES: permission denied",
		});
		assert.equal(diag.dbPath, unwritable);
		assert.equal(diag.dbExists, false);
		assert.equal(diag.quickCheck, "unavailable: DB could not open");
		assert.equal(diag.integrityCheck, "unavailable: DB could not open");
		assert.match(doctor.formatDoctorReport(diag), /EACCES: permission denied/);
		assert.match(doctor.formatDoctorSummary(diag), /quick_check=unavailable: DB could not open/);
	} finally {
		if (origPath === undefined) delete process.env.PI_SPOOL_DB_PATH;
		else process.env.PI_SPOOL_DB_PATH = origPath;
		await fire("session_shutdown");
		rmSync(dirname(unwritable), { force: true });
	}
});

test("spool-execute rejects non-positive and non-finite timeout_ms", async () => {
	for (const timeout_ms of [-5, 0, 1.5, NaN, Infinity]) {
		const res = await execute({ command: "true", timeout_ms });
		assert.equal(res.isError, true);
		assert.match(textOf(res), /timeout_ms must be an integer >= 1/);
	}
});

test("doctor: /spool doctor closes its temporary diagnostic handle", async () => {
	await fire("session_shutdown");
	const before = readdirSync("/proc/self/fd").length;
	const notes = await doctorCommand("doctor");
	assert.match(notes[0].message, /quick_check: ok/);
	assert.equal(readdirSync("/proc/self/fd").length, before, "no diagnostic handle leaked");
	// A subsequent tool call still initializes cleanly.
	const res = await execute({ command: "printf 'after-doctor\\n'", output_lines: "all" });
	assert.match(textOf(res), /after-doctor/);
});

test("doctor: a non-storage per-call snippet error keeps collected rows and discloses it", async () => {
	await execute({ command: "printf 'first row\\nsecond row\\n'", purpose: "snippet-partial" });
	const original = dbModule.ToolCallsDB.prototype.findFirstMatch;
	let calls = 0;
	dbModule.ToolCallsDB.prototype.findFirstMatch = function (...args) {
		if (++calls === 1) throw new Error("unexpected snippet decode error");
		return original.apply(this, args);
	};
	try {
		const result = await tools.get("spool-list").execute(
			"call-list-partial-snippet",
			{ output_pattern: "first|second" },
			undefined,
			() => {},
			ctx,
		);
		assert.equal(result.isError, undefined);
		assert.equal(result.details.snippetErrors, 1);
		assert.equal(result.structuredContent.snippetErrors, 1);
		assert.ok("snippetErrors" in tools.get("spool-list").outputSchema.properties);
		const text = textOf(result);
		assert.match(text, /1 snippet lookup\(s\) failed$/m);
		assert.match(text, /snippet-partial/, "good rows are retained");
	} finally {
		dbModule.ToolCallsDB.prototype.findFirstMatch = original;
	}
});

test("doctor: session_start DB failure notifies the user and records a doctor ring entry", async () => {
	const unwritable = join(dir, "start-fail-dir", "calls.sqlite");
	writeFileSync(dirname(unwritable), "not a directory");
	const origPath = process.env.PI_SPOOL_DB_PATH;
	process.env.PI_SPOOL_DB_PATH = unwritable;
	try {
		const isolated = makePi();
		const notices = [];
		const isolatedCtx = makeCtx({ notify: (message, level) => notices.push({ message, level }) });
		const jitiFail = createJiti(import.meta.url, {
			interopDefault: true,
			moduleCache: false,
			fsCache: false,
			virtualModules: {
				"@earendil-works/pi-coding-agent": { getAgentDir: () => agentDir },
				...(existsSync(typeboxPath) ? {} : { typebox: { Type: minimalType } }),
			},
			...(existsSync(typeboxPath) ? { alias: { typebox: typeboxPath } } : {}),
		});
		const isolatedExtension = (await jitiFail.import("../index.ts")).default;
		isolatedExtension(isolated.pi);
		for (const handler of isolated.handlers.get("session_start") ?? []) await handler({}, isolatedCtx);
		assert.equal(notices.length, 1);
		assert.match(notices[0].message, /^SPOOL STORAGE ERROR — STOP AND REPORT TO USER/);
		assert.match(notices[0].message, /session_start failed:/);
		assert.match(notices[0].message, /Doctor \(auto\):/);
		const reportNotes = [];
		await isolated.commands.get("spool").handler("doctor", {
			...isolatedCtx,
			ui: { notify: (message) => reportNotes.push(message) },
		});
		assert.match(reportNotes[0] ?? "", /session_start: EEXIST/);
	} finally {
		if (origPath === undefined) delete process.env.PI_SPOOL_DB_PATH;
		else process.env.PI_SPOOL_DB_PATH = origPath;
		rmSync(dirname(unwritable), { force: true });
	}
});
