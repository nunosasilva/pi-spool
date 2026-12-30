import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolCallsConfig } from "./types.ts";

export type { ToolCallsConfig } from "./types.ts";

const CONFIG_FILE = "pi-spool.json";
const LEGACY_CONFIG_FILE = "tool-calls-db.json";
const DB_DIR = "pi-spool";
const LEGACY_DB_DIR = "tool-calls-db";
const DB_FILE = "calls.sqlite";

function defaultAgentDir(): string {
	return join(homedir(), ".pi", "agent");
}

function defaults(agentDir: string): ToolCallsConfig {
	return {
		dbPath: join(agentDir, DB_DIR, DB_FILE),
		timeoutMs: 120000,
		maxBytesPerStream: 5 * 1024 * 1024,
		maxLinesPerStream: 50000,
		previewLines: 5,
		inlineLineThreshold: 1000,
		inlineByteThreshold: 8192,
		maxContextChars: 10 * 1024,
		maxQueryLines: 200,
		llmInputLines: 160,
		llmInputChars: 16000,
		ephemeralModel: undefined,
		ephemeralHeader: { "x-session-ephemeral": "1" },
		ephemeralMaxTokens: 2048,
		deleteEnabled: true,
		replaceBash: true,
	};
}

function parseNumber(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!/^\d+(\.\d+)?$/.test(trimmed)) return undefined;
	const n = Number(trimmed);
	return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value !== "string") return undefined;
	const v = value.trim().toLowerCase();
	if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
	if (v === "0" || v === "false" || v === "no" || v === "off") return false;
	return undefined;
}

