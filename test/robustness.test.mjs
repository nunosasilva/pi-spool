import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { db as dbMod, runner as runnerMod, tempDir, cleanupDir } from "./harness.mjs";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const { ToolCallsDB, expectedEcFromSpec, encodeExpectedEcSpec } = dbMod;
const { generateCallId, runCommand, matchesExpectedEc, formatExpectedEc, resolveShellConfig } = runnerMod;

function withTemp(t, prefix = "pi-spool-robust-") {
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
		purpose: "robustness test",
		timeoutMs: 10000,
		maxBytesPerStream: 1024 * 1024,
		maxLinesPerStream: 10000,
		...overrides,
	};
}

async function waitFor(predicate, timeoutMs = 5000) {
	const started = Date.now();
	while (!predicate()) {
		if (Date.now() - started > timeoutMs) throw new Error("condition not met before timeout");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

// ---------------------------------------------------------------------------
// Legacy schema migration and flexible expected EC
// ---------------------------------------------------------------------------

test("db: manually constructed legacy calls table without expected_ec_spec migrates on open", (t) => {
	const dir = withTemp(t);
	const dbPath = join(dir, "legacy-calls.sqlite");
	const legacyId = "20260101_000000_000_legacy01";
	const raw = new DatabaseSync(dbPath);
	raw.exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE calls (
			id TEXT PRIMARY KEY,
			pi_session_id TEXT NOT NULL,
			cwd TEXT NOT NULL,
			command TEXT NOT NULL,
			expected_ec INTEGER NOT NULL,
			actual_ec INTEGER,
			purpose TEXT NOT NULL,
			started_at TEXT NOT NULL,
			ended_at TEXT,
			duration_ms INTEGER,
			stdout_lines INTEGER NOT NULL DEFAULT 0,
			stderr_lines INTEGER NOT NULL DEFAULT 0,
			stdout_bytes INTEGER NOT NULL DEFAULT 0,
			stderr_bytes INTEGER NOT NULL DEFAULT 0,
			truncated INTEGER NOT NULL DEFAULT 0,
			killed INTEGER NOT NULL DEFAULT 0,
			timed_out INTEGER NOT NULL DEFAULT 0,
			expected_ec_matched INTEGER
		);
		CREATE TABLE lines (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			stream TEXT NOT NULL,
			line_no INTEGER NOT NULL,
			text TEXT NOT NULL
		);
		INSERT INTO calls (id, pi_session_id, cwd, command, expected_ec, purpose, started_at)
		VALUES ('${legacyId}', 'session-1', '/tmp', 'exit 5', 5, 'legacy call', '2026-01-01T00:00:00.000Z');
	`);
	raw.prepare("INSERT INTO lines (call_id, seq, stream, line_no, text) VALUES (?, 1, 'stdout', 1, 'legacy line')").run(legacyId);
	raw.close();

	let database = new ToolCallsDB(dbPath);
	let reopened;
	t.after(() => {
		for (const handle of [reopened, database]) {
			try { handle?.close(); } catch { /* already closed */ }
		}
	});
	const probe = new DatabaseSync(dbPath);
	const info = probe.prepare("PRAGMA table_info(calls)").all();
	probe.close();
	assert.equal(info.filter((col) => col.name === "expected_ec_spec").length, 1);

	const legacy = database.getCall(legacyId);
	assert.equal(legacy.expected_ec, 5);
	assert.equal(legacy.expected_ec_spec, "5");
	assert.deepEqual(expectedEcFromSpec(legacy.expected_ec_spec), 5);
	assert.equal(encodeExpectedEcSpec(5), legacy.expected_ec_spec);
	assert.deepEqual(database.getLines(legacyId).lines.map((l) => l.text), ["legacy line"]);
	database.finishCall(legacyId, { actual_ec: 5, expected_ec_matched: 1 });
	assert.equal(database.getCall(legacyId).expected_ec_matched, 1);

	// New flexible specs work on the upgraded DB and survive reopening.
	const listId = generateCallId();
	database.createCall({
		id: listId,
		pi_session_id: "session-1",
		cwd: "/tmp",
		command: "true",
		expected_ec: [0, 1],
		purpose: "flexible call",
		started_at: "2026-01-02T00:00:00.000Z",
	});
	assert.equal(database.getCall(listId).expected_ec, 0);
	assert.equal(database.getCall(listId).expected_ec_spec, "[0,1]");
	database.close();
	reopened = new ToolCallsDB(dbPath);
	assert.equal(reopened.getCall(legacyId).expected_ec_spec, "5");
	assert.deepEqual(expectedEcFromSpec(reopened.getCall(listId).expected_ec_spec), [0, 1]);
});

test("runner: spawn-error EC -1 honors any and list expectedEc", async (t) => {
	const { database, dir } = newDB(t);
	const anyResult = await runCommand(runOpts(database, dir, {
		cwd: join(dir, "does-not-exist"),
		command: "echo never",
		expectedEc: "any",
	}));
	assert.equal(anyResult.actualEc, -1);
	assert.equal(anyResult.matched, true);
	assert.equal(matchesExpectedEc(anyResult.actualEc, anyResult.expectedEc), true);
	assert.equal(formatExpectedEc(anyResult.expectedEc), "any");
	assert.equal(database.getCall(anyResult.id).expected_ec_spec, "any");
	assert.equal(database.getCall(anyResult.id).expected_ec_matched, 1);

	const listResult = await runCommand(runOpts(database, dir, {
		cwd: join(dir, "does-not-exist"),
		command: "echo never",
		expectedEc: [-1, 0],
	}));
	assert.equal(listResult.actualEc, -1);
	assert.equal(listResult.matched, true);
	assert.equal(formatExpectedEc(listResult.expectedEc), "-1|0");
	assert.equal(database.getCall(listResult.id).expected_ec_spec, "[-1,0]");
	assert.equal(database.getCall(listResult.id).expected_ec_matched, 1);

	const missResult = await runCommand(runOpts(database, dir, {
		cwd: join(dir, "does-not-exist"),
		command: "echo never",
		expectedEc: [0, 1],
	}));
	assert.equal(missResult.matched, false);
	assert.equal(database.getCall(missResult.id).expected_ec_matched, 0);
});

// ---------------------------------------------------------------------------
// Concurrency
// ---------------------------------------------------------------------------

test("runner: concurrent runCommand calls share one DB with intact seq, line_no, and ECs", async (t) => {
	const { database, dir } = newDB(t);
	const a = runOpts(database, dir, {
		id: generateCallId(),
		command: 'i=1; while [ "$i" -le 120 ]; do echo "A$i"; i=$((i+1)); done',
	});
	const b = runOpts(database, dir, {
		id: generateCallId(),
		command: 'i=1; while [ "$i" -le 120 ]; do echo "B$i" >&2; i=$((i+1)); done; exit 3',
		expectedEc: 3,
	});
	const [ra, rb] = await Promise.all([runCommand(a), runCommand(b)]);

	assert.notEqual(ra.id, rb.id);
	assert.equal(ra.dbError, undefined);
	assert.equal(rb.dbError, undefined);
	assert.equal(ra.actualEc, 0);
	assert.equal(ra.matched, true);
	assert.equal(rb.actualEc, 3);
	assert.equal(rb.matched, true);

	for (const [result, stream, prefix] of [[ra, "stdout", "A"], [rb, "stderr", "B"]]) {
		const lines = database.getLines(result.id, { stream }).lines;
		assert.equal(lines.length, 120);
		assert.deepEqual(lines.map((l) => l.seq), Array.from({ length: 120 }, (_, i) => i + 1));
		assert.deepEqual(lines.map((l) => l.line_no), Array.from({ length: 120 }, (_, i) => i + 1));
		assert.deepEqual(lines.map((l) => l.text), Array.from({ length: 120 }, (_, i) => `${prefix}${i + 1}`));
	}
	assert.equal(database.stats().calls, 2);
	assert.equal(database.stats().lines, 240);
});

test("runner: delete racing an in-flight execute reports dbError without hanging", async (t) => {
	const { database, dir } = newDB(t);

	// Deletion after some lines were stored: subsequent appendLines and finishCall both fail.
	const noisy = runOpts(database, dir, {
		command: "echo first; sleep 0.2; echo second",
	});
	const noisyPromise = runCommand(noisy);
	await waitFor(() => database.getCall(noisy.id) && database.getLines(noisy.id).total_lines === 1);
	assert.equal(database.deleteCalls({ confirm: true, id: noisy.id, include_current: true }).deleted_calls, 1);
	const noisyResult = await noisyPromise;
	assert.equal(noisyResult.actualEc, 0);
	assert.match(noisyResult.dbError ?? "", /appendLines|finishCall|not found/);
	assert.equal(database.getCall(noisy.id), undefined);

	// Deletion with no further lines: finishCall alone must detect the missing call row.
	const quiet = runOpts(database, dir, {
		command: "sleep 0.2",
	});
	const quietPromise = runCommand(quiet);
	await waitFor(() => Boolean(database.getCall(quiet.id)));
	assert.equal(database.deleteCalls({ confirm: true, id: quiet.id, include_current: true }).deleted_calls, 1);
	const quietResult = await quietPromise;
	assert.equal(quietResult.actualEc, 0);
	assert.match(quietResult.dbError ?? "", /not found/);
	assert.equal(database.getCall(quiet.id), undefined);
	assert.equal(database.getLines(quiet.id).total_lines, 0);
});

// ---------------------------------------------------------------------------
// Encoding and control bytes
// ---------------------------------------------------------------------------

test("runner: CRLF line endings are normalized without trailing CR", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		command: "printf 'a\\r\\nb\\r\\n'",
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.stdoutLines, 2);
	assert.equal(result.stdoutBytes, 4);
	assert.deepEqual(
		database.getLines(result.id).lines.map((l) => [l.line_no, l.text]),
		[[1, "a"], [2, "b"]],
	);

	// CR at the end of a chunk, LF in the next chunk.
	const split = await runCommand(runOpts(database, dir, {
		command: `node -e 'const b=Buffer.from("x\\r\\ny\\r\\n","utf8"); let i=0; const t=setInterval(()=>{process.stdout.write(b.subarray(i,i+1)); if(++i>=b.length) clearInterval(t);},1);'`,
	}));
	assert.equal(split.actualEc, 0);
	assert.deepEqual(
		database.getLines(split.id).lines.map((l) => l.text),
		["x", "y"],
	);
});

test("runner: non-ASCII codepoints split one byte at a time across chunks decode intact", async (t) => {
	const { database, dir } = newDB(t);
	const expected = "hello 🎉 中文 🚀";
	const script = `const b=Buffer.from(${JSON.stringify(`${expected}\n`)},"utf8"); let i=0; const t=setInterval(()=>{process.stdout.write(b.subarray(i,i+1)); if(++i>=b.length) clearInterval(t);},1);`;
	const result = await runCommand(runOpts(database, dir, {
		command: `node -e '${script}'`,
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.stdoutLines, 1);
	assert.equal(result.binaryDetected, undefined);
	assert.deepEqual(database.getLines(result.id).lines.map((l) => l.text), [expected]);
});

test("runner: clipUtf8 keeps stored text valid UTF-8 at the 64 KiB clip boundary", async (t) => {
	const { database, dir } = newDB(t);
	const cjk = await runCommand(runOpts(database, dir, {
		command: "node -e 'process.stdout.write(\"中\".repeat(24000) + \"\\n\")'",
		maxBytesPerStream: 1024 * 1024,
	}));
	assert.equal(cjk.actualEc, 0);
	assert.equal(cjk.truncated, true);
	assert.equal(cjk.stdoutLines, 1);
	const cjkText = database.getLines(cjk.id).lines[0].text;
	assert.equal(cjkText.includes("\uFFFD"), false);
	assert.ok(Buffer.byteLength(cjkText) <= 64 * 1024);
	assert.equal(cjkText, "中".repeat(21845));

	// Leading ASCII shifts the 4-byte emoji boundary so maxLineBytes lands mid-codepoint.
	const emoji = await runCommand(runOpts(database, dir, {
		command: "node -e 'process.stdout.write(\"x\" + \"🎉\".repeat(20000) + \"\\n\")'",
		maxBytesPerStream: 1024 * 1024,
	}));
	assert.equal(emoji.actualEc, 0);
	assert.equal(emoji.truncated, true);
	const emojiText = database.getLines(emoji.id).lines[0].text;
	assert.equal(emojiText.includes("\uFFFD"), false);
	assert.ok(Buffer.byteLength(emojiText) <= 64 * 1024);
	assert.match(emojiText, /^x(🎉)*$/);
});

test("runner: NUL bytes and invalid UTF-8 are escaped and set binaryDetected", async (t) => {
	const { database, dir } = newDB(t);
	const result = await runCommand(runOpts(database, dir, {
		command: "node -e 'process.stdout.write(Buffer.from([0x61,0x00,0x62,0xff,0xfe,0x63,0x0a]))'",
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.binaryDetected, true);
	const lines = database.getLines(result.id).lines;
	assert.equal(lines.length, 1);
	const text = lines[0].text;
	assert.equal(text, "a\\0b\\uFFFD\\uFFFDc");
	assert.equal(text.includes("\0"), false);
	assert.equal(text.includes("\uFFFD"), false);
	assert.equal(result.stdoutBytes, Buffer.byteLength(text) + 1);

	// Truncated UTF-8 at end of stream (StringDecoder.end) is escaped too.
	const trailing = await runCommand(runOpts(database, dir, {
		command: "node -e 'process.stdout.write(Buffer.from([0x61,0xe4,0xb8]))'",
	}));
	assert.equal(trailing.binaryDetected, true);
	assert.equal(database.getLines(trailing.id).lines[0].text, "a\\uFFFD");
});

test("runner: ANSI CSI, OSC, and 2-byte escapes are stripped and set ansiStripped", async (t) => {
	const { database, dir } = newDB(t);
	const payload = "\x1b[31mred\x1b[0m \x1b]0;title\x07\x1b]0;title2\x1b\\ok \x1bMdone\n";
	const result = await runCommand(runOpts(database, dir, {
		command: `node -e 'process.stdout.write(${JSON.stringify(payload)})'`,
	}));
	assert.equal(result.actualEc, 0);
	assert.equal(result.ansiStripped, true);
	assert.equal(result.binaryDetected, undefined);
	assert.deepEqual(database.getLines(result.id).lines.map((l) => l.text), ["red ok done"]);

	// Escape sequences split one byte at a time across chunks.
	const splitPayload = "\x1b[38;5;196mgreen\x1b[0m\n";
	const splitScript = `const b=Buffer.from(${JSON.stringify(splitPayload)},"utf8"); let i=0; const t=setInterval(()=>{process.stdout.write(b.subarray(i,i+1)); if(++i>=b.length) clearInterval(t);},1);`;
	const split = await runCommand(runOpts(database, dir, {
		command: `node -e '${splitScript}'`,
	}));
	assert.equal(split.actualEc, 0);
	assert.equal(split.ansiStripped, true);
	assert.deepEqual(database.getLines(split.id).lines.map((l) => l.text), ["green"]);

	// OSC split right after ESC across 1-byte chunks must not leak raw ESC/BEL.
	const oscSplit = "\x1b]0;title\x07ok\n";
	const oscScript = `const b=Buffer.from(${JSON.stringify(oscSplit)},"utf8"); let i=0; const t=setInterval(()=>{process.stdout.write(b.subarray(i,i+1)); if(++i>=b.length) clearInterval(t);},1);`;
	const osc = await runCommand(runOpts(database, dir, {
		command: `node -e '${oscScript}'`,
	}));
	assert.equal(osc.actualEc, 0);
	assert.equal(osc.ansiStripped, true);
	assert.deepEqual(database.getLines(osc.id).lines.map((l) => l.text), ["ok"]);

	// Unterminated OSC at EOF must never leave raw ESC/BEL in stored lines.
	const dangling = await runCommand(runOpts(database, dir, {
		command: `node -e 'process.stdout.write("\\x1b]0;unterminated")'`,
	}));
	const danglingLine = database.getLines(dangling.id).lines[0]?.text ?? "";
	assert.equal(danglingLine.includes("\x1b"), false);
	assert.equal(danglingLine.includes("\x07"), false);
});

// ---------------------------------------------------------------------------
// scriptPath execution
// ---------------------------------------------------------------------------

test("runner: missing scriptPath yields EC -1 and a spawn-error stderr line", async (t) => {
	const { database, dir } = newDB(t);
	const missing = join(dir, "missing.sh");
	const result = await runCommand(runOpts(database, dir, {
		command: `[script:${missing}]`,
		scriptPath: missing,
	}));
	assert.equal(result.actualEc, -1);
	assert.equal(result.matched, false);
	assert.equal(result.stderrLines, 1);
	assert.match(database.getLines(result.id, { stream: "stderr" }).lines[0].text, /^\[spawn error\]/i);
	const call = database.getCall(result.id);
	assert.equal(call.actual_ec, -1);
	assert.equal(call.expected_ec_matched, 0);
});

test("runner: relative scriptPath resolves against cwd, not the parent process cwd", async (t) => {
	const { database, dir } = newDB(t);
	writeFileSync(join(dir, "rel.sh"), "printf 'relative ok\\n'\n");
	const result = await runCommand(runOpts(database, dir, {
		command: "[script:rel.sh]",
		scriptPath: "rel.sh",
	}));
	assert.equal(result.actualEc, 0);
	assert.deepEqual(database.getLines(result.id).lines.map((l) => l.text), ["relative ok"]);
});

test("runner: scriptPath respects abort and concurrent executions stay isolated", async (t) => {
	const { database, dir } = newDB(t);
	const scriptA = join(dir, "a.sh");
	const scriptB = join(dir, "b.sh");
	const hang = join(dir, "hang.sh");
	writeFileSync(scriptA, "printf \"A $HOME \\\"quoted\\\"\\n\"\n");
	writeFileSync(scriptB, "printf 'B '\\''single'\\''\\n' >&2; exit 3\n");
	writeFileSync(hang, "sleep 30\n");

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 100);
	try {
		const [a, b, aborted] = await Promise.all([
			runCommand(runOpts(database, dir, { command: `[script:${scriptA}]`, scriptPath: scriptA })),
			runCommand(runOpts(database, dir, { command: `[script:${scriptB}]`, scriptPath: scriptB, expectedEc: 3 })),
			runCommand(runOpts(database, dir, { command: `[script:${hang}]`, scriptPath: hang, signal: controller.signal })),
		]);
		assert.equal(a.actualEc, 0);
		assert.deepEqual(database.getLines(a.id).lines.map((l) => l.text), [`A ${process.env.HOME ?? ""} "quoted"`]);
		assert.equal(b.actualEc, 3);
		assert.equal(b.matched, true);
		assert.deepEqual(database.getLines(b.id, { stream: "stderr" }).lines.map((l) => l.text), ["B 'single'"]);
		assert.equal(aborted.killed, true);
		assert.equal(aborted.timedOut, false);
		assert.ok([143, 137].includes(aborted.actualEc));
	} finally {
		clearTimeout(timer);
	}
});

test("runner: resolveShellConfig with custom shellPath and commandPrefix runs Bash syntax", async (t) => {
	const { database, dir } = newDB(t);
	writeFileSync(join(dir, "package.json"), "{}\n");
	const shellConfig = resolveShellConfig("/bin/bash", "export PI_SPOOL_ROBUST_PREFIX=prefix-ok");
	const result = await runCommand(runOpts(database, dir, {
		command: "[[ -f package.json ]] && printf '%s\\n' \"${PI_SPOOL_ROBUST_PREFIX}\"{_a,_b}",
		shellConfig,
	}));
	assert.equal(result.actualEc, 0);
	assert.deepEqual(
		database.getLines(result.id).lines.map((l) => l.text),
		["prefix-ok_a", "prefix-ok_b"],
	);
});

test("runner: shellConfig selects custom shell and args in command and scriptPath modes", async (t) => {
	const { database, dir } = newDB(t);
	const wrapper = join(dir, "custom-shell.sh");
	const argLog = join(dir, "shell-args.txt");
	writeFileSync(wrapper, [
		"#!/bin/bash",
		`printf '%s\\n' "$@" >> "${argLog}"`,
		'exec /bin/bash "$@"',
		"",
	].join("\n"));
	chmodSync(wrapper, 0o755);
	const shellConfig = { shell: wrapper, args: ["-c"] };

	const command = await runCommand(runOpts(database, dir, {
		command: "printf '%s\\n' {1..3}",
		shellConfig,
	}));
	assert.equal(command.actualEc, 0);
	assert.deepEqual(
		database.getLines(command.id).lines.map((l) => l.text),
		["1", "2", "3"],
	);
	const commandArgs = readFileSync(argLog, "utf8").trimEnd().split("\n");
	assert.deepEqual(commandArgs, ["-c", "printf '%s\\n' {1..3}"]);

	const scriptPath = join(dir, "task.sh");
	writeFileSync(scriptPath, "printf '%s\\n' script-ok\n");
	const script = await runCommand(runOpts(database, dir, {
		command: `[script:${scriptPath}]`,
		scriptPath,
		shellConfig,
	}));
	assert.equal(script.actualEc, 0);
	assert.deepEqual(database.getLines(script.id).lines.map((l) => l.text), ["script-ok"]);
	const scriptArgs = readFileSync(argLog, "utf8").trimEnd().split("\n");
	assert.equal(scriptArgs.length, commandArgs.length + 1);
	assert.deepEqual(scriptArgs.slice(commandArgs.length), [scriptPath]);
});
