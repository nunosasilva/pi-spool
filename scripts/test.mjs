#!/usr/bin/env node
/**
 * Runs the test suite, then runs the optional strict typecheck non-gating.
 * Typecheck failures are reported loudly but do not change `npm test`'s exit
 * status, which is determined solely by the tests.
 */
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const testFiles = readdirSync(join(root, "test"))
	.filter((file) => file.endsWith(".test.mjs"))
	.sort()
	.map((file) => join("test", file));

const tests = spawnSync(process.execPath, ["--test", ...testFiles], { cwd: root, stdio: "inherit" });
const testStatus = tests.error ? 1 : tests.status ?? 1;

const typecheck = spawnSync(process.execPath, [join(root, "scripts", "typecheck.mjs")], {
	cwd: root,
	stdio: "inherit",
});
const typecheckStatus = typecheck.error ? 1 : typecheck.status ?? 1;
if (typecheckStatus === 0) {
	console.log("\n[typecheck] OK (non-gating)");
} else {
	console.error(
		`\n[typecheck] FAILED (exit ${typecheckStatus}) — non-gating: npm test still uses the test result (${testStatus}).`,
	);
}

process.exitCode = testStatus;