function parseString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseHeader(value: unknown): Record<string, string> | undefined {
	let parsed: unknown = value;
	if (typeof value === "string") {
		try {
			parsed = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(parsed)) {
		if (typeof v !== "string") return undefined;
		out[k] = v;
	}
	return out;
}

/** Prefer the new PI_SPOOL_* var, falling back to legacy PI_TOOL_CALLS_* when unset. */
function envValue(env: NodeJS.ProcessEnv, name: string, legacyName: string): string | undefined {
	return env[name] ?? env[legacyName];
}

const NUMBER_KEYS = [
	"timeoutMs",
	"maxBytesPerStream",
	"maxLinesPerStream",
	"previewLines",
	"inlineLineThreshold",
	"inlineByteThreshold",
	"maxContextChars",
	"maxQueryLines",
	"llmInputLines",
	"llmInputChars",
	"ephemeralMaxTokens",
] as const;
const BOOLEAN_KEYS = ["deleteEnabled", "replaceBash"] as const;

/** Apply one config file (new name preferred, legacy fallback); returns whether dbPath was set. */
function applyFile(config: ToolCallsConfig, newPath: string, legacyPath: string): boolean {
	const path = existsSync(newPath) ? newPath : legacyPath;
	if (!existsSync(path)) return false;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf-8"));
	} catch {
		return false;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
	const raw = parsed as Record<string, unknown>;
	const dbPath = parseString(raw.dbPath);
	if (dbPath !== undefined) config.dbPath = dbPath;
	const model = parseString(raw.ephemeralModel);
	if (model !== undefined) config.ephemeralModel = model;
	const header = parseHeader(raw.ephemeralHeader);
	if (header !== undefined) config.ephemeralHeader = header;
	for (const key of NUMBER_KEYS) {
		const n = parseNumber(raw[key]);
		if (n !== undefined) config[key] = n;
	}
	for (const key of BOOLEAN_KEYS) {
		const b = parseBoolean(raw[key]);
		if (b !== undefined) config[key] = b;
	}
	return dbPath !== undefined;
}

/** Apply env overrides; returns whether dbPath was set explicitly. */
function applyEnv(config: ToolCallsConfig, env: NodeJS.ProcessEnv): boolean {
	const dbPath = parseString(envValue(env, "PI_SPOOL_DB_PATH", "PI_TOOL_CALLS_DB_PATH"));
	if (dbPath !== undefined) config.dbPath = dbPath;
	const timeoutMs = parseNumber(envValue(env, "PI_SPOOL_TIMEOUT_MS", "PI_TOOL_CALLS_TIMEOUT_MS"));
	if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
	const maxBytes = parseNumber(envValue(env, "PI_SPOOL_MAX_BYTES", "PI_TOOL_CALLS_MAX_BYTES"));
	if (maxBytes !== undefined) config.maxBytesPerStream = maxBytes;
	const maxLines = parseNumber(envValue(env, "PI_SPOOL_MAX_LINES", "PI_TOOL_CALLS_MAX_LINES"));
	if (maxLines !== undefined) config.maxLinesPerStream = maxLines;
	const inlineLines = parseNumber(envValue(env, "PI_SPOOL_INLINE_LINES", "PI_TOOL_CALLS_INLINE_LINES"));
	if (inlineLines !== undefined) config.inlineLineThreshold = inlineLines;
	const inlineBytes = parseNumber(envValue(env, "PI_SPOOL_INLINE_BYTES", "PI_TOOL_CALLS_INLINE_BYTES"));
	if (inlineBytes !== undefined) config.inlineByteThreshold = inlineBytes;
	const maxContextChars = parseNumber(envValue(env, "PI_SPOOL_MAX_CONTEXT_CHARS", "PI_TOOL_CALLS_MAX_CONTEXT_CHARS"));
	if (maxContextChars !== undefined) config.maxContextChars = maxContextChars;
	const model = parseString(envValue(env, "PI_SPOOL_MODEL", "PI_TOOL_CALLS_MODEL"));
	if (model !== undefined) config.ephemeralModel = model;
	const header = parseHeader(envValue(env, "PI_SPOOL_EPHEMERAL_HEADER", "PI_TOOL_CALLS_EPHEMERAL_HEADER"));
	if (header !== undefined) config.ephemeralHeader = header;
	const deleteEnabled = parseBoolean(envValue(env, "PI_SPOOL_DELETE_ENABLED", "PI_TOOL_CALLS_DELETE_ENABLED"));
	if (deleteEnabled !== undefined) config.deleteEnabled = deleteEnabled;
	const replaceBash = parseBoolean(envValue(env, "PI_SPOOL_REPLACE_BASH", "PI_TOOL_CALLS_REPLACE_BASH"));
	if (replaceBash !== undefined) config.replaceBash = replaceBash;
	return dbPath !== undefined;
}

/**
 * Precedence: PI_SPOOL_* env > project `<cwd>/.pi/pi-spool.json` > global
 * `<agentDir>/pi-spool.json` > defaults. Legacy `PI_TOOL_CALLS_*` env vars,
 * `tool-calls-db.json` config files, and `<agentDir>/tool-calls-db/calls.sqlite`
 * are used as fallbacks when no new equivalent is configured. Malformed or unknown
 * config is ignored.
 */
export function loadConfig(opts?: {
	agentDir?: string;
	cwd?: string;
	env?: NodeJS.ProcessEnv;
}): ToolCallsConfig {
	const agentDir = opts?.agentDir ?? defaultAgentDir();
	const cwd = opts?.cwd ?? process.cwd();
	const env = opts?.env ?? process.env;
	const config = defaults(agentDir);
	let explicitDbPath = false;
	if (applyFile(config, join(agentDir, CONFIG_FILE), join(agentDir, LEGACY_CONFIG_FILE))) explicitDbPath = true;
	if (applyFile(config, join(cwd, ".pi", CONFIG_FILE), join(cwd, ".pi", LEGACY_CONFIG_FILE))) explicitDbPath = true;
	if (applyEnv(config, env)) explicitDbPath = true;
	// Migrate existing history automatically when only the legacy default DB exists.
	const newDefault = join(agentDir, DB_DIR, DB_FILE);
	if (!explicitDbPath && config.dbPath === newDefault && !existsSync(newDefault)) {
		const legacyDefault = join(agentDir, LEGACY_DB_DIR, DB_FILE);
		if (existsSync(legacyDefault)) config.dbPath = legacyDefault;
	}
	// The ephemeral marker is mandatory: never allow config or env to weaken it.
	const forcedHeader: Record<string, string> = {};
	for (const [key, value] of Object.entries(config.ephemeralHeader ?? {})) {
		if (key.toLowerCase() !== "x-session-ephemeral") forcedHeader[key] = value;
	}
	forcedHeader["x-session-ephemeral"] = "1";
	config.ephemeralHeader = forcedHeader;
	return config;
}
