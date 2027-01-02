#!/usr/bin/env node
/**
 * Optional strict typecheck (not part of `npm test`).
 *
 * Resolves Pi's installed release for peer type declarations and runs TypeScript
 * against a temporary tsconfig so the repository itself needs no node_modules.
 * Set PI_SPOOL_TSC to use a specific tsc binary; otherwise local TypeScript or
 * `npx --yes --package typescript@5.8.3 tsc` is used.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function findPiReleaseNodeModules() {
	const override = process.env.PI_SPOOL_RELEASE_NODE_MODULES;
	if (override && existsSync(override)) return override;
	const releasesDir = join(homedir(), ".pi", "agent", "install", "releases");
	let releases = [];
	try {
		releases = readdirSync(releasesDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	} catch {
		// Fall through to the clear error below.
	}
	for (const release of releases) {
		const nodeModules = join(releasesDir, release, "node_modules");
		const hasTypes =
			existsSync(join(nodeModules, "@earendil-works", "pi-coding-agent", "dist", "index.d.ts")) &&
			existsSync(join(nodeModules, "@earendil-works", "pi-ai", "dist", "index.d.ts")) &&
			existsSync(join(nodeModules, "typebox", "build", "index.d.mts")) &&
			existsSync(join(nodeModules, "@types", "node", "package.json"));
		if (hasTypes) return nodeModules;
	}
	throw new Error(
		`No Pi release with type declarations found under ${releasesDir}; ` +
			"set PI_SPOOL_RELEASE_NODE_MODULES to a release node_modules directory.",
	);
}

function findTsc() {
	if (process.env.PI_SPOOL_TSC) {
		if (!existsSync(process.env.PI_SPOOL_TSC)) throw new Error(`PI_SPOOL_TSC not found: ${process.env.PI_SPOOL_TSC}`);
		return { command: process.execPath, args: [process.env.PI_SPOOL_TSC] };
	}
	const local = join(root, "node_modules", "typescript", "bin", "tsc");
	if (existsSync(local)) return { command: process.execPath, args: [local] };
	return {
		command: process.platform === "win32" ? "npx.cmd" : "npx",
		args: ["--yes", "--package", "typescript@5.8.3", "tsc"],
	};
}

const nodeModules = findPiReleaseNodeModules();
const tempDir = mkdtempSync(join(tmpdir(), "pi-spool-typecheck-"));
const configPath = join(tempDir, "tsconfig.json");
const config = {
	compilerOptions: {
		target: "ES2022",
		module: "NodeNext",
		moduleResolution: "NodeNext",
		allowImportingTsExtensions: true,
		noEmit: true,
		strict: true,
		skipLibCheck: true,
		types: ["node"],
		typeRoots: [join(nodeModules, "@types")],
		paths: {
			"@earendil-works/pi-coding-agent": [
				join(nodeModules, "@earendil-works", "pi-coding-agent", "dist", "index.d.ts"),
			],
			"@earendil-works/pi-ai": [join(nodeModules, "@earendil-works", "pi-ai", "dist", "index.d.ts")],
			typebox: [join(nodeModules, "typebox", "build", "index.d.mts")],
		},
	},
	include: [join(root, "*.ts")],
};

try {
	writeFileSync(configPath, JSON.stringify(config, null, 2));
	const tsc = findTsc();
	const result = spawnSync(tsc.command, [...tsc.args, "-p", configPath], { stdio: "inherit" });
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(tempDir, { recursive: true, force: true });
}
