// Shared test harness: jiti loader and isolated temp directories.
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

export function findJiti() {
	if (process.env.PI_JITI_PATH) return process.env.PI_JITI_PATH;
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	let releases;
	try {
		releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	} catch {
		throw new Error("jiti not found in any installed pi release; set PI_JITI_PATH");
	}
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

export const config = await jiti.import("../config.ts");
export const db = await jiti.import("../db.ts");
export const runner = await jiti.import("../runner.ts");

/** Create an isolated temp directory under /tmp/opencode (or os.tmpdir()). */
export function tempDir(prefix = "pi-tool-calls-db-") {
	const base = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
	return mkdtempSync(join(base, prefix));
}

export function cleanupDir(dir) {
	if (!dir) return;
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// Best-effort cleanup.
	}
}
